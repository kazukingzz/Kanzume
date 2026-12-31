/**
 * Kanzume の MCP（/_mcp）のための OAuth 2.1。
 * - 保護リソースのメタデータ（RFC 9728）と認可サーバーのメタデータ（RFC 8414）は `/_mcp` に対応するパスだけを返す
 * - クライアント登録は、保存しない署名付きの client_id（RFC 7591）と、クライアントが HTTPS で公開するメタデータ（CIMD）の両方を受ける
 * - 認可は管理画面のログイン（パスキー）のセッションが必須で、許可の画面で毎回本人に確認する
 * - アクセストークンは 1 時間、更新用トークンは 30 日。更新用トークンは使うたびに入れ替え、使い回しを見つけたら接続ごと取り消す
 * - 保存するのは接続とトークンのハッシュだけ。権限は保存せず、使うたびに今のユーザーから求める
 */
import { createHash, createHmac, randomBytes, timingSafeEqual } from "node:crypto";
import { promises as dns } from "node:dns";
import type { IncomingMessage, ServerResponse } from "node:http";
import { request as httpsRequest } from "node:https";
import { BlockList, type LookupFunction, isIP } from "node:net";
import { ADMIN_PATH } from "../admin/context.ts";
import { findSession } from "../admin/session.ts";
import type { AdminState, User } from "../admin/state.ts";
import type { Config } from "../config.ts";
import { readBody, requestOrigin } from "../http.ts";
import type { Sites } from "../sites.ts";
import { requestInfo, type SecurityLog } from "../security/audit.ts";
import { mcpOrigin } from "./origin.ts";
import {
  AUTHORIZATION_SERVER_METADATA_PATH,
  isOAuthEndpointPath,
  MCP_PATH,
  OAUTH_AUTHORIZE_PATH,
  OAUTH_BASE_PATH,
  OAUTH_REGISTER_PATH,
  OAUTH_TOKEN_PATH,
  OPENID_CONFIGURATION_PATH,
  PROTECTED_RESOURCE_METADATA_PATH,
} from "./constants.ts";

export const ACCESS_TOKEN_TTL_SECONDS = 60 * 60;
export const REFRESH_TOKEN_TTL_SECONDS = 30 * 24 * 60 * 60;
const CODE_TTL_MS = 60 * 1000;
const CONSENT_TTL_MS = 10 * 60 * 1000;
const MAX_PENDING_CODES = 1000;
const MAX_CLIENT_REDIRECT_URIS = 10;
const MAX_REDIRECT_URI_LENGTH = 2048;
const MAX_CLIENT_NAME = 100;
const MAX_CIMD_CACHE = 100;
const CIMD_MAX_BYTES = 5 * 1024;
const CIMD_TIMEOUT_MS = 5000;
const CIMD_DEFAULT_TTL_SECONDS = 300;
const CIMD_MAX_TTL_SECONDS = 3600;

const NO_STORE = { "cache-control": "no-store", pragma: "no-cache" };
const HTML_HEADERS = {
  "content-type": "text/html; charset=utf-8",
  "cache-control": "no-store",
  "content-security-policy": "default-src 'none'; style-src 'unsafe-inline'; form-action 'self'; frame-ancestors 'none'; base-uri 'none'",
  "x-frame-options": "DENY",
  "x-content-type-options": "nosniff",
  // no-referrer にすると、ブラウザがフォームの POST に Origin: null を付けてしまい、同じオリジンからの許可を弾いてしまう
  "referrer-policy": "same-origin",
};

interface ClientInfo {
  id: string;
  name: string;
  redirectUris: string[];
  /** https の URL を client_id にした、クライアントが公開するメタデータか */
  metadata: boolean;
}

interface AuthorizeParams {
  client: ClientInfo;
  redirectUri: string;
  challenge: string;
  state: string | null;
  resource: string;
}

interface PendingCode {
  connectionId: string;
  clientId: string;
  clientName: string;
  redirectUri: string;
  challenge: string;
  resource: string;
  userId: string;
  expires: number;
}

interface ConsentPayload {
  s: string;
  u: string;
  q: string;
  e: number;
  n: string;
}

interface SignedClientPayload {
  r: string[];
  n: string;
}

const isObject = (v: unknown): v is Record<string, unknown> => !!v && typeof v === "object" && !Array.isArray(v);
const sha256 = (s: string) => createHash("sha256").update(s).digest();
const sha256b64 = (s: string) => sha256(s).toString("base64url");
const safeEqual = (a: string, b: string) => {
  const x = Buffer.from(a);
  const y = Buffer.from(b);
  return x.length === y.length && timingSafeEqual(x, y);
};

const escapeHtml = (s: string) => s.replace(/[&<>"']/g, (c) => `&#${c.charCodeAt(0)};`);

function cleanName(input: unknown, fallback: string): string {
  if (typeof input !== "string") return fallback;
  const v = input
    .replace(/[\u0000-\u001f\u007f]/g, "")
    .trim()
    .slice(0, MAX_CLIENT_NAME);
  return v || fallback;
}

/** 戻り先にできる URL。https か、手元のアプリが待ち受けるループバックの http だけ */
export function isAllowedRedirect(uri: unknown): uri is string {
  if (typeof uri !== "string" || uri.length > MAX_REDIRECT_URI_LENGTH) return false;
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

/**
 * redirect_uri が登録と一致するか。完全一致だけを許し、ループバックの http だけはポート番号の違いを無視する
 * （ネイティブのクライアントは空いているポートで待ち受けるため。RFC 8252 7.3）
 */
export function redirectMatches(registered: string, requested: string): boolean {
  if (registered === requested) return true;
  let a: URL;
  let b: URL;
  try {
    a = new URL(registered);
    b = new URL(requested);
  } catch {
    return false;
  }
  const loopback = (u: URL) => u.protocol === "http:" && ["localhost", "127.0.0.1", "[::1]"].includes(u.hostname);
  return loopback(a) && loopback(b) && a.hostname === b.hostname && a.pathname === b.pathname && a.search === b.search;
}

/** CIMD の client_id にできる URL（https・パスあり・危険な形式でない・内部アドレスでない） */
export function isCimdClientId(value: string): boolean {
  if (typeof value !== "string" || value.length > 512) return false;
  let url: URL;
  try {
    url = new URL(value);
  } catch {
    return false;
  }
  if (url.protocol !== "https:" || url.username || url.password || url.hash || url.search) return false;
  if (!url.pathname || url.pathname === "/" || url.pathname.split("/").some((part) => part === "." || part === "..")) return false;
  return isPublicHost(url.hostname.replace(/^\[|\]$/g, ""));
}

const PRIVATE_V4 = new BlockList();
for (const [net, prefix] of [
  ["0.0.0.0", 8],
  ["10.0.0.0", 8],
  ["100.64.0.0", 10],
  ["127.0.0.0", 8],
  ["169.254.0.0", 16],
  ["172.16.0.0", 12],
  ["192.0.0.0", 24],
  ["192.0.2.0", 24],
  ["192.168.0.0", 16],
  ["198.18.0.0", 15],
  ["198.51.100.0", 24],
  ["203.0.113.0", 24],
  ["224.0.0.0", 4],
  ["240.0.0.0", 4],
] as const) {
  PRIVATE_V4.addSubnet(net, prefix, "ipv4");
}
// BlockList は IPv4 の判定にも ::ffff:0:0/96 を当てるので、IPv4 の範囲とは別のリストに分ける
const PRIVATE_V6 = new BlockList();
for (const [net, prefix] of [
  ["::", 96],
  ["::1", 128],
  ["::ffff:0:0", 96],
  ["64:ff9b::", 96],
  ["64:ff9b:1::", 48],
  ["2001::", 32],
  ["2002::", 16],
  ["fc00::", 7],
  ["fe80::", 10],
  ["fec0::", 10],
  ["ff00::", 8],
] as const) {
  PRIVATE_V6.addSubnet(net, prefix, "ipv6");
}

/** 内部・ループバックと、IPv4 の内部アドレスを包める IPv6（mapped・NAT64・6to4・Teredo）を断る */
export function isPrivateAddress(address: string): boolean {
  const bare = address.replace(/^\[|\]$/g, "");
  const kind = isIP(bare);
  if (kind === 4) return PRIVATE_V4.check(bare, "ipv4");
  return kind === 6 && PRIVATE_V6.check(bare, "ipv6");
}

function isPublicHost(hostname: string): boolean {
  const h = hostname.toLowerCase().replace(/\.$/, "");
  if (!h || h === "localhost" || h.endsWith(".localhost") || h.endsWith(".local") || h.endsWith(".internal") || h.endsWith(".home.arpa")) return false;
  const ip = isIP(h);
  if (ip) return !isPrivateAddress(h);
  return h.includes(".");
}

async function readLimited(res: Response, limit: number): Promise<Buffer | null> {
  if (!res.body) {
    const body = Buffer.from(await res.arrayBuffer());
    return body.length > limit ? null : body;
  }
  const reader = res.body.getReader();
  const chunks: Buffer[] = [];
  let total = 0;
  try {
    for (;;) {
      const { done, value } = await reader.read();
      if (done) break;
      total += value.byteLength;
      if (total > limit) {
        await reader.cancel().catch(() => {});
        return null;
      }
      chunks.push(Buffer.from(value));
    }
  } catch {
    return null;
  }
  return Buffer.concat(chunks);
}

export interface CimdHttpResult {
  status: number;
  contentType: string | null;
  cacheControl: string | null;
  body: Buffer | null;
}

export interface HttpsGetPinnedOptions {
  /** 名前解決から本文の受信までの全体の期限（ms） */
  timeoutMs?: number;
  /** 呼び出し側で名前解決と共有する期限 */
  signal?: AbortSignal;
  /** テストの自己署名サーバーを検証するための CA。本番では指定しない（証明書の検証は常に有効） */
  ca?: string | Buffer | Array<string | Buffer>;
}

function createDeadline(timeoutMs: number): { signal: AbortSignal; clear: () => void } {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), timeoutMs);
  timer.unref?.();
  return { signal: controller.signal, clear: () => clearTimeout(timer) };
}

function waitWithSignal<T>(promise: Promise<T>, signal: AbortSignal): Promise<T | null> {
  if (signal.aborted) {
    promise.catch(() => {});
    return Promise.resolve(null);
  }
  return new Promise((resolve) => {
    let settled = false;
    const finish = (value: T | null) => {
      if (settled) return;
      settled = true;
      signal.removeEventListener("abort", onAbort);
      resolve(value);
    };
    const onAbort = () => finish(null);
    signal.addEventListener("abort", onAbort, { once: true });
    promise.then(
      (value) => finish(value),
      () => finish(null),
    );
  });
}

/**
 * dns.lookup で確かめたアドレスにそのまま接続する。名前解決を fetch にもう一度させると、その間に内部のアドレスへ
 * 付け替えられる（DNS リバインディング）ため、https.request の lookup で確かめたアドレスだけを返す。
 * 接続先のホスト名は元のままなので、TLS の証明書とホスト名の検証も元のホスト名で行われる
 */
export function httpsGetPinned(url: URL, address: string, family: number, options: HttpsGetPinnedOptions | number = {}): Promise<CimdHttpResult | null> {
  const opts = typeof options === "number" ? { timeoutMs: options } : options;
  const host = url.hostname.replace(/^\[|\]$/g, "");
  const ownDeadline = opts.signal ? null : createDeadline(opts.timeoutMs ?? CIMD_TIMEOUT_MS);
  const signal = opts.signal ?? ownDeadline!.signal;
  return new Promise((resolve) => {
    let settled = false;
    let req: ReturnType<typeof httpsRequest> | undefined;
    const finish = (value: CimdHttpResult | null) => {
      if (settled) return;
      settled = true;
      signal.removeEventListener("abort", onAbort);
      ownDeadline?.clear();
      resolve(value);
    };
    const onAbort = () => {
      req?.destroy();
      finish(null);
    };
    signal.addEventListener("abort", onAbort, { once: true });
    if (signal.aborted) {
      finish(null);
      return;
    }
    const lookup: LookupFunction = (_hostname, options, callback) => {
      if (options.all) callback(null, [{ address, family }]);
      else callback(null, address, family);
    };
    try {
      req = httpsRequest(
        {
          protocol: "https:",
          hostname: host,
          port: url.port || 443,
          path: `${url.pathname}${url.search}`,
          method: "GET",
          headers: { accept: "application/json", host: url.host },
          lookup,
          signal,
          ...(isIP(host) ? {} : { servername: host }),
          ...(opts.ca !== undefined ? { ca: opts.ca } : {}),
        },
        (res) => {
          res.on("error", () => finish(null));
          const status = res.statusCode ?? 0;
          const contentType = typeof res.headers["content-type"] === "string" ? res.headers["content-type"] : null;
          const cacheControl = typeof res.headers["cache-control"] === "string" ? res.headers["cache-control"] : null;
          if (status !== 200) {
            res.destroy();
            finish({ status, contentType, cacheControl, body: null });
            return;
          }
          const declared = Number(res.headers["content-length"]);
          if (Number.isFinite(declared) && declared > CIMD_MAX_BYTES) {
            res.destroy();
            finish(null);
            return;
          }
          const chunks: Buffer[] = [];
          let total = 0;
          res.on("data", (chunk: Buffer) => {
            total += chunk.length;
            if (total > CIMD_MAX_BYTES) {
              res.destroy();
              finish(null);
              return;
            }
            chunks.push(chunk);
          });
          res.on("end", () => finish({ status, contentType, cacheControl, body: Buffer.concat(chunks) }));
        },
      );
      req.on("error", () => finish(null));
      req.end();
    } catch {
      finish(null);
    }
  });
}

function cacheTtlSeconds(header: string | null): number {
  if (!header) return CIMD_DEFAULT_TTL_SECONDS;
  const lower = header.toLowerCase();
  if (lower.includes("no-store") || lower.includes("no-cache")) return 0;
  const m = /(?:^|,)\s*max-age\s*=\s*(\d+)/i.exec(header);
  if (!m) return CIMD_DEFAULT_TTL_SECONDS;
  return Math.min(Math.max(Number(m[1]), 0), CIMD_MAX_TTL_SECONDS);
}

function page(title: string, body: string): string {
  return `<!doctype html><html lang="ja"><meta charset="utf-8"><meta name="viewport" content="width=device-width, initial-scale=1"><meta name="robots" content="noindex"><title>${escapeHtml(title)}</title>
<style>body{font-family:system-ui,sans-serif;margin:0;min-height:100vh;display:grid;place-items:center;color:#1d1d1b;background:#f6f6f4}main{padding:16px;text-align:center;max-width:440px;width:calc(100% - 32px)}h1{font-size:20px}p{line-height:1.7;overflow-wrap:anywhere}.muted{color:#6b6b66;font-size:14px}.actions{display:flex;gap:8px;justify-content:center;flex-wrap:wrap}button{font:inherit;padding:10px 20px;border-radius:8px;border:1px solid #1d1d1b;cursor:pointer;background:#fff;color:#1d1d1b}button.primary{background:#1d1d1b;color:#fff}dl{text-align:left;margin:16px 0}dt{font-size:12px;color:#6b6b66;margin-top:8px}dd{margin:2px 0 0;overflow-wrap:anywhere}</style>
<body><main>${body}</main></body></html>`;
}

const errorPage = (message: string) => page("エラー", `<h1>許可できません</h1><p>${escapeHtml(message)}</p>`);

function formParams(source: URLSearchParams): URLSearchParams {
  const out = new URLSearchParams();
  const entries = [...source.entries()].filter(([k]) => k !== "consent" && k !== "decision");
  entries.sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0));
  for (const [k, v] of entries) out.append(k, v);
  return out;
}

function sendJsonFor(req: IncomingMessage, res: ServerResponse, status: number, body: unknown, headers: Record<string, string> = {}): void {
  const text = JSON.stringify(body);
  res.writeHead(status, {
    "content-type": "application/json; charset=utf-8",
    "cache-control": "no-store",
    ...headers,
    "content-length": String(Buffer.byteLength(text)),
  });
  res.end(req.method === "HEAD" ? undefined : text);
}

function sendHtml(req: IncomingMessage, res: ServerResponse, status: number, html: string, headers: Record<string, string> = {}): void {
  res.writeHead(status, { ...HTML_HEADERS, ...headers });
  res.end(req.method === "HEAD" ? undefined : html);
}

/** Chrome は form-action をフォーム送信後のリダイレクト先にも当てるので、確かめ終わった戻り先の origin だけを足す */
function consentCsp(redirectUri: string): Record<string, string> {
  let redirect = "";
  try {
    const url = new URL(redirectUri);
    const origin = url.origin;
    if (origin && origin !== "null" && /^https?:\/\/[^\s;'"]+$/.test(origin)) {
      redirect = ` ${origin}`;
      // Chrome の form-action は IPv6 リテラルのホストを照合できないので、IPv6 だけは
      // パースした URL のスキームと同じポートのワイルドカードでも許可する（ポートより先は広げない）
      if (url.hostname.startsWith("[")) {
        const port = url.port || (url.protocol === "https:" ? "443" : "80");
        if (/^\d{1,5}$/.test(port)) redirect += ` ${url.protocol}//*:${port}`;
      }
    }
  } catch {}
  return {
    "content-security-policy": `default-src 'none'; style-src 'unsafe-inline'; form-action 'self'${redirect}; frame-ancestors 'none'; base-uri 'none'`,
  };
}

export interface OAuthDeps {
  config: Config;
  state: AdminState;
  sites: Sites;
  security: SecurityLog;
  /** テストで CIMD の取得先を差し替えるため */
  fetch?: typeof fetch;
}

export function createOAuthHandler(deps: OAuthDeps) {
  const { config, state, sites, security } = deps;
  const injectedFetch = !!deps.fetch;
  const fetchImpl = deps.fetch ?? globalThis.fetch;
  /** 認可コードは、ログインした人が許可したときだけ作る。期限切れと上限で増え続けないようにする */
  const codes = new Map<string, PendingCode>();
  /** CIMD の取得結果。無認証で呼べるので、件数と期限に上限を置く */
  const cimdCache = new Map<string, { client: ClientInfo; expiresAt: number }>();

  const originFor = (req: IncomingMessage) => mcpOrigin(req, config, state, sites);
  const hostMatches = (req: IncomingMessage, origin: string): boolean => {
    try {
      return new URL(requestOrigin(req)).host.toLowerCase() === new URL(origin).host.toLowerCase();
    } catch {
      return false;
    }
  };
  const issuer = (origin: string) => `${origin}${OAUTH_BASE_PATH}`;
  const resource = (origin: string) => `${origin}${MCP_PATH}`;
  const mac = (purpose: string, data: string) => createHmac("sha256", state.oauthSecret).update(`${purpose}\n${data}`).digest("base64url");

  const sealClient = (payload: SignedClientPayload): string => {
    const body = Buffer.from(JSON.stringify(payload)).toString("base64url");
    return `kzc_${body}.${mac("client", body)}`;
  };
  const unsealClient = (clientId: string): ClientInfo | null => {
    if (!clientId.startsWith("kzc_")) return null;
    const [body, given, extra] = clientId.slice(4).split(".");
    if (!body || !given || extra !== undefined || !safeEqual(given, mac("client", body))) return null;
    try {
      const value = JSON.parse(Buffer.from(body, "base64url").toString("utf8")) as SignedClientPayload;
      if (!Array.isArray(value?.r) || !value.r.length || value.r.length > MAX_CLIENT_REDIRECT_URIS || !value.r.every(isAllowedRedirect)) return null;
      return { id: clientId, name: cleanName(value.n, "MCP クライアント"), redirectUris: value.r, metadata: false };
    } catch {
      return null;
    }
  };

  const fetchCimd = async (clientId: string): Promise<ClientInfo | null> => {
    const cached = cimdCache.get(clientId);
    if (cached && cached.expiresAt > Date.now()) return cached.client;
    let url: URL;
    try {
      url = new URL(clientId);
    } catch {
      return null;
    }
    let response: CimdHttpResult | null = null;
    if (injectedFetch) {
      let res: Response;
      try {
        res = await fetchImpl(clientId, {
          method: "GET",
          redirect: "manual",
          headers: { accept: "application/json" },
          signal: AbortSignal.timeout(CIMD_TIMEOUT_MS),
        });
      } catch {
        return null;
      }
      if (res.status !== 200) return null;
      const type = res.headers.get("content-type");
      if (type && !type.toLowerCase().includes("json")) return null;
      const body = await readLimited(res, CIMD_MAX_BYTES);
      if (!body) return null;
      response = { status: 200, contentType: type, cacheControl: res.headers.get("cache-control"), body };
    } else {
      const host = url.hostname.replace(/^\[|\]$/g, "");
      const deadline = createDeadline(CIMD_TIMEOUT_MS);
      try {
        const addresses = await waitWithSignal(dns.lookup(host, { all: true, verbatim: true }), deadline.signal);
        if (!addresses || deadline.signal.aborted || !addresses.length || addresses.some((a) => isPrivateAddress(a.address))) return null;
        const pinned = addresses[0];
        response = await httpsGetPinned(url, pinned.address, pinned.family, { signal: deadline.signal });
        if (response?.status !== 200 || !response.body) return null;
        const type = response.contentType;
        if (type && !type.toLowerCase().includes("json")) return null;
      } finally {
        deadline.clear();
      }
    }
    const body = response.body;
    if (!body) return null;
    let doc: unknown;
    try {
      doc = JSON.parse(body.toString("utf8"));
    } catch {
      return null;
    }
    if (!isObject(doc) || doc.client_id !== clientId) return null;
    if ("client_secret" in doc || "client_secret_expires_at" in doc) return null;
    if (doc.token_endpoint_auth_method !== undefined && doc.token_endpoint_auth_method !== "none") return null;
    const uris = doc.redirect_uris;
    if (!Array.isArray(uris) || !uris.length || uris.length > MAX_CLIENT_REDIRECT_URIS || !uris.every(isAllowedRedirect)) return null;
    const fallback = url.hostname;
    const client: ClientInfo = { id: clientId, name: cleanName(doc.client_name, fallback), redirectUris: uris, metadata: true };
    const ttl = cacheTtlSeconds(response.cacheControl);
    if (ttl > 0) {
      const now = Date.now();
      for (const [key, entry] of cimdCache) if (entry.expiresAt <= now) cimdCache.delete(key);
      while (cimdCache.size >= MAX_CIMD_CACHE) {
        const oldest = cimdCache.keys().next().value;
        if (oldest === undefined) break;
        cimdCache.delete(oldest);
      }
      cimdCache.set(clientId, { client, expiresAt: now + ttl * 1000 });
    }
    return client;
  };

  const resolveClient = async (clientId: string): Promise<ClientInfo | null> => {
    if (!clientId) return null;
    if (/^https?:/i.test(clientId)) return isCimdClientId(clientId) ? fetchCimd(clientId) : null;
    return unsealClient(clientId);
  };

  const parseAuthorize = async (q: URLSearchParams, origin: string): Promise<{ params: AuthorizeParams } | { error: string }> => {
    const clientId = q.get("client_id") ?? "";
    const client = await resolveClient(clientId);
    if (!client) return { error: "このクライアントは登録されていないか、登録情報を確認できません" };
    const redirectUri = q.get("redirect_uri") ?? "";
    if (!redirectUri || !client.redirectUris.some((registered) => redirectMatches(registered, redirectUri))) {
      return { error: "戻り先の URL が、クライアントの登録と一致しません" };
    }
    if (q.get("response_type") !== "code") return { error: "response_type は code だけです" };
    const challenge = q.get("code_challenge") ?? "";
    if (q.get("code_challenge_method") !== "S256" || !/^[A-Za-z0-9._~-]{43,128}$/.test(challenge)) return { error: "PKCE（S256）が必要です" };
    const requestedResource = q.get("resource") ?? "";
    if (requestedResource !== resource(origin)) return { error: `resource は ${resource(origin)} にしてください` };
    const rawState = q.get("state");
    if (rawState !== null && rawState.length > 2048) return { error: "state が長すぎます" };
    const stateValue = rawState === null || rawState === "" ? null : rawState;
    return { params: { client, redirectUri, challenge, state: stateValue, resource: requestedResource } };
  };

  const currentSession = (req: IncomingMessage, origin: string): { id: string; user: User } | null => {
    const found = findSession(req, origin, (id, legacy) => state.sessionUser(id, { legacy }));
    return found ? { id: found.id, user: found.value } : null;
  };

  const redirectToLogin = (res: ServerResponse, origin: string, search: string) => {
    const next = `${OAUTH_AUTHORIZE_PATH}${search}`;
    res.writeHead(302, { location: `${origin}${ADMIN_PATH}?next=${encodeURIComponent(next)}`, "cache-control": "no-store" });
    res.end();
  };

  const signConsent = (payload: ConsentPayload): string => {
    const body = Buffer.from(JSON.stringify(payload)).toString("base64url");
    return `${body}.${mac("consent", body)}`;
  };
  const verifyConsent = (value: string, sessionId: string, userId: string, params: URLSearchParams): boolean => {
    const [body, given, extra] = value.split(".");
    if (!body || !given || extra !== undefined || !safeEqual(given, mac("consent", body))) return false;
    try {
      const payload = JSON.parse(Buffer.from(body, "base64url").toString("utf8")) as ConsentPayload;
      if (typeof payload?.e !== "number" || payload.e <= Date.now()) return false;
      if (payload.s !== sha256b64(sessionId) || payload.u !== userId) return false;
      return payload.q === sha256b64(params.toString());
    } catch {
      return false;
    }
  };

  const capabilityText = (user: User): string => {
    if (user.role === "admin") return "すべてのサイトの一覧・作成・デプロイ・ログの閲覧ができます（管理者）。";
    if (!user.sites.length) return "参加しているサイトはありません。サイトの一覧は空で、デプロイやログの閲覧はできません。";
    return `参加しているサイト（${user.sites.join(", ")}）の一覧・デプロイ・ログの閲覧ができます。`;
  };

  const consentPage = (user: User, params: AuthorizeParams, fields: URLSearchParams, consent: string): string => {
    const hidden = [...fields, ["consent", consent]].map(([k, v]) => `<input type="hidden" name="${escapeHtml(k)}" value="${escapeHtml(v)}">`).join("");
    const target = new URL(params.redirectUri).host;
    const clientHost = params.client.metadata ? new URL(params.client.id).host : null;
    return page(
      "アクセスの許可",
      `<h1>Kanzume への接続を許可</h1>
<p><strong>${escapeHtml(params.client.name)}</strong>（自己申告のクライアント名）が、Kanzume の MCP へのアクセスを求めています。</p>
<dl>
<dt>クライアント（自己申告）</dt><dd>${escapeHtml(params.client.name)}${clientHost ? `（${escapeHtml(clientHost)}）` : ""}</dd>
<dt>戻り先のホスト</dt><dd>${escapeHtml(target)}</dd>
<dt>許可する人</dt><dd>${escapeHtml(user.name)}</dd>
<dt>できるようになること</dt><dd>${escapeHtml(capabilityText(user))}</dd>
</dl>
<p class="muted">許可すると ${escapeHtml(target)} に戻ります。心当たりがない場合は許可しないでください。権限は今のアカウントの内容に従い、接続は「設定」からいつでも取り消せます。</p>
<form method="post" action="${escapeHtml(OAUTH_AUTHORIZE_PATH)}">${hidden}<div class="actions"><button name="decision" value="deny">やめる</button><button class="primary" name="decision" value="allow">許可する</button></div></form>`,
    );
  };

  const pruneCodes = (now: number) => {
    for (const [code, pending] of codes) if (pending.expires <= now) codes.delete(code);
    while (codes.size >= MAX_PENDING_CODES) {
      const oldest = codes.keys().next().value;
      if (oldest === undefined) break;
      codes.delete(oldest);
    }
  };

  const metadataResponse = (req: IncomingMessage, res: ServerResponse, origin: string, pathname: string): void => {
    if (pathname === PROTECTED_RESOURCE_METADATA_PATH) {
      sendJsonFor(req, res, 200, {
        resource: resource(origin),
        authorization_servers: [issuer(origin)],
        bearer_methods_supported: ["header"],
        resource_name: "Kanzume MCP",
      });
      return;
    }
    sendJsonFor(req, res, 200, {
      issuer: issuer(origin),
      authorization_endpoint: `${origin}${OAUTH_AUTHORIZE_PATH}`,
      token_endpoint: `${origin}${OAUTH_TOKEN_PATH}`,
      registration_endpoint: `${origin}${OAUTH_REGISTER_PATH}`,
      protected_resources: [resource(origin)],
      response_types_supported: ["code"],
      response_modes_supported: ["query"],
      grant_types_supported: ["authorization_code", "refresh_token"],
      token_endpoint_auth_methods_supported: ["none"],
      code_challenge_methods_supported: ["S256"],
      client_id_metadata_document_supported: true,
      authorization_response_iss_parameter_supported: true,
    });
  };

  async function register(req: IncomingMessage, res: ServerResponse): Promise<void> {
    const raw = await readBody(req, 16 * 1024);
    if (!raw) return sendJsonFor(req, res, 413, { error: "invalid_client_metadata", error_description: "本文が大きすぎます" }, NO_STORE);
    let body: unknown;
    try {
      body = JSON.parse(raw.toString("utf8"));
    } catch {
      return sendJsonFor(req, res, 400, { error: "invalid_client_metadata", error_description: "JSON を解析できません" }, NO_STORE);
    }
    if (!isObject(body))
      return sendJsonFor(req, res, 400, { error: "invalid_client_metadata", error_description: "JSON のオブジェクトにしてください" }, NO_STORE);
    const uris = body.redirect_uris;
    if (!Array.isArray(uris) || !uris.length || uris.length > MAX_CLIENT_REDIRECT_URIS || !uris.every(isAllowedRedirect)) {
      return sendJsonFor(
        req,
        res,
        400,
        { error: "invalid_redirect_uri", error_description: "redirect_uris は https かループバック（localhost）の http の URL にしてください" },
        NO_STORE,
      );
    }
    const name = cleanName(body.client_name, "MCP クライアント");
    const clientId = sealClient({ r: uris as string[], n: name });
    sendJsonFor(
      req,
      res,
      201,
      {
        client_id: clientId,
        client_id_issued_at: Math.floor(Date.now() / 1000),
        client_name: name,
        redirect_uris: uris,
        grant_types: ["authorization_code", "refresh_token"],
        response_types: ["code"],
        token_endpoint_auth_method: "none",
      },
      NO_STORE,
    );
  }

  async function authorize(req: IncomingMessage, res: ServerResponse, search: string): Promise<void> {
    const method = req.method ?? "GET";
    const origin = originFor(req);
    if (method === "POST") {
      if (req.headers.origin !== origin) {
        return sendHtml(req, res, 403, errorPage("このページから許可してください"));
      }
      const raw = await readBody(req, 16 * 1024);
      if (!raw) return sendHtml(req, res, 413, errorPage("リクエストが大きすぎます"));
      const form = new URLSearchParams(raw.toString("utf8"));
      const session = currentSession(req, origin);
      if (!session) return sendHtml(req, res, 401, errorPage("ログインし直してから、もう一度アプリで認証してください"));
      const fields = formParams(form);
      const decision = form.get("decision");
      if (decision !== "allow" && decision !== "deny") return sendHtml(req, res, 400, errorPage("許可するかどうかを指定してください"));
      if (!verifyConsent(form.get("consent") ?? "", session.id, session.user.id, fields)) {
        return sendHtml(req, res, 400, errorPage("許可の画面の期限が切れました。もう一度アプリで認証してください"));
      }
      const parsed = await parseAuthorize(fields, origin);
      if ("error" in parsed) return sendHtml(req, res, 400, errorPage(parsed.error));
      const { params } = parsed;
      const current = currentSession(req, origin);
      if (!current || current.id !== session.id || current.user.id !== session.user.id) {
        return sendHtml(req, res, 401, errorPage("ログインし直してから、もう一度アプリで認証してください"));
      }
      const back = new URL(params.redirectUri);
      const now = Date.now();
      if (decision === "allow") {
        const code = randomBytes(32).toString("base64url");
        const connectionId = randomBytes(12).toString("hex");
        pruneCodes(now);
        codes.set(code, {
          connectionId,
          clientId: params.client.id,
          clientName: params.client.name,
          redirectUri: params.redirectUri,
          challenge: params.challenge,
          resource: params.resource,
          userId: current.user.id,
          expires: now + CODE_TTL_MS,
        });
        security.record({
          type: "oauth.connect",
          user: current.user,
          ...requestInfo(req),
          target: `oauth:${connectionId}`,
          detail: { client: params.client.name, resource: params.resource },
        });
        back.searchParams.set("code", code);
      } else {
        back.searchParams.set("error", "access_denied");
      }
      if (params.state !== null) back.searchParams.set("state", params.state);
      back.searchParams.set("iss", issuer(origin));
      res.writeHead(302, { location: back.href, "cache-control": "no-store" });
      res.end();
      return;
    }

    const q = new URLSearchParams(search.startsWith("?") ? search.slice(1) : search);
    // ログインを確かめる前の GET でクライアントのメタデータを取りに行くと、未ログインの誰かに外部への取得をさせられる
    if (!currentSession(req, origin)) {
      redirectToLogin(res, origin, search);
      return;
    }
    const parsed = await parseAuthorize(q, origin);
    if ("error" in parsed) return sendHtml(req, res, 400, errorPage(parsed.error));
    const { params } = parsed;
    const session = currentSession(req, origin);
    if (!session) {
      redirectToLogin(res, origin, search);
      return;
    }
    const fields = formParams(q);
    const now = Date.now();
    const consent = signConsent({
      s: sha256b64(session.id),
      u: session.user.id,
      q: sha256b64(fields.toString()),
      e: now + CONSENT_TTL_MS,
      n: randomBytes(16).toString("base64url"),
    });
    sendHtml(req, res, 200, consentPage(session.user, params, fields, consent), consentCsp(params.redirectUri));
  }

  async function token(req: IncomingMessage, res: ServerResponse): Promise<void> {
    const raw = await readBody(req, 16 * 1024);
    if (!raw) return sendJsonFor(req, res, 413, { error: "invalid_request", error_description: "本文が大きすぎます" }, NO_STORE);
    const form = new URLSearchParams(raw.toString("utf8"));
    const fail = (error: string, description: string) => sendJsonFor(req, res, 400, { error, error_description: description }, NO_STORE);
    const grant = form.get("grant_type");
    const clientId = form.get("client_id") ?? "";
    if (!clientId) return fail("invalid_client", "client_id を指定してください");
    const now = Date.now();

    if (grant === "authorization_code") {
      const code = form.get("code") ?? "";
      const pending = code ? codes.get(code) : undefined;
      // 認可コードは 1 回だけ。失敗しても使えなくする
      if (code) codes.delete(code);
      if (!pending || pending.expires <= now) return fail("invalid_grant", "認可コードが無効か、期限が切れています");
      if (pending.clientId !== clientId) return fail("invalid_grant", "client_id が認可のときと違います");
      if ((form.get("redirect_uri") ?? "") !== pending.redirectUri) return fail("invalid_grant", "redirect_uri が認可のときと違います");
      const verifier = form.get("code_verifier") ?? "";
      if (!/^[A-Za-z0-9._~-]{43,128}$/.test(verifier) || !safeEqual(sha256b64(verifier), pending.challenge)) {
        return fail("invalid_grant", "code_verifier が合いません");
      }
      if ((form.get("resource") ?? "") !== pending.resource) return fail("invalid_grant", "resource が認可のときと違います");
      const user = state.user(pending.userId);
      if (!user) return fail("invalid_grant", "許可したユーザーが見つかりません");
      const accessToken = `kza_${randomBytes(32).toString("base64url")}`;
      const refreshToken = `kzr_${randomBytes(32).toString("base64url")}`;
      try {
        await state.addOAuthConnection(pending.connectionId, {
          userId: user.id,
          clientId: pending.clientId,
          clientName: pending.clientName,
          resource: pending.resource,
          accessToken,
          accessExpiresAt: now + ACCESS_TOKEN_TTL_SECONDS * 1000,
          refreshToken,
          refreshExpiresAt: now + REFRESH_TOKEN_TTL_SECONDS * 1000,
        });
      } catch {
        return fail("server_error", "接続を保存できませんでした");
      }
      return sendJsonFor(
        req,
        res,
        200,
        { access_token: accessToken, token_type: "Bearer", expires_in: ACCESS_TOKEN_TTL_SECONDS, refresh_token: refreshToken },
        NO_STORE,
      );
    }

    if (grant === "refresh_token") {
      const refreshToken = form.get("refresh_token") ?? "";
      const found = state.oauthRefreshLookup(refreshToken);
      if (!found) return fail("invalid_grant", "更新用トークンが無効か、期限が切れています");
      if (found.kind === "reused") {
        await state.revokeOAuthConnectionById(found.connection.id);
        security.record({
          type: "oauth.token.reuse",
          user: found.user,
          ...requestInfo(req),
          target: `oauth:${found.connection.id}`,
          detail: { client: found.connection.clientName },
        });
        return fail("invalid_grant", "使用済みの更新用トークンが使われたため、接続を取り消しました");
      }
      if (found.connection.clientId !== clientId) return fail("invalid_grant", "client_id が接続と違います");
      if (!found.user) return fail("invalid_grant", "接続したユーザーが見つかりません");
      const requestedResource = form.get("resource");
      if (requestedResource !== null && requestedResource !== found.connection.resource) return fail("invalid_grant", "resource が接続と違います");
      const accessToken = `kza_${randomBytes(32).toString("base64url")}`;
      const nextRefresh = `kzr_${randomBytes(32).toString("base64url")}`;
      const rotated = await state.rotateOAuthRefresh(
        refreshToken,
        accessToken,
        nextRefresh,
        now + ACCESS_TOKEN_TTL_SECONDS * 1000,
        now + REFRESH_TOKEN_TTL_SECONDS * 1000,
      );
      if (!rotated) return fail("invalid_grant", "更新用トークンが無効か、期限が切れています");
      return sendJsonFor(
        req,
        res,
        200,
        { access_token: accessToken, token_type: "Bearer", expires_in: ACCESS_TOKEN_TTL_SECONDS, refresh_token: nextRefresh },
        NO_STORE,
      );
    }

    return fail("unsupported_grant_type", "grant_type は authorization_code か refresh_token にしてください");
  }

  return async function handleOAuth(req: IncomingMessage, res: ServerResponse, pathname: string, search: string): Promise<boolean> {
    const method = req.method ?? "GET";
    const origin = originFor(req);
    const metadata = pathname === PROTECTED_RESOURCE_METADATA_PATH || pathname === AUTHORIZATION_SERVER_METADATA_PATH || pathname === OPENID_CONFIGURATION_PATH;
    if (metadata) {
      if (!hostMatches(req, origin)) return false;
      if (method !== "GET" && method !== "HEAD") {
        sendJsonFor(req, res, 405, { error: "Method Not Allowed" }, { allow: "GET, HEAD" });
        return true;
      }
      metadataResponse(req, res, origin, pathname);
      return true;
    }
    if (!isOAuthEndpointPath(pathname)) return false;
    if (!hostMatches(req, origin)) {
      if ((method === "GET" || method === "HEAD") && pathname === OAUTH_AUTHORIZE_PATH) {
        res.writeHead(302, { location: `${origin}${pathname}${search}`, "cache-control": "no-store" });
        res.end();
        return true;
      }
      sendJsonFor(req, res, 404, { error: "Not Found" });
      return true;
    }
    if (pathname === OAUTH_AUTHORIZE_PATH) {
      if (method !== "GET" && method !== "HEAD" && method !== "POST") {
        sendJsonFor(req, res, 405, { error: "Method Not Allowed" }, { allow: "GET, HEAD, POST" });
        return true;
      }
      await authorize(req, res, search);
      return true;
    }
    if (pathname === OAUTH_TOKEN_PATH) {
      if (method !== "POST") {
        sendJsonFor(req, res, 405, { error: "Method Not Allowed" }, { allow: "POST" });
        return true;
      }
      await token(req, res);
      return true;
    }
    if (pathname === OAUTH_REGISTER_PATH) {
      if (method !== "POST") {
        sendJsonFor(req, res, 405, { error: "Method Not Allowed" }, { allow: "POST" });
        return true;
      }
      await register(req, res);
      return true;
    }
    sendJsonFor(req, res, 404, { error: "Not Found" });
    return true;
  };
}
