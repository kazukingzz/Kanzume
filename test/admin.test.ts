import assert from "node:assert/strict";
import type { AddressInfo } from "node:net";
import { test, type TestContext } from "node:test";
import fs from "node:fs";
import path from "node:path";
import { Challenges } from "../src/admin/session.ts";
import { AdminState } from "../src/admin/state.ts";
import { EnvError, loadConfig } from "../src/config.ts";
import { createServer } from "../src/server.ts";
import { describeDevice, providerName } from "../src/admin/passkeys.ts";
import http from "node:http";
import { withoutKanzumeCookies } from "../src/router.ts";
import { tarGz, tmpDir, toCjs } from "./helpers.ts";
import { startApp } from "./fixtures.ts";
import { SoftAuthenticator } from "./webauthn.ts";

async function start(t: TestContext, dataDir?: string) {
  const app = await startApp(t, dataDir ? { KANZUME_DATA_DIR: dataDir } : {});
  const post = (path: string, body: unknown) =>
    fetch(`${app.base}/_admin/kanzume/api${path}`, {
      method: "POST",
      headers: { origin: app.base, "content-type": "application/json" },
      body: JSON.stringify(body),
    });
  return { ...app, post };
}

const fakeCredential = { id: "cred-1", publicKey: "AAAA", counter: 0, createdAt: new Date().toISOString() };

test("最初のパスキー登録はセットアップトークンでだけ始められる", async (t) => {
  const { post } = await start(t);
  assert.equal((await post("/register/options", { setupToken: "wrong" })).status, 403);
  assert.equal((await post("/register/options", { inviteToken: "kzi_x" })).status, 403);
  assert.equal((await post("/register/options", { setupToken: "setup" })).status, 200);
});

test("パスキー登録後は、新しいパスキーの登録には招待が必要で（以前のチーム ID では登録できない）、サインインには不要", async (t) => {
  const { post, state } = await start(t);
  await state.addCredential(fakeCredential);

  assert.equal((await post("/register/options", { setupToken: "setup" })).status, 403);
  assert.equal((await post("/register/options", {})).status, 403);
  assert.equal((await post("/register/options", { teamId: "ABCDABCDABCDABCD" })).status, 403);
  const { token } = await state.createInvite("blog", state.setupUserId);
  const register = await post("/register/options", { inviteToken: token });
  assert.equal(register.status, 200);
  const options = (await register.json()) as { excludeCredentials: { id: string }[] };
  // 招待での登録は新しいユーザーになるので、既存のパスキーは除外しない
  assert.deepEqual(
    options.excludeCredentials.map((c) => c.id),
    [],
  );

  const login = await post("/login/options", {});
  assert.equal(login.status, 200);
  assert.deepEqual(
    ((await login.json()) as { allowCredentials: { id: string }[] }).allowCredentials.map((c) => c.id),
    ["cred-1"],
  );
});

test("管理 API はログインしないと見えない", async (t) => {
  const { base, post } = await start(t);
  assert.equal((await fetch(`${base}/_admin/kanzume/api/overview`)).status, 401);
  assert.equal((await fetch(`${base}/_admin/kanzume/api/sites/blog`)).status, 401);
  assert.equal((await post("/deploy-github", { url: "https://github.com/a/b" })).status, 401);
  assert.equal((await fetch(`${base}/_admin/kanzume/api/nothing`)).status, 404);
  const noOrigin = await fetch(`${base}/_admin/kanzume/api/tokens`, { method: "POST" });
  assert.equal(noOrigin.status, 403);
  assert.deepEqual(await (await fetch(`${base}/_admin/kanzume/api/state`)).json(), { registered: false, authenticated: false, domainFromEnv: false });
});

test("ログインのセッションはサーバーを再起動しても残り、ログアウトで消える", async (t) => {
  const dataDir = tmpDir(t);
  const before = new AdminState(dataDir);
  await before.init();
  const id = await before.createSession();
  const cookie = `kanzume_session=${id}`;

  const second = await start(t, dataDir);
  const state = await fetch(`${second.base}/_admin/kanzume/api/state`, { headers: { cookie } });
  assert.deepEqual(await state.json(), { registered: false, authenticated: true, domainFromEnv: false });
  assert.match(state.headers.get("set-cookie") ?? "", /Max-Age=34560000/);
  assert.equal((await fetch(`${second.base}/_admin/kanzume/api/overview`, { headers: { cookie } })).status, 200);
  const resources = await fetch(`${second.base}/_admin/kanzume/api/resources`, { headers: { cookie } });
  assert.equal(resources.status, 200);
  assert.ok(((await resources.json()) as { samples: unknown[] }).samples.length >= 1);
  assert.equal((await fetch(`${second.base}/_admin/kanzume/api/resources`)).status, 401);

  const logout = await fetch(`${second.base}/_admin/kanzume/api/logout`, { method: "POST", headers: { cookie, origin: second.base } });
  assert.equal(logout.status, 200);
  assert.equal((await fetch(`${second.base}/_admin/kanzume/api/overview`, { headers: { cookie } })).status, 401);
  const reloaded = new AdminState(dataDir);
  await reloaded.init();
  assert.equal(reloaded.hasSession(id), false, "ログアウトがディスクにも反映されている");
});

test("認証なしで出せるログイン用の challenge では、新しいパスキーを登録できない", async (t) => {
  const { post, state, base } = await start(t);
  await state.addCredential(fakeCredential);
  const fakeRegistration = (challenge: string) => ({
    id: "attacker",
    rawId: "attacker",
    type: "public-key",
    clientExtensionResults: {},
    response: {
      clientDataJSON: Buffer.from(JSON.stringify({ type: "webauthn.create", challenge, origin: base })).toString("base64url"),
      attestationObject: Buffer.from("x").toString("base64url"),
    },
  });

  const { challenge: loginChallenge } = (await (await post("/login/options", {})).json()) as { challenge: string };
  const { token } = await state.createInvite("blog", state.setupUserId);
  const attack = await post("/register/verify", { inviteToken: token, response: fakeRegistration(loginChallenge) });
  assert.equal(attack.status, 400);
  assert.match(((await attack.json()) as { error: string }).error, /challenge/i);
  assert.equal(state.credentials.length, 1);

  const { challenge: registerChallenge } = (await (await post("/register/options", { inviteToken: token })).json()) as { challenge: string };
  const legit = await post("/register/verify", { inviteToken: token, response: fakeRegistration(registerChallenge) });
  assert.equal((await post("/register/verify", { response: fakeRegistration(registerChallenge) })).status, 403, "招待なしでは登録まで進まない");
  assert.equal(legit.status, 400);
  assert.doesNotMatch(((await legit.json()) as { error: string }).error, /challenge/i);
});

test("同時にログインしても admin.json の保存が失敗しない", async (t) => {
  const dataDir = tmpDir(t);
  const state = new AdminState(dataDir);
  await state.init();
  const ids = await Promise.all(Array.from({ length: 20 }, () => state.createSession()));
  await Promise.all([state.setDomain("example.com"), state.removeSession(ids[0]), state.createSession()]);
  const reloaded = new AdminState(dataDir);
  await reloaded.init();
  assert.equal(reloaded.sessionCount, 20);
  assert.equal(reloaded.hasSession(ids[0]), false);
  assert.ok(ids.slice(1).every((id) => reloaded.hasSession(id)));
  assert.equal(reloaded.domain, "example.com");
});

test("400 日使われていないセッションは消え、使われているセッションは残る", async (t) => {
  const dataDir = tmpDir(t);
  const state = new AdminState(dataDir);
  await state.init();
  const old = await state.createSession();
  const used = await state.createSession();
  const file = path.join(dataDir, "admin.json");
  const json = JSON.parse(fs.readFileSync(file, "utf8"));
  const hashes = Object.keys(json.sessions);
  json.sessions[hashes[0]] = Date.now() - 401 * 24 * 60 * 60 * 1000;
  json.sessions[hashes[1]] = Date.now() - 399 * 24 * 60 * 60 * 1000;
  fs.writeFileSync(file, JSON.stringify(json));

  const reloaded = new AdminState(dataDir);
  await reloaded.init();
  assert.equal(reloaded.hasSession(old), false);
  assert.equal(reloaded.hasSession(used), true);
  await reloaded.flush();
  // 古い形式（数値）のセッションは、最初の管理者のセッションとして読み込まれる
  const saved = JSON.parse(fs.readFileSync(file, "utf8")).sessions as Record<string, { lastSeen: number; userId: string }>;
  assert.equal(Object.keys(saved).length, 1);
  assert.equal(Object.values(saved)[0].userId, reloaded.setupUserId);
  assert.ok(Date.now() - Object.values(saved)[0].lastSeen < 60_000, "使われたセッションの最終利用時刻が保存される");
});

test("リクエストのたびに admin.json を書き直さない", async (t) => {
  const dataDir = tmpDir(t);
  const state = new AdminState(dataDir);
  await state.init();
  const id = await state.createSession();
  const file = path.join(dataDir, "admin.json");
  const before = fs.statSync(file).mtimeMs;
  for (let i = 0; i < 50; i++) assert.equal(state.hasSession(id), true);
  await state.flush();
  assert.equal(fs.statSync(file).mtimeMs, before);
});

test("前のバージョンが残した一時ファイルは起動時に消し、読めない admin.json は初期化せずに起動を止める", async (t) => {
  const dataDir = tmpDir(t);
  const state = new AdminState(dataDir);
  await state.init();
  const leftover = path.join(dataDir, "admin.json.123.4.tmp");
  fs.writeFileSync(leftover, "secret");
  const again = new AdminState(dataDir);
  await again.init();
  assert.equal(fs.existsSync(leftover), false);

  fs.writeFileSync(path.join(dataDir, "admin.json"), "{ broken");
  await assert.rejects(new AdminState(dataDir).init());
  assert.equal(fs.readFileSync(path.join(dataDir, "admin.json"), "utf8"), "{ broken");
});

test("壊れた Cookie があっても管理 API は 500 にならない", async (t) => {
  const { base } = await start(t);
  const res = await fetch(`${base}/_admin/kanzume/api/state`, { headers: { cookie: "kanzume_session=%E0" } });
  assert.equal(res.status, 200);
  assert.deepEqual(await res.json(), { registered: false, authenticated: false, domainFromEnv: false });
});

const b64 = (bytes: Uint8Array) => Buffer.from(bytes).toString("base64url");

test("challenge はいくら発行されても溜まらず、正規ユーザーの challenge が追い出されない", () => {
  const challenges = new Challenges();
  const mine = b64(challenges.create("register"));
  for (let i = 0; i < 5000; i++) challenges.create("login");
  assert.equal(challenges.check(mine, "register"), true);
});

test("challenge は署名・用途・期限・使用済みを確かめる", () => {
  const challenges = new Challenges();
  const now = Date.now();
  const c = b64(challenges.create("login", now));
  assert.equal(challenges.check(c, "login", now), true);
  assert.equal(challenges.check(c, "register", now), false, "用途が違えば受け付けない");
  assert.equal(challenges.check(c, "login", now + 6 * 60_000), false, "5 分を過ぎたら受け付けない");
  assert.equal(new Challenges().check(c, "login", now), false, "別の鍵で署名したものは受け付けない");
  const tampered = Buffer.from(c, "base64url");
  tampered[0] ^= 1;
  assert.equal(challenges.check(tampered.toString("base64url"), "login", now), false, "書き換えたら受け付けない");
  assert.equal(challenges.check("short", "login", now), false);
  challenges.markUsed(c, now);
  assert.equal(challenges.check(c, "login", now), false, "一度使ったものは受け付けない");
});

test("同じ challenge で同時に検証しても、通るのは 1 つだけ（失敗したら押さえを外す）", () => {
  const challenges = new Challenges();
  const c = b64(challenges.create("login"));
  assert.equal(challenges.claim(c, "login"), true);
  assert.equal(challenges.claim(c, "login"), false, "検証中は 2 つ目を通さない");
  challenges.release(c);
  assert.equal(challenges.claim(c, "login"), true, "失敗したらもう一度使える");
  challenges.markUsed(c);
  assert.equal(challenges.claim(c, "login"), false);
});

test("ホスティングの URL があっても、独自ドメインから開けば Host と同じ Origin で管理画面の API を使える", async (t) => {
  const app = await createServer(
    loadConfig({ KANZUME_DATA_DIR: tmpDir(t), KANZUME_SETUP_TOKEN: "setup", RAILWAY_PUBLIC_DOMAIN: "kanzume-abcd.up.railway.app" }),
  );
  await new Promise<void>((resolve) => app.server.listen(0, "127.0.0.1", resolve));
  t.after(async () => {
    await new Promise((resolve) => app.server.close(resolve));
    await app.state.flush();
  });
  const url = `http://127.0.0.1:${(app.server.address() as AddressInfo).port}/_admin/kanzume/api/register/options`;
  const post = (origin: string) =>
    fetch(url, {
      method: "POST",
      headers: { origin, "x-forwarded-host": "tekitou.app", "x-forwarded-proto": "https", "content-type": "application/json" },
      body: JSON.stringify({ setupToken: "setup" }),
    });
  const ok = await post("https://tekitou.app");
  assert.equal(ok.status, 200);
  assert.equal(((await ok.json()) as { rp: { id: string } }).rp.id, "tekitou.app");
  assert.equal((await post("https://evil.example")).status, 403);
});

test("KANZUME_ORIGIN を設定したときはその Origin だけを受け付ける", () => {
  assert.equal(loadConfig({ KANZUME_ORIGIN: "https://tekitou.app/" }).origin, "https://tekitou.app");
  const railway = loadConfig({ RAILWAY_PUBLIC_DOMAIN: "kanzume-abcd.up.railway.app" });
  assert.equal(railway.origin, undefined);
  assert.equal(railway.publicUrl, "https://kanzume-abcd.up.railway.app", "起動ログに出すだけ");
});

test("数値の環境変数が数でない・範囲外なら、起動時に止める（上限が効かないまま動かさない）", () => {
  for (const env of [{ KANZUME_MAX_UPLOAD_MB: "50MB" }, { KANZUME_MAX_WORKERS: "0" }, { PORT: "abc" }, { KANZUME_CPU_TIMEOUT_MS: "-1" }]) {
    assert.throws(() => loadConfig(env), EnvError, JSON.stringify(env));
  }
  assert.equal(loadConfig({ KANZUME_MAX_UPLOAD_MB: "0.5" }).maxUploadBytes, 512 * 1024);
  assert.equal(loadConfig({ KANZUME_MAX_WORKERS: "" }).maxWorkers, 5);
});

test("パスキーの識別名を AAGUID と User-Agent から推測する", () => {
  assert.equal(providerName("EA9B8D66-4D01-1D21-3CE4-B6B48CB575D4"), "Google パスワード マネージャー");
  assert.equal(providerName("00000000-0000-0000-0000-000000000000"), undefined);
  const mac = "Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36";
  assert.equal(describeDevice(mac), "Mac・Chrome");
  assert.equal(describeDevice(`${mac} Edg/131.0.0.0`), "Mac・Edge");
  assert.equal(
    describeDevice("Mozilla/5.0 (iPhone; CPU iPhone OS 18_0 like Mac OS X) AppleWebKit/605.1.15 (KHTML, like Gecko) Version/18.0 Mobile/15E148 Safari/604.1"),
    "iPhone・Safari",
  );
  assert.equal(describeDevice("Mozilla/5.0 (Windows NT 10.0; Win64; x64; rv:132.0) Gecko/20100101 Firefox/132.0"), "Windows・Firefox");
  assert.equal(describeDevice(undefined), undefined);
});

test("パスキーの一覧を取得し、名前を変更できる", async (t) => {
  const { base, state } = await start(t);
  await state.addCredential({ ...fakeCredential, name: "Mac・Chrome", device: "Mac・Chrome", aaguid: "ea9b8d66-4d01-1d21-3ce4-b6b48cb575d4" });
  await state.addCredential({ ...fakeCredential, id: "cred-old" });
  const cookie = `kanzume_session=${await state.createSession()}`;
  const list = async () =>
    ((await (await fetch(`${base}/_admin/kanzume/api/passkeys`, { headers: { cookie } })).json()) as { passkeys: Record<string, unknown>[] }).passkeys;
  const rename = (body: unknown) =>
    fetch(`${base}/_admin/kanzume/api/passkeys/rename`, {
      method: "POST",
      headers: { cookie, origin: base, "content-type": "application/json" },
      body: JSON.stringify(body),
    });

  const before = await list();
  assert.equal(before.length, 2);
  assert.deepEqual(
    { name: before[0].name, provider: before[0].provider, device: before[0].device },
    { name: "Mac・Chrome", provider: "Google パスワード マネージャー", device: "Mac・Chrome" },
  );
  assert.deepEqual({ name: before[1].name, provider: before[1].provider }, { name: "", provider: null });

  assert.equal((await rename({ id: "cred-1", name: "  仕事用の MacBook\n" })).status, 200);
  assert.equal((await list())[0].name, "仕事用の MacBook");
  assert.equal((await rename({ id: "cred-1", name: "  " })).status, 400);
  assert.equal((await rename({ id: "nope", name: "x" })).status, 404);
  assert.equal((await fetch(`${base}/_admin/kanzume/api/passkeys`)).status, 401);
});

test("管理画面のファイルは web/admin の下だけを返す（モジュールのスクリプトも）", async (t) => {
  const { base } = await start(t);
  const get = (p: string) => fetch(`${base}/_admin/kanzume${p}`);
  const main = await get("/js/main.js");
  assert.equal(main.status, 200);
  assert.match(main.headers.get("content-type") ?? "", /javascript/);
  assert.match(main.headers.get("content-security-policy") ?? "", /default-src 'self'/);
  assert.equal((await get("/")).status, 200);
  for (const bad of ["/../../package.json", "/js/%2e%2e/%2e%2e/package.json", "/.gitignore", "/js/missing.js", "/index.html.bak"]) {
    assert.equal((await get(bad)).status, 404, bad);
  }
});

test("管理画面はホーム画面に追加でき、manifest のアイコンと開く場所が管理画面の中を指す", async (t) => {
  const { base } = await start(t);
  const get = (p: string) => fetch(`${base}${p}`);
  const html = await (await get("/_admin/kanzume/")).text();
  const href = /<link rel="manifest" href="([^"]+)">/.exec(html)?.[1];
  assert.ok(href, "index.html が manifest を指していない");
  const res = await get(href);
  assert.equal(res.status, 200);
  assert.equal(res.headers.get("content-type"), "application/manifest+json");
  const manifest = await res.json();
  assert.equal(manifest.display, "standalone");
  assert.equal(manifest.scope, "/_admin/kanzume/");
  assert.ok(manifest.start_url.startsWith(manifest.scope));
  const sizes = new Set<string>();
  for (const icon of manifest.icons) {
    const img = await get(icon.src);
    assert.equal(img.status, 200, icon.src);
    assert.equal(img.headers.get("content-type"), "image/png");
    sizes.add(icon.sizes);
  }
  assert.ok(sizes.has("192x192") && sizes.has("512x512"), "インストールに要る 192・512 のアイコンがない");
});

/** 管理画面の API を Cookie 付きで呼ぶ。https を付けると、TLS を終端したプロキシの後ろ（X-Forwarded-Proto: https）として呼ぶ */
function caller(base: string, cookie: string | null, { https = false } = {}) {
  const origin = https ? base.replace("http:", "https:") : base;
  return (p: string, method = "GET", body?: unknown) =>
    fetch(`${base}/_admin/kanzume/api${p}`, {
      method,
      headers: { ...(cookie ? { cookie } : {}), origin, "content-type": "application/json", ...(https ? { "x-forwarded-proto": "https" } : {}) },
      body: body === undefined ? undefined : JSON.stringify(body),
    });
}

test("登録の検証中にメンバーが削除されたら、そのパスキーは保存されず、再起動しても管理者のものにならない", async (t) => {
  const dataDir = tmpDir(t);
  const app = await start(t, dataDir);
  await app.state.addCredential(fakeCredential);
  const member = await app.state.createUser("参加者", "member", []);
  const cookie = `kanzume_session=${await app.state.createSession(member.id)}`;
  const options = await (await caller(app.base, cookie)("/register/options", "POST", {})).json();
  const body = JSON.stringify({ response: new SoftAuthenticator().create(options, app.base) });

  // 本文を送り切る前（セッションを確かめたあと）に、管理者がメンバーを削除する
  const res = await new Promise<number>((resolve, reject) => {
    const req = http.request(`${app.base}/_admin/kanzume/api/register/verify`, {
      method: "POST",
      headers: { cookie, origin: app.base, "content-type": "application/json", "content-length": Buffer.byteLength(body) },
    });
    req.on("response", (r) => {
      r.resume();
      resolve(r.statusCode ?? 0);
    });
    req.on("error", reject);
    req.write(body.slice(0, 10));
    setTimeout(async () => {
      await app.state.removeUser(member.id);
      req.end(body.slice(10));
    }, 200);
  });
  assert.equal(res, 401);
  assert.deepEqual(
    app.state.credentials.map((c) => c.id),
    ["cred-1"],
  );
  await assert.rejects(app.state.addCredential({ ...fakeCredential, id: "late", userId: member.id }), /ユーザーが見つかりません/);
});

test("持ち主のいないパスキーは起動時に捨て、最初の管理者のものにはしない（持ち主が未設定のパスキーを付け替えるのは、ユーザーのない admin.json だけ）", async (t) => {
  const dir = tmpDir(t);
  const admin = { id: "admin", name: "管理者", role: "admin", sites: [], createdAt: new Date().toISOString() };
  fs.writeFileSync(
    path.join(dir, "admin.json"),
    JSON.stringify({
      userId: "admin",
      users: [admin],
      credentials: [
        { ...fakeCredential, id: "mine", userId: "admin" },
        { ...fakeCredential, id: "deleted-member", userId: "gone" },
        { ...fakeCredential, id: "no-owner" },
      ],
    }),
  );
  const state = new AdminState(dir);
  await state.init();
  assert.deepEqual(
    state.credentials.map((c) => c.id),
    ["mine"],
  );
  await state.flush();
  const saved = JSON.parse(fs.readFileSync(path.join(dir, "admin.json"), "utf8"));
  assert.deepEqual(
    saved.credentials.map((c: { id: string }) => c.id),
    ["mine"],
  );
});

test("ほかの人のパスキーと同じ ID は登録できず、ほかの人のパスキーを削除・名前の変更できない", async (t) => {
  const app = await start(t);
  const victim = new SoftAuthenticator();
  await app.state.addCredential({ ...fakeCredential, id: victim.credentialId, transports: ["internal"] });
  const adminId = app.state.setupUserId;
  const member = await app.state.createUser("参加者", "member", []);
  await app.state.addCredential({ ...fakeCredential, id: "member-own", userId: member.id });
  const api = caller(app.base, `kanzume_session=${await app.state.createSession(member.id)}`);

  // 管理者のパスキーの ID を名乗る（attestation は none なので、ID は認証器が自由に決められる）
  const forged = new SoftAuthenticator(victim.id);
  const options = await (await api("/register/options", "POST", {})).json();
  const res = await api("/register/verify", "POST", { response: forged.create(options, app.base) });
  assert.equal(res.status, 400);
  assert.match(((await res.json()) as { error: string }).error, /すでに登録/);
  assert.deepEqual(
    app.state.credentials.map((c) => [c.id, c.userId]),
    [
      [victim.credentialId, adminId],
      ["member-own", member.id],
    ],
  );

  // 招待からの登録でも断り、使えないメンバーを作らない
  const { token } = await app.state.createInvite("blog", adminId);
  const inviteOptions = await (await caller(app.base, null)("/register/options", "POST", { inviteToken: token })).json();
  const invited = await caller(app.base, null)("/register/verify", "POST", { inviteToken: token, response: forged.create(inviteOptions, app.base) });
  assert.equal(invited.status, 400);
  assert.equal(app.state.users.length, 2);
  assert.notEqual(app.state.checkInvite(token), null, "招待は使われていない");

  assert.equal((await api(`/passkeys/${victim.credentialId}`, "DELETE")).status, 400);
  assert.equal((await api("/passkeys/rename", "POST", { id: victim.credentialId, name: "x" })).status, 404);
  assert.equal(await app.state.renameCredential(victim.credentialId, member.id, "x"), false);
  await assert.rejects(app.state.removeCredential(victim.credentialId, member.id), /見つかりません/);
  assert.deepEqual(
    app.state.credentialsOf(adminId).map((c) => [c.id, c.name]),
    [[victim.credentialId, undefined]],
  );
  await assert.rejects(app.state.addCredential({ ...fakeCredential, id: victim.credentialId, userId: member.id }), /すでに登録/);
});

test("ログインの選択肢にはパスキーの ID を出さず、ID を渡さないと使えないパスキーがありそうなときだけすべて出す", async (t) => {
  const { post, state } = await start(t);
  await state.addCredential({ ...fakeCredential, id: "phone", transports: ["hybrid", "internal"] });
  await state.addCredential({ ...fakeCredential, id: "synced", transports: ["usb"], discoverable: true });
  const allowed = async () => ((await (await post("/login/options", {})).json()) as { allowCredentials: { id: string }[] }).allowCredentials.map((c) => c.id);
  assert.deepEqual(await allowed(), []);
  await state.addCredential({ ...fakeCredential, id: "old-key", transports: ["usb"] });
  assert.deepEqual(await allowed(), ["phone", "synced", "old-key"], "一部だけ渡すと、渡していないパスキーが使えなくなる");
});

test("同時に来た同じ challenge の検証で、負けた方は勝った方の押さえを外さない", () => {
  const challenges = new Challenges();
  const c = Buffer.from(challenges.create("login")).toString("base64url");
  const winner = challenges.attempt("login");
  const loser = challenges.attempt("login");
  assert.equal(winner.expected(c), true);
  assert.equal(loser.expected(c), false);
  loser.release();
  assert.equal(challenges.attempt("login").expected(c), false, "勝った方の検証が終わるまで、ほかには通さない");
  winner.release();
  assert.equal(challenges.attempt("login").expected(c), true);
});

test("https では __Host- の Cookie でセッションを持ち、ほかのサブドメインから置ける同名の Cookie ではログインさせられない", async (t) => {
  const dataDir = tmpDir(t);
  // __Host- を入れる前からあるセッション（前の名前の Cookie で持っている）
  const before = new AdminState(dataDir);
  await before.init();
  const old = await before.createSession();
  await before.flush();
  const file = path.join(dataDir, "admin.json");
  const stored = JSON.parse(fs.readFileSync(file, "utf8"));
  for (const s of Object.values(stored.sessions) as { hostCookie?: true }[]) delete s.hostCookie;
  fs.writeFileSync(file, JSON.stringify(stored));

  const app = await start(t, dataDir);
  const https = (cookie: string | null) => caller(app.base, cookie, { https: true });
  const key = new SoftAuthenticator();
  const options = await (await https(null)("/register/options", "POST", { setupToken: "setup" })).json();
  const registered = await https(null)("/register/verify", "POST", {
    setupToken: "setup",
    response: key.create(options, app.base.replace("http:", "https:")),
  });
  assert.equal(registered.status, 200);
  const setCookie = registered.headers.get("set-cookie") ?? "";
  assert.match(setCookie, /^__Host-kanzume_session=[^;]+; Path=\/; HttpOnly; SameSite=Strict; Secure; Max-Age=34560000$/);
  const mine = setCookie.split(";")[0];
  const mineId = mine.slice(mine.indexOf("=") + 1);

  const state = async (cookie: string) => {
    const res = await https(cookie)("/state");
    return { authenticated: ((await res.json()) as { authenticated: boolean }).authenticated, setCookie: res.headers.get("set-cookie") };
  };
  // 攻撃者のセッションを前の名前で置かれても、__Host- のセッションを使い、それを書き直す
  const attacker = await app.state.createSession(app.state.setupUserId);
  const withAttacker = await state(`kanzume_session=${attacker}; ${mine}`);
  assert.equal(withAttacker.authenticated, true);
  assert.ok(withAttacker.setCookie?.startsWith(`__Host-kanzume_session=${mineId};`));
  assert.equal((await state(`kanzume_session=${attacker}`)).authenticated, false, "新しいセッションは前の名前では使えない");

  // 前からあるセッションは前の名前でも使え、__Host- の Cookie に移す
  const migrated = await state(`kanzume_session=${old}`);
  assert.equal(migrated.authenticated, true);
  assert.ok(migrated.setCookie?.startsWith(`__Host-kanzume_session=${old}; Path=/;`));
  assert.equal((await state(`kanzume_session=${old}; kanzume_session=${old}`)).authenticated, true, "同じ値が重なっているだけなら使う");
  // 有効なセッションが同じ名前に 2 つあれば、どちらも使わない（どちらが本物か分からない）
  const ambiguous = await state(`__Host-kanzume_session=${attacker}; ${mine}`);
  assert.equal(ambiguous.authenticated, false);
  assert.equal(ambiguous.setCookie, null, "どちらかの値で Cookie を書き直さない");
});

test("サイトの Worker には、管理画面のセッションとサイトのログインの Cookie を渡さない", async (t) => {
  assert.equal(withoutKanzumeCookies("a=1; kanzume_session=x; __Host-kanzume_session=y; kanzume_site_session=z; b=2"), "a=1; b=2");
  assert.equal(withoutKanzumeCookies("kanzume_session=x"), undefined);
  const app = await start(t);
  const worker = tarGz(t, {
    "wrangler.jsonc": JSON.stringify({ name: "home", main: "src/index.ts" }),
    ...toCjs(t, { "worker/index.js": `export default { fetch(request) { return new Response(request.headers.get("cookie") ?? "none"); } };` }),
  });
  assert.equal((await app.deploy(worker, { site: "home" })).status, 200);
  await app.sites.setRoot("home");
  const page = async (cookie: string) => (await fetch(`${app.base}/`, { headers: { cookie } })).text();
  assert.equal(await page("theme=dark; __Host-kanzume_session=secret; kanzume_session=old"), "theme=dark");
  assert.equal(await page("__Host-kanzume_session=secret"), "none");
});
