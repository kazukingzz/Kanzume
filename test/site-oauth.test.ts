import assert from "node:assert/strict";
import { createHash, randomBytes } from "node:crypto";
import { test, type TestContext } from "node:test";
import { isAllowedRedirect } from "../src/site-oauth.ts";
import { type App, startApp } from "./fixtures.ts";
import { tarGz, toCjs } from "./helpers.ts";
import { SoftAuthenticator } from "./webauthn.ts";

const ROOT = "example.test";
const HOST = `blog.${ROOT}`;
const ORIGIN = `http://${HOST}`;
const REDIRECT = "http://127.0.0.1:33418/callback";

async function setup(t: TestContext) {
  const app = await startApp(t);
  await app.state.setDomain(ROOT);
  const cookie = await app.adminCookie();
  const admin = (p: string, method = "GET", body?: unknown) =>
    fetch(`${app.base}/_admin/kanzume/api${p}`, {
      method,
      headers: { cookie, origin: `http://${ROOT}`, "x-forwarded-host": ROOT, "content-type": "application/json" },
      body: body === undefined ? undefined : JSON.stringify(body),
    });
  // Worker は受け取った Authorization とパスを返す（Kanzume のトークンが Worker に渡らないことを確かめる）
  for (const name of ["blog", "home"]) {
    const worker = tarGz(t, {
      "wrangler.jsonc": JSON.stringify({ name, main: "src/index.ts" }),
      ...toCjs(t, {
        "worker/index.js": `export default { fetch(request) { return new Response((request.headers.get("authorization") ?? "none") + " " + new URL(request.url).pathname); } };`,
      }),
    });
    assert.equal((await app.deploy(worker, { site: name })).status, 200);
  }
  const site = (p: string, init: RequestInit = {}) => app.site(HOST, p, init);
  return { app, admin, site };
}

async function registerPasskey(admin: Awaited<ReturnType<typeof setup>>["admin"], key: SoftAuthenticator, name = "blog") {
  const options = await admin(`/sites/${name}/access/register/options`, "POST", {});
  const res = await admin(`/sites/${name}/access/register/verify`, "POST", { response: key.create(await options.json(), `http://${ROOT}`) });
  assert.equal(res.status, 200);
}

/** サイトにパスキーでログインした Cookie */
async function loginCookie(app: App, key: SoftAuthenticator) {
  const post = (p: string, body: unknown) =>
    app.site(HOST, `/_kanzume/login${p}`, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify(body) });
  const options = await (await post("/options", {})).json();
  const res = await post("/verify", { response: key.get(options, ORIGIN) });
  return res.headers.get("set-cookie")!.split(";")[0];
}

async function registerClient(site: Awaited<ReturnType<typeof setup>>["site"], redirect = REDIRECT) {
  return site("/_kanzume/oauth/register", {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ client_name: "Claude Code", redirect_uris: [redirect] }),
  });
}

const pkce = () => {
  const verifier = randomBytes(32).toString("base64url");
  return { verifier, challenge: createHash("sha256").update(verifier).digest("base64url") };
};

const authorizeQuery = (clientId: string, challenge: string, state = "st-1") =>
  `?${new URLSearchParams({
    response_type: "code",
    client_id: clientId,
    redirect_uri: REDIRECT,
    code_challenge: challenge,
    code_challenge_method: "S256",
    state,
    resource: `${ORIGIN}/mcp`,
  })}`;

/** 認可画面の hidden の値（許可のボタンで送るもの） */
function hiddenFields(html: string): URLSearchParams {
  const decode = (s: string) => s.replace(/&#(\d+);/g, (_, n) => String.fromCharCode(Number(n)));
  return new URLSearchParams([...html.matchAll(/<input type="hidden" name="([^"]*)" value="([^"]*)">/g)].map((m) => [decode(m[1]), decode(m[2])]));
}

/** 認可画面を開いて決定し、戻り先の URL を返す */
async function decide(site: Awaited<ReturnType<typeof setup>>["site"], cookie: string, query: string, decision: "allow" | "deny") {
  const page = await site(`/_kanzume/oauth/authorize${query}`, { headers: { cookie } });
  assert.equal(page.status, 200);
  const form = hiddenFields(await page.text());
  form.set("decision", decision);
  const res = await site("/_kanzume/oauth/authorize", {
    method: "POST",
    headers: { cookie, origin: ORIGIN, "content-type": "application/x-www-form-urlencoded" },
    body: form.toString(),
  });
  assert.equal(res.status, 302);
  return new URL(res.headers.get("location")!);
}

const tokenRequest = (site: Awaited<ReturnType<typeof setup>>["site"], params: Record<string, string>) =>
  site("/_kanzume/oauth/token", {
    method: "POST",
    headers: { "content-type": "application/x-www-form-urlencoded" },
    body: new URLSearchParams(params).toString(),
  });

test("戻り先にできるのは https とループバックの http だけ", () => {
  for (const ok of ["https://app.example/cb", "http://127.0.0.1:33418/callback", "http://localhost:8080/cb", "http://[::1]:9/cb"])
    assert.equal(isAllowedRedirect(ok), true, ok);
  for (const bad of ["http://evil.example/cb", "javascript:alert(1)", "https://user:pw@app.example/cb", "https://app.example/cb#x", "", 1])
    assert.equal(isAllowedRedirect(bad), false, String(bad));
});

test("ログインを必須にしていないサイトでは、OAuth の URL もサイトの Worker が受ける", async (t) => {
  const { site } = await setup(t);
  assert.equal(await (await site("/.well-known/oauth-protected-resource")).text(), "none /.well-known/oauth-protected-resource");
});

test("MCP クライアントは 401 から認可サーバーを見つけ、パスキーでログインした人が許可するとトークンでサイトを使える", async (t) => {
  const { app, admin, site } = await setup(t);
  const key = new SoftAuthenticator();
  await registerPasskey(admin, key);
  const cookie = await loginCookie(app, key);

  // 1. 401 の WWW-Authenticate から、守られたリソースと認可サーバーのメタデータをたどる
  const unauth = await site("/mcp", { method: "POST" });
  assert.equal(unauth.status, 401);
  assert.equal(unauth.headers.get("www-authenticate"), `Bearer resource_metadata="${ORIGIN}/.well-known/oauth-protected-resource"`);
  const resource = await (await site("/.well-known/oauth-protected-resource/mcp")).json();
  assert.deepEqual(resource.resource, `${ORIGIN}/mcp`);
  assert.deepEqual(resource.authorization_servers, [ORIGIN]);
  const meta = await (await site("/.well-known/oauth-authorization-server")).json();
  assert.equal(meta.issuer, ORIGIN);
  assert.equal(meta.authorization_endpoint, `${ORIGIN}/_kanzume/oauth/authorize`);
  assert.deepEqual(meta.code_challenge_methods_supported, ["S256"]);

  // 2. クライアントを登録する（戻り先は https かループバックだけ）
  assert.equal((await registerClient(site, "http://evil.example/cb")).status, 400);
  const registered = await registerClient(site);
  assert.equal(registered.status, 201);
  const { client_id } = await registered.json();

  // 3. 認可画面はサイトのログインのあとに出る
  const { verifier, challenge } = pkce();
  const query = authorizeQuery(client_id, challenge);
  const toLogin = await site(`/_kanzume/oauth/authorize${query}`);
  assert.equal(toLogin.status, 302);
  assert.equal(toLogin.headers.get("location"), `/_kanzume/login?next=${encodeURIComponent(`/_kanzume/oauth/authorize${query}`)}`);
  const page = await site(`/_kanzume/oauth/authorize${query}`, { headers: { cookie } });
  assert.match(await page.text(), /「Claude Code」が、このサイトにあなたとしてアクセスしようとしています/);

  // 4. 許可すると、戻り先に認可コードが返る
  const back = await decide(site, cookie, query, "allow");
  assert.equal(`${back.origin}${back.pathname}`, REDIRECT);
  assert.equal(back.searchParams.get("state"), "st-1");
  assert.equal(back.searchParams.get("iss"), ORIGIN);
  const code = back.searchParams.get("code")!;

  // 5. code_verifier と交換してトークンを受け取る。認可コードは 1 回だけ
  const issued = await tokenRequest(site, { grant_type: "authorization_code", code, code_verifier: verifier, client_id, redirect_uri: REDIRECT });
  assert.equal(issued.status, 200);
  assert.equal(issued.headers.get("cache-control"), "no-store");
  const tokens = await issued.json();
  assert.equal(tokens.token_type, "Bearer");
  const again = await tokenRequest(site, { grant_type: "authorization_code", code, code_verifier: verifier, client_id, redirect_uri: REDIRECT });
  assert.equal((await again.json()).error, "invalid_grant");

  // 6. トークンでサイトに入れる。トークンは Worker に渡さない
  const used = await site("/mcp", { method: "POST", headers: { authorization: `Bearer ${tokens.access_token}` } });
  assert.equal(await used.text(), "none /mcp");
  const forged = await site("/mcp", { headers: { authorization: `Bearer ${tokens.access_token}x`, accept: "text/html" } });
  assert.equal(forged.status, 401, "無効なトークンはページでもログイン画面へ送らず 401");
  assert.match(forged.headers.get("www-authenticate")!, /^Bearer error="invalid_token", resource_metadata=/);
  assert.equal((await site("/", { headers: { authorization: `Bearer ${tokens.refresh_token}` } })).status, 401, "リフレッシュトークンでは入れない");

  // 7. リフレッシュトークンで新しいトークンをもらえる（登録したクライアントのものだけ）
  const other = (await (await registerClient(site, "http://localhost:9999/cb")).json()).client_id;
  assert.equal((await tokenRequest(site, { grant_type: "refresh_token", refresh_token: tokens.refresh_token, client_id: other })).status, 400);
  const refreshed = await tokenRequest(site, { grant_type: "refresh_token", refresh_token: tokens.refresh_token, client_id });
  assert.equal(refreshed.status, 200);
  const next = await refreshed.json();
  assert.equal(await (await site("/x", { headers: { authorization: `Bearer ${next.access_token}` } })).text(), "none /x");
});

test("認可コードは code_verifier が合わなければ使えず、失敗したコードは使い直せない", async (t) => {
  const { app, admin, site } = await setup(t);
  const key = new SoftAuthenticator();
  await registerPasskey(admin, key);
  const cookie = await loginCookie(app, key);
  const { client_id } = await (await registerClient(site)).json();
  const { verifier, challenge } = pkce();
  const code = (await decide(site, cookie, authorizeQuery(client_id, challenge), "allow")).searchParams.get("code")!;
  const wrong = await tokenRequest(site, { grant_type: "authorization_code", code, code_verifier: pkce().verifier, client_id, redirect_uri: REDIRECT });
  assert.equal((await wrong.json()).error, "invalid_grant");
  const right = await tokenRequest(site, { grant_type: "authorization_code", code, code_verifier: verifier, client_id, redirect_uri: REDIRECT });
  assert.equal(right.status, 400);
});

test("許可は認可画面から送ったものだけ受け、やめると access_denied を返す", async (t) => {
  const { app, admin, site } = await setup(t);
  const key = new SoftAuthenticator();
  await registerPasskey(admin, key);
  const cookie = await loginCookie(app, key);
  const { client_id } = await (await registerClient(site)).json();
  const query = authorizeQuery(client_id, pkce().challenge);
  const form = hiddenFields(await (await site(`/_kanzume/oauth/authorize${query}`, { headers: { cookie } })).text());
  form.set("decision", "allow");
  const send = (body: URLSearchParams, origin?: string) =>
    site("/_kanzume/oauth/authorize", {
      method: "POST",
      headers: { cookie, "content-type": "application/x-www-form-urlencoded", ...(origin ? { origin } : {}) },
      body: body.toString(),
    });
  assert.equal((await send(form)).status, 403, "Origin のない POST は受けない");
  assert.equal((await send(form, `http://home.${ROOT}`)).status, 403, "同じルートドメインのほかのサイトからは受けない");
  const tampered = new URLSearchParams(form);
  tampered.set("state", "other");
  assert.equal((await send(tampered, ORIGIN)).status, 400, "画面に出したのと違うリクエストは許可しない");

  const denied = await decide(site, cookie, query, "deny");
  assert.equal(denied.searchParams.get("error"), "access_denied");
  assert.equal(denied.searchParams.get("code"), null);

  const unknown = await site(`/_kanzume/oauth/authorize${query.replace(encodeURIComponent(REDIRECT), encodeURIComponent("http://localhost:1/x"))}`, {
    headers: { cookie },
  });
  assert.equal(unknown.status, 400, "登録と違う戻り先へはリダイレクトしない");
  assert.equal(unknown.headers.get("location"), null);
  const malformed = await site(`/_kanzume/oauth/authorize${query.replace("response_type=code", "response_type=token")}`, { headers: { cookie } });
  assert.equal(malformed.status, 400, "許可の画面を出す前のエラーは、登録した戻り先にも飛ばさない");
  assert.equal(malformed.headers.get("location"), null);
});

test("許可したパスキーを消すとトークンは使えなくなり、別のサイトのトークンも使えない", async (t) => {
  const { app, admin, site } = await setup(t);
  const key = new SoftAuthenticator();
  const spare = new SoftAuthenticator();
  await registerPasskey(admin, key);
  await registerPasskey(admin, spare);
  const cookie = await loginCookie(app, key);
  const { client_id } = await (await registerClient(site)).json();
  const { verifier, challenge } = pkce();
  const code = (await decide(site, cookie, authorizeQuery(client_id, challenge), "allow")).searchParams.get("code")!;
  const tokens = await (
    await tokenRequest(site, { grant_type: "authorization_code", code, code_verifier: verifier, client_id, redirect_uri: REDIRECT })
  ).json();
  const bearer = { headers: { authorization: `Bearer ${tokens.access_token}` } };
  assert.equal((await site("/", bearer)).status, 200);
  await registerPasskey(admin, new SoftAuthenticator(), "home");
  assert.equal((await app.site(`home.${ROOT}`, "/", bearer)).status, 401, "トークンはそのサイトだけのもの");

  assert.equal((await admin(`/sites/blog/access/passkeys/${encodeURIComponent(key.credentialId)}`, "DELETE")).status, 200);
  assert.equal((await site("/", bearer)).status, 401);
  const refreshed = await tokenRequest(site, { grant_type: "refresh_token", refresh_token: tokens.refresh_token, client_id });
  assert.equal((await refreshed.json()).error, "invalid_grant");
});
