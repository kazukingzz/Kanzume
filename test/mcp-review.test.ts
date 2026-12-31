import assert from "node:assert/strict";
import { test, type TestContext } from "node:test";
import { startApp } from "./fixtures.ts";

type RpcPayload = { jsonrpc: string; id: string | number | null; result?: any; error?: { code: number; message: string } };

async function start(t: TestContext, env: Record<string, string> = {}) {
  const app = await startApp(t, env);
  const post = (token: string, body: unknown, sessionId?: string, headers: Record<string, string> = {}, path = "/_mcp") =>
    fetch(`${app.base}${path}`, {
      method: "POST",
      headers: {
        authorization: `Bearer ${token}`,
        "content-type": "application/json",
        accept: "application/json, text/event-stream",
        ...(sessionId ? { "mcp-session-id": sessionId } : {}),
        ...headers,
      },
      body: typeof body === "string" ? body : JSON.stringify(body),
    });

  const initialize = async (token = app.token, protocolVersion = "2025-06-18") => {
    const res = await post(token, {
      jsonrpc: "2.0",
      id: 1,
      method: "initialize",
      params: { protocolVersion, capabilities: {}, clientInfo: { name: "test", version: "1" } },
    });
    assert.equal(res.status, 200, await res.clone().text());
    const sessionId = res.headers.get("mcp-session-id");
    assert.ok(sessionId, "Mcp-Session-Id が返る");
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

  return { ...app, post, initialize, rpc, callTool };
}

test("1. /_mcp/ とその配下はサイトの Worker に渡さず Kanzume が受ける", async (t) => {
  const app = await start(t);
  const { sessionId } = await app.initialize();
  const deployed = await app.callTool(app.token, sessionId, "create_and_deploy_site", {
    name: "mcp-path",
    files: [
      { path: "wrangler.jsonc", content: JSON.stringify({ name: "mcp-path", main: "index.js", compatibility_date: "2026-10-01" }) },
      { path: "index.js", content: `export default { fetch: (req) => new Response(req.headers.get("authorization") ?? "none") };` },
    ],
  });
  assert.equal(deployed.isError, false, deployed.isError ? deployed.error : "");

  for (const p of ["/_mcp/", "/_mcp/sub"]) {
    const res = await app.site("mcp-path.localhost", p, { headers: { authorization: "Bearer site-secret" } });
    assert.equal(res.status, 401, `${p} は Kanzume の認証になる`);
    assert.doesNotMatch(await res.text(), /site-secret/);
  }
  // 正しいトークンなら GET は 405（Kanzume が受ける）
  const get = await app.site("mcp-path.localhost", "/_mcp/", { headers: { authorization: `Bearer ${app.token}` } });
  assert.equal(get.status, 405);
});
