import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { createHash, randomBytes } from "node:crypto";
import fs from "node:fs";
import http from "node:http";
import https from "node:https";
import os from "node:os";
import path from "node:path";
import { test, type TestContext } from "node:test";
import { httpsGetPinned, isPrivateAddress, redirectMatches } from "../src/mcp/oauth.ts";
import { startApp } from "./fixtures.ts";
import { tarGz, toCjs } from "./helpers.ts";
import { SoftAuthenticator } from "./webauthn.ts";

type RpcPayload = { jsonrpc: string; id: string | number | null; result?: any; error?: { code: number; message: string } };

const ROOT = "example.test";
const ORIGIN = `http://${ROOT}`;
const REDIRECT = "http://127.0.0.1:33418/callback";
const REDIRECT_NO_PORT = "http://127.0.0.1/callback";

async function setup(t: TestContext, env: Record<string, string> = {}, options: Parameters<typeof startApp>[2] = {}) {
  const app = await startApp(t, env, options);
  await app.state.setDomain(ROOT);
  const cookie = await app.adminCookie();
  const request = (p: string, init: RequestInit = {}, host = ROOT, proto?: string) =>
    fetch(`${app.base}${p}`, {
      redirect: "manual",
      ...init,
      headers: {
        "x-forwarded-host": host,
        ...(proto ? { "x-forwarded-proto": proto } : {}),
        ...(init.headers ?? {}),
      },
    });
  const adminApi = (p: string, method = "GET", body?: unknown) =>
    request(
      `/_admin/kanzume/api${p}`,
      {
        method,
        headers: { cookie, origin: ORIGIN, ...(body === undefined ? {} : { "content-type": "application/json" }) },
        body: body === undefined ? undefined : JSON.stringify(body),
      },
      ROOT,
    );
  return { ...app, app, cookie, request, adminApi };
}
type TestApp = Awaited<ReturnType<typeof setup>>;

const pkce = () => {
  const verifier = randomBytes(32).toString("base64url");
  return { verifier, challenge: createHash("sha256").update(verifier).digest("base64url") };
};

function hiddenFields(html: string): URLSearchParams {
  const decode = (s: string) => s.replace(/&#(\d+);/g, (_, n) => String.fromCharCode(Number(n)));
  return new URLSearchParams([...html.matchAll(/<input type="hidden" name="([^"]*)" value="([^"]*)">/g)].map((m) => [decode(m[1]), decode(m[2])]));
}

function authorizeQuery(clientId: string, challenge: string, overrides: Record<string, string | null> = {}): string {
  const params: Record<string, string | null> = {
    response_type: "code",
    client_id: clientId,
    redirect_uri: REDIRECT,
    code_challenge: challenge,
    code_challenge_method: "S256",
    state: "st-1",
    resource: `${ORIGIN}/_mcp`,
    ...overrides,
  };
  const out = new URLSearchParams();
  for (const [k, v] of Object.entries(params)) if (v !== null) out.set(k, v);
  const s = out.toString();
  return `?${s}`;
}

async function registerClient(app: TestApp, overrides: Record<string, unknown> = {}) {
  return app.request("/_mcp/oauth/register", {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ client_name: "Claude Code", redirect_uris: [REDIRECT], ...overrides }),
  });
}

async function registerClientId(app: TestApp, overrides: Record<string, unknown> = {}): Promise<string> {
  const res = await registerClient(app, overrides);
  assert.equal(res.status, 201, await res.clone().text());
  return ((await res.json()) as { client_id: string }).client_id;
}

async function consentPost(app: TestApp, cookie: string, body: URLSearchParams, headers: Record<string, string> = {}) {
  return app.request("/_mcp/oauth/authorize", {
    method: "POST",
    headers: { cookie, origin: ORIGIN, "content-type": "application/x-www-form-urlencoded", ...headers },
    body: body.toString(),
  });
}

async function allow(app: TestApp, cookie: string, query: string, decision: "allow" | "deny" = "allow") {
  const page = await app.request(`/_mcp/oauth/authorize${query}`, { headers: { cookie } });
  assert.equal(page.status, 200, await page.clone().text());
  const form = hiddenFields(await page.text());
  form.set("decision", decision);
  const res = await consentPost(app, cookie, form);
  assert.equal(res.status, 302, await res.clone().text());
  return new URL(res.headers.get("location")!);
}

async function tokenRequest(app: TestApp, params: Record<string, string | null>) {
  const body = new URLSearchParams();
  for (const [k, v] of Object.entries(params)) if (v !== null) body.set(k, v);
  return app.request("/_mcp/oauth/token", {
    method: "POST",
    headers: { "content-type": "application/x-www-form-urlencoded" },
    body: body.toString(),
  });
}

interface Tokens {
  access_token: string;
  refresh_token: string;
  token_type: string;
  expires_in: number;
}

async function issueTokens(
  app: TestApp,
  cookie: string,
  options: { clientId?: string; redirect?: string; verifier?: string; challenge?: string; state?: string } = {},
): Promise<{ clientId: string; tokens: Tokens; verifier: string }> {
  const clientId = options.clientId ?? (await registerClientId(app, options.redirect ? { redirect_uris: [options.redirect] } : {}));
  const redirect = options.redirect ?? REDIRECT;
  const pk = options.verifier
    ? { verifier: options.verifier, challenge: options.challenge ?? createHash("sha256").update(options.verifier).digest("base64url") }
    : pkce();
  const query = authorizeQuery(clientId, pk.challenge, { redirect_uri: redirect, state: options.state ?? "st-1" });
  const back = await allow(app, cookie, query);
  assert.equal(`${back.origin}${back.pathname}`, new URL(redirect).origin + new URL(redirect).pathname);
  assert.equal(back.searchParams.get("state"), options.state ?? "st-1");
  const code = back.searchParams.get("code");
  assert.ok(code);
  const res = await tokenRequest(app, {
    grant_type: "authorization_code",
    code,
    code_verifier: pk.verifier,
    client_id: clientId,
    redirect_uri: redirect,
    resource: `${ORIGIN}/_mcp`,
  });
  assert.equal(res.status, 200, await res.clone().text());
  return { clientId, tokens: (await res.json()) as Tokens, verifier: pk.verifier };
}

function mcp(app: TestApp) {
  const post = (token: string, body: unknown, sessionId?: string, headers: Record<string, string> = {}) =>
    fetch(`${app.base}/_mcp`, {
      method: "POST",
      headers: {
        authorization: `Bearer ${token}`,
        "content-type": "application/json",
        accept: "application/json, text/event-stream",
        "x-forwarded-host": ROOT,
        ...(sessionId ? { "mcp-session-id": sessionId } : {}),
        ...headers,
      },
      body: typeof body === "string" ? body : JSON.stringify(body),
    });
  const initialize = async (token: string, protocolVersion = "2025-06-18") => {
    const res = await post(token, {
      jsonrpc: "2.0",
      id: 1,
      method: "initialize",
      params: { protocolVersion, capabilities: {}, clientInfo: { name: "test", version: "1" } },
    });
    assert.equal(res.status, 200, await res.clone().text());
    const sessionId = res.headers.get("mcp-session-id");
    assert.ok(sessionId);
    const payload = (await res.json()) as RpcPayload;
    await post(token, { jsonrpc: "2.0", method: "notifications/initialized" }, sessionId);
    return { sessionId, init: payload.result };
  };
  const rpc = async (token: string, sessionId: string | undefined, body: unknown, headers: Record<string, string> = {}) => {
    const res = await post(token, body, sessionId, headers);
    const payload = (await res.json()) as RpcPayload;
    return { res, payload };
  };
  const callTool = async (token: string, sessionId: string, name: string, args: unknown = {}) => {
    const { res, payload } = await rpc(token, sessionId, { jsonrpc: "2.0", id: 10, method: "tools/call", params: { name, arguments: args } });
    assert.equal(res.status, 200, JSON.stringify(payload));
    assert.ok(payload.result, JSON.stringify(payload));
    const text = payload.result.content[0].text as string;
    if (payload.result.isError) return { isError: true as const, error: text };
    return { isError: false as const, data: JSON.parse(text) };
  };
  return { post, initialize, rpc, callTool };
}

function readAdminJson(app: TestApp): any {
  return JSON.parse(fs.readFileSync(path.join(app.dataDir, "admin.json"), "utf8"));
}

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

test("登録から許可・トークン取得・MCP の initialize・サイト作成とデプロイまでの一連の流れ", async (t) => {
  const s = await setup(t);
  const app = s;
  const m = mcp(app);

  const registered = await registerClient(app);
  assert.equal(registered.status, 201);
  assert.equal(registered.headers.get("cache-control"), "no-store");
  const reg = (await registered.json()) as { client_id: string; redirect_uris: string[]; token_endpoint_auth_method: string; client_name: string };
  assert.match(reg.client_id, /^kzc_/);
  assert.deepEqual(reg.redirect_uris, [REDIRECT]);
  assert.equal(reg.token_endpoint_auth_method, "none");
  assert.equal(reg.client_name, "Claude Code");

  const { verifier, challenge } = pkce();
  const query = authorizeQuery(reg.client_id, challenge);

  // 未ログインなら管理画面のログインへ。戻り先は同じオリジンの許可画面だけ
  const toLogin = await app.request(`/_mcp/oauth/authorize${query}`);
  assert.equal(toLogin.status, 302);
  const loginLocation = new URL(toLogin.headers.get("location")!);
  assert.equal(`${loginLocation.origin}${loginLocation.pathname}`, `${ORIGIN}/_admin/kanzume`);
  assert.equal(loginLocation.searchParams.get("next"), `/_mcp/oauth/authorize${query}`);

  const pageRes = await app.request(`/_mcp/oauth/authorize${query}`, { headers: { cookie: app.cookie } });
  assert.equal(pageRes.status, 200);
  assert.equal(pageRes.headers.get("cache-control"), "no-store");
  assert.match(pageRes.headers.get("content-security-policy") ?? "", /frame-ancestors 'none'/);
  assert.equal(pageRes.headers.get("x-frame-options"), "DENY");
  const page = await pageRes.text();
  assert.match(page, /Claude Code/);
  assert.match(page, /自己申告/);
  assert.match(page, /127\.0\.0\.1:33418/);
  assert.match(page, /管理者/);
  assert.match(page, /すべてのサイト/);
  assert.match(page, /ログの閲覧/);
  assert.match(page, /許可する/);

  const back = await allow(app, app.cookie, query);
  assert.equal(`${back.origin}${back.pathname}`, REDIRECT);
  assert.equal(back.searchParams.get("state"), "st-1");
  assert.equal(back.searchParams.get("iss"), `${ORIGIN}/_mcp/oauth`);
  const code = back.searchParams.get("code")!;

  const issued = await tokenRequest(app, {
    grant_type: "authorization_code",
    code,
    code_verifier: verifier,
    client_id: reg.client_id,
    redirect_uri: REDIRECT,
    resource: `${ORIGIN}/_mcp`,
  });
  assert.equal(issued.status, 200);
  assert.equal(issued.headers.get("cache-control"), "no-store");
  const tokens = (await issued.json()) as Tokens;
  assert.equal(tokens.token_type, "Bearer");
  assert.equal(tokens.expires_in, 3600);
  assert.ok(tokens.access_token);
  assert.ok(tokens.refresh_token);

  // 生のトークンは保存せず、ハッシュだけを保存する
  const saved = fs.readFileSync(path.join(app.dataDir, "admin.json"), "utf8");
  assert.equal(saved.includes(tokens.access_token), false);
  assert.equal(saved.includes(tokens.refresh_token), false);
  const connections = readAdminJson(app).oauthConnections;
  assert.equal(connections.length, 1);
  assert.equal(connections[0].userId, app.state.setupUserId);
  assert.equal(connections[0].clientName, "Claude Code");
  assert.equal(connections[0].resource, `${ORIGIN}/_mcp`);
  assert.equal(connections[0].accessTokens.length, 1);
  assert.notEqual(connections[0].accessTokens[0].hash, tokens.access_token);
  assert.ok(connections[0].accessTokens[0].expiresAt - Date.now() <= 3600 * 1000 + 2000);
  assert.ok(connections[0].refreshExpiresAt - Date.now() <= 30 * 24 * 3600 * 1000 + 2000);
  assert.ok(connections[0].refreshExpiresAt - Date.now() > 29 * 24 * 3600 * 1000);

  const { sessionId, init } = await m.initialize(tokens.access_token);
  assert.equal(init.serverInfo.name, "kanzume");
  const listedBefore = await m.callTool(tokens.access_token, sessionId, "list_sites");
  assert.deepEqual(listedBefore.data.sites, []);
  const created = await m.callTool(tokens.access_token, sessionId, "create_site", { name: "oauth-site" });
  assert.equal(created.isError, false, created.isError ? created.error : "");
  const deployed = await m.callTool(tokens.access_token, sessionId, "deploy_site", {
    site: "oauth-site",
    files: [{ path: "index.html", content: "<h1>from oauth mcp</h1>" }],
  });
  assert.equal(deployed.isError, false, deployed.isError ? deployed.error : "");
  assert.equal(await (await app.site(`oauth-site.${ROOT}`)).text(), "<h1>from oauth mcp</h1>");

  // 設定の一覧に出て、最後に使った日が入る。監査ログに許可と利用が残る
  const list = (await (await app.adminApi("/oauth-connections")).json()) as {
    connections: { id: string; clientName: string; createdAt: string; lastUsedAt: string | null }[];
  };
  assert.equal(list.connections.length, 1);
  assert.equal(list.connections[0].clientName, "Claude Code");
  assert.ok(list.connections[0].createdAt);
  assert.ok(list.connections[0].lastUsedAt);
  const events = (await (await app.adminApi("/security/events?limit=200")).json()) as {
    events: { type: string; target: string; detail: Record<string, unknown>; alert: string | null }[];
  };
  const connectEvent = events.events.find((e) => e.type === "oauth.connect" && e.target === `oauth:${list.connections[0].id}`);
  assert.ok(connectEvent);
  assert.ok(connectEvent.alert, "接続の許可は個人トークンの発行と同じく通知する");
  assert.ok(events.events.some((e) => e.type === "token.use" && e.target === `oauth:${list.connections[0].id}` && e.detail.client === undefined));
  assert.equal(
    events.events.some((e) => JSON.stringify(e).includes(tokens.access_token) || JSON.stringify(e).includes(tokens.refresh_token)),
    false,
  );
});

test("CIMD のクライアントでも許可でき、クライアント名とホストを自己申告として出す", async (t) => {
  const clientId = "https://claude.ai/oauth/mcp-oauth-client-metadata";
  const oauthFetch: typeof fetch = async (input) => {
    const url = String(input);
    if (url === clientId) {
      return new Response(
        JSON.stringify({
          client_id: clientId,
          client_name: "Claude",
          redirect_uris: ["https://claude.ai/api/mcp/auth_callback", REDIRECT_NO_PORT],
          token_endpoint_auth_method: "none",
        }),
        { status: 200, headers: { "content-type": "application/json", "cache-control": "max-age=300" } },
      );
    }
    if (url === "https://claude.ai/oauth/claude-code-client-metadata") {
      return new Response(
        JSON.stringify({
          client_id: url,
          client_name: "Claude Code",
          redirect_uris: ["http://localhost/callback", REDIRECT_NO_PORT],
          token_endpoint_auth_method: "none",
        }),
        { status: 200, headers: { "content-type": "application/json" } },
      );
    }
    if (url === "https://claude.ai/oauth/wrong.json") {
      return new Response(JSON.stringify({ client_id: "https://claude.ai/oauth/other.json", client_name: "x", redirect_uris: [REDIRECT] }), {
        status: 200,
        headers: { "content-type": "application/json" },
      });
    }
    if (url === "https://claude.ai/oauth/secret.json") {
      return new Response(JSON.stringify({ client_id: url, client_name: "x", redirect_uris: [REDIRECT], token_endpoint_auth_method: "client_secret_basic" }), {
        status: 200,
        headers: { "content-type": "application/json" },
      });
    }
    if (url === "https://claude.ai/oauth/big.json") {
      return new Response(JSON.stringify({ client_id: url, client_name: "x", redirect_uris: [REDIRECT], pad: "x".repeat(6000) }), {
        status: 200,
        headers: { "content-type": "application/json" },
      });
    }
    return new Response("not found", { status: 404 });
  };
  const app = await setup(t, {}, { oauthFetch });

  const asMeta = (await (await app.request("/.well-known/oauth-authorization-server/_mcp/oauth")).json()) as Record<string, unknown>;
  assert.equal(asMeta.client_id_metadata_document_supported, true);
  assert.deepEqual(asMeta.token_endpoint_auth_methods_supported, ["none"]);
  assert.deepEqual(asMeta.code_challenge_methods_supported, ["S256"]);

  // Claude Code の CIMD（ループバックの http・ポート番号は実行ごとに変わる）でも許可できる
  const claudeCodeId = "https://claude.ai/oauth/claude-code-client-metadata";
  const ccPk = pkce();
  const ccQuery = authorizeQuery(claudeCodeId, ccPk.challenge, { redirect_uri: "http://127.0.0.1:54321/callback", state: "cc" });
  const ccPage = await app.request(`/_mcp/oauth/authorize${ccQuery}`, { headers: { cookie: app.cookie } });
  assert.equal(ccPage.status, 200);
  assert.match(await ccPage.text(), /Claude Code/);
  const ccBack = await allow(app, app.cookie, ccQuery);
  assert.equal(`${ccBack.origin}${ccBack.pathname}`, "http://127.0.0.1:54321/callback");
  assert.ok(ccBack.searchParams.get("code"));
  assert.equal(redirectMatches(REDIRECT_NO_PORT, "http://127.0.0.1:54321/callback"), true);
  assert.equal(redirectMatches(REDIRECT_NO_PORT, "http://127.0.0.1:54321/other"), false);
  assert.equal(redirectMatches("https://claude.ai/api/mcp/auth_callback", "https://claude.ai/api/mcp/auth_callback"), true);
  assert.equal(redirectMatches("https://claude.ai/api/mcp/auth_callback", "https://claude.ai/api/mcp/auth_callback?x=1"), false);
  assert.equal(redirectMatches(REDIRECT_NO_PORT, "http://localhost:54321/callback"), false, "ホストが違えばポート以外も違う");

  const { verifier, challenge } = pkce();
  const query = authorizeQuery(clientId, challenge, { redirect_uri: "https://claude.ai/api/mcp/auth_callback" });
  const pageRes = await app.request(`/_mcp/oauth/authorize${query}`, { headers: { cookie: app.cookie } });
  assert.equal(pageRes.status, 200);
  const page = await pageRes.text();
  assert.match(page, /Claude/);
  assert.match(page, /claude\.ai/);
  assert.match(page, /自己申告/);
  const back = await allow(app, app.cookie, query);
  assert.equal(back.searchParams.get("iss"), `${ORIGIN}/_mcp/oauth`);
  const code = back.searchParams.get("code")!;
  const issued = await tokenRequest(app, {
    grant_type: "authorization_code",
    code,
    code_verifier: verifier,
    client_id: clientId,
    redirect_uri: "https://claude.ai/api/mcp/auth_callback",
    resource: `${ORIGIN}/_mcp`,
  });
  assert.equal(issued.status, 200, await issued.clone().text());
  const tokens = (await issued.json()) as Tokens;
  const m = mcp(app);
  const { sessionId } = await m.initialize(tokens.access_token);
  const listed = await m.callTool(tokens.access_token, sessionId, "list_sites");
  assert.equal(listed.isError, false);

  // 壊れた CIMD や危ない client_id は許可画面を出さずに断る
  for (const bad of [
    "https://claude.ai/oauth/wrong.json",
    "https://claude.ai/oauth/secret.json",
    "https://claude.ai/oauth/big.json",
    "http://claude.ai/oauth/client.json",
    "https://127.0.0.1/client.json",
    "https://localhost/client.json",
  ]) {
    const badQuery = authorizeQuery(bad, pkce().challenge);
    const res = await app.request(`/_mcp/oauth/authorize${badQuery}`, { headers: { cookie: app.cookie } });
    assert.equal(res.status, 400, bad);
    assert.equal(res.headers.get("location"), null);
  }
});

test("許可画面の CSP は確かめ済みの戻り先の origin だけを form-action に足し、Referrer-Policy は same-origin にする", async (t) => {
  const app = await setup(t);
  const httpsClient = await registerClientId(app, { redirect_uris: ["https://claude.ai/api/mcp/auth_callback"] });
  const pk = pkce();
  const httpsQuery = authorizeQuery(httpsClient, pk.challenge, { redirect_uri: "https://claude.ai/api/mcp/auth_callback" });
  const httpsPage = await app.request(`/_mcp/oauth/authorize${httpsQuery}`, { headers: { cookie: app.cookie } });
  assert.equal(httpsPage.status, 200);
  assert.equal(httpsPage.headers.get("referrer-policy"), "same-origin");
  const httpsCsp = httpsPage.headers.get("content-security-policy") ?? "";
  assert.match(httpsCsp, /form-action 'self' https:\/\/claude\.ai;/);
  assert.match(httpsCsp, /frame-ancestors 'none'/);

  // 注入を試みても、CSP にはパースした origin だけが入る（パスやクエリは入らない）
  const injectedUri = "https://app.example/cb;script-src%20'unsafe-inline'";
  const injectedClient = await registerClientId(app, { redirect_uris: [injectedUri] });
  const injectedQuery = authorizeQuery(injectedClient, pk.challenge, { redirect_uri: injectedUri });
  const injectedPage = await app.request(`/_mcp/oauth/authorize${injectedQuery}`, { headers: { cookie: app.cookie } });
  assert.equal(injectedPage.status, 200);
  const injectedCsp = injectedPage.headers.get("content-security-policy") ?? "";
  assert.match(injectedCsp, /form-action 'self' https:\/\/app\.example;/);
  assert.doesNotMatch(injectedCsp, /script-src|\/cb|%20/);

  // IPv6 のループバックでも、その origin を form-action に足す
  const ipv6Uri = "http://[::1]:4567/callback";
  const ipv6Client = await registerClientId(app, { redirect_uris: [ipv6Uri] });
  const ipv6Query = authorizeQuery(ipv6Client, pk.challenge, { redirect_uri: ipv6Uri });
  const ipv6Page = await app.request(`/_mcp/oauth/authorize${ipv6Query}`, { headers: { cookie: app.cookie } });
  assert.equal(ipv6Page.status, 200);
  const ipv6Csp = ipv6Page.headers.get("content-security-policy") ?? "";
  assert.match(ipv6Csp, /form-action 'self' http:\/\/\[::1\]:4567 http:\/\/\*:4567;/);
  assert.doesNotMatch(ipv6Csp, /http:;|form-action 'self' http: /);

  // エラー画面は戻り先の origin を足さない
  const errorPage = await app.request(`/_mcp/oauth/authorize${authorizeQuery(httpsClient, pk.challenge, { redirect_uri: "http://evil.example/cb" })}`, {
    headers: { cookie: app.cookie },
  });
  assert.equal(errorPage.status, 400);
  const errorCsp = errorPage.headers.get("content-security-policy") ?? "";
  assert.match(errorCsp, /form-action 'self'(?:;| )/);
  assert.doesNotMatch(errorCsp, /evil\.example|claude\.ai/);
  assert.equal(errorPage.headers.get("referrer-policy"), "same-origin");
});

test("未ログインの authorize GET は CIMD を取りに行かず、ログインを先に確かめる", async (t) => {
  let calls = 0;
  const clientId = "https://claude.ai/oauth/no-login-check.json";
  const oauthFetch: typeof fetch = async (input) => {
    calls++;
    assert.equal(String(input), clientId);
    return new Response(JSON.stringify({ client_id: clientId, client_name: "Claude", redirect_uris: ["https://claude.ai/api/mcp/auth_callback"] }), {
      status: 200,
      headers: { "content-type": "application/json" },
    });
  };
  const app = await setup(t, {}, { oauthFetch });
  const query = authorizeQuery(clientId, pkce().challenge, { redirect_uri: "https://claude.ai/api/mcp/auth_callback" });
  const res = await app.request(`/_mcp/oauth/authorize${query}`);
  assert.equal(res.status, 302);
  assert.match(res.headers.get("location") ?? "", /\/_admin\/kanzume\?next=/);
  assert.equal(calls, 0, "未ログインの間は外部へ取りに行かない");

  const loggedIn = await app.request(`/_mcp/oauth/authorize${query}`, { headers: { cookie: app.cookie } });
  assert.equal(loggedIn.status, 200);
  assert.equal(calls, 1);
});

test("CIMD は NAT64・6to4 など IPv4 の内部アドレスを包める IPv6 の範囲も断る", () => {
  for (const bad of [
    "64:ff9b::7f00:1",
    "64:ff9b::a00:1",
    "64:ff9b:1::7f00:1",
    "2002:7f00:1::1",
    "2002:0a00:0001::",
    "2001:0:4136:e378:8000:63bf:3fff:fdd2",
    "::ffff:127.0.0.1",
    "::ffff:10.0.0.1",
    "127.0.0.1",
    "10.0.0.1",
    "::1",
    "fc00::1",
  ]) {
    assert.equal(isPrivateAddress(bad), true, bad);
  }
  for (const ok of ["8.8.8.8", "1.1.1.1", "2606:4700:4700::1111", "2001:4860:4860::8888"]) {
    assert.equal(isPrivateAddress(ok), false, ok);
  }
});

test("許可できるのは管理画面にログインした Kanzume のユーザーだけ（サイトのログインでは許可できない）", async (t) => {
  const app = await setup(t);
  const clientId = await registerClientId(app);
  const { challenge } = pkce();
  const query = authorizeQuery(clientId, challenge);

  // サイトの共有相手がそのサイトにログインしていても、OAuth の許可には使えない
  const key = new SoftAuthenticator();
  const blogConfig = {
    "wrangler.jsonc": JSON.stringify({ name: "blog", compatibility_date: "2026-10-01", assets: { directory: "public" } }),
    "public/index.html": "<p>blog</p>",
  };
  assert.equal((await app.deploy(tarGz(t, blogConfig), { site: "blog" })).status, 200);
  const options = await (
    await app.request(`/_admin/kanzume/api/sites/blog/access/register/options`, {
      method: "POST",
      headers: { cookie: app.cookie, origin: ORIGIN, "content-type": "application/json" },
      body: "{}",
    })
  ).json();
  const registered = await app.request(`/_admin/kanzume/api/sites/blog/access/register/verify`, {
    method: "POST",
    headers: { cookie: app.cookie, origin: ORIGIN, "content-type": "application/json" },
    body: JSON.stringify({ response: key.create(options, ORIGIN) }),
  });
  assert.equal(registered.status, 200);
  const siteOptions = await (
    await app.site(`blog.${ROOT}`, "/_kanzume/login/options", { method: "POST", headers: { "content-type": "application/json" }, body: "{}" })
  ).json();
  const siteLogin = await app.site(`blog.${ROOT}`, "/_kanzume/login/verify", {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ response: key.get(siteOptions, `http://blog.${ROOT}`) }),
  });
  assert.equal(siteLogin.status, 200);
  const siteCookie = siteLogin.headers.get("set-cookie")!.split(";")[0];

  const withSiteCookie = await app.request(`/_mcp/oauth/authorize${query}`, { headers: { cookie: siteCookie } });
  assert.equal(withSiteCookie.status, 302);
  assert.match(withSiteCookie.headers.get("location")!, /\/_admin\/kanzume\?next=/);
  const postWithSiteCookie = await consentPost(app, siteCookie, new URLSearchParams({ consent: "x", decision: "allow", client_id: clientId }));
  assert.equal(postWithSiteCookie.status, 401);

  // 未ログインの GET は管理画面のログインへ、戻り先は自分のオリジンの許可画面
  const toLogin = await app.request(`/_mcp/oauth/authorize${query}`);
  assert.equal(toLogin.status, 302);
  assert.equal(new URL(toLogin.headers.get("location")!).origin, ORIGIN);

  // 別の管理画面ホストでは、そのホストの管理画面・許可画面を案内し、サイトのホストは管理画面として扱わない
  const other = await app.request(`/_mcp/oauth/authorize${query}`, {}, "admin.example");
  assert.equal(other.status, 302);
  const otherLocation = new URL(other.headers.get("location")!);
  assert.equal(otherLocation.origin, "http://admin.example");
  assert.equal(otherLocation.pathname, "/_admin/kanzume");
  const otherMeta = await app.request("/.well-known/oauth-protected-resource/_mcp", {}, "admin.example");
  assert.equal(otherMeta.status, 200);
  assert.equal(((await otherMeta.json()) as { resource: string }).resource, "http://admin.example/_mcp");
  assert.equal((await app.request(`/_mcp/oauth/authorize${query}`, {}, `blog.${ROOT}`)).status, 404);
});

test("許可画面は毎回確認を求め、CSRF・埋め込み・オープンリダイレクトを防ぐ", async (t) => {
  const app = await setup(t);
  const clientId = await registerClientId(app);
  const { challenge } = pkce();
  const query = authorizeQuery(clientId, challenge);
  const page = await app.request(`/_mcp/oauth/authorize${query}`, { headers: { cookie: app.cookie } });
  assert.equal(page.status, 200);
  const fields = hiddenFields(await page.text());
  assert.equal(fields.has("consent"), true);

  const allowForm = new URLSearchParams(fields);
  allowForm.set("decision", "allow");
  assert.equal((await consentPost(app, app.cookie, allowForm, { origin: "" })).status, 403, "Origin のない POST は受けない");
  assert.equal((await consentPost(app, app.cookie, allowForm, { origin: "https://evil.example" })).status, 403);
  const badConsent = new URLSearchParams(allowForm);
  badConsent.set("consent", `${badConsent.get("consent")}x`);
  assert.equal((await consentPost(app, app.cookie, badConsent)).status, 400, "CSRF トークンが合わない");
  const tampered = new URLSearchParams(allowForm);
  tampered.set("state", "other");
  assert.equal((await consentPost(app, app.cookie, tampered)).status, 400, "画面に出したのと違うリクエストは許可しない");
  const noDecision = new URLSearchParams(fields);
  assert.equal((await consentPost(app, app.cookie, noDecision)).status, 400);

  const denied = await allow(app, app.cookie, query, "deny");
  assert.equal(denied.searchParams.get("error"), "access_denied");
  assert.equal(denied.searchParams.get("code"), null);
  assert.equal(denied.searchParams.get("iss"), `${ORIGIN}/_mcp/oauth`);

  for (const bad of [
    authorizeQuery(clientId, challenge).replace("response_type=code", "response_type=token"),
    authorizeQuery(clientId, challenge).replace("code_challenge_method=S256", "code_challenge_method=plain"),
    authorizeQuery(clientId, challenge, { code_challenge: null }),
    authorizeQuery(clientId, challenge, { redirect_uri: "http://evil.example/cb" }),
    authorizeQuery(clientId, challenge, { resource: `${ORIGIN}/other` }),
    authorizeQuery(clientId, challenge, { resource: null }),
  ]) {
    const res = await app.request(`/_mcp/oauth/authorize${bad}`, { headers: { cookie: app.cookie } });
    assert.equal(res.status, 400, bad);
    assert.equal(res.headers.get("location"), null, "登録と違う戻り先へはリダイレクトしない");
  }

  // 登録できる戻り先は https かループバックの http だけ
  for (const uri of ["http://evil.example/cb", "javascript:alert(1)", "https://user:pw@app.example/cb", "https://app.example/cb#x"]) {
    const res = await registerClient(app, { redirect_uris: [uri] });
    assert.equal(res.status, 400, uri);
  }
  assert.equal((await registerClient(app, { redirect_uris: [] })).status, 400);
  assert.equal((await registerClient(app, { redirect_uris: Array.from({ length: 11 }, (_, i) => `https://app.example/${i}`) })).status, 400);
});

test("PKCE（S256）必須・認可コードは 1 回限りでクライアント・redirect_uri・challenge・resource に結びつく", async (t) => {
  const app = await setup(t);
  const clientId = await registerClientId(app);
  const pk = pkce();

  const codeFor = async (overrides: Record<string, string | null> = {}) => {
    const q = authorizeQuery(clientId, pk.challenge, overrides);
    const back = await allow(app, app.cookie, q);
    return back.searchParams.get("code")!;
  };

  // 正しい verifier でも 1 回使ったコードは使えない
  const code1 = await codeFor();
  const ok = await tokenRequest(app, {
    grant_type: "authorization_code",
    code: code1,
    code_verifier: pk.verifier,
    client_id: clientId,
    redirect_uri: REDIRECT,
    resource: `${ORIGIN}/_mcp`,
  });
  assert.equal(ok.status, 200);
  const reused = await tokenRequest(app, {
    grant_type: "authorization_code",
    code: code1,
    code_verifier: pk.verifier,
    client_id: clientId,
    redirect_uri: REDIRECT,
    resource: `${ORIGIN}/_mcp`,
  });
  assert.equal((await reused.json()).error, "invalid_grant");

  // 失敗したコードは使い直せない・verifier が違えば断る
  const code2 = await codeFor();
  const wrong = await tokenRequest(app, {
    grant_type: "authorization_code",
    code: code2,
    code_verifier: pkce().verifier,
    client_id: clientId,
    redirect_uri: REDIRECT,
    resource: `${ORIGIN}/_mcp`,
  });
  assert.equal((await wrong.json()).error, "invalid_grant");
  const retry = await tokenRequest(app, {
    grant_type: "authorization_code",
    code: code2,
    code_verifier: pk.verifier,
    client_id: clientId,
    redirect_uri: REDIRECT,
    resource: `${ORIGIN}/_mcp`,
  });
  assert.equal(retry.status, 400);

  // クライアント・redirect_uri・resource が違うコードは使えない
  const otherClient = await registerClientId(app, { client_name: "Other" });
  for (const params of [
    { client_id: otherClient },
    { redirect_uri: "http://127.0.0.1:33418/other" },
    { resource: `${ORIGIN}/_mcp/` },
    { resource: `${ORIGIN}/other` },
    { resource: null },
  ]) {
    const code = await codeFor();
    const res = await tokenRequest(app, {
      grant_type: "authorization_code",
      code,
      code_verifier: pk.verifier,
      client_id: clientId,
      redirect_uri: REDIRECT,
      resource: `${ORIGIN}/_mcp`,
      ...params,
    });
    assert.equal(res.status, 400, JSON.stringify(params));
    assert.equal((await res.json()).error, "invalid_grant");
  }

  // 短時間で期限切れ
  const code3 = await codeFor();
  const realNow = Date.now;
  Date.now = () => realNow() + 2 * 60 * 1000;
  try {
    const expired = await tokenRequest(app, {
      grant_type: "authorization_code",
      code: code3,
      code_verifier: pk.verifier,
      client_id: clientId,
      redirect_uri: REDIRECT,
      resource: `${ORIGIN}/_mcp`,
    });
    assert.equal((await expired.json()).error, "invalid_grant");
  } finally {
    Date.now = realNow;
  }

  // ループバックのポート番号だけは登録と違っても認める
  const loopbackClient = await registerClientId(app, { redirect_uris: ["http://localhost/callback", REDIRECT_NO_PORT] });
  const loopbackRes = await riskAllow(app, loopbackClient, pk.challenge, "http://127.0.0.1:45678/callback", `${ORIGIN}/_mcp`);
  assert.equal(loopbackRes.status, 302);
  assert.ok(new URL(loopbackRes.headers.get("location")!).searchParams.get("code"));
  const differentHost = await app.request(
    `/_mcp/oauth/authorize${authorizeQuery(loopbackClient, pk.challenge, { redirect_uri: "http://localhost:45678/callback" })}`,
    {
      headers: { cookie: app.cookie },
    },
  );
  assert.equal(differentHost.status, 200, "localhost もループバックとしてポートを無視する");
});

async function riskAllow(app: TestApp, clientId: string, challenge: string, redirect: string, resource: string) {
  const q = `?${new URLSearchParams({
    response_type: "code",
    client_id: clientId,
    redirect_uri: redirect,
    code_challenge: challenge,
    code_challenge_method: "S256",
    resource,
    state: "loop",
  })}`;
  const page = await app.request(`/_mcp/oauth/authorize${q}`, { headers: { cookie: app.cookie } });
  assert.equal(page.status, 200);
  const form = hiddenFields(await page.text());
  form.set("decision", "allow");
  return app.request("/_mcp/oauth/authorize", {
    method: "POST",
    headers: { cookie: app.cookie, origin: ORIGIN, "content-type": "application/x-www-form-urlencoded" },
    body: form.toString(),
  });
}

test("OAuth のトークンは /_mcp でだけ使え、resource が違うと断る", async (t) => {
  const app = await setup(t);
  const { tokens, clientId } = await issueTokens(app, app.cookie);
  const m = mcp(app);
  const { sessionId } = await m.initialize(tokens.access_token);

  // /_api/deploy・git・管理画面の API では使えない
  const deploy = await fetch(`${app.base}/_api/deploy`, {
    method: "POST",
    headers: { authorization: `Bearer ${tokens.access_token}`, "x-kanzume-site": "nope" },
    body: "x",
  });
  assert.equal(deploy.status, 401);
  const git = await fetch(`${app.base}/_git/nope.git/info/refs?service=git-upload-pack`, {
    headers: { authorization: `Basic ${Buffer.from(`x:${tokens.access_token}`).toString("base64")}` },
  });
  assert.equal(git.status, 401);
  const admin = await fetch(`${app.base}/_admin/kanzume/api/overview`, { headers: { authorization: `Bearer ${tokens.access_token}` } });
  assert.equal(admin.status, 401);
  const ok = await m.rpc(tokens.access_token, sessionId, { jsonrpc: "2.0", id: 2, method: "ping" });
  assert.equal(ok.res.status, 200);

  // resource が違う認可・トークン要求は断る
  const pk = pkce();
  const badAuthorize = await app.request(`/_mcp/oauth/authorize${authorizeQuery(clientId, pk.challenge, { resource: `${ORIGIN}/other` })}`, {
    headers: { cookie: app.cookie },
  });
  assert.equal(badAuthorize.status, 400);
  const query = authorizeQuery(clientId, pk.challenge);
  const back = await allow(app, app.cookie, query);
  const code = back.searchParams.get("code")!;
  const badToken = await tokenRequest(app, {
    grant_type: "authorization_code",
    code,
    code_verifier: pk.verifier,
    client_id: clientId,
    redirect_uri: REDIRECT,
    resource: `${ORIGIN}/other`,
  });
  assert.equal(badToken.status, 400);
  assert.equal((await badToken.json()).error, "invalid_grant");

  // 更新でも resource が違えば断る
  const badRefresh = await tokenRequest(app, {
    grant_type: "refresh_token",
    refresh_token: tokens.refresh_token,
    client_id: clientId,
    resource: `${ORIGIN}/other`,
  });
  assert.equal((await badRefresh.json()).error, "invalid_grant");

  // 発行したときの resource と今のオリジンが違えば、既存のトークンも使えない
  await app.state.setDomain("other.test");
  const wrongOrigin = await m.rpc(tokens.access_token, sessionId, { jsonrpc: "2.0", id: 3, method: "ping" }, { "x-forwarded-host": "other.test" });
  assert.equal(wrongOrigin.res.status, 401);
});

test("権限は保存せず今のユーザーから求め、降格・サイトから外す・接続の取り消し・ユーザー削除がすぐ効く", async (t) => {
  const app = await setup(t);
  const m = mcp(app);
  await app.sites.ensure("shop");
  await app.sites.ensure("other");
  const member = await app.state.createUser("参加者", "member", ["shop"]);
  const memberCookie = `kanzume_session=${await app.state.createSession(member.id)}`;
  const { tokens } = await issueTokens(app, memberCookie);

  // メンバーは参加しているサイトだけ
  const { sessionId } = await m.initialize(tokens.access_token);
  const listed = await m.callTool(tokens.access_token, sessionId, "list_sites");
  assert.deepEqual(
    listed.data.sites.map((x: { name: string }) => x.name),
    ["shop"],
  );
  const create = await m.callTool(tokens.access_token, sessionId, "create_site", { name: "new-site" });
  assert.equal(create.isError, true);
  const other = await m.callTool(tokens.access_token, sessionId, "deploy_site", { site: "other", files: [{ path: "index.html", content: "x" }] });
  assert.equal(other.isError, true);
  const shop = await m.callTool(tokens.access_token, sessionId, "deploy_site", { site: "shop", files: [{ path: "index.html", content: "v1" }] });
  assert.equal(shop.isError, false, shop.isError ? shop.error : "");

  // サイトから外すと、次のリクエストから見えなくなる
  await app.state.updateUser(member.id, { removeSite: "shop" });
  const afterRemove = await m.callTool(tokens.access_token, sessionId, "list_sites");
  assert.deepEqual(afterRemove.data.sites, []);
  const deployAfterRemove = await m.callTool(tokens.access_token, sessionId, "deploy_site", {
    site: "shop",
    confirm: true,
    files: [{ path: "index.html", content: "v2" }],
  });
  assert.equal(deployAfterRemove.isError, true);

  // 順番待ちのあとと反映の直前の権限確認（tokenGuard）も OAuth で効く
  await app.state.updateUser(member.id, { addSite: "shop" });
  let release!: () => void;
  const held = new Promise<void>((r) => (release = r));
  const exclusive = app.deployer.exclusive("shop", () => held);
  const pending = m.callTool(tokens.access_token, sessionId, "deploy_site", {
    site: "shop",
    confirm: true,
    files: [{ path: "index.html", content: "v3" }],
  });
  await sleep(150);
  await app.state.updateUser(member.id, { removeSite: "shop" });
  release();
  await exclusive;
  const guarded = await pending;
  assert.equal(guarded.isError, true);
  assert.match(guarded.error, /扱えなくなった/);
  assert.equal(app.sites.get("shop")!.get()?.manifest.name, "shop");

  // 降格は isAdminToken と次のリクエストにすぐ効く
  await app.state.createUser("別の管理者", "admin");
  const adminId = app.state.setupUserId;
  const adminLeader = await issueTokens(app, app.cookie);
  const adminSession = (await m.initialize(adminLeader.tokens.access_token)).sessionId;
  await app.state.updateUser(adminId, { role: "member" });
  const demotedCreate = await m.callTool(adminLeader.tokens.access_token, adminSession, "create_site", { name: "demoted-site" });
  assert.equal(demotedCreate.isError, true);
  assert.match(demotedCreate.error, /管理者/);
  assert.equal(app.sites.has("demoted-site"), false);
  await app.state.updateUser(adminId, { role: "admin" });
  const promotedCreate = await m.callTool(adminLeader.tokens.access_token, adminSession, "create_site", { name: "promoted-ok" });
  assert.equal(promotedCreate.isError, false, promotedCreate.isError ? promotedCreate.error : "");

  // 順番待ちの後の isAdminToken: 大きな本文を受け取って intake を待っている間に降格したら作らない
  let releaseIntake!: () => void;
  const heldIntake = new Promise<void>((r) => (releaseIntake = r));
  const holding = app.deployer.intake(() => heldIntake);
  const pendingCreate = m.callTool(adminLeader.tokens.access_token, adminSession, "create_and_deploy_site", {
    name: "demoted-in-wait",
    files: [{ path: "index.html", content: "x" }],
  });
  await sleep(150);
  await app.state.updateUser(adminId, { role: "member" });
  releaseIntake();
  await holding;
  const demotedInWait = await pendingCreate;
  assert.equal(demotedInWait.isError, true);
  assert.match(demotedInWait.error, /管理者/);
  assert.equal(app.sites.has("demoted-in-wait"), false);
  await app.state.updateUser(adminId, { role: "admin" });

  // 受信後の再認証: 本文を受け取っている間に接続を取り消すと 401
  const listBody = JSON.stringify({ jsonrpc: "2.0", id: 20, method: "tools/call", params: { name: "list_sites", arguments: {} } });
  const url = new URL(app.base);
  const req = http.request({
    hostname: url.hostname,
    port: Number(url.port),
    path: "/_mcp",
    method: "POST",
    headers: {
      authorization: `Bearer ${adminLeader.tokens.access_token}`,
      "content-type": "application/json",
      accept: "application/json, text/event-stream",
      "mcp-session-id": adminSession,
      "content-length": String(Buffer.byteLength(listBody)),
    },
  });
  const response = new Promise<{ status: number; body: string }>((resolve, reject) => {
    req.on("response", (res) => {
      const chunks: Buffer[] = [];
      res.on("data", (c) => chunks.push(c));
      res.on("end", () => resolve({ status: res.statusCode ?? 0, body: Buffer.concat(chunks).toString("utf8") }));
    });
    req.on("error", reject);
  });
  response.catch(() => {});
  req.write(listBody.slice(0, 8));
  await sleep(100);
  const list = (await (await app.adminApi("/oauth-connections")).json()) as { connections: { id: string }[] };
  // 管理者の接続は 2 つ（adminLeader と、さきほどの member 接続は member のもの）
  const adminConn = list.connections.find((c) => c.id)!.id;
  await app.state.revokeOAuthConnection(adminId, adminConn);
  req.end(listBody.slice(8));
  const afterBody = await response;
  assert.equal(afterBody.status, 401);

  // 設定からの取り消しで一覧から消え、監査ログに残る
  const memberList = (await (await app.request("/_admin/kanzume/api/oauth-connections", { headers: { cookie: memberCookie } }, ROOT)).json()) as {
    connections: { id: string }[];
  };
  assert.equal(memberList.connections.length, 1);
  const revoked = await app.request(
    `/_admin/kanzume/api/oauth-connections/${memberList.connections[0].id}`,
    { method: "DELETE", headers: { cookie: memberCookie, origin: ORIGIN } },
    ROOT,
  );
  assert.equal(revoked.status, 200);
  const afterRevoke = await fetch(`${app.base}/_mcp`, {
    method: "POST",
    headers: { authorization: `Bearer ${tokens.access_token}`, "content-type": "application/json", "mcp-session-id": sessionId },
    body: "{}",
  });
  assert.equal(afterRevoke.status, 401);
  const audit = (await (await app.adminApi("/security/events?limit=200")).json()) as { events: { type: string; target: string }[] };
  assert.ok(audit.events.some((e) => e.type === "oauth.revoke" && e.target === `oauth:${memberList.connections[0].id}`));
  // ユーザーを消すと、その人の接続も消える
  const otherMember = await app.state.createUser("消す人", "member", ["other"]);
  const otherCookie = `kanzume_session=${await app.state.createSession(otherMember.id)}`;
  const otherTokens = (await issueTokens(app, otherCookie)).tokens;
  assert.equal(app.state.oauthConnectionsOf(otherMember.id).length, 1);
  const deleteUser = await app.adminApi(`/users/${otherMember.id}`, "DELETE");
  assert.equal(deleteUser.status, 200);
  assert.equal(app.state.oauthConnectionsOf(otherMember.id).length, 0);
  const afterUserDelete = await m.post(otherTokens.access_token, { jsonrpc: "2.0", id: 1, method: "initialize", params: {} });
  assert.equal(afterUserDelete.status, 401);
  assert.equal(JSON.stringify(readAdminJson(app)).includes(otherMember.id), false);
});

test("更新用トークンは入れ替わり、使い回されたらその接続を取り消す。トークンはハッシュだけを保存する", async (t) => {
  const app = await setup(t);
  await app.sites.ensure("selftest");
  const { tokens, clientId } = await issueTokens(app, app.cookie);
  const m = mcp(app);
  const { sessionId } = await m.initialize(tokens.access_token);

  const refreshed = await tokenRequest(app, { grant_type: "refresh_token", refresh_token: tokens.refresh_token, client_id: clientId });
  assert.equal(refreshed.status, 200, await refreshed.clone().text());
  const next = (await refreshed.json()) as Tokens;
  assert.notEqual(next.refresh_token, tokens.refresh_token);
  assert.notEqual(next.access_token, tokens.access_token);
  assert.equal(next.expires_in, 3600);
  const ping = await m.rpc(next.access_token, sessionId, { jsonrpc: "2.0", id: 2, method: "ping" });
  assert.equal(ping.res.status, 200);

  // 古い更新用トークンの使い回しを検知したら、その接続を取り消す
  const reused = await tokenRequest(app, { grant_type: "refresh_token", refresh_token: tokens.refresh_token, client_id: clientId });
  assert.equal(reused.status, 400);
  assert.equal((await reused.json()).error, "invalid_grant");
  const afterReuse = await m.rpc(next.access_token, sessionId, { jsonrpc: "2.0", id: 3, method: "ping" });
  assert.equal(afterReuse.res.status, 401);
  assert.equal(app.state.oauthConnectionsOf(app.state.setupUserId).length, 0);
  const saved = fs.readFileSync(path.join(app.dataDir, "admin.json"), "utf8");
  assert.equal(saved.includes(tokens.refresh_token), false);
  assert.equal(saved.includes(next.refresh_token), false);
  assert.equal(saved.includes(tokens.access_token), false);
  assert.equal(saved.includes(next.access_token), false);
  const events = (await (await app.adminApi("/security/events?limit=200")).json()) as { events: { type: string; detail: Record<string, unknown> }[] };
  const reuse = events.events.find((e) => e.type === "oauth.token.reuse");
  assert.ok(reuse);
  assert.equal(reuse.detail.client, "Claude Code");
});

test("MCP のセッションは OAuth の接続に結びつき、アクセストークンが更新されても切れない", async (t) => {
  const app = await setup(t);
  const m = mcp(app);
  const a = await issueTokens(app, app.cookie);
  const b = await issueTokens(app, app.cookie);
  const { sessionId: sessionA } = await m.initialize(a.tokens.access_token);

  const refreshed = await tokenRequest(app, { grant_type: "refresh_token", refresh_token: a.tokens.refresh_token, client_id: a.clientId });
  assert.equal(refreshed.status, 200);
  const nextA = (await refreshed.json()) as Tokens;
  const sameConnection = await m.rpc(nextA.access_token, sessionA, { jsonrpc: "2.0", id: 2, method: "tools/list" });
  assert.equal(sameConnection.res.status, 200, "同じ接続の新しいアクセストークンなら同じセッションを使える");

  // 別の接続・個人トークンのセッションは使えない
  assert.equal((await m.rpc(b.tokens.access_token, sessionA, { jsonrpc: "2.0", id: 3, method: "tools/list" })).res.status, 404);
  assert.equal((await m.rpc(app.token, sessionA, { jsonrpc: "2.0", id: 4, method: "tools/list" })).res.status, 404);
  const { sessionId: sessionB } = await m.initialize(b.tokens.access_token);
  assert.equal((await m.rpc(a.tokens.access_token, sessionB, { jsonrpc: "2.0", id: 5, method: "tools/list" })).res.status, 404);
  const del = await app.request("/_mcp", { method: "DELETE", headers: { authorization: `Bearer ${nextA.access_token}`, "mcp-session-id": sessionA } });
  assert.equal(del.status, 204);
});

test("ログインなしで呼べる登録・トークンの口で、保存データやメモリを際限なく増やさない", async (t) => {
  const app = await setup(t);
  const before = fs.readFileSync(path.join(app.dataDir, "admin.json"), "utf8");
  const ids = new Set<string>();
  for (let i = 0; i < 30; i++) {
    const res = await registerClient(app, { client_name: `client-${i}`, redirect_uris: [REDIRECT] });
    assert.equal(res.status, 201);
    ids.add(((await res.json()) as { client_id: string }).client_id);
  }
  assert.equal(ids.size, 30, "登録は保存しない署名付きの値なので、毎回別の値になる");
  assert.equal((await registerClient(app, { client_name: "x".repeat(10000) })).status, 201, "名前は切り詰める");
  assert.equal((await app.request("/_mcp/oauth/register", { method: "POST", headers: { "content-type": "application/json" }, body: "{broken" })).status, 400);
  for (let i = 0; i < 20; i++) {
    const code = await tokenRequest(app, {
      grant_type: "authorization_code",
      code: `bogus-${i}`,
      code_verifier: "x".repeat(43),
      client_id: "kzc_nope",
      redirect_uri: REDIRECT,
      resource: `${ORIGIN}/_mcp`,
    });
    assert.equal(code.status, 400);
    const refresh = await tokenRequest(app, { grant_type: "refresh_token", refresh_token: `bogus-${i}`, client_id: "kzc_nope" });
    assert.equal(refresh.status, 400);
  }
  const after = fs.readFileSync(path.join(app.dataDir, "admin.json"), "utf8");
  assert.equal(after, before, "登録や失敗したトークン要求では admin.json を書き換えない");
  assert.equal(readAdminJson(app).oauthConnections.length, 0);
});

test("401 に resource_metadata を付け、/.well-known は /_mcp に対応するパスだけを Kanzume が受ける", async (t) => {
  const app = await setup(t);
  // ルートの Worker とサイトの Worker が自分で OAuth のメタデータを返す
  const rootWorker = tarGz(t, {
    "wrangler.jsonc": JSON.stringify({ name: "home", main: "index.js" }),
    ...toCjs(t, { "worker/index.js": `export default { fetch(req) { return new Response("root:" + new URL(req.url).pathname); } };` }),
  });
  assert.equal((await app.deploy(rootWorker, { site: "home" })).status, 200);
  await app.sites.setRoot("home");
  const blogWorker = tarGz(t, {
    "wrangler.jsonc": JSON.stringify({ name: "blog", main: "index.js" }),
    ...toCjs(t, {
      "worker/index.js": `export default { fetch(req) { return new Response("blog:" + new URL(req.url).pathname + ":" + (req.headers.get("authorization") ?? "none")); } };`,
    }),
  });
  assert.equal((await app.deploy(blogWorker, { site: "blog" })).status, 200);

  const unauth = await app.request("/_mcp", { method: "POST" });
  assert.equal(unauth.status, 401);
  assert.equal(unauth.headers.get("www-authenticate"), `Bearer resource_metadata="${ORIGIN}/.well-known/oauth-protected-resource/_mcp"`);
  const invalid = await app.request("/_mcp", { method: "POST", headers: { authorization: "Bearer wrong" } });
  assert.equal(invalid.status, 401);
  assert.equal(
    invalid.headers.get("www-authenticate"),
    `Bearer error="invalid_token", resource_metadata="${ORIGIN}/.well-known/oauth-protected-resource/_mcp"`,
  );

  const prm = await (await app.request("/.well-known/oauth-protected-resource/_mcp")).json();
  assert.deepEqual(prm, {
    resource: `${ORIGIN}/_mcp`,
    authorization_servers: [`${ORIGIN}/_mcp/oauth`],
    bearer_methods_supported: ["header"],
    resource_name: "Kanzume MCP",
  });
  const asMeta = (await (await app.request("/.well-known/oauth-authorization-server/_mcp/oauth")).json()) as Record<string, unknown>;
  assert.equal(asMeta.issuer, `${ORIGIN}/_mcp/oauth`);
  assert.equal(asMeta.authorization_endpoint, `${ORIGIN}/_mcp/oauth/authorize`);
  assert.equal(asMeta.token_endpoint, `${ORIGIN}/_mcp/oauth/token`);
  assert.equal(asMeta.registration_endpoint, `${ORIGIN}/_mcp/oauth/register`);
  assert.deepEqual(asMeta.response_types_supported, ["code"]);
  assert.deepEqual(asMeta.grant_types_supported, ["authorization_code", "refresh_token"]);
  assert.deepEqual(asMeta.code_challenge_methods_supported, ["S256"]);
  assert.deepEqual(asMeta.token_endpoint_auth_methods_supported, ["none"]);

  // 対応しない /.well-known/ は、ルートの Worker が自分で受ける
  for (const p of [
    "/.well-known/oauth-protected-resource",
    "/.well-known/oauth-authorization-server",
    "/.well-known/other",
    "/.well-known/oauth-protected-resource/other",
  ]) {
    const text = await (await app.site(ROOT, p)).text();
    assert.equal(text, `root:${p}`, p);
  }
  // サイトの Worker にも渡す（Kanzume のメタデータのパスとぶつからない）
  assert.equal(await (await app.site(`blog.${ROOT}`, "/.well-known/oauth-protected-resource")).text(), "blog:/.well-known/oauth-protected-resource:none");

  // サイトの Worker 自身が OAuth のメタデータを持つ場合の邪魔をしない（サイトのホストの /.well-known は Worker へ）
  assert.equal(
    await (await app.site(`blog.${ROOT}`, "/.well-known/oauth-protected-resource/_mcp")).text(),
    "blog:/.well-known/oauth-protected-resource/_mcp:none",
  );

  // トークンが付くパスはサイトの Worker に流さない
  const siteMcp = await app.site(`blog.${ROOT}`, "/_mcp", { method: "POST", headers: { authorization: "Bearer site-secret" } });
  assert.equal(siteMcp.status, 401);
  assert.doesNotMatch(await siteMcp.text(), /site-secret/);
  const siteOAuth = await app.site(`blog.${ROOT}`, "/_mcp/oauth/token", { method: "POST", headers: { authorization: "Bearer site-secret" } });
  assert.equal(siteOAuth.status, 404);
  assert.doesNotMatch(await siteOAuth.text(), /site-secret/);
  const siteDeploy = await app.site(`blog.${ROOT}`, "/_api/deploy", { method: "POST", headers: { authorization: "Bearer site-secret" } });
  assert.equal(siteDeploy.status, 401);
  assert.doesNotMatch(await siteDeploy.text(), /site-secret/);
});

test("KANZUME_ORIGIN を優先し、Host を細工しても別のオリジンを案内しない", async (t) => {
  const origin = "https://kanzume.example";
  const app = await setup(t, { KANZUME_ORIGIN: origin });
  const at = (p: string, init: RequestInit = {}, host = "kanzume.example", proto = "https") =>
    fetch(`${app.base}${p}`, { redirect: "manual", ...init, headers: { "x-forwarded-host": host, "x-forwarded-proto": proto, ...(init.headers ?? {}) } });

  const unauth = await at("/_mcp", { method: "POST" }, "evil.example");
  assert.equal(unauth.status, 401);
  assert.equal(unauth.headers.get("www-authenticate"), `Bearer resource_metadata="${origin}/.well-known/oauth-protected-resource/_mcp"`);

  const evilMeta = await at("/.well-known/oauth-protected-resource/_mcp", {}, "evil.example");
  assert.equal(evilMeta.status, 404);
  const prm = await (await at("/.well-known/oauth-protected-resource/_mcp")).json();
  assert.equal(prm.resource, `${origin}/_mcp`);
  assert.deepEqual(prm.authorization_servers, [`${origin}/_mcp/oauth`]);
  const asMeta = (await (await at("/.well-known/oauth-authorization-server/_mcp/oauth")).json()) as Record<string, string>;
  assert.equal(asMeta.issuer, `${origin}/_mcp/oauth`);
  assert.equal(asMeta.authorization_endpoint, `${origin}/_mcp/oauth/authorize`);
  assert.match(asMeta.token_endpoint, /^https:\/\/kanzume\.example\//);

  const reg = await at("/_mcp/oauth/register", {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ client_name: "Claude Code", redirect_uris: [REDIRECT] }),
  });
  assert.equal(reg.status, 201);
  const { client_id } = (await reg.json()) as { client_id: string };
  const { challenge } = pkce();
  const query = authorizeQuery(client_id, challenge, { resource: `${origin}/_mcp` });
  const redirect = await at(`/_mcp/oauth/authorize${query}`, {}, "evil.example");
  assert.equal(redirect.status, 302);
  const location = new URL(redirect.headers.get("location")!);
  assert.equal(location.origin, origin);
  assert.equal(location.pathname, "/_mcp/oauth/authorize");
});

test("ルートドメインの要求ではドメインとプロトコルで URL を作り、別ホストの管理画面の要求ではそのホストを使う", async (t) => {
  const app = await setup(t);
  const at = (p: string, init: RequestInit = {}, host = ROOT, proto = "https") =>
    fetch(`${app.base}${p}`, { redirect: "manual", ...init, headers: { "x-forwarded-host": host, "x-forwarded-proto": proto, ...(init.headers ?? {}) } });
  const rootUnauth = await at("/_mcp", { method: "POST" });
  assert.equal(rootUnauth.status, 401);
  assert.equal(rootUnauth.headers.get("www-authenticate"), `Bearer resource_metadata="https://${ROOT}/.well-known/oauth-protected-resource/_mcp"`);
  const rootPrm = (await (await at("/.well-known/oauth-protected-resource/_mcp")).json()) as Record<string, unknown>;
  assert.equal(rootPrm.resource, `https://${ROOT}/_mcp`);

  const otherUnauth = await at("/_mcp", { method: "POST" }, "admin.example.test");
  assert.equal(otherUnauth.status, 401);
  assert.equal(otherUnauth.headers.get("www-authenticate"), 'Bearer resource_metadata="https://admin.example.test/.well-known/oauth-protected-resource/_mcp"');
  const otherPrm = (await (await at("/.well-known/oauth-protected-resource/_mcp", {}, "admin.example.test")).json()) as Record<string, unknown>;
  assert.equal(otherPrm.resource, "https://admin.example.test/_mcp");
  assert.deepEqual(otherPrm.authorization_servers, ["https://admin.example.test/_mcp/oauth"]);
});

function selfSignedCert(t: TestContext): { key: Buffer; cert: Buffer } {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "kanzume-oauth-cert-"));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const keyPath = path.join(dir, "key.pem");
  const certPath = path.join(dir, "cert.pem");
  execFileSync(
    "openssl",
    [
      "req",
      "-x509",
      "-newkey",
      "rsa:2048",
      "-nodes",
      "-keyout",
      keyPath,
      "-out",
      certPath,
      "-days",
      "1",
      "-subj",
      "/CN=localhost",
      "-addext",
      "subjectAltName=DNS:localhost",
      "-addext",
      "basicConstraints=critical,CA:TRUE",
    ],
    { stdio: "pipe" },
  );
  return { key: fs.readFileSync(keyPath), cert: fs.readFileSync(certPath) };
}

async function startHttpsServer(t: TestContext, creds: { key: Buffer; cert: Buffer }, handler: http.RequestListener) {
  const server = https.createServer(creds, handler);
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", () => resolve()));
  t.after(() => {
    server.closeAllConnections?.();
    server.close();
  });
  return { server, url: new URL(`https://localhost:${(server.address() as { port: number }).port}/client.json`) };
}

test("httpsGetPinned は全体の期限で打ち切り、少しずつ送り続ける本文でも5秒を超えて続かない", async (t) => {
  const creds = selfSignedCert(t);
  let writes = 0;
  let closed = false;
  let timer: NodeJS.Timeout | undefined;
  const { url } = await startHttpsServer(t, creds, (_req, res) => {
    res.writeHead(200, { "content-type": "application/json" });
    res.write("{");
    timer = setInterval(() => {
      writes++;
      if (!res.destroyed) res.write(" ");
    }, 25);
    res.on("close", () => {
      if (timer) clearInterval(timer);
      closed = true;
    });
  });
  t.after(() => clearInterval(timer));
  const started = Date.now();
  const result = await Promise.race([httpsGetPinned(url, "127.0.0.1", 4, { ca: creds.cert, timeoutMs: 250 }), sleep(2500).then(() => "hung" as const)]);
  const elapsed = Date.now() - started;
  assert.equal(result, null, "全体の期限で打ち切る");
  assert.ok(elapsed >= 150 && elapsed < 1500, `elapsed=${elapsed}`);
  for (let i = 0; i < 50 && !closed; i++) await sleep(20);
  assert.equal(closed, true, "打ち切ったら接続を閉じる");
  assert.ok(writes >= 2, `少しずつ届いていた (writes=${writes})`);
});

test("httpsGetPinned は 200 以外の応答を読み続けずに閉じ、証明書の検証も緩めない", async (t) => {
  const creds = selfSignedCert(t);
  let closed = false;
  let timer: NodeJS.Timeout | undefined;
  const { url } = await startHttpsServer(t, creds, (_req, res) => {
    res.writeHead(404, { "content-type": "application/json" });
    res.write("{");
    res.flushHeaders();
    timer = setInterval(() => {
      if (!res.destroyed) res.write(" ");
    }, 20);
    res.on("close", () => {
      if (timer) clearInterval(timer);
      closed = true;
    });
  });
  t.after(() => clearInterval(timer));

  const untrusted = await Promise.race([httpsGetPinned(url, "127.0.0.1", 4, { timeoutMs: 500 }), sleep(1500).then(() => "hung" as const)]);
  assert.equal(untrusted, null, "自己署名の証明書は既定の CA では通さない（検証を緩めない）");

  const started = Date.now();
  const result = await Promise.race([httpsGetPinned(url, "127.0.0.1", 4, { ca: creds.cert, timeoutMs: 2000 }), sleep(1500).then(() => "hung" as const)]);
  const elapsed = Date.now() - started;
  assert.notEqual(result, "hung", "404 の本文を待ち続けずに返す");
  assert.ok(elapsed < 800, `elapsed=${elapsed}`);
  assert.equal((result as { status: number }).status, 404);
  assert.equal((result as { body: Buffer | null }).body, null);
  for (let i = 0; i < 50 && !closed; i++) await sleep(20);
  assert.equal(closed, true, "200 以外の応答は読み続けず接続を閉じる");
});

const DELAYED_CIMD = "https://client.example/oauth/delayed.json";
function cimdResponse(clientId = DELAYED_CIMD, name = "待つクライアント"): Response {
  return new Response(JSON.stringify({ client_id: clientId, client_name: name, redirect_uris: [REDIRECT], token_endpoint_auth_method: "none" }), {
    status: 200,
    headers: { "content-type": "application/json", "cache-control": "no-store" },
  });
}
function deferredResponse() {
  let resolve!: (value: Response) => void;
  const promise = new Promise<Response>((r) => {
    resolve = r;
  });
  return { promise, resolve };
}
async function waitForPending(pending: { resolve: (value: Response) => void }[]) {
  for (let i = 0; i < 100 && pending.length === 0; i++) await sleep(10);
  assert.equal(pending.length, 1, "CIMD の取得が始まっている");
}

test("GET の許可画面は取得を待つ間のセッションを見直し、切れていればログインへ戻す", async (t) => {
  const pending: { resolve: (value: Response) => void }[] = [];
  const oauthFetch: typeof fetch = async () => {
    const d = deferredResponse();
    pending.push(d);
    return d.promise;
  };
  const app = await setup(t, {}, { oauthFetch });
  const query = authorizeQuery(DELAYED_CIMD, pkce().challenge);
  const pendingResponse = app.request(`/_mcp/oauth/authorize${query}`, { headers: { cookie: app.cookie } });
  await waitForPending(pending);
  const sessionId = app.cookie.slice("kanzume_session=".length);
  await app.state.removeSession(sessionId);
  pending[0].resolve(cimdResponse());
  const res = await pendingResponse;
  assert.equal(res.status, 302);
  assert.match(res.headers.get("location") ?? "", /\/_admin\/kanzume\?next=/);
});

test("GET の許可画面は取得を待ったあとのセッションで表示する", async (t) => {
  const pending: { resolve: (value: Response) => void }[] = [];
  const oauthFetch: typeof fetch = async () => {
    const d = deferredResponse();
    pending.push(d);
    return d.promise;
  };
  const app = await setup(t, {}, { oauthFetch });
  const other = await app.state.createUser("後の担当者", "member", []);
  const original = app.state.sessionUser.bind(app.state);
  let switched = false;
  app.state.sessionUser = (id, options) => (switched ? other : original(id, options));
  try {
    const query = authorizeQuery(DELAYED_CIMD, pkce().challenge);
    const pendingResponse = app.request(`/_mcp/oauth/authorize${query}`, { headers: { cookie: app.cookie } });
    await waitForPending(pending);
    switched = true;
    pending[0].resolve(cimdResponse());
    const res = await pendingResponse;
    assert.equal(res.status, 200);
    const html = await res.text();
    assert.match(html, /後の担当者/);
    assert.match(html, /参加しているサイトはありません/);
    assert.doesNotMatch(html, /すべてのサイト/);
  } finally {
    app.state.sessionUser = original;
  }
});

test("POST の許可は取得を待つ間にログアウト・ユーザー削除・別のユーザーに変わったらコードを出さない", async (t) => {
  const create = async (member: boolean) => {
    const pending: { resolve: (value: Response) => void }[] = [];
    let immediate = true;
    const oauthFetch: typeof fetch = async () => {
      if (immediate) return cimdResponse();
      const d = deferredResponse();
      pending.push(d);
      return d.promise;
    };
    const app = await setup(t, {}, { oauthFetch });
    let cookie = app.cookie;
    let userId = app.state.setupUserId;
    if (member) {
      const user = await app.state.createUser("消す人", "member", []);
      userId = user.id;
      cookie = `kanzume_session=${await app.state.createSession(user.id)}`;
    }
    return {
      app,
      pending,
      setDeferred: () => {
        immediate = false;
      },
      cookie,
      sessionId: cookie.slice("kanzume_session=".length),
      userId,
    };
  };
  const startPost = async (ctx: Awaited<ReturnType<typeof create>>) => {
    const pk = pkce();
    const query = authorizeQuery(DELAYED_CIMD, pk.challenge);
    const page = await ctx.app.request(`/_mcp/oauth/authorize${query}`, { headers: { cookie: ctx.cookie } });
    assert.equal(page.status, 200);
    const form = hiddenFields(await page.text());
    form.set("decision", "allow");
    ctx.setDeferred();
    const pendingResponse = ctx.app.request("/_mcp/oauth/authorize", {
      method: "POST",
      headers: { cookie: ctx.cookie, origin: ORIGIN, "content-type": "application/x-www-form-urlencoded" },
      body: form.toString(),
    });
    for (let i = 0; i < 100 && ctx.pending.length === 0; i++) await sleep(10);
    assert.equal(ctx.pending.length, 1);
    return { pendingResponse, verifier: pk.verifier };
  };

  // ログアウト
  {
    const ctx = await create(false);
    const { pendingResponse } = await startPost(ctx);
    await ctx.app.state.removeSession(ctx.sessionId);
    ctx.pending[0].resolve(cimdResponse());
    const res = await pendingResponse;
    assert.equal(res.status, 401);
    assert.equal(res.headers.get("location"), null);
  }

  // ユーザー削除
  {
    const ctx = await create(true);
    const { pendingResponse } = await startPost(ctx);
    await ctx.app.state.removeUser(ctx.userId);
    ctx.pending[0].resolve(cimdResponse());
    const res = await pendingResponse;
    assert.equal(res.status, 401);
    assert.equal(res.headers.get("location"), null);
  }

  // 別のユーザーに変わっていた
  {
    const ctx = await create(false);
    const { pendingResponse } = await startPost(ctx);
    const other = await ctx.app.state.createUser("別の管理者", "admin");
    const original = ctx.app.state.sessionUser.bind(ctx.app.state);
    ctx.app.state.sessionUser = () => other;
    try {
      ctx.pending[0].resolve(cimdResponse());
      const res = await pendingResponse;
      assert.equal(res.status, 401);
      assert.equal(res.headers.get("location"), null);
    } finally {
      ctx.app.state.sessionUser = original;
    }
  }
});

test("管理画面を別ホストで開く構成（state.domain=example.com / admin.example.com）では、MCP の OAuth がそのホストを指し、一連の接続が通る", {
  timeout: 30000,
}, async (t) => {
  const app = await startApp(t);
  await app.state.setDomain("example.com");
  const ADMIN_HOST = "admin.example.com";
  const ADMIN_ORIGIN = `https://${ADMIN_HOST}`;
  const at = (p: string, init: RequestInit = {}, host = ADMIN_HOST) =>
    fetch(`${app.base}${p}`, {
      redirect: "manual",
      ...init,
      headers: { "x-forwarded-host": host, "x-forwarded-proto": "https", ...(init.headers ?? {}) },
    });
  const jsonPost = (p: string, body: unknown, headers: Record<string, string> = {}) =>
    at(p, { method: "POST", headers: { "content-type": "application/json", ...headers }, body: JSON.stringify(body) });

  // 401 の案内先も metadata も、開いている管理画面のホストを指す
  const unauth = await at("/_mcp", { method: "POST" });
  assert.equal(unauth.status, 401);
  assert.equal(unauth.headers.get("www-authenticate"), `Bearer resource_metadata="${ADMIN_ORIGIN}/.well-known/oauth-protected-resource/_mcp"`);

  const prmRes = await at("/.well-known/oauth-protected-resource/_mcp");
  assert.equal(prmRes.status, 200);
  const prmText = await prmRes.text();
  assert.equal(prmText.includes("https://example.com"), false, "ルートドメインを指さない");
  assert.deepEqual(JSON.parse(prmText), {
    resource: `${ADMIN_ORIGIN}/_mcp`,
    authorization_servers: [`${ADMIN_ORIGIN}/_mcp/oauth`],
    bearer_methods_supported: ["header"],
    resource_name: "Kanzume MCP",
  });
  const asMetaRes = await at("/.well-known/oauth-authorization-server/_mcp/oauth");
  assert.equal(asMetaRes.status, 200);
  const asMetaText = await asMetaRes.text();
  assert.equal(asMetaText.includes("https://example.com"), false, "ルートドメインを指さない");
  const asMeta = JSON.parse(asMetaText) as Record<string, unknown>;
  assert.equal(asMeta.issuer, `${ADMIN_ORIGIN}/_mcp/oauth`);
  assert.equal(asMeta.authorization_endpoint, `${ADMIN_ORIGIN}/_mcp/oauth/authorize`);
  assert.equal(asMeta.token_endpoint, `${ADMIN_ORIGIN}/_mcp/oauth/token`);
  assert.equal(asMeta.registration_endpoint, `${ADMIN_ORIGIN}/_mcp/oauth/register`);
  assert.deepEqual(asMeta.protected_resources, [`${ADMIN_ORIGIN}/_mcp`]);

  // セットアップでパスキーを登録できる（rpID と検証の origin が管理画面のホスト）
  const regOptionsRes = await jsonPost("/_admin/kanzume/api/register/options", { setupToken: "setup" }, { origin: ADMIN_ORIGIN });
  assert.equal(regOptionsRes.status, 200, await regOptionsRes.clone().text());
  const regOptions = (await regOptionsRes.json()) as { challenge: string; rp: { id: string } };
  assert.equal(regOptions.rp.id, ADMIN_HOST);
  const key = new SoftAuthenticator();
  const regVerify = await jsonPost(
    "/_admin/kanzume/api/register/verify",
    { setupToken: "setup", response: key.create(regOptions, ADMIN_ORIGIN) },
    { origin: ADMIN_ORIGIN },
  );
  assert.equal(regVerify.status, 200, await regVerify.clone().text());

  // クライアント登録・未ログインの許可画面は管理画面のホストのログインへ
  const reg = await jsonPost("/_mcp/oauth/register", { client_name: "Claude Code", redirect_uris: [REDIRECT] });
  assert.equal(reg.status, 201, await reg.clone().text());
  const { client_id } = (await reg.json()) as { client_id: string };
  const pk = pkce();
  const query = authorizeQuery(client_id, pk.challenge, { resource: `${ADMIN_ORIGIN}/_mcp` });
  const toLogin = await at(`/_mcp/oauth/authorize${query}`);
  assert.equal(toLogin.status, 302);
  const loginLocation = new URL(toLogin.headers.get("location")!);
  assert.equal(loginLocation.origin, ADMIN_ORIGIN);
  assert.equal(loginLocation.pathname, "/_admin/kanzume");
  const next = loginLocation.searchParams.get("next")!;
  assert.equal(next, `/_mcp/oauth/authorize${query}`);
  assert.equal(new URL(next, ADMIN_ORIGIN).origin, ADMIN_ORIGIN, "ログイン後は同じホストの許可画面へ戻れる");

  // 管理画面のホストでログインし、__Host- のセッションで許可画面を開く
  const loginOptionsRes = await jsonPost("/_admin/kanzume/api/login/options", {}, { origin: ADMIN_ORIGIN });
  assert.equal(loginOptionsRes.status, 200);
  const loginOptions = (await loginOptionsRes.json()) as { challenge: string; rpId: string };
  assert.equal(loginOptions.rpId, ADMIN_HOST);
  const loginVerify = await jsonPost("/_admin/kanzume/api/login/verify", { response: key.get(loginOptions, ADMIN_ORIGIN) }, { origin: ADMIN_ORIGIN });
  assert.equal(loginVerify.status, 200, await loginVerify.clone().text());
  const setCookie = loginVerify.headers.get("set-cookie")!;
  assert.match(setCookie, /^__Host-kanzume_session=/);
  const cookie = setCookie.split(";")[0];
  const stateRes = await at("/_admin/kanzume/api/state", { headers: { cookie } });
  assert.equal(((await stateRes.json()) as { authenticated: boolean }).authenticated, true);

  const pageRes = await at(next, { headers: { cookie } });
  assert.equal(pageRes.status, 200, await pageRes.clone().text());
  const html = await pageRes.text();
  assert.equal(html.includes("https://example.com"), false, "許可画面はルートドメインを指さない");
  const form = hiddenFields(html);
  assert.equal(form.get("resource"), `${ADMIN_ORIGIN}/_mcp`);
  form.set("decision", "allow");
  const consentRes = await at("/_mcp/oauth/authorize", {
    method: "POST",
    headers: { cookie, origin: ADMIN_ORIGIN, "content-type": "application/x-www-form-urlencoded" },
    body: form.toString(),
  });
  assert.equal(consentRes.status, 302, await consentRes.clone().text());
  const back = new URL(consentRes.headers.get("location")!);
  assert.equal(`${back.origin}${back.pathname}`, REDIRECT);
  assert.equal(back.searchParams.get("state"), "st-1");
  assert.equal(back.searchParams.get("iss"), `${ADMIN_ORIGIN}/_mcp/oauth`);

  // トークン取得と /_mcp の initialize・tools/list
  const tokenRes = await at("/_mcp/oauth/token", {
    method: "POST",
    headers: { "content-type": "application/x-www-form-urlencoded" },
    body: new URLSearchParams({
      grant_type: "authorization_code",
      code: back.searchParams.get("code")!,
      code_verifier: pk.verifier,
      client_id,
      redirect_uri: REDIRECT,
      resource: `${ADMIN_ORIGIN}/_mcp`,
    }).toString(),
  });
  assert.equal(tokenRes.status, 200, await tokenRes.clone().text());
  const tokens = (await tokenRes.json()) as Tokens;

  const mcpPost = (token: string, body: unknown, sessionId?: string, host = ADMIN_HOST) =>
    at(
      "/_mcp",
      {
        method: "POST",
        headers: {
          authorization: `Bearer ${token}`,
          "content-type": "application/json",
          accept: "application/json, text/event-stream",
          ...(sessionId ? { "mcp-session-id": sessionId } : {}),
        },
        body: JSON.stringify(body),
      },
      host,
    );
  const initRes = await mcpPost(tokens.access_token, {
    jsonrpc: "2.0",
    id: 1,
    method: "initialize",
    params: { protocolVersion: "2025-06-18", capabilities: {}, clientInfo: { name: "test", version: "1" } },
  });
  assert.equal(initRes.status, 200, await initRes.clone().text());
  const sessionId = initRes.headers.get("mcp-session-id")!;
  assert.ok(sessionId);
  const init = (await initRes.json()) as RpcPayload;
  assert.equal(init.result.serverInfo.name, "kanzume");
  const initNote = await mcpPost(tokens.access_token, { jsonrpc: "2.0", method: "notifications/initialized" }, sessionId);
  assert.equal(initNote.status, 202);
  const listRes = await mcpPost(tokens.access_token, { jsonrpc: "2.0", id: 2, method: "tools/list" }, sessionId);
  assert.equal(listRes.status, 200, await listRes.clone().text());
  const listed = (await listRes.json()) as RpcPayload;
  assert.ok(listed.result.tools.some((tool: { name: string }) => tool.name === "list_sites"));

  // ツールが返すサイトの URL はルートドメインのまま
  await app.sites.ensure("blog");
  const callRes = await mcpPost(tokens.access_token, { jsonrpc: "2.0", id: 3, method: "tools/call", params: { name: "list_sites", arguments: {} } }, sessionId);
  assert.equal(callRes.status, 200, await callRes.clone().text());
  const call = (await callRes.json()) as RpcPayload;
  const sites = JSON.parse(call.result.content[0].text).sites as { name: string; url: string; subdomainUrl: string }[];
  assert.equal(sites[0].url, "https://blog.example.com/");
  assert.equal(sites[0].subdomainUrl, "https://blog.example.com/");

  // 別のホストの /_mcp では、発行したトークンは使えない
  for (const host of ["example.com", "other-admin.example.com"]) {
    const res = await mcpPost(
      tokens.access_token,
      { jsonrpc: "2.0", id: 4, method: "initialize", params: { protocolVersion: "2025-06-18", capabilities: {}, clientInfo: { name: "test", version: "1" } } },
      undefined,
      host,
    );
    assert.equal(res.status, 401, host);
    assert.equal(
      res.headers.get("www-authenticate"),
      `Bearer error="invalid_token", resource_metadata="https://${host}/.well-known/oauth-protected-resource/_mcp"`,
    );
  }

  // ルートドメイン・サイトのホストの扱いは従来どおり
  const rootPrm = (await (await at("/.well-known/oauth-protected-resource/_mcp", {}, "example.com")).json()) as Record<string, unknown>;
  assert.equal(rootPrm.resource, "https://example.com/_mcp");
  const blogWorker = tarGz(t, {
    "wrangler.jsonc": JSON.stringify({ name: "blog", main: "index.js" }),
    ...toCjs(t, {
      "worker/index.js": `export default { fetch(req) { return new Response("blog:" + new URL(req.url).pathname + ":" + (req.headers.get("authorization") ?? "none")); } };`,
    }),
  });
  assert.equal((await app.deploy(blogWorker, { site: "blog" })).status, 200);
  assert.equal(
    await (await at("/.well-known/oauth-protected-resource/_mcp", {}, "blog.example.com")).text(),
    "blog:/.well-known/oauth-protected-resource/_mcp:none",
  );
  const blogMcp = await at("/_mcp", { method: "POST" }, "blog.example.com");
  assert.equal(blogMcp.status, 401);
  assert.equal(blogMcp.headers.get("www-authenticate"), 'Bearer resource_metadata="https://example.com/.well-known/oauth-protected-resource/_mcp"');
  assert.equal((await at("/_mcp/oauth/token", { method: "POST" }, "blog.example.com")).status, 404);
});
