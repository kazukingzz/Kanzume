import assert from "node:assert/strict";
import http from "node:http";
import type { AddressInfo } from "node:net";
import { DatabaseSync } from "node:sqlite";
import { test, type TestContext } from "node:test";
import { EnvError, loadConfig } from "../src/config.ts";
import { SecurityLog } from "../src/security/audit.ts";
import { AlertNotifier } from "../src/security/notify.ts";
import { tarGz, until } from "./helpers.ts";
import { cookieFor, startApp } from "./fixtures.ts";
import { SoftAuthenticator } from "./webauthn.ts";

const MAC_CHROME = "Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/140.0.0.0 Safari/537.36";
const WIN_FIREFOX = "Mozilla/5.0 (Windows NT 10.0; Win64; x64; rv:140.0) Gecko/20100101 Firefox/140.0";

type Sent = { url: string; body: Record<string, unknown> };

/** 送られた通知をためる fetch の代わり */
function fakeFetch(fail = false) {
  const sent: Sent[] = [];
  const fn = (async (url: string, init: RequestInit) => {
    if (fail) throw new Error("network down");
    sent.push({ url, body: JSON.parse(String(init.body)) });
    return new Response("ok");
  }) as unknown as typeof fetch;
  return { sent, fn };
}

function memoryLog(t: TestContext, options: ConstructorParameters<typeof SecurityLog>[2] = {}, notifier = new AlertNotifier(null)) {
  const db = new DatabaseSync(":memory:");
  const log = new SecurityLog(db, notifier, options);
  t.after(() => {
    log.close();
    db.close();
  });
  return log;
}

const admin = { id: "u1", name: "管理者" };

test("イベントを日時・種類・ユーザー・IP・User-Agent・対象つきで記録し、新しい順に返す", (t) => {
  let now = 1_000_000;
  const log = memoryLog(t, { now: () => now });
  log.record({ type: "deploy", user: admin, ip: "198.51.100.1", userAgent: MAC_CHROME, target: "site:blog", detail: { via: "upload" } });
  now += 1000;
  log.record({ type: "site.secrets", user: admin, ip: "198.51.100.1", userAgent: MAC_CHROME, target: "site:blog", detail: { set: ["API_KEY"] } });

  const events = log.list();
  assert.deepEqual(
    events.map((e) => e.type),
    ["site.secrets", "deploy"],
  );
  const [secrets, deploy] = events;
  assert.equal(deploy.ts, 1_000_000);
  assert.equal(deploy.label, "デプロイ");
  assert.equal(deploy.userName, "管理者");
  assert.equal(deploy.ip, "198.51.100.1");
  assert.equal(deploy.userAgent, MAC_CHROME);
  assert.equal(deploy.target, "site:blog");
  assert.deepEqual(secrets.detail, { set: ["API_KEY"] });
  assert.equal(deploy.alert, null);
  assert.deepEqual(
    log.list({ before: secrets.id }).map((e) => e.id),
    [deploy.id],
  );
});

test("記録は件数と期間の上限を超えた古いものから消える", (t) => {
  let now = 0;
  const log = memoryLog(t, { maxEvents: 3, maxAgeMs: 10_000, now: () => now });
  for (let i = 0; i < 5; i++) log.record({ type: "deploy", target: `site:s${i}` });
  log.prune();
  assert.deepEqual(
    log.list().map((e) => e.target),
    ["site:s4", "site:s3", "site:s2"],
  );
  now = 20_000;
  log.record({ type: "deploy", target: "site:new" });
  log.prune();
  assert.deepEqual(
    log.list().map((e) => e.target),
    ["site:new"],
  );
});

test("ログイン失敗を大量に送っても、ほかの記録は押し出されない", (t) => {
  const log = memoryLog(t, { maxEvents: 3, maxFailures: 2 });
  log.record({ type: "token.create", user: admin, target: "token:a" });
  for (let i = 0; i < 10; i++) log.record({ type: "admin.login.failure", ip: `203.0.113.${i}` });
  log.prune();
  assert.deepEqual(
    log.list().map((e) => e.type),
    ["admin.login.failure", "admin.login.failure", "token.create"],
  );
});

test("そのユーザーにとって未知の IP・端末からの管理画面ログインを検知する（パスキー登録時のログインは基準になる）", (t) => {
  const log = memoryLog(t);
  const login = (ip: string, ua: string, via?: string) =>
    log.record({ type: "admin.login.success", user: admin, ip, userAgent: ua, detail: via ? { via } : {} })?.alert ?? null;

  assert.equal(login("198.51.100.1", MAC_CHROME, "register"), null);
  assert.equal(login("198.51.100.1", MAC_CHROME), null);
  assert.equal(login("198.51.100.1", MAC_CHROME.replace("140.0.0.0", "141.0.0.0")), null, "ブラウザの版が上がっただけでは知らない端末にしない");
  assert.match(String(login("203.0.113.9", MAC_CHROME)), /未知の IP から/);
  assert.match(String(login("198.51.100.1", WIN_FIREFOX)), /未知の端末（User-Agent）から/);
  assert.match(String(login("192.0.2.1", "curl/8.0")), /IP・端末/);
  assert.equal(
    log.record({ type: "admin.login.success", user: { id: "u2", name: "別の人" }, ip: "198.51.100.1", userAgent: MAC_CHROME })?.alert !== null,
    true,
    "ほかのユーザーの履歴は使わない",
  );
});

test("未知の IP からのトークン利用を検知し、同じトークン・IP の利用はしばらく記録し直さない", (t) => {
  let now = 0;
  const log = memoryLog(t, { tokenUseIntervalMs: 60_000, now: () => now });
  const use = (ip: string, token = "token:a") => log.record({ type: "token.use", user: admin, ip, target: token, detail: { via: "git" } });

  assert.match(String(use("198.51.100.1")?.alert), /未知の IP から API トークン/);
  assert.equal(use("198.51.100.1"), null, "10 分以内の同じ利用は記録しない");
  now += 61_000;
  assert.equal(use("198.51.100.1")?.alert, null, "使ったことのある IP なら検知しない");
  assert.match(String(use("203.0.113.9")?.alert), /未知の IP/);
  assert.match(String(use("198.51.100.1", "token:b")?.alert), /未知の IP/, "IP はトークンごとに見る");
});

test("パスキー追加・ユーザーや招待の追加・トークン発行・ログイン例外パスの変更は必ず検知する", (t) => {
  const log = memoryLog(t);
  for (const type of ["passkey.add", "site_passkey.add", "user.add", "invite.create", "token.create", "site.login_exceptions"] as const) {
    assert.notEqual(log.record({ type, user: admin })?.alert, null, type);
  }
  for (const type of ["passkey.remove", "token.remove", "deploy", "git.push", "site.secrets", "invite.use"] as const) {
    assert.equal(log.record({ type, user: admin })?.alert, null, type);
  }
});

test("同じ IP からのログイン失敗・セットアップトークンの失敗が短時間に続くと検知する", (t) => {
  let now = 0;
  const log = memoryLog(t, { burstWindowMs: 60_000, burstThreshold: 3, now: () => now });
  const fail = (type: "admin.login.failure" | "setup_token.mismatch", ip = "203.0.113.9") => log.record({ type, ip })?.alert ?? null;

  assert.equal(fail("admin.login.failure"), null);
  assert.equal(fail("setup_token.mismatch"), null);
  assert.equal(fail("admin.login.failure", "198.51.100.1"), null, "ほかの IP の失敗は数えない");
  assert.match(String(fail("admin.login.failure")), /同じ IP からログインの失敗が続いています（1 分で 3 回）/);
  now += 61_000;
  assert.equal(fail("admin.login.failure"), null, "時間がたてば数え直す");
});

test("通知は Slack・Discord・ntfy で読める JSON で送り、同じ種類は一定時間まとめて送る", async (t) => {
  const { sent, fn } = fakeFetch();
  const notifier = new AlertNotifier("https://hooks.example/x", { fetch: fn, windowMs: 100 });
  t.after(() => notifier.close());
  const log = memoryLog(t, {}, notifier);

  log.record({ type: "token.create", user: admin, ip: "198.51.100.1", target: "token:a" });
  log.record({ type: "token.create", user: admin, ip: "198.51.100.1", target: "token:b" });
  log.record({ type: "token.create", user: admin, ip: "198.51.100.1", target: "token:c" });
  log.record({ type: "invite.create", user: admin, target: "site:blog" });
  await notifier.idle();
  assert.equal(sent.length, 2, "同じ種類の 2 件目からはすぐには送らない");
  const first = sent[0].body;
  assert.equal(sent[0].url, "https://hooks.example/x");
  assert.equal(typeof first.text, "string");
  assert.equal(first.content, first.text);
  assert.match(String(first.title), /API トークンが発行されました/);
  assert.match(String(first.text), /ユーザー: 管理者/);
  assert.match(String(first.text), /IP: 198\.51\.100\.1/);
  assert.match(String(first.text), /JST/);

  await until(() => sent.length === 3, 2000);
  await notifier.idle();
  assert.equal(sent.length, 3);
  assert.match(String(sent[2].body.title), /ほか 2 件/);
  assert.match(String(sent[2].body.text), /token:b/);
  assert.match(String(sent[2].body.text), /token:c/);
});

test("通知の本文では、名前や User-Agent に書かれたメンションやリンクの記法が効かない", async (t) => {
  const { sent, fn } = fakeFetch();
  const notifier = new AlertNotifier("https://hooks.example/x", { fetch: fn });
  t.after(() => notifier.close());
  memoryLog(t, {}, notifier).record({
    type: "token.create",
    user: { id: "u", name: "@everyone <!channel> <@123>" },
    userAgent: "[x](https://evil.example) `y`",
  });
  await notifier.idle();
  const text = String(sent[0].body.text);
  assert.doesNotMatch(text, /@everyone|<!channel>|<@123>|\]\(|`/);
  assert.deepEqual(sent[0].body.allowed_mentions, { parse: [] });
});

test("Webhook の URL が未設定なら通知しない。送信に失敗しても記録は止まらない", async (t) => {
  const unset = fakeFetch();
  const quiet = new AlertNotifier(null, { fetch: unset.fn });
  memoryLog(t, {}, quiet).record({ type: "token.create", user: admin });
  await quiet.idle();
  assert.equal(unset.sent.length, 0);

  const broken = fakeFetch(true);
  const notifier = new AlertNotifier("https://hooks.example/x", { fetch: broken.fn });
  t.after(() => notifier.close());
  const log = memoryLog(t, {}, notifier);
  assert.notEqual(log.record({ type: "token.create", user: admin }), null);
  await notifier.idle();
  assert.equal(log.list().length, 1);
});

test("KANZUME_ALERT_WEBHOOK_URL は http(s) の URL だけを受け付ける", () => {
  assert.equal(loadConfig({}).alertWebhookUrl, null);
  assert.equal(loadConfig({ KANZUME_ALERT_WEBHOOK_URL: "https://hooks.slack.com/services/x" }).alertWebhookUrl, "https://hooks.slack.com/services/x");
  assert.throws(() => loadConfig({ KANZUME_ALERT_WEBHOOK_URL: "ftp://example.com" }), EnvError);
  assert.throws(() => loadConfig({ KANZUME_ALERT_WEBHOOK_URL: "not a url" }), EnvError);
});

/** Webhook を受け取るローカルのサーバー */
async function webhookReceiver(t: TestContext) {
  const received: Record<string, unknown>[] = [];
  const server = http.createServer((req, res) => {
    let body = "";
    req.on("data", (c) => (body += c));
    req.on("end", () => {
      received.push(JSON.parse(body));
      res.end("ok");
    });
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  t.after(() => new Promise((resolve) => server.close(resolve)));
  return { url: `http://127.0.0.1:${(server.address() as AddressInfo).port}/hook`, received };
}

test("管理画面の操作・ログイン・デプロイを記録し、検知したものを Webhook に送る", async (t) => {
  const hook = await webhookReceiver(t);
  const app = await startApp(t, { KANZUME_ALERT_WEBHOOK_URL: hook.url });
  const call = (p: string, init: { method?: string; body?: unknown; cookie?: string; headers?: Record<string, string> } = {}) =>
    fetch(`${app.base}/_admin/kanzume/api${p}`, {
      method: init.method ?? "POST",
      headers: {
        origin: app.base,
        "content-type": "application/json",
        "user-agent": MAC_CHROME,
        ...(init.cookie ? { cookie: init.cookie } : {}),
        ...init.headers,
      },
      body: init.body === undefined ? undefined : JSON.stringify(init.body),
    });

  // セットアップトークンの不一致
  assert.equal((await call("/register/options", { body: { setupToken: "wrong" } })).status, 403);

  // 最初の管理者のパスキー登録（このときのログインが、以後のログインの基準になる）
  const key = new SoftAuthenticator();
  const regOptions = await (await call("/register/options", { body: { setupToken: "setup" } })).json();
  const reg = await call("/register/verify", { body: { setupToken: "setup", response: key.create(regOptions, app.base) } });
  assert.equal(reg.status, 200);

  const login = async (headers: Record<string, string> = {}) => {
    const options = await (await call("/login/options", { body: {} })).json();
    return call("/login/verify", { body: { response: key.get(options, app.base) }, headers });
  };
  assert.equal((await login()).status, 200);
  assert.equal((await login({ "x-forwarded-for": "203.0.113.9" })).status, 200);
  assert.equal((await call("/login/verify", { body: { response: { id: "unknown" } } })).status, 400);

  const cookie = cookieFor(await app.state.createSession(app.state.setupUserId));
  const created = await call("/tokens", { cookie, body: { name: "ci" } });
  assert.equal(created.status, 200);
  const { id: tokenId } = (await created.json()) as { id: string };
  assert.equal((await call(`/tokens/${tokenId}`, { method: "DELETE", cookie })).status, 200);

  await app.sites.ensure("blog");
  assert.equal((await call("/sites/blog/access/exceptions", { method: "PUT", cookie, body: { paths: ["/api/*"] } })).status, 200);
  assert.equal((await call("/sites/blog/settings", { method: "PUT", cookie, body: { secrets: { API_KEY: "s3cret", OLD: null } } })).status, 200);
  assert.equal((await call("/sites/blog/invites", { cookie, body: {} })).status, 200);

  const deployed = await app.deploy(
    tarGz(t, { "wrangler.jsonc": JSON.stringify({ name: "blog", assets: { directory: "./public" } }), "public/index.html": "hi" }),
    {
      site: "blog",
    },
  );
  assert.equal(deployed.status, 200);

  const events = app.security.list({ limit: 200 }).reverse();
  const types = events.map((e) => e.type);
  for (const type of [
    "setup_token.mismatch",
    "passkey.add",
    "admin.login.success",
    "admin.login.failure",
    "token.create",
    "token.remove",
    "site.login_exceptions",
    "site.secrets",
    "invite.create",
    "token.use",
    "deploy",
  ]) {
    assert.ok(types.includes(type as never), `${type} を記録している（記録: ${types.join(", ")}）`);
  }
  const logins = events.filter((e) => e.type === "admin.login.success");
  assert.deepEqual(
    logins.map((e) => [e.ip, e.detail.via ?? null, e.alert !== null]),
    [
      ["127.0.0.1", "register", false],
      ["127.0.0.1", null, false],
      ["203.0.113.9", null, true],
    ],
  );
  assert.equal(logins[0].userAgent, MAC_CHROME);
  const secrets = events.find((e) => e.type === "site.secrets");
  assert.deepEqual(secrets?.detail, { set: ["API_KEY"], removed: ["OLD"] });
  assert.doesNotMatch(JSON.stringify(events), /s3cret/, "シークレットの値は残さない");

  await app.security.notifier.idle();
  const titles = hook.received.map((b) => String(b.title));
  for (const pattern of [/パスキーが追加/, /未知の IP から管理画面/, /API トークンが発行/, /ログイン例外パス/, /招待が発行/]) {
    assert.ok(
      titles.some((x) => pattern.test(x)),
      `${pattern} を通知している（通知: ${titles.join(" / ")}）`,
    );
  }
  assert.ok(hook.received.every((b) => typeof b.text === "string" && b.content === b.text));
});

test("セキュリティのイベント一覧は管理者だけが見られる", async (t) => {
  const app = await startApp(t);
  app.security.record({ type: "token.create", user: { id: "x", name: "誰か" }, ip: "198.51.100.1", target: "token:a" });
  app.security.record({ type: "deploy", target: "site:blog" });

  assert.equal((await app.api(null)("/security/events")).status, 401);
  const member = await app.state.createUser("メンバー", "member", []);
  assert.equal((await app.api(cookieFor(await app.state.createSession(member.id)))("/security/events")).status, 403);

  const adminApi = app.api(await app.adminCookie());
  const all = (await (await adminApi("/security/events")).json()) as { events: { type: string; alert: string | null }[]; webhook: boolean };
  assert.deepEqual(
    all.events.map((e) => e.type),
    ["deploy", "token.create"],
  );
  assert.equal(all.webhook, false);
  const alerts = (await (await adminApi("/security/events?alerts=1")).json()) as { events: { type: string }[] };
  assert.deepEqual(
    alerts.events.map((e) => e.type),
    ["token.create"],
  );
});
