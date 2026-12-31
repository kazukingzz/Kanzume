/**
 * MCP の Streamable HTTP エンドポイント（/_mcp）。
 * 外部の MCP SDK を足さず、JSON-RPC 2.0 の initialize / tools/list / tools/call を既存の依存だけで扱う。
 * 認証は個人デプロイトークン（Authorization: Bearer）で、メンバーのトークンは参加サイトだけに制限する
 */
import { createHash, randomBytes } from "node:crypto";
import type { IncomingMessage, ServerResponse } from "node:http";
import type { User } from "../admin/state.ts";
import { mib, UserFacingError } from "../errors.ts";
import { configuredRootHost, readBody, requestHost, requestToken, sendJson } from "../http.ts";
import { requestInfo } from "../security/audit.ts";
import { MCP_PATH, PROTECTED_RESOURCE_METADATA_PATH } from "./constants.ts";
import { mcpOrigin } from "./origin.ts";
import { buildTools, invokeTool, type McpDeps } from "./tools.ts";

export { MCP_PATH };

const SERVER_INFO = { name: "kanzume", version: "0.1.0" };
const SUPPORTED_PROTOCOL_VERSIONS = ["2025-06-18", "2024-11-05"];
const DEFAULT_PROTOCOL_VERSION = "2025-06-18";
const SESSION_TTL_MS = 24 * 60 * 60 * 1000;
const MAX_SESSIONS_PER_USER = 1000;
const SMALL_BODY_LIMIT = 64 * 1024;

interface Session {
  id: string;
  /** 個人トークンはトークンのハッシュ、OAuth は許可した接続の ID に結びつける */
  credentialKey: string;
  userId: string;
  protocolVersion: string;
  lastSeen: number;
}

interface Auth {
  token: string;
  user: User;
  access: { sites: string[] | null };
  credentialKey: string;
  kind: "token" | "oauth";
  connectionId: string | null;
  clientName: string | null;
}

const isObject = (v: unknown): v is Record<string, unknown> => !!v && typeof v === "object" && !Array.isArray(v);

const tokenHash = (token: string) => createHash("sha256").update(token).digest("hex");

function originAllowed(req: IncomingMessage, deps: McpDeps): boolean {
  const origin = req.headers.origin;
  if (origin === undefined) return true;
  let url: URL;
  try {
    url = new URL(origin);
  } catch {
    return false;
  }
  const hostname = url.hostname.toLowerCase();
  const requestHostname = requestHost(req).toLowerCase().replace(/:\d+$/, "");
  if (hostname === requestHostname) return true;
  const root = configuredRootHost(deps.config.origin, deps.state.domain);
  return !!root && hostname === root.toLowerCase().replace(/:\d+$/, "");
}

/** クライアントが application/json を受け取れるか（text/event-stream だけを要求されたら応答できないので 406 にする） */
function acceptsJson(req: IncomingMessage): boolean {
  const raw = req.headers.accept;
  if (!raw?.trim()) return true;
  const types = raw
    .toLowerCase()
    .split(",")
    .map((part) => part.trim().split(";")[0].trim());
  return types.includes("*/*") || types.includes("application/json") || types.includes("application/*");
}

function sendRpcResult(res: ServerResponse, id: string | number | null, result: unknown, headers: Record<string, string> = {}): void {
  sendJson(res, 200, { jsonrpc: "2.0", id, result }, headers);
}

function sendRpcError(
  res: ServerResponse,
  status: number,
  id: string | number | null,
  code: number,
  message: string,
  headers: Record<string, string> = {},
): void {
  sendJson(res, status, { jsonrpc: "2.0", id, error: { code, message } }, headers);
}

function headerValue(req: IncomingMessage, name: string): string | undefined {
  const value = req.headers[name];
  return Array.isArray(value) ? value[0] : value;
}

export function createMcpHandler(deps: McpDeps) {
  const tools = buildTools(deps.config);
  const sessions = new Map<string, Session>();
  // 本文の上限は、ファイルを Base64 で渡したとき（4/3 倍）と JSON のエスケープの余裕を見て決める。
  // 展開後のサイズ・ファイル数は decodeInputFiles と extractTarGz が既存と同じ上限で確かめる
  const bodyLimit = Math.ceil((deps.config.maxUploadBytes * 4) / 3) + 4 * 1024 * 1024;

  const pruneSessions = (userId: string) => {
    const now = Date.now();
    for (const [id, session] of sessions) if (now - session.lastSeen > SESSION_TTL_MS) sessions.delete(id);
    for (;;) {
      let count = 0;
      let oldest: string | undefined;
      for (const [id, session] of sessions) {
        if (session.userId !== userId) continue;
        count++;
        if (oldest === undefined) oldest = id;
      }
      if (count < MAX_SESSIONS_PER_USER || oldest === undefined) break;
      sessions.delete(oldest);
    }
  };

  const recordTokenUse = (req: IncomingMessage, auth: Auth) => {
    if (auth.kind === "token") {
      const found = deps.state.findUserToken(auth.token);
      if (!found) return;
      deps.security.record({
        type: "token.use",
        user: found.user,
        ...requestInfo(req),
        target: `token:${found.info.id}`,
        detail: { via: "mcp", site: null, token: found.info.name },
      });
      return;
    }
    deps.security.record({
      type: "token.use",
      user: auth.user,
      ...requestInfo(req),
      target: `oauth:${auth.connectionId}`,
      detail: { via: "mcp", site: null, token: auth.clientName, connection: auth.connectionId },
    });
  };

  const authenticate = (req: IncomingMessage): Auth | null => {
    const token = requestToken(req);
    const credential = deps.state.mcpCredential(token);
    if (!credential) return null;
    if (credential.kind === "token") {
      return {
        token,
        user: credential.user,
        access: credential.access,
        credentialKey: `token:${tokenHash(token)}`,
        kind: "token",
        connectionId: null,
        clientName: null,
      };
    }
    // トークンを出したときの resource と、今のこの Kanzume の MCP の URL が違うなら使わない
    const expectedResource = `${mcpOrigin(req, deps.config, deps.state, deps.sites)}${MCP_PATH}`;
    if (credential.connection.resource !== expectedResource) return null;
    return {
      token,
      user: credential.user,
      access: credential.access,
      credentialKey: `oauth:${credential.connection.id}`,
      kind: "oauth",
      connectionId: credential.connection.id,
      clientName: credential.connection.clientName,
    };
  };

  const resourceMetadataUrl = (req: IncomingMessage) => `${mcpOrigin(req, deps.config, deps.state, deps.sites)}${PROTECTED_RESOURCE_METADATA_PATH}`;
  const unauthorized = (req: IncomingMessage, res: ServerResponse) =>
    sendJson(
      res,
      401,
      { error: "Token が違います" },
      { "www-authenticate": `Bearer${requestToken(req) ? ' error="invalid_token",' : ""} resource_metadata="${resourceMetadataUrl(req)}"` },
    );

  return async function handleMcp(req: IncomingMessage, res: ServerResponse): Promise<void> {
    const method = req.method ?? "GET";
    if (!originAllowed(req, deps)) return sendJson(res, 403, { error: "Origin が一致しません" });
    const auth = authenticate(req);
    if (!auth) return unauthorized(req, res);

    if (method === "DELETE") {
      const sid = headerValue(req, "mcp-session-id");
      if (!sid) return sendJson(res, 400, { error: "Mcp-Session-Id ヘッダーが必要です" });
      const session = sessions.get(sid);
      if (!session || session.credentialKey !== auth.credentialKey) return sendJson(res, 404, { error: "セッションが見つかりません" });
      sessions.delete(sid);
      res.writeHead(204);
      res.end();
      return;
    }
    if (method !== "POST") {
      res.writeHead(405, { allow: "POST, DELETE", "content-type": "text/plain; charset=utf-8" });
      res.end("Method Not Allowed");
      return;
    }
    if (!acceptsJson(req)) return sendJson(res, 406, { error: "Accept に application/json を含めてください" });

    const dispatchBody = async (body: Buffer | null, insideIntake: boolean) => {
      if (!body) {
        return sendJson(res, 413, { error: `リクエストの本文が大きすぎます（ファイルは ${mib(deps.config.maxUploadBytes)} 以内）` }, { connection: "close" });
      }
      const current = authenticate(req);
      if (!current) return unauthorized(req, res);
      let parsed: unknown;
      try {
        parsed = JSON.parse(body.toString("utf8"));
      } catch {
        return sendRpcError(res, 400, null, -32700, "JSON を解析できません");
      }
      if (!isObject(parsed) || parsed.jsonrpc !== "2.0" || typeof parsed.method !== "string") {
        const id = isObject(parsed) && (typeof parsed.id === "string" || typeof parsed.id === "number") ? parsed.id : null;
        return sendRpcError(res, 400, id, -32600, "不正な JSON-RPC リクエストです");
      }
      const idPresent = Object.hasOwn(parsed, "id");
      const rawId = parsed.id;
      if (idPresent && !(rawId === null || typeof rawId === "string" || typeof rawId === "number")) {
        return sendRpcError(res, 400, null, -32600, "id が不正です");
      }
      const id = idPresent ? (rawId as string | number | null) : null;
      const rpcMethod = parsed.method;
      const params = parsed.params;
      if (params !== undefined && !isObject(params)) {
        if (!idPresent) {
          res.writeHead(202);
          res.end();
          return;
        }
        return sendRpcError(res, 200, id, -32602, "params はオブジェクトにしてください");
      }
      const paramsObj = isObject(params) ? params : {};

      // 通知（id なし）は応答を返さず 202 にする（notifications/initialized など）
      if (!idPresent) {
        res.writeHead(202);
        res.end();
        return;
      }

      if (rpcMethod === "initialize") {
        recordTokenUse(req, current);
        const requested = typeof paramsObj.protocolVersion === "string" ? paramsObj.protocolVersion : "";
        const protocolVersion = SUPPORTED_PROTOCOL_VERSIONS.includes(requested) ? requested : DEFAULT_PROTOCOL_VERSION;
        pruneSessions(current.user.id);
        const idValue = randomBytes(24).toString("base64url");
        const now = Date.now();
        sessions.set(idValue, {
          id: idValue,
          credentialKey: current.credentialKey,
          userId: current.user.id,
          protocolVersion,
          lastSeen: now,
        });
        return sendRpcResult(
          res,
          id,
          {
            protocolVersion,
            capabilities: { tools: { listChanged: false } },
            serverInfo: SERVER_INFO,
            instructions:
              "Kanzume のサイト一覧・作成・デプロイを行う MCP サーバーです。ファイル群は deploy_site か create_and_deploy_site でデプロイできます。",
          },
          { "mcp-session-id": idValue },
        );
      }

      const sid = headerValue(req, "mcp-session-id");
      if (!sid) return sendRpcError(res, 400, id, -32000, "Mcp-Session-Id ヘッダーが必要です（initialize の応答で返った値を使ってください）");
      const session = sessions.get(sid);
      if (!session || session.credentialKey !== current.credentialKey) {
        return sendRpcError(res, 404, id, -32001, "セッションが見つかりません。initialize からやり直してください");
      }
      if (Date.now() - session.lastSeen > SESSION_TTL_MS) {
        sessions.delete(sid);
        return sendRpcError(res, 404, id, -32001, "セッションの期限が切れました。initialize からやり直してください");
      }
      const versionHeader = headerValue(req, "mcp-protocol-version");
      if (versionHeader && !SUPPORTED_PROTOCOL_VERSIONS.includes(versionHeader)) {
        return sendRpcError(res, 400, id, -32000, `未対応の MCP プロトコルバージョンです: ${versionHeader}`);
      }
      session.lastSeen = Date.now();
      sessions.delete(sid);
      sessions.set(sid, session);

      recordTokenUse(req, current);
      try {
        if (rpcMethod === "ping") return sendRpcResult(res, id, {});
        if (rpcMethod === "tools/list") return sendRpcResult(res, id, { tools });
        if (rpcMethod === "tools/call") {
          const toolName = paramsObj.name;
          if (typeof toolName !== "string" || !toolName) return sendRpcError(res, 200, id, -32602, "ツール名を指定してください");
          const toolArgs = paramsObj.arguments;
          if (toolArgs !== undefined && !isObject(toolArgs)) return sendRpcError(res, 200, id, -32602, "arguments はオブジェクトにしてください");
          const result = await invokeTool(deps, req, current.token, current.user, current.access, toolName, isObject(toolArgs) ? toolArgs : {}, insideIntake);
          if (result === null) return sendRpcError(res, 200, id, -32602, `ツール ${toolName} はありません`);
          if (!result.ok) return sendRpcResult(res, id, { content: [{ type: "text", text: result.error }], isError: true });
          return sendRpcResult(res, id, { content: [{ type: "text", text: JSON.stringify(result.data) }] });
        }
        return sendRpcError(res, 200, id, -32601, `メソッド ${rpcMethod} はありません`);
      } catch (err) {
        console.error("[mcp] リクエストの処理で例外:", err);
        const message = err instanceof UserFacingError ? err.message : "サーバーでエラーが起きました";
        return sendRpcError(res, 200, id, -32603, message);
      }
    };

    const dispatch = (insideIntake: boolean) => readBody(req, bodyLimit).then((body) => dispatchBody(body, insideIntake));

    const declared = Number(req.headers["content-length"]);
    const hasDeclared = Number.isFinite(declared);
    if (hasDeclared && declared <= SMALL_BODY_LIMIT) return dispatch(false);

    const rejectByTokenOrSize = (): boolean => {
      if (!(auth.access.sites === null || auth.access.sites.length > 0)) {
        sendJson(res, 403, { error: "このトークンではデプロイできません（参加しているサイトがありません）" }, { connection: "close" });
        return true;
      }
      if (hasDeclared && declared > bodyLimit) {
        sendJson(res, 413, { error: `リクエストの本文が大きすぎます（ファイルは ${mib(deps.config.maxUploadBytes)} 以内）` }, { connection: "close" });
        return true;
      }
      return false;
    };

    const rejectSession = (): boolean => {
      const sid = headerValue(req, "mcp-session-id");
      if (!sid) {
        sendRpcError(res, 400, null, -32000, "Mcp-Session-Id ヘッダーが必要です（initialize の応答で返った値を使ってください）", { connection: "close" });
        return true;
      }
      const session = sessions.get(sid);
      if (!session || session.credentialKey !== auth.credentialKey) {
        sendRpcError(res, 404, null, -32001, "セッションが見つかりません。initialize からやり直してください", { connection: "close" });
        return true;
      }
      if (Date.now() - session.lastSeen > SESSION_TTL_MS) {
        sessions.delete(sid);
        sendRpcError(res, 404, null, -32001, "セッションの期限が切れました。initialize からやり直してください", { connection: "close" });
        return true;
      }
      return false;
    };

    if (rejectByTokenOrSize()) return;
    if (!hasDeclared && !headerValue(req, "mcp-session-id")) {
      // セッションのない長さ不明の本文は chunked の initialize かもしれないので、intake の外で 64 KiB までだけ受け取る
      const body = await readBody(req, SMALL_BODY_LIMIT);
      if (!body) {
        return sendRpcError(res, 400, null, -32000, "Mcp-Session-Id ヘッダーが必要です（initialize の応答で返った値を使ってください）", {
          connection: "close",
        });
      }
      return dispatchBody(body, false);
    }
    if (rejectSession()) return;
    return deps.deployer.intake(() => dispatch(true));
  };
}
