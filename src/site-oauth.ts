/**
 * ログインを必須にしたサイトを、ブラウザ以外（MCP クライアントなど）からも使えるようにする OAuth 2.1。
 * MCP の認可の仕様（Protected Resource Metadata・Authorization Server Metadata・Dynamic Client Registration・PKCE）に沿う。
 * - 認可画面はサイトのログイン（パスキー）のあとに出し、「許可する」を押した人のパスキーにトークンを結びつける
 * - クライアント・トークンはどれもサイトの秘密鍵で署名した値で、保存しない（ログインをやめて鍵が変わるか、パスキーを消すと使えなくなる）
 */
import { createHash, createHmac, randomBytes, timingSafeEqual } from "node:crypto";
import type { IncomingMessage, ServerResponse } from "node:http";
import { readBody, requestOrigin, sendJson } from "./http.ts";
import type { SiteAccess } from "./site-auth.ts";

export const OAUTH_PATH = "/_kanzume/oauth";
export const ACCESS_TOKEN_TTL = 60 * 60;
export const REFRESH_TOKEN_TTL = 30 * 24 * 60 * 60;
const CODE_TTL_MS = 60 * 1000;
const CONSENT_TTL_MS = 10 * 60 * 1000;
const RESOURCE_METADATA = "/.well-known/oauth-protected-resource";
const AS_METADATA = "/.well-known/oauth-authorization-server";

type Purpose = "client" | "access" | "refresh" | "consent";
interface ClientPayload {
  /** redirect_uris */
  r: string[];
  /** client_name */
  n: string;
}
interface TokenPayload {
  /** 許可したパスキーの ID */
  c: string;
  /** クライアント（client_id のハッシュ） */
  k: string;
  /** 期限（ミリ秒） */
  e: number;
}
interface ConsentPayload {
  c: string;
  /** 許可しようとしている認可リクエスト（パラメーターのハッシュ） */
  q: string;
  e: number;
}
interface PendingCode {
  site: string;
  client: string;
  redirectUri: string;
  challenge: string;
  credentialId: string;
  expires: number;
}
interface AuthorizeParams {
  clientId: string;
  client: ClientPayload;
  redirectUri: string;
  challenge: string;
  state: string | null;
}

const hash = (s: string) => createHash("sha256").update(s).digest("base64url");
const clientKey = (clientId: string) => hash(clientId).slice(0, 22);
// 用途ごとに署名する文字列を分け、サイトのログインの Cookie やほかの用途の値を取り違えて通さない
const mac = (secret: string, purpose: Purpose, site: string, body: string) =>
  createHmac("sha256", secret).update(`kanzume-oauth:${purpose}\n${site}\n${body}`).digest("base64url");
const safeEqual = (a: string, b: string) => {
  const x = Buffer.from(a);
  const y = Buffer.from(b);
  return x.length === y.length && timingSafeEqual(x, y);
};

function seal(access: SiteAccess, site: string, purpose: Purpose, payload: object): string {
  const body = Buffer.from(JSON.stringify(payload)).toString("base64url");
  return `${body}.${mac(access.secret, purpose, site, body)}`;
}

function unseal<T>(access: SiteAccess, site: string, purpose: Purpose, value: string): T | null {
  const [body, given, extra] = value.split(".");
  if (!body || !given || extra !== undefined || !safeEqual(given, mac(access.secret, purpose, site, body))) return null;
  try {
    return JSON.parse(Buffer.from(body, "base64url").toString("utf8")) as T;
  } catch {
    return null;
  }
}

/** 戻り先にできる URL。https か、手元のアプリが待ち受けるループバックの http だけ */
export function isAllowedRedirect(uri: unknown): uri is string {
  if (typeof uri !== "string" || uri.length > 2048) return false;
  let url: URL;
  try {
    url = new URL(uri);
  } catch {
    return false;
  }
  if (url.hash || url.username || url.password) return false;
  if (url.protocol === "https:") return true;
  return url.protocol === "http:" && ["localhost", "127.0.0.1", "[::1]"].includes(url.hostname);
}

function issueTokens(access: SiteAccess, site: string, credentialId: string, client: string, now: number) {
  return {
    access_token: seal(access, site, "access", { c: credentialId, k: client, e: now + ACCESS_TOKEN_TTL * 1000 } satisfies TokenPayload),
    token_type: "Bearer",
    expires_in: ACCESS_TOKEN_TTL,
    refresh_token: seal(access, site, "refresh", { c: credentialId, k: client, e: now + REFRESH_TOKEN_TTL * 1000 } satisfies TokenPayload),
  };
}

function checkToken(access: SiteAccess, site: string, purpose: "access" | "refresh", token: string, now: number): TokenPayload | null {
  const payload = unseal<TokenPayload>(access, site, purpose, token);
  if (!payload || typeof payload.c !== "string" || typeof payload.k !== "string" || typeof payload.e !== "number" || payload.e <= now) return null;
  return access.passkeys.some((p) => p.id === payload.c) ? payload : null;
}

/** アクセストークンが、このサイトで今使えるか（署名・期限・許可したパスキーがまだ登録されているか） */
export const checkAccessToken = (access: SiteAccess, site: string, token: string, now = Date.now()) => checkToken(access, site, "access", token, now) !== null;

/** 401 に付ける WWW-Authenticate。MCP クライアントはここから認可サーバーを探す */
export const bearerChallenge = (req: IncomingMessage, error?: "invalid_token") =>
  `Bearer${error ? ` error="${error}",` : ""} resource_metadata="${requestOrigin(req)}${RESOURCE_METADATA}"`;

// 認可の画面以外はブラウザで別のオリジンから呼ばれることもある（Cookie は使わないので開けてよい）
const CORS = {
  "access-control-allow-origin": "*",
  "access-control-allow-methods": "GET, POST, OPTIONS",
  "access-control-allow-headers": "content-type, authorization, mcp-protocol-version",
};
const NO_STORE = { "cache-control": "no-store", ...CORS };

const escapeHtml = (s: string) => s.replace(/[&<>"']/g, (c) => `&#${c.charCodeAt(0)};`);

function page(title: string, body: string): string {
  return `<!doctype html><html lang="ja"><meta charset="utf-8"><meta name="viewport" content="width=device-width, initial-scale=1"><meta name="robots" content="noindex"><title>${escapeHtml(title)}</title>
<body style="font-family:system-ui,sans-serif;margin:0;min-height:100vh;display:grid;place-items:center;color:#1d1d1b;background:#f6f6f4">
<main style="padding:16px;text-align:center;max-width:400px">${body}</main></body></html>`;
}

const button = (value: string, label: string, primary: boolean) =>
  `<button name="decision" value="${value}" style="font:inherit;padding:10px 20px;border-radius:8px;border:1px solid #1d1d1b;cursor:pointer;${primary ? "background:#1d1d1b;color:#fff" : "background:#fff;color:#1d1d1b"}">${label}</button>`;

function consentPage(site: string, params: AuthorizeParams, fields: URLSearchParams, consent: string): string {
  const hidden = [...fields, ["consent", consent]].map(([k, v]) => `<input type="hidden" name="${escapeHtml(k)}" value="${escapeHtml(v)}">`).join("");
  const target = new URL(params.redirectUri).host;
  return page(
    "アクセスの許可",
    `<h1 style="font-size:20px">${escapeHtml(site)}</h1>
<p>「${escapeHtml(params.client.n)}」が、このサイトにあなたとしてアクセスしようとしています。</p>
<p style="color:#6b6b66;font-size:14px">許可すると ${escapeHtml(target)} に戻ります。心当たりがなければ許可しないでください。</p>
<form method="post" style="display:flex;gap:8px;justify-content:center">${hidden}${button("deny", "やめる", false)}${button("allow", "許可する", true)}</form>`,
  );
}

const errorPage = (message: string) => page("エラー", `<p>${escapeHtml(message)}</p>`);

export class SiteOAuth {
  #codes = new Map<string, PendingCode>();

  /** OAuth の URL なら応答して true。session はサイトにログイン済みならそのパスキーの ID */
  async handle(
    req: IncomingMessage,
    res: ServerResponse,
    site: string,
    access: SiteAccess,
    pathname: string,
    search: string,
    session: string | null,
  ): Promise<boolean> {
    const method = req.method ?? "GET";
    const origin = requestOrigin(req);
    const metadata =
      pathname === RESOURCE_METADATA || pathname.startsWith(`${RESOURCE_METADATA}/`) || pathname === AS_METADATA || pathname.startsWith(`${AS_METADATA}/`);
    const endpoint = pathname.startsWith(`${OAUTH_PATH}/`);
    if (!metadata && !endpoint) return false;
    if (method === "OPTIONS") {
      res.writeHead(204, CORS);
      res.end();
      return true;
    }

    if (metadata && (method === "GET" || method === "HEAD")) {
      if (pathname.startsWith(RESOURCE_METADATA)) {
        // クライアントは守りたい URL のパスを付けて取りに来る（/.well-known/oauth-protected-resource/mcp なら https://…/mcp）
        const resource = `${origin}${pathname.slice(RESOURCE_METADATA.length) || "/"}`;
        sendJson(res, 200, { resource, authorization_servers: [origin], bearer_methods_supported: ["header"], resource_name: site }, CORS);
      } else {
        sendJson(
          res,
          200,
          {
            issuer: origin,
            authorization_endpoint: `${origin}${OAUTH_PATH}/authorize`,
            token_endpoint: `${origin}${OAUTH_PATH}/token`,
            registration_endpoint: `${origin}${OAUTH_PATH}/register`,
            response_types_supported: ["code"],
            grant_types_supported: ["authorization_code", "refresh_token"],
            code_challenge_methods_supported: ["S256"],
            token_endpoint_auth_methods_supported: ["none"],
          },
          CORS,
        );
      }
      return true;
    }
    if (pathname === `${OAUTH_PATH}/register` && method === "POST") return this.#register(req, res, site, access);
    if (pathname === `${OAUTH_PATH}/token` && method === "POST") return this.#token(req, res, site, access);
    if (pathname === `${OAUTH_PATH}/authorize` && (method === "GET" || method === "HEAD" || method === "POST")) {
      return this.#authorize(req, res, site, access, pathname, search, session);
    }
    sendJson(res, 404, { error: "not_found" }, CORS);
    return true;
  }

  async #register(req: IncomingMessage, res: ServerResponse, site: string, access: SiteAccess): Promise<true> {
    const raw = await readBody(req, 16 * 1024);
    let body: Record<string, unknown> = {};
    try {
      body = raw ? JSON.parse(raw.toString("utf8")) : {};
    } catch {}
    const uris = body?.redirect_uris;
    if (!Array.isArray(uris) || uris.length === 0 || uris.length > 10 || !uris.every(isAllowedRedirect)) {
      sendJson(
        res,
        400,
        { error: "invalid_redirect_uri", error_description: "redirect_uris は https かループバック（localhost）の http の URL にしてください" },
        NO_STORE,
      );
      return true;
    }
    const name = typeof body.client_name === "string" && body.client_name.trim() ? body.client_name.trim().slice(0, 100) : "MCP クライアント";
    const client: ClientPayload = { r: uris, n: name };
    sendJson(
      res,
      201,
      {
        client_id: seal(access, site, "client", client),
        client_id_issued_at: Math.floor(Date.now() / 1000),
        client_name: name,
        redirect_uris: uris,
        grant_types: ["authorization_code", "refresh_token"],
        response_types: ["code"],
        token_endpoint_auth_method: "none",
      },
      NO_STORE,
    );
    return true;
  }

  /** 戻り先を確かめるまでのエラーは画面に出し、確かめたあとのエラーは戻り先に返す（知らない URL へは飛ばさない） */
  #parseAuthorize(access: SiteAccess, site: string, origin: string, q: URLSearchParams): { params: AuthorizeParams } | { page: string } | { redirect: string } {
    const clientId = q.get("client_id") ?? "";
    const client = unseal<ClientPayload>(access, site, "client", clientId);
    if (!client || !Array.isArray(client.r))
      return { page: "このアプリは登録されていないか、登録し直す必要があります（サイトのログインを作り直すと、登録は無効になります）" };
    const redirectUri = q.get("redirect_uri") ?? (client.r.length === 1 ? client.r[0] : "");
    if (!client.r.includes(redirectUri)) return { page: "戻り先の URL が、アプリの登録と一致しません" };
    const state = q.get("state");
    const fail = (error: string, description: string) => {
      const url = new URL(redirectUri);
      url.searchParams.set("error", error);
      url.searchParams.set("error_description", description);
      if (state !== null) url.searchParams.set("state", state);
      url.searchParams.set("iss", origin);
      return { redirect: url.href };
    };
    if (q.get("response_type") !== "code") return fail("unsupported_response_type", "response_type は code だけです");
    const challenge = q.get("code_challenge") ?? "";
    if (q.get("code_challenge_method") !== "S256" || !/^[A-Za-z0-9._~-]{43,128}$/.test(challenge)) return fail("invalid_request", "PKCE（S256）が必要です");
    const resource = q.get("resource");
    if (resource !== null) {
      let ok = false;
      try {
        ok = new URL(resource).origin === origin;
      } catch {}
      if (!ok) return fail("invalid_target", "resource はこのサイトの URL にしてください");
    }
    return { params: { clientId, client, redirectUri, challenge, state } };
  }

  async #authorize(
    req: IncomingMessage,
    res: ServerResponse,
    site: string,
    access: SiteAccess,
    pathname: string,
    search: string,
    session: string | null,
  ): Promise<true> {
    const origin = requestOrigin(req);
    const html = { "content-type": "text/html; charset=utf-8", "cache-control": "no-store", "x-frame-options": "DENY" };
    const post = req.method === "POST";
    let q: URLSearchParams;
    if (post) {
      // 許可は、このサイトの画面から送られたものだけ（同じルートドメインのほかのサイトからは Cookie が付いてしまう）
      if (req.headers.origin !== origin) {
        res.writeHead(403, html);
        res.end(errorPage("このページから許可してください"));
        return true;
      }
      q = new URLSearchParams((await readBody(req, 16 * 1024))?.toString("utf8") ?? "");
    } else {
      q = new URLSearchParams(search);
    }

    if (!session) {
      if (post) {
        res.writeHead(401, html);
        res.end(errorPage("ログインし直してから、もう一度アプリで認証してください"));
      } else {
        res.writeHead(302, { location: `/_kanzume/login?next=${encodeURIComponent(`${pathname}${search}`)}`, "cache-control": "no-store" });
        res.end();
      }
      return true;
    }

    const parsed = this.#parseAuthorize(access, site, origin, q);
    if ("page" in parsed) {
      res.writeHead(400, html);
      res.end(errorPage(parsed.page));
      return true;
    }
    if ("redirect" in parsed) {
      res.writeHead(302, { location: parsed.redirect, "cache-control": "no-store" });
      res.end();
      return true;
    }
    const { params } = parsed;
    const fields = new URLSearchParams([...q].filter(([k]) => k !== "consent" && k !== "decision"));
    fields.sort();
    const request = hash(fields.toString());
    const now = Date.now();

    if (!post) {
      const consent = seal(access, site, "consent", { c: session, q: request, e: now + CONSENT_TTL_MS } satisfies ConsentPayload);
      res.writeHead(200, html);
      res.end(req.method === "HEAD" ? undefined : consentPage(site, params, fields, consent));
      return true;
    }

    const consent = unseal<ConsentPayload>(access, site, "consent", q.get("consent") ?? "");
    if (!consent || consent.c !== session || consent.q !== request || consent.e <= now) {
      res.writeHead(400, html);
      res.end(errorPage("許可の画面の期限が切れました。もう一度アプリで認証してください"));
      return true;
    }
    const back = new URL(params.redirectUri);
    if (q.get("decision") === "allow") {
      for (const [code, pending] of this.#codes) if (pending.expires <= now) this.#codes.delete(code);
      const code = randomBytes(32).toString("base64url");
      this.#codes.set(code, {
        site,
        client: clientKey(params.clientId),
        redirectUri: params.redirectUri,
        challenge: params.challenge,
        credentialId: session,
        expires: now + CODE_TTL_MS,
      });
      back.searchParams.set("code", code);
    } else {
      back.searchParams.set("error", "access_denied");
    }
    if (params.state !== null) back.searchParams.set("state", params.state);
    back.searchParams.set("iss", origin);
    res.writeHead(302, { location: back.href, "cache-control": "no-store" });
    res.end();
    return true;
  }

  async #token(req: IncomingMessage, res: ServerResponse, site: string, access: SiteAccess): Promise<true> {
    const q = new URLSearchParams((await readBody(req, 16 * 1024))?.toString("utf8") ?? "");
    const fail = (error: string, description: string) => {
      sendJson(res, 400, { error, error_description: description }, NO_STORE);
      return true as const;
    };
    const clientId = q.get("client_id") ?? "";
    if (!unseal<ClientPayload>(access, site, "client", clientId)) return fail("invalid_client", "このアプリは登録されていません");
    const client = clientKey(clientId);
    const now = Date.now();

    if (q.get("grant_type") === "authorization_code") {
      const code = q.get("code") ?? "";
      const pending = this.#codes.get(code);
      // 認可コードは 1 回だけ（失敗しても使えなくする）
      this.#codes.delete(code);
      if (!pending || pending.site !== site || pending.expires <= now || pending.client !== client)
        return fail("invalid_grant", "認可コードが無効か、期限が切れています");
      if ((q.get("redirect_uri") ?? pending.redirectUri) !== pending.redirectUri) return fail("invalid_grant", "redirect_uri が認可のときと違います");
      if (!safeEqual(hash(q.get("code_verifier") ?? ""), pending.challenge)) return fail("invalid_grant", "code_verifier が合いません");
      if (!access.passkeys.some((p) => p.id === pending.credentialId)) return fail("invalid_grant", "許可したパスキーが削除されています");
      sendJson(res, 200, issueTokens(access, site, pending.credentialId, client, now), NO_STORE);
      return true;
    }
    if (q.get("grant_type") === "refresh_token") {
      const payload = checkToken(access, site, "refresh", q.get("refresh_token") ?? "", now);
      if (!payload || payload.k !== client) return fail("invalid_grant", "リフレッシュトークンが無効か、期限が切れています");
      sendJson(res, 200, issueTokens(access, site, payload.c, client, now), NO_STORE);
      return true;
    }
    return fail("unsupported_grant_type", "grant_type は authorization_code か refresh_token にしてください");
  }
}
