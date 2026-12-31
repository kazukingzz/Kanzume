import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { test, type TestContext } from "node:test";
import { tarGz } from "./helpers.ts";
import { startApp } from "./fixtures.ts";

type RpcPayload = { jsonrpc: string; id: string | number | null; result?: any; error?: { code: number; message: string } };

async function start(t: TestContext, env: Record<string, string> = {}) {
  const app = await startApp(t, env);
  const post = (token: string, body: unknown, sessionId?: string, headers: Record<string, string> = {}) =>
    fetch(`${app.base}/_mcp`, {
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
    const note = await post(token, { jsonrpc: "2.0", method: "notifications/initialized" }, sessionId);
    assert.equal(note.status, 202);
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

test("未認証は 401、initialize でセッションを作り、tools/list と DELETE が動く", async (t) => {
  const app = await start(t);
  const { base } = app;

  const noAuth = await fetch(`${base}/_mcp`, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "initialize", params: {} }),
  });
  assert.equal(noAuth.status, 401);
  assert.match(noAuth.headers.get("www-authenticate") ?? "", /Bearer/);
  assert.equal((await app.post("wrong", { jsonrpc: "2.0", id: 1, method: "initialize", params: {} })).status, 401);
  assert.equal((await fetch(`${base}/_mcp`)).status, 401);

  const { sessionId, init } = await app.initialize();
  assert.equal(init.protocolVersion, "2025-06-18");
  assert.equal(init.serverInfo.name, "kanzume");
  assert.equal(init.capabilities.tools.listChanged, false);

  // 未対応のプロトコルバージョンは、サーバーが対応するバージョンを返す
  const old = await app.initialize(undefined, "1999-01-01");
  assert.equal(old.init.protocolVersion, "2025-06-18");

  const missing = await app.rpc(app.token, undefined, { jsonrpc: "2.0", id: 2, method: "tools/list" });
  assert.equal(missing.res.status, 400);

  const unknown = await app.rpc(app.token, "bogus-session", { jsonrpc: "2.0", id: 2, method: "tools/list" });
  assert.equal(unknown.res.status, 404);

  const list = await app.rpc(app.token, sessionId, { jsonrpc: "2.0", id: 3, method: "tools/list" });
  assert.deepEqual(
    list.payload.result.tools.map((tool: { name: string }) => tool.name),
    ["list_sites", "create_site", "deploy_site", "create_and_deploy_site"],
  );
  for (const tool of list.payload.result.tools) {
    assert.equal(tool.inputSchema.type, "object");
    assert.equal(typeof tool.description, "string");
  }
  const ping = await app.rpc(app.token, sessionId, { jsonrpc: "2.0", id: 4, method: "ping" });
  assert.deepEqual(ping.payload.result, {});

  const get = await fetch(`${base}/_mcp`, { headers: { authorization: `Bearer ${app.token}` } });
  assert.equal(get.status, 405);
  assert.match(get.headers.get("allow") ?? "", /POST/);

  const del = await fetch(`${base}/_mcp`, { method: "DELETE", headers: { authorization: `Bearer ${app.token}`, "mcp-session-id": sessionId } });
  assert.equal(del.status, 204);
  const afterDelete = await app.rpc(app.token, sessionId, { jsonrpc: "2.0", id: 5, method: "tools/list" });
  assert.equal(afterDelete.res.status, 404);
});

test("Origin が一致しないリクエストと、JSON を受け取れない Accept は断る", async (t) => {
  const app = await start(t);
  const badOrigin = await app.post(app.token, { jsonrpc: "2.0", id: 1, method: "initialize", params: {} }, undefined, { origin: "https://evil.example" });
  assert.equal(badOrigin.status, 403);
  const badAccept = await app.post(app.token, { jsonrpc: "2.0", id: 1, method: "initialize", params: {} }, undefined, { accept: "text/event-stream" });
  assert.equal(badAccept.status, 406);
  const okOrigin = await app.post(app.token, { jsonrpc: "2.0", id: 1, method: "initialize", params: {} }, undefined, { origin: app.base });
  assert.equal(okOrigin.status, 200);
});

test("create_site → deploy_site で静的サイトが公開され、履歴とリポジトリに残る。上書きは confirm が必要", async (t) => {
  const app = await start(t);
  const { sessionId } = await app.initialize();

  const before = await app.callTool(app.token, sessionId, "list_sites");
  assert.deepEqual(before.data.sites, []);

  const created = await app.callTool(app.token, sessionId, "create_site", { name: " MCP-Static " });
  assert.equal(created.isError, false);
  assert.equal(created.data.name, "mcp-static");
  assert.equal(created.data.created, true);
  assert.match(created.data.url, /mcp-static/);

  const deployed = await app.callTool(app.token, sessionId, "deploy_site", {
    site: "mcp-static",
    files: [{ path: "index.html", content: "<h1>from mcp</h1>" }],
  });
  assert.equal(deployed.isError, false, deployed.isError ? deployed.error : "");
  assert.equal(deployed.data.static, true);
  assert.ok(deployed.data.release);
  assert.equal(typeof deployed.data.commit, "string", "サイトのリポジトリにもコミットする");
  assert.equal(await (await app.site("mcp-static.localhost")).text(), "<h1>from mcp</h1>");
  assert.equal(app.sites.get("mcp-static")!.get()!.manifest.main, null);
  assert.equal(app.history.latest("mcp-static")?.status, "success");
  assert.match(app.history.latest("mcp-static")?.source.commitMessage ?? "", /MCP からデプロイ/);
  assert.equal(await app.repos.exists("mcp-static"), true);

  const listed = await app.callTool(app.token, sessionId, "list_sites");
  assert.equal(listed.data.sites.length, 1);
  assert.equal(listed.data.sites[0].name, "mcp-static");
  assert.equal(listed.data.sites[0].deployed, true);
  assert.equal(listed.data.sites[0].kind, "static");
  assert.equal(listed.data.sites[0].latest.status, "success");

  const overwrite = await app.callTool(app.token, sessionId, "deploy_site", {
    site: "mcp-static",
    files: [{ path: "index.html", content: "<h1>v2</h1>" }],
  });
  assert.equal(overwrite.isError, true);
  assert.match(overwrite.error, /confirm: true/);
  assert.equal(await (await app.site("mcp-static.localhost")).text(), "<h1>from mcp</h1>");

  const replaced = await app.callTool(app.token, sessionId, "deploy_site", {
    site: "mcp-static",
    confirm: true,
    files: [{ path: "index.html", content: "<h1>v2</h1>" }],
  });
  assert.equal(replaced.isError, false, replaced.isError ? replaced.error : "");
  assert.equal(await (await app.site("mcp-static.localhost")).text(), "<h1>v2</h1>");
  assert.equal(app.history.list("mcp-static").filter((d) => d.status === "success").length, 2);

  const existing = await app.callTool(app.token, sessionId, "create_site", { name: "mcp-static" });
  assert.equal(existing.isError, true);
  assert.match(existing.error, /既にあります/);

  const missing = await app.callTool(app.token, sessionId, "deploy_site", { site: "nope", files: [{ path: "index.html", content: "x" }] });
  assert.equal(missing.isError, true);
  assert.match(missing.error, /create_site/);
});

test("create_and_deploy_site で Worker サイトを一発で作成・デプロイでき、失敗したらサイトを残さない", async (t) => {
  const app = await start(t);
  const { sessionId } = await app.initialize();

  const result = await app.callTool(app.token, sessionId, "create_and_deploy_site", {
    name: "mcp-worker",
    files: [
      { path: "wrangler.jsonc", content: JSON.stringify({ name: "ignored-name", main: "src/index.js", compatibility_date: "2026-10-01" }) },
      { path: "src/index.js", content: `export default { fetch: () => new Response("from mcp worker") };` },
    ],
  });
  assert.equal(result.isError, false, result.isError ? result.error : "");
  assert.equal(result.data.created, true);
  assert.equal(result.data.static, false);
  assert.equal(await (await app.site("mcp-worker.localhost")).text(), "from mcp worker");
  assert.notEqual(app.sites.get("mcp-worker")!.get()!.manifest.main, null);
  assert.equal(app.sites.has("ignored-name"), false);

  const broken = await app.callTool(app.token, sessionId, "create_and_deploy_site", {
    name: "mcp-broken",
    files: [
      { path: "wrangler.jsonc", content: JSON.stringify({ name: "x", main: "index.js", compatibility_date: "2026-10-01" }) },
      { path: "index.js", content: "syntax error (" },
    ],
  });
  assert.equal(broken.isError, true);
  assert.equal(app.sites.has("mcp-broken"), false, "失敗したら作ったサイトを残さない");
  assert.equal(app.history.list("mcp-broken").length, 0, "作ったサイトの履歴も片付ける");
});

test("tar_gz_base64 と content_base64 でデプロイでき、パストラバーサルと不正な入力は弾く", async (t) => {
  const app = await start(t);
  const { sessionId } = await app.initialize();
  assert.equal((await app.callTool(app.token, sessionId, "create_site", { name: "mcp-tar" })).isError, false);
  assert.equal((await app.callTool(app.token, sessionId, "create_site", { name: "mcp-bin" })).isError, false);

  const archive = tarGz(t, { "index.html": "<p>from tar</p>", "dir/a.txt": "hello" });
  const tar = await app.callTool(app.token, sessionId, "deploy_site", { site: "mcp-tar", tar_gz_base64: archive.toString("base64") });
  assert.equal(tar.isError, false, tar.isError ? tar.error : "");
  assert.equal(tar.data.static, true);
  assert.equal(await (await app.site("mcp-tar.localhost")).text(), "<p>from tar</p>");
  assert.equal(await (await app.site("mcp-tar.localhost", "/dir/a.txt")).text(), "hello");

  const bytes = Buffer.from([0, 1, 2, 255]);
  const bin = await app.callTool(app.token, sessionId, "deploy_site", {
    site: "mcp-bin",
    files: [
      { path: "index.html", content: "<p>bin</p>" },
      { path: "blob.bin", content_base64: bytes.toString("base64") },
    ],
  });
  assert.equal(bin.isError, false, bin.isError ? bin.error : "");
  const got = Buffer.from(await (await app.site("mcp-bin.localhost", "/blob.bin")).arrayBuffer());
  assert.deepEqual(got, bytes);

  const traversal = await app.callTool(app.token, sessionId, "deploy_site", {
    site: "mcp-tar",
    confirm: true,
    files: [{ path: "../evil.txt", content: "x" }],
  });
  assert.equal(traversal.isError, true);
  assert.match(traversal.error, /不正なパス/);
  assert.equal(fs.existsSync(path.join(app.dataDir, "evil.txt")), false);
  assert.equal(await (await app.site("mcp-tar.localhost")).text(), "<p>from tar</p>", "弾いたデプロイは反映されない");

  const both = await app.callTool(app.token, sessionId, "deploy_site", {
    site: "mcp-tar",
    confirm: true,
    files: [{ path: "index.html", content: "x", content_base64: "eA==" }],
  });
  assert.equal(both.isError, true);
  const empty = await app.callTool(app.token, sessionId, "deploy_site", { site: "mcp-tar", confirm: true });
  assert.equal(empty.isError, true);
  const badPath = await app.callTool(app.token, sessionId, "create_site", { name: "Bad Name!" });
  assert.equal(badPath.isError, true);
  assert.match(badPath.error, /サイト名/);
});

test("メンバーのトークンは参加サイトだけに見え、作成や権限外のデプロイはできない", async (t) => {
  const app = await start(t);
  await app.sites.ensure("shop");
  await app.sites.ensure("other");
  const member = await app.state.createUser("参加者", "member", ["shop"]);
  const { token: memberToken } = await app.state.createUserToken(member.id, "member", null);
  const { sessionId } = await app.initialize(memberToken);

  const listed = await app.callTool(memberToken, sessionId, "list_sites");
  assert.deepEqual(
    listed.data.sites.map((s: { name: string }) => s.name),
    ["shop"],
  );

  const create = await app.callTool(memberToken, sessionId, "create_site", { name: "new-site" });
  assert.equal(create.isError, true);
  assert.match(create.error, /管理者/);
  const createDeploy = await app.callTool(memberToken, sessionId, "create_and_deploy_site", {
    name: "new-site",
    files: [{ path: "index.html", content: "x" }],
  });
  assert.equal(createDeploy.isError, true);
  assert.equal(app.sites.has("new-site"), false);

  const forbidden = await app.callTool(memberToken, sessionId, "deploy_site", {
    site: "other",
    files: [{ path: "index.html", content: "x" }],
  });
  assert.equal(forbidden.isError, true);
  assert.match(forbidden.error, /参加しているサイト/);
  assert.equal(app.sites.get("other")!.get(), undefined);

  const ok = await app.callTool(memberToken, sessionId, "deploy_site", {
    site: "shop",
    files: [{ path: "index.html", content: "member site" }],
  });
  assert.equal(ok.isError, false, ok.isError ? ok.error : "");
  assert.equal(await (await app.site("shop.localhost")).text(), "member site");
  assert.equal(app.sites.memberDeployed("shop"), true);

  // ルートドメインのサイトにはメンバーはデプロイできない
  await app.sites.setRoot("shop");
  const rootAttempt = await app.callTool(memberToken, sessionId, "deploy_site", {
    site: "shop",
    confirm: true,
    files: [{ path: "index.html", content: "overwritten?" }],
  });
  assert.equal(rootAttempt.isError, true);
  assert.match(rootAttempt.error, /ルートドメイン/);
  assert.equal(await (await app.site("shop.localhost")).text(), "member site");

  // セッションはトークンに紐づく
  const { sessionId: adminSession } = await app.initialize();
  const crossToken = await app.rpc(memberToken, adminSession, { jsonrpc: "2.0", id: 2, method: "tools/list" });
  assert.equal(crossToken.res.status, 404);
});

test("サイズ上限・ビルド失敗・JSON-RPC のエラーを既存と同じ振る舞いで扱う", async (t) => {
  const app = await start(t, { KANZUME_MAX_UPLOAD_MB: "0.01" });
  const { sessionId } = await app.initialize();
  await app.callTool(app.token, sessionId, "create_site", { name: "small" });
  await app.callTool(app.token, sessionId, "create_site", { name: "broken" });

  const tooBig = await app.callTool(app.token, sessionId, "deploy_site", {
    site: "small",
    files: [{ path: "index.html", content: "x".repeat(20_000) }],
  });
  assert.equal(tooBig.isError, true);
  assert.match(tooBig.error, /アップロードは/);
  assert.equal(app.sites.get("small")!.get(), undefined);

  const buildFail = await app.callTool(app.token, sessionId, "deploy_site", {
    site: "broken",
    files: [
      { path: "wrangler.jsonc", content: JSON.stringify({ name: "broken", main: "index.js", compatibility_date: "2026-10-01" }) },
      { path: "index.js", content: "export default {" },
    ],
  });
  assert.equal(buildFail.isError, true);
  assert.equal(app.history.latest("broken")?.status, "failed");

  const parse = await app.post(app.token, "{not json");
  assert.equal(parse.status, 400);
  const parsePayload = (await parse.json()) as RpcPayload;
  assert.equal(parsePayload.error?.code, -32700);

  const invalid = await app.rpc(app.token, sessionId, { id: 1, method: "ping" });
  assert.equal(invalid.res.status, 400);
  assert.equal(invalid.payload.error?.code, -32600);

  const unknownTool = await app.rpc(app.token, sessionId, { jsonrpc: "2.0", id: 2, method: "tools/call", params: { name: "nope", arguments: {} } });
  assert.equal(unknownTool.res.status, 200);
  assert.equal(unknownTool.payload.error?.code, -32602);

  const unknownMethod = await app.rpc(app.token, sessionId, { jsonrpc: "2.0", id: 3, method: "resources/list" });
  assert.equal(unknownMethod.res.status, 200);
  assert.equal(unknownMethod.payload.error?.code, -32601);
});
