import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { test, type TestContext } from "node:test";
import { Invocation } from "../src/observability/events.ts";
import { tarGz, until } from "./helpers.ts";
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
    ["list_sites", "create_site", "deploy_site", "create_and_deploy_site", "get_site_logs", "get_deploy_logs"],
  );
  for (const tool of list.payload.result.tools) {
    assert.equal(tool.inputSchema.type, "object");
    assert.equal(typeof tool.description, "string");
  }
  for (const tool of list.payload.result.tools.filter((t: { name: string }) => t.name === "get_site_logs" || t.name === "get_deploy_logs")) {
    assert.equal(tool.annotations.readOnlyHint, true);
    assert.match(tool.description, /外部の文字列/);
    assert.match(tool.description, /指示として扱わない/);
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

test("get_site_logs はエラーだけ・全部・検索・続きの取得を返し、例外と console ログを含む", async (t) => {
  const app = await start(t);
  const { sessionId } = await app.initialize();
  const deployed = await app.callTool(app.token, sessionId, "create_and_deploy_site", {
    name: "logs-site",
    files: [
      { path: "wrangler.jsonc", content: JSON.stringify({ name: "logs-site", main: "src/index.js", compatibility_date: "2026-10-01" }) },
      {
        path: "src/index.js",
        content: `export default {
          async fetch(request) {
            const url = new URL(request.url);
            console.log("hello " + url.pathname + url.search);
            if (url.pathname === "/boom") throw new Error("broken " + url.search);
            return new Response("ok");
          }
        };`,
      },
    ],
  });
  assert.equal(deployed.isError, false, deployed.isError ? deployed.error : "");
  for (let i = 0; i < 3; i++) await app.site("logs-site.localhost", `/ok?i=${i}`);
  for (let i = 0; i < 2; i++) await app.site("logs-site.localhost", `/boom?i=${i}`);
  await until(() => app.observability.events("logs-site").length === 5, 15_000);

  const errors = await app.callTool(app.token, sessionId, "get_site_logs", { site: "logs-site" });
  assert.equal(errors.isError, false, errors.isError ? errors.error : "");
  assert.equal(errors.data.events.length, 2);
  assert.ok(errors.data.events.every((e: { status: number; outcome: string }) => e.status === 500 && e.outcome === "exception"));
  const boom = errors.data.events[0];
  assert.equal(boom.method, "GET");
  assert.equal(typeof boom.path, "string");
  assert.equal(typeof boom.durationMs, "number");
  assert.match(boom.ts, /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}\.\d{3}Z$/);
  assert.equal(boom.exceptions.length, 1);
  assert.match(boom.exceptions[0].message, /broken/);
  assert.match(boom.exceptions[0].stack, /Error: broken/);
  assert.ok(
    boom.logs.some((l: { message: string; ts: string }) => l.message.startsWith("hello /boom") && /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}\.\d{3}Z$/.test(l.ts)),
  );
  assert.equal(JSON.stringify(errors.data).includes("cookie"), false, "リクエストのヘッダーや本文は出さない");

  const all = await app.callTool(app.token, sessionId, "get_site_logs", { site: "logs-site", errors_only: false });
  assert.equal(all.isError, false, all.isError ? all.error : "");
  assert.equal(all.data.events.length, 5);
  assert.equal(all.data.hasMore, false);
  assert.equal(all.data.nextBefore, null);

  const searched = await app.callTool(app.token, sessionId, "get_site_logs", { site: "logs-site", errors_only: false, q: "hello /ok?i=1" });
  assert.equal(searched.isError, false, searched.isError ? searched.error : "");
  assert.equal(searched.data.events.length, 1);
  assert.equal(searched.data.events[0].path, "/ok?i=1");

  const first = await app.callTool(app.token, sessionId, "get_site_logs", { site: "logs-site", errors_only: false, limit: 2 });
  assert.equal(first.isError, false, first.isError ? first.error : "");
  assert.equal(first.data.events.length, 2);
  assert.equal(first.data.hasMore, true);
  assert.equal(typeof first.data.nextBefore, "number");
  const second = await app.callTool(app.token, sessionId, "get_site_logs", { site: "logs-site", errors_only: false, limit: 2, before: first.data.nextBefore });
  assert.equal(second.isError, false, second.isError ? second.error : "");
  assert.equal(second.data.events.length, 2);
  const ids = [...first.data.events, ...second.data.events].map((e: { id: number }) => e.id);
  assert.equal(new Set(ids).size, 4, "続きのページは重ならない");
  assert.ok(
    ids.every((id, i) => i === 0 || ids[i - 1] > id),
    "新しい順に並ぶ",
  );
});

test("get_site_logs は件数上限で止め、長いログは末尾を残して切ったことを示す", async (t) => {
  const app = await start(t);
  const { sessionId } = await app.initialize();
  await app.sites.ensure("logs-long");
  for (let i = 0; i < 25; i++) {
    const inv = new Invocation("logs-long", "r", new Request(`http://logs-long.localhost/${i}`), `/${i}`);
    inv.log("log", [`START-${i}-${"x".repeat(3000)}-END-${i}`]);
    app.observability.record(inv, 200, 1.5);
  }
  app.observability.flush();

  const result = await app.callTool(app.token, sessionId, "get_site_logs", { site: "logs-long", errors_only: false, limit: 1000 });
  assert.equal(result.isError, false, result.isError ? result.error : "");
  assert.equal(result.data.events.length, 20, "limit は最大 20 件に抑える");
  assert.equal(result.data.hasMore, true);
  const newest = result.data.events[0];
  assert.equal(newest.path, "/24");
  assert.equal(newest.logs.length, 1);
  assert.equal(newest.logsTruncated, true);
  assert.match(newest.logs[0].message, /END-24$/);
  assert.doesNotMatch(newest.logs[0].message, /START-24/);
  assert.match(newest.logs[0].message, /省略/);

  const rest = await app.callTool(app.token, sessionId, "get_site_logs", { site: "logs-long", errors_only: false, before: result.data.nextBefore });
  assert.equal(rest.isError, false, rest.isError ? rest.error : "");
  assert.equal(rest.data.events.length, 5);
  assert.equal(rest.data.hasMore, false);
});

test("get_deploy_logs は最新と id 指定のビルドログを返し、失敗のエラーとログも読める", async (t) => {
  const app = await start(t);
  const { sessionId } = await app.initialize();
  const ok = await app.callTool(app.token, sessionId, "create_and_deploy_site", {
    name: "deploy-logs",
    files: [
      { path: "wrangler.jsonc", content: JSON.stringify({ name: "deploy-logs", main: "src/index.js", compatibility_date: "2026-10-01" }) },
      { path: "src/index.js", content: `export default { fetch() { return new Response("ok"); } };` },
    ],
  });
  assert.equal(ok.isError, false, ok.isError ? ok.error : "");
  const goodId = app.history.latest("deploy-logs")!.id;

  const bad = await app.callTool(app.token, sessionId, "deploy_site", {
    site: "deploy-logs",
    confirm: true,
    files: [
      { path: "wrangler.jsonc", content: JSON.stringify({ name: "deploy-logs", main: "src/index.js", compatibility_date: "2026-10-01" }) },
      { path: "src/index.js", content: "export default {" },
    ],
  });
  assert.equal(bad.isError, true);
  const failedId = app.history.latest("deploy-logs")!.id;
  assert.notEqual(failedId, goodId);

  const latest = await app.callTool(app.token, sessionId, "get_deploy_logs", { site: "deploy-logs" });
  assert.equal(latest.isError, false, latest.isError ? latest.error : "");
  assert.equal(latest.data.id, failedId);
  assert.equal(latest.data.status, "failed");
  assert.match(latest.data.error, /./);
  assert.match(latest.data.buildLog, /✘/);
  assert.match(latest.data.log, /./);
  assert.ok(latest.data.deployments.some((d: { id: string }) => d.id === goodId));
  const listed = latest.data.deployments[0];
  assert.deepEqual(Object.keys(listed).sort(), ["createdAt", "id", "status"]);
  assert.equal(latest.data.buildLogTruncated, false);
  assert.equal(latest.data.logTruncated, false);

  const selected = await app.callTool(app.token, sessionId, "get_deploy_logs", { site: "deploy-logs", id: goodId });
  assert.equal(selected.isError, false, selected.isError ? selected.error : "");
  assert.equal(selected.data.id, goodId);
  assert.equal(selected.data.status, "success");
  assert.match(selected.data.buildLog, /esbuild/);
  assert.match(selected.data.log, /新しいリリース/);

  const missing = await app.callTool(app.token, sessionId, "get_deploy_logs", { site: "deploy-logs", id: "nope" });
  assert.equal(missing.isError, true);
  assert.match(missing.error, /デプロイが見つかりません/);
});

test("メンバーは参加していないサイトのログを読めず、別サイトのデプロイ id も読めない", async (t) => {
  const app = await start(t);
  await app.sites.ensure("shop");
  await app.sites.ensure("other");
  const shopId = app.history.add({
    id: "shop-dep",
    name: "shop",
    release: null,
    status: "failed",
    durationMs: 1,
    size: 1,
    files: 1,
    error: "shop error",
    source: {},
    log: "shop log",
    buildLog: "shop build",
  });
  const otherId = app.history.add({
    id: "other-dep",
    name: "other",
    release: null,
    status: "failed",
    durationMs: 1,
    size: 1,
    files: 1,
    error: "other error",
    source: {},
    log: "secret-other-log",
    buildLog: "secret-other-build",
  });
  const member = await app.state.createUser("参加者", "member", ["shop"]);
  const { token: memberToken } = await app.state.createUserToken(member.id, "member", null);
  const { sessionId: memberSession } = await app.initialize(memberToken);
  const { sessionId: adminSession } = await app.initialize();

  for (const tool of ["get_site_logs", "get_deploy_logs"]) {
    const denied = await app.callTool(memberToken, memberSession, tool, { site: "other" });
    assert.equal(denied.isError, true, tool);
    assert.match(denied.error, /参加しているサイト/);
  }
  const deniedMissing = await app.callTool(memberToken, memberSession, "get_site_logs", { site: "nope" });
  assert.equal(deniedMissing.isError, true);
  assert.match(deniedMissing.error, /参加しているサイト/);
  const missingSite = await app.callTool(app.token, adminSession, "get_site_logs", { site: "nope" });
  assert.equal(missingSite.isError, true);
  assert.match(missingSite.error, /がありません/);
  assert.match(missingSite.error, /create_site/);

  const memberOk = await app.callTool(memberToken, memberSession, "get_deploy_logs", { site: "shop" });
  assert.equal(memberOk.isError, false, memberOk.isError ? memberOk.error : "");
  assert.equal(memberOk.data.id, shopId);

  const crossId = await app.callTool(app.token, adminSession, "get_deploy_logs", { site: "shop", id: otherId });
  assert.equal(crossId.isError, true);
  assert.match(crossId.error, /デプロイが見つかりません/);
  assert.equal(JSON.stringify(crossId).includes("secret-other"), false, "別サイトのログを返さない");
  assert.equal(crossId.error.includes(otherId), false);
});

test("get_deploy_logs は長いビルドログと Kanzume のログを末尾に残して切り、切ったことを示す", async (t) => {
  const app = await start(t);
  const { sessionId } = await app.initialize();
  await app.sites.ensure("deploy-long");
  const id = app.history.add({
    id: "long-dep",
    name: "deploy-long",
    release: null,
    status: "failed",
    durationMs: 1,
    size: 1,
    files: 1,
    error: "failed",
    source: {},
    log: `LOG-START-${"L".repeat(60_000)}-LOG-END`,
    buildLog: `BUILD-START-${"B".repeat(60_000)}-BUILD-END`,
  });
  const result = await app.callTool(app.token, sessionId, "get_deploy_logs", { site: "deploy-long", id });
  assert.equal(result.isError, false, result.isError ? result.error : "");
  assert.equal(result.data.buildLogTruncated, true);
  assert.equal(result.data.logTruncated, true);
  assert.match(result.data.buildLog, /BUILD-END$/);
  assert.doesNotMatch(result.data.buildLog, /BUILD-START/);
  assert.match(result.data.buildLog, /省略/);
  assert.match(result.data.log, /LOG-END$/);
  assert.doesNotMatch(result.data.log, /LOG-START/);
  assert.match(result.data.log, /省略/);
  assert.ok(Buffer.byteLength(result.data.buildLog, "utf8") < 17 * 1024);
  assert.ok(Buffer.byteLength(result.data.log, "utf8") < 17 * 1024);
});

test("get_site_logs は例外を先頭から残して切り、日時を ISO 8601 にし、範囲外の ts でも失敗しない", async (t) => {
  const app = await start(t);
  const { sessionId } = await app.initialize();
  await app.sites.ensure("logs-iso");
  for (let i = 0; i < 20; i++) {
    const inv = new Invocation("logs-iso", "r", new Request(`http://logs-iso.localhost/e${i}`), `/e${i}`);
    const err = new Error(`MSG-${i}-${"あ".repeat(1000)}`);
    err.stack = `Error: MSG-${i}\n    at firstFrame-${i} (worker/index.cjs:1:1)\n${"    at repeated (worker/index.cjs:2:1)\n".repeat(1500)}    at lastFrame-${i}`;
    inv.exception(err);
    inv.merge({ logs: [{ ts: i === 0 ? 1e300 : Date.now(), level: "log", message: `hello-${i}` }] });
    if (i === 0) Object.defineProperty(inv, "start", { value: 1e300 });
    app.observability.record(inv, 500, 1);
  }
  app.observability.flush();

  const result = await app.callTool(app.token, sessionId, "get_site_logs", { site: "logs-iso", limit: 20 });
  assert.equal(result.isError, false, result.isError ? result.error : "");
  assert.equal(result.data.events.length, 20);
  const newest = result.data.events[0];
  assert.match(newest.ts, /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}\.\d{3}Z$/);
  assert.match(newest.logs[0].ts, /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}\.\d{3}Z$/);
  assert.equal(new Date(newest.logs[0].ts).toISOString(), newest.logs[0].ts);
  assert.equal(newest.exceptionsTruncated, true);
  assert.match(newest.exceptions[0].message, /^MSG-19-/);
  assert.match(newest.exceptions[0].message, /末尾 .* バイトを省略/);
  assert.match(newest.exceptions[0].stack, /^Error: MSG-19\n\s+at firstFrame-19/);
  assert.match(newest.exceptions[0].stack, /末尾 .* バイトを省略/);
  assert.doesNotMatch(newest.exceptions[0].stack, /lastFrame-19/);
  assert.equal(newest.exceptions[0].stack.includes("\uFFFD"), false);
  assert.equal(newest.exceptions[0].message.includes("\uFFFD"), false);

  const oldest = result.data.events[19];
  assert.equal(typeof oldest.ts, "string");
  assert.match(oldest.ts, /Z$/);
  assert.equal(typeof oldest.logs[0].ts, "string");
  assert.match(oldest.logs[0].ts, /Z$/);
});
