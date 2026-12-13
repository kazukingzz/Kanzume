import assert from "node:assert/strict";
import { test, type TestContext } from "node:test";
import {
  checkSiteSession,
  createSiteSession,
  isLoginException,
  loginExceptionError,
  parseSiteAccess,
  safeNext,
  SITE_SESSION_MAX_AGE,
} from "../src/site-auth.ts";
import http from "node:http";
import fs from "node:fs";
import path from "node:path";
import { readSiteSettings } from "../src/sites.ts";
import { type App, startApp } from "./fixtures.ts";
import { tarGz, tmpDir, toCjs } from "./helpers.ts";
import { SoftAuthenticator } from "./webauthn.ts";

const access = { secret: "s", passkeys: [{ id: "cred", publicKey: "AAAA", counter: 0, createdAt: "", name: "" }] };

test("ログインの Cookie は、署名・サイト・期限・登録済みのパスキーがすべて合うときだけ通る", () => {
  const now = Date.now();
  const token = createSiteSession(access, "blog", "cred", now);
  assert.equal(checkSiteSession(access, "blog", token, now + 1000), true);
  assert.equal(checkSiteSession(access, "shop", token, now), false, "別のサイトの Cookie は使えない");
  assert.equal(checkSiteSession({ ...access, secret: "other" }, "blog", token, now), false, "ログインをやめて鍵が変わったら使えない");
  assert.equal(checkSiteSession({ ...access, passkeys: [] }, "blog", token, now), false, "パスキーを消したら使えない");
  assert.equal(checkSiteSession(access, "blog", token, now + SITE_SESSION_MAX_AGE * 1000 + 1), false, "30 日を過ぎたら使えない");
  assert.equal(checkSiteSession(access, "blog", `${token.slice(0, -1)}${token.endsWith("A") ? "B" : "A"}`, now), false);
  assert.equal(checkSiteSession(access, "blog", token.replace(String(now), String(now + 1)), now + 1), false, "発行時刻を書き換えられない");
});

test("settings.json のログインの設定が壊れていても、誰でも開ける状態にはしない", () => {
  assert.equal(parseSiteAccess(undefined), undefined);
  const broken = parseSiteAccess({ passkeys: [{ id: 1 }] });
  assert.deepEqual(broken?.passkeys, [], "読めないパスキーは使わず、誰もログインできない状態にする");
  assert.ok(broken?.secret);
});

test("ログインのあとに戻る先は、同じサイトのパスだけ", () => {
  assert.equal(safeNext("/a?b=c"), "/a?b=c");
  for (const bad of ["//evil.example", "/\\evil.example", "/\t/evil.example", "/\n/evil.example", "/ /evil.example", "https://evil.example", "", null])
    assert.equal(safeNext(bad), "/", String(bad));
});

const ROOT = "example.test";

async function setup(t: TestContext) {
  const app = await startApp(t);
  await app.state.setDomain(ROOT);
  const cookie = await app.adminCookie();
  // 管理画面は host（既定はルートドメイン）で開いている
  const admin = (p: string, method = "GET", body?: unknown, host = ROOT) =>
    fetch(`${app.base}/_admin/kanzume/api${p}`, {
      method,
      headers: { cookie, origin: `http://${host}`, "x-forwarded-host": host, "content-type": "application/json" },
      body: body === undefined ? undefined : JSON.stringify(body),
    });
  const site = (host: string, p = "/", init: RequestInit = {}) => app.site(host, p, init);
  for (const name of ["home", "blog"]) {
    const res = await app.deploy(tarGz(t, { "wrangler.json": JSON.stringify({ name, assets: {} }), "assets/index.html": `<p>${name}</p>` }), {
      site: name,
    });
    assert.equal(res.status, 200);
  }
  await app.sites.setRoot("home");
  return { app, admin, site };
}

/** 管理画面でサイトのパスキーを登録する */
async function register(admin: Awaited<ReturnType<typeof setup>>["admin"], key: SoftAuthenticator, host = ROOT, name = "blog") {
  const options = await admin(`/sites/${name}/access/register/options`, "POST", {}, host);
  if (options.status !== 200) return options;
  return admin(`/sites/${name}/access/register/verify`, "POST", { response: key.create(await options.json(), `http://${host}`) }, host);
}

/** サイトでパスキーでログインする */
async function login(app: App, key: SoftAuthenticator, host = `blog.${ROOT}`) {
  const post = (p: string, body: unknown) =>
    app.site(host, `/_kanzume/login${p}`, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify(body) });
  const options = await (await post("/options", {})).json();
  return post("/verify", { response: key.get(options, `http://${host}`), next: "/docs?x=1" });
}

const accessOf = async (admin: Awaited<ReturnType<typeof setup>>["admin"]) =>
  (await (await admin("/sites/blog/access")).json()) as { enabled: boolean; passkeys: { id: string }[] };

test("パスキーを登録するとログインが必須になり、そのパスキーでログインした人だけがサイトを開ける", async (t) => {
  const { app, admin, site } = await setup(t);
  assert.deepEqual(await accessOf(admin), { enabled: false, passkeys: [] });

  const key = new SoftAuthenticator();
  assert.equal((await register(admin, key)).status, 200);
  assert.deepEqual(
    (await accessOf(admin)).passkeys.map((p) => p.id),
    [key.credentialId],
  );

  const page = await site(`blog.${ROOT}`, "/docs?q=1", { headers: { accept: "text/html" } });
  assert.equal(page.status, 302, "ページを開くとログイン画面へ");
  assert.equal(page.headers.get("location"), "/_kanzume/login?next=%2Fdocs%3Fq%3D1");
  assert.equal((await site(`blog.${ROOT}`, "/api")).status, 401, "ページ以外（fetch など）は 401");
  const loginPage = await site(`blog.${ROOT}`, "/_kanzume/login");
  assert.equal(loginPage.status, 200);
  assert.match(await loginPage.text(), /パスキーでログイン/);
  assert.equal(await (await site(ROOT, "/")).text(), "<p>home</p>", "ほかのサイトはそのまま開ける");

  const res = await login(app, key);
  assert.equal(res.status, 200);
  assert.deepEqual(await res.json(), { ok: true, next: "/docs?x=1" });
  const cookie = res.headers.get("set-cookie")!;
  assert.match(cookie, /^kanzume_site_session=[^;]+; Path=\/; HttpOnly; SameSite=Lax; Max-Age=2592000$/);
  const session = cookie.split(";")[0];
  assert.equal(await (await site(`blog.${ROOT}`, "/", { headers: { cookie: session } })).text(), "<p>blog</p>");
  assert.equal(
    await (await site(`blog.${ROOT}`, "/", { headers: { cookie: `kanzume_site_session=forged; ${session}` } })).text(),
    "<p>blog</p>",
    "親ドメインに付けられた同名の Cookie があっても通る",
  );

  const other = new SoftAuthenticator();
  const options = await (await site(`blog.${ROOT}`, "/_kanzume/login/options", { method: "POST" })).json();
  const rejected = await site(`blog.${ROOT}`, "/_kanzume/login/verify", {
    method: "POST",
    body: JSON.stringify({ response: other.get(options, `http://blog.${ROOT}`) }),
  });
  assert.equal(rejected.status, 400, "登録していないパスキーではログインできない");
  assert.equal(rejected.headers.get("set-cookie"), null);
});

test("パスキーを登録できなければ、ログインは必須にならない", async (t) => {
  const { admin, site } = await setup(t);
  const options = await (await admin("/sites/blog/access/register/options", "POST", {})).json();
  const broken = new SoftAuthenticator().create(options, "http://evil.example");
  assert.equal((await admin("/sites/blog/access/register/verify", "POST", { response: broken })).status, 400);
  assert.deepEqual(await accessOf(admin), { enabled: false, passkeys: [] });

  // ルートドメインの外のホストで開いた管理画面では、ルートドメインのパスキーを作れない
  const outside = await register(admin, new SoftAuthenticator(), "kanzume.up.railway.app");
  assert.equal(outside.status, 400);
  assert.match(((await outside.json()) as { error: string }).error, /example\.test/);
  assert.equal((await accessOf(admin)).enabled, false);
  assert.equal((await site(`blog.${ROOT}`, "/")).status, 200);
});

test("パスキーを追加・削除でき、すべて削除すると誰でも開けるようになり、登録し直すと前のログインは使えない", async (t) => {
  const { app, admin, site } = await setup(t);
  const first = new SoftAuthenticator();
  const second = new SoftAuthenticator();
  assert.equal((await register(admin, first)).status, 200);
  assert.equal((await register(admin, second)).status, 200);
  assert.equal((await accessOf(admin)).passkeys.length, 2);

  const session = (await login(app, first)).headers.get("set-cookie")!.split(";")[0];
  assert.equal((await admin(`/sites/blog/access/passkeys/${first.credentialId}`, "DELETE")).status, 200);
  assert.equal((await site(`blog.${ROOT}`, "/", { headers: { cookie: session } })).status, 401, "消したパスキーでのログインは使えない");
  assert.equal((await login(app, first)).status, 400);
  assert.equal((await login(app, second)).status, 200);

  const kept = (await login(app, second)).headers.get("set-cookie")!.split(";")[0];
  assert.equal((await admin(`/sites/blog/access/passkeys/${second.credentialId}`, "DELETE")).status, 200);
  assert.deepEqual(await accessOf(admin), { enabled: false, passkeys: [] });
  assert.equal(await (await site(`blog.${ROOT}`, "/")).text(), "<p>blog</p>", "最後の 1 つを消すと誰でも開ける");
  assert.equal((await admin(`/sites/blog/access/passkeys/${second.credentialId}`, "DELETE")).status, 404);

  assert.equal((await register(admin, second)).status, 200);
  assert.equal((await site(`blog.${ROOT}`, "/", { headers: { cookie: kept } })).status, 401, "登録し直すと、前のログインは使えない");
});

test("ルートドメインのサイトもログインを必須にでき、管理画面はそのまま開ける", async (t) => {
  const { app, admin, site } = await setup(t);
  const key = new SoftAuthenticator();
  assert.equal((await register(admin, key, ROOT, "home")).status, 200);
  assert.equal((await site(ROOT, "/")).status, 401);
  assert.equal((await site(ROOT, "/_admin/kanzume/")).status, 200, "管理画面はログインの対象外");
  assert.equal((await admin("/overview")).status, 200);
  const session = (await login(app, key, ROOT)).headers.get("set-cookie")!.split(";")[0];
  assert.equal(await (await site(ROOT, "/", { headers: { cookie: session } })).text(), "<p>home</p>");
  assert.equal((await site(`blog.${ROOT}`, "/", { headers: { cookie: session } })).status, 200, "ほかのサイトには影響しない");
});

test("サイトのパスキーは、そのサイトを扱えるユーザーだけが変えられる", async (t) => {
  const { app } = await setup(t);
  const member = await app.state.createUser("参加者", "member", ["home"]);
  const api = app.api(`kanzume_session=${await app.state.createSession(member.id)}`);
  assert.equal((await api("/sites/blog/access")).status, 403);
  assert.equal((await api("/sites/blog/access/register/options", "POST", {})).status, 403);
  assert.equal((await api("/sites/blog/access/passkeys/x", "DELETE")).status, 403);
});

test("同じサイトに同じ ID のパスキーは登録できず、登録済みのパスキーの公開鍵を差し替えられない", async (t) => {
  const { app, admin } = await setup(t);
  const key = new SoftAuthenticator();
  assert.equal((await register(admin, key)).status, 200);
  const forged = await register(admin, new SoftAuthenticator(key.id));
  assert.equal(forged.status, 400);
  assert.match(((await forged.json()) as { error: string }).error, /すでに登録/);
  assert.equal((await accessOf(admin)).passkeys.length, 1);
  assert.equal((await login(app, key)).status, 200, "元のパスキーでそのままログインできる");
  // ほかのサイトには同じパスキーを登録できる
  assert.equal((await register(admin, key, ROOT, "home")).status, 200);
});

test("メンバーをサイトから外す・削除すると、そのメンバーが登録したサイトのパスキーは消え、最後の 1 つが消えてもサイトは誰でも見られるようにならない", async (t) => {
  const { app, admin, site } = await setup(t);
  const member = await app.state.createUser("参加者", "member", ["blog"]);
  const memberCookie = `kanzume_session=${await app.state.createSession(member.id)}`;
  const memberAdmin = (p: string, method = "GET", body?: unknown) =>
    fetch(`${app.base}/_admin/kanzume/api${p}`, {
      method,
      headers: { cookie: memberCookie, origin: `http://${ROOT}`, "x-forwarded-host": ROOT, "content-type": "application/json" },
      body: body === undefined ? undefined : JSON.stringify(body),
    });
  const mine = new SoftAuthenticator();
  const kept = new SoftAuthenticator();
  assert.equal((await register(memberAdmin, mine)).status, 200);
  assert.equal((await register(admin, kept)).status, 200);
  const session = (await login(app, mine)).headers.get("set-cookie")!.split(";")[0];

  assert.equal((await admin(`/sites/blog/members/${member.id}`, "DELETE")).status, 200);
  assert.deepEqual(
    (await accessOf(admin)).passkeys.map((p) => p.id),
    [kept.credentialId],
    "管理者が登録したパスキーは残る",
  );
  assert.equal((await site(`blog.${ROOT}`, "/", { headers: { cookie: session } })).status, 401, "外したメンバーのパスキーでのログインは使えない");

  // ユーザーを削除したときも。最後の 1 つが消えたら、誰も入れない状態にする
  assert.equal((await admin(`/sites/blog/access/passkeys/${kept.credentialId}`, "DELETE")).status, 200);
  await app.state.updateUser(member.id, { addSite: "blog" });
  assert.equal((await register(memberAdmin, mine)).status, 200);
  assert.equal((await admin(`/users/${member.id}`, "DELETE")).status, 200);
  assert.deepEqual(await accessOf(admin), { enabled: true, passkeys: [] });
  assert.equal((await site(`blog.${ROOT}`, "/")).status, 401);
  assert.equal((await login(app, mine)).status, 400);
});

test("settings.json が壊れていたら、ログインを必須にしたまま誰も入れない状態にする（ファイルがなければ設定なし）", (t) => {
  const dir = tmpDir(t);
  assert.equal(readSiteSettings(dir).access, undefined);
  for (const broken of ["{", "null", "[]"]) {
    fs.writeFileSync(path.join(dir, "settings.json"), broken);
    assert.deepEqual(readSiteSettings(dir).access?.passkeys, [], broken);
  }
});

test("デプロイに失敗して戻すのは環境変数とシークレットだけで、その間に変えたサブドメインは戻さない", async (t) => {
  const { app } = await setup(t);
  await app.sites.updateSettings("blog", { vars: { A: "1" } });
  const before = app.sites.settings("blog");
  await app.sites.updateSettings("blog", { vars: { A: "2" }, secrets: { S: "x" } });
  await app.sites.updateSettings("blog", { subdomain: "news" });
  await app.sites.ensure("other");
  await app.sites.restoreSettings("blog", before);
  const after = app.sites.settings("blog");
  assert.deepEqual({ vars: after.vars, secrets: after.secrets, subdomain: after.subdomain }, { vars: { A: "1" }, secrets: {}, subdomain: "news" });
});

test("ログインなしで通すパスは、完全一致か末尾 /* の前方一致で、Worker が受け取るのと同じ形のパスで照らし合わせる", () => {
  const patterns = ["/mcp", "/oauth/*"];
  // ..%2f は URL では 1 つの区間のままなので、Worker にも /oauth/ の下として届く
  for (const ok of ["/mcp", "/oauth/token", "/oauth/a/b", "/x/../mcp", "/oauth/%2e/token", "/oauth/..%2fsecret"])
    assert.equal(isLoginException(patterns, ok), true, ok);
  for (const ng of ["/mcp/", "/mcpx", "/oauth", "/oauthx/token", "/mcp/../secret", "/oauth/../secret", "/oauth/%2e%2e/secret", "/oauth\\..\\secret", "//mcp"])
    assert.equal(isLoginException(patterns, ng), false, ng);
  assert.equal(isLoginException([], "/mcp"), false);

  for (const ok of ["/mcp", "/oauth/*", "/", "/.well-known/oauth-protected-resource/*"]) assert.equal(loginExceptionError(ok), null, ok);
  for (const bad of ["mcp", "/*", "/a*", "/a/*/b", "/a?x", "/a b", "/a/../b", "/a/%2e/b", "/a\\b", "/x".repeat(101), 1, null])
    assert.notEqual(loginExceptionError(bad), null, String(bad));
});

/** fetch はパスを正規化して送るので、. や .. を含むパスはそのまま送る */
function rawGet(app: App, host: string, rawPath: string): Promise<{ status: number; body: string }> {
  const { port } = new URL(app.base);
  return new Promise((resolve, reject) => {
    const req = http.request({ host: "127.0.0.1", port, path: rawPath, headers: { "x-forwarded-host": host } }, (res) => {
      let body = "";
      res.setEncoding("utf8");
      res.on("data", (c) => (body += c));
      res.on("end", () => resolve({ status: res.statusCode ?? 0, body }));
    });
    req.on("error", reject);
    req.end();
  });
}

test("ログインを必須にしたサイトでも、ログインなしで通すパスだけは Worker に届き、ほかのパスにはすり抜けられない", async (t) => {
  const { app, admin, site } = await setup(t);
  const worker = `export default { fetch(request) { return new Response("worker:" + new URL(request.url).pathname); } };`;
  const config = JSON.stringify({ name: "blog", main: "src/index.ts", compatibility_date: "2026-10-01" });
  const res = await app.deploy(tarGz(t, { "wrangler.json": config, ...toCjs(t, { "worker/index.js": worker }) }), { site: "blog" });
  assert.equal(res.status, 200);
  assert.equal((await register(admin, new SoftAuthenticator())).status, 200);
  const host = `blog.${ROOT}`;
  assert.equal((await site(host, "/mcp")).status, 401, "設定するまではログインが要る");

  const saved = await admin("/sites/blog/access/exceptions", "PUT", { paths: ["/mcp", "/oauth/*"] });
  assert.equal(saved.status, 200);
  assert.deepEqual(await saved.json(), { paths: ["/mcp", "/oauth/*"] });

  assert.equal(await (await site(host, "/mcp", { method: "POST", body: "{}" })).text(), "worker:/mcp");
  assert.equal(await (await site(host, "/oauth/token?x=1")).text(), "worker:/oauth/token");
  assert.equal((await site(host, "/notes")).status, 401, "ほかのパスはログインが要る");
  assert.equal((await site(host, "/oauth")).status, 401, "前方一致は /oauth/ の下だけ");
  for (const raw of ["/mcp/../notes", "/oauth/../notes", "/oauth/%2e%2e/notes", "/oauth/%2E%2E/notes", "/oauth\\..\\notes"]) {
    const r = await rawGet(app, host, raw);
    assert.equal(r.status, 401, raw);
    assert.doesNotMatch(r.body, /worker:/, raw);
  }
  assert.equal((await rawGet(app, host, "/x/../mcp")).body, "worker:/mcp", "Worker に /mcp として届くものは通す");

  assert.equal((await admin("/sites/blog/access/exceptions", "PUT", { paths: ["/*"] })).status, 400);
  assert.equal((await admin("/sites/blog/access/exceptions", "PUT", { paths: ["/a/../b"] })).status, 400);
  assert.equal((await admin("/sites/blog/access/exceptions", "PUT", { paths: Array.from({ length: 21 }, (_, i) => `/p${i}`) })).status, 400);
  assert.equal((await admin("/sites/blog/access/exceptions", "PUT", { paths: "/mcp" })).status, 400);
  assert.deepEqual(app.sites.settings("blog").loginExceptions, ["/mcp", "/oauth/*"], "不正な値では変わらない");

  assert.deepEqual(await (await admin("/sites/blog/access/exceptions", "PUT", { paths: [] })).json(), { paths: [] });
  assert.equal((await site(host, "/mcp")).status, 401, "空にすると、またログインが要る");
});

test("ログインなしで通すパスは管理者だけが変えられ、settings.json の壊れた値は使わない", async (t) => {
  const { app } = await setup(t);
  const user = await app.state.createUser("参加者", "member", ["blog"]);
  const cookie = `kanzume_session=${await app.state.createSession(user.id)}`;
  const member = (method = "GET", body?: unknown) =>
    fetch(`${app.base}/_admin/kanzume/api/sites/blog/access/exceptions`, {
      method,
      headers: { cookie, origin: `http://${ROOT}`, "x-forwarded-host": ROOT, "content-type": "application/json" },
      body: body === undefined ? undefined : JSON.stringify(body),
    });
  assert.equal((await member()).status, 403);
  assert.equal((await member("PUT", { paths: ["/mcp"] })).status, 403);
  assert.equal(app.sites.settings("blog").loginExceptions, undefined);

  const dir = tmpDir(t);
  fs.writeFileSync(path.join(dir, "settings.json"), JSON.stringify({ vars: {}, secrets: {}, loginExceptions: ["/ok", "/*", "/a/../b", 3, "/ok/*"] }));
  assert.deepEqual(readSiteSettings(dir).loginExceptions, ["/ok", "/ok/*"]);
});
