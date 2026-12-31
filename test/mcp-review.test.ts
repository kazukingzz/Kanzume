import assert from "node:assert/strict";
import http from "node:http";
import { test, type TestContext } from "node:test";
import { deploySiteFiles, stripCommonTopFolder } from "../src/deploy/site-files.ts";
import { manifest, rawTarEntry, rawTarGz, tarGz } from "./helpers.ts";
import { startApp } from "./fixtures.ts";

type RpcPayload = { jsonrpc: string; id: string | number | null; result?: any; error?: { code: number; message: string } };

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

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

/** 本文の送信を開いたままにする POST。contentLength を null にすると Content-Length を付けない（chunked） */
function openPost(base: string, token: string, options: { sessionId?: string; contentLength?: number | null }, initial: string) {
  const url = new URL(base);
  const headers: Record<string, string> = {
    authorization: `Bearer ${token}`,
    "content-type": "application/json",
    accept: "application/json, text/event-stream",
  };
  if (options.sessionId) headers["mcp-session-id"] = options.sessionId;
  if (options.contentLength !== null && options.contentLength !== undefined) headers["content-length"] = String(options.contentLength);
  const req = http.request({ hostname: url.hostname, port: Number(url.port), path: "/_mcp", method: "POST", headers });
  const response = new Promise<{ status: number; body: string; headers: http.IncomingHttpHeaders }>((resolve, reject) => {
    req.on("response", (res) => {
      const chunks: Buffer[] = [];
      res.on("data", (c) => chunks.push(c));
      res.on("end", () => resolve({ status: res.statusCode ?? 0, body: Buffer.concat(chunks).toString("utf8"), headers: res.headers }));
    });
    req.on("error", reject);
  });
  response.catch(() => {});
  const closed = new Promise<void>((resolve) => req.on("close", () => resolve()));
  req.write(initial);
  return {
    response,
    closed,
    finish: (rest = "") => {
      req.end(rest);
      return response;
    },
    abort: () => req.destroy(),
  };
}

const settleWithin = <T>(promise: Promise<T>, ms = 800): Promise<T | null> => Promise.race([promise, sleep(ms).then(() => null)]);
const closedWithin = (promise: Promise<void>, ms = 800): Promise<boolean> => Promise.race([promise.then(() => true), sleep(ms).then(() => false)]);

function paxTarGz(entries: Record<string, string>): Buffer {
  const blocks: Buffer[] = [];
  for (const [path, content] of Object.entries(entries)) {
    const body = ` path=${path}\n`;
    let length = Buffer.byteLength(body);
    let record = `${length}${body}`;
    while (Buffer.byteLength(record) !== length) {
      length = Buffer.byteLength(record);
      record = `${length}${body}`;
    }
    blocks.push(rawTarEntry("PaxHeader", Buffer.from(record), "x"));
    blocks.push(rawTarEntry("file", Buffer.from(content)));
  }
  return rawTarGz(blocks);
}

/** Node の http.request で、本文を送り終わらずに開いたままにする */
function slowRawPost(base: string, token: string, body: string, sessionId?: string) {
  const url = new URL(base);
  const headers: Record<string, string> = {
    authorization: `Bearer ${token}`,
    "content-type": "application/json",
    accept: "application/json, text/event-stream",
    "content-length": String(Buffer.byteLength(body)),
  };
  if (sessionId) headers["mcp-session-id"] = sessionId;
  const req = http.request({ hostname: url.hostname, port: Number(url.port), path: "/_mcp", method: "POST", headers });
  const response = new Promise<{ status: number; body: string }>((resolve, reject) => {
    req.on("response", (res) => {
      const chunks: Buffer[] = [];
      res.on("data", (c) => chunks.push(c));
      res.on("end", () => resolve({ status: res.statusCode ?? 0, body: Buffer.concat(chunks).toString("utf8") }));
    });
    req.on("error", reject);
  });
  response.catch(() => {});
  req.write(body.slice(0, 10));
  return {
    finish: () => {
      req.end(body.slice(10));
      return response;
    },
    abort: () => req.destroy(),
  };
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

test("2. MCP の files と tar_gz_base64 から .git / node_modules / __MACOSX / .DS_Store を除き、0 件ならエラー", async (t) => {
  const app = await start(t);
  const { sessionId } = await app.initialize();
  await app.callTool(app.token, sessionId, "create_site", { name: "mcp-filter-files" });
  await app.callTool(app.token, sessionId, "create_site", { name: "mcp-filter-tar" });

  const files = await app.callTool(app.token, sessionId, "deploy_site", {
    site: "mcp-filter-files",
    files: [
      { path: "index.html", content: "<h1>clean</h1>" },
      { path: ".git/config", content: "secret" },
      { path: "node_modules/pkg/index.js", content: "module.exports = 1;" },
      { path: "__MACOSX/._index.html", content: "junk" },
      { path: ".DS_Store", content: "junk" },
    ],
  });
  assert.equal(files.isError, false, files.isError ? files.error : "");
  assert.deepEqual(
    (await app.repos.tree("mcp-filter-files", "main")).map((f) => f.path),
    ["public/index.html", "wrangler.jsonc"],
  );

  const archive = tarGz(t, {
    "index.html": "<h1>clean tar</h1>",
    ".git/config": "secret",
    "node_modules/pkg/index.js": "module.exports = 1;",
    "__MACOSX/._index.html": "junk",
    ".DS_Store": "junk",
  });
  const tar = await app.callTool(app.token, sessionId, "deploy_site", { site: "mcp-filter-tar", tar_gz_base64: archive.toString("base64") });
  assert.equal(tar.isError, false, tar.isError ? tar.error : "");
  assert.deepEqual(
    (await app.repos.tree("mcp-filter-tar", "main")).map((f) => f.path),
    ["public/index.html", "wrangler.jsonc"],
  );

  const onlyIgnoredFiles = await app.callTool(app.token, sessionId, "deploy_site", {
    site: "mcp-filter-files",
    confirm: true,
    files: [
      { path: ".git/config", content: "secret" },
      { path: "node_modules/pkg/index.js", content: "x" },
      { path: ".DS_Store", content: "x" },
    ],
  });
  assert.equal(onlyIgnoredFiles.isError, true);
  assert.match(onlyIgnoredFiles.error, /ファイルがありません/);

  const ignoredTar = tarGz(t, { ".git/config": "secret", "__MACOSX/._x": "junk" });
  const onlyIgnoredTar = await app.callTool(app.token, sessionId, "deploy_site", {
    site: "mcp-filter-tar",
    confirm: true,
    tar_gz_base64: ignoredTar.toString("base64"),
  });
  assert.equal(onlyIgnoredTar.isError, true);
  assert.match(onlyIgnoredTar.error, /ファイルがありません/);
});

test("3. MCP の tar.gz と files は全ファイル共通の先頭フォルダを外し、tar の中の設定も見つける", async (t) => {
  const app = await start(t);
  const { sessionId } = await app.initialize();
  await app.callTool(app.token, sessionId, "create_site", { name: "mcp-folder-tar" });
  await app.callTool(app.token, sessionId, "create_site", { name: "mcp-folder-files" });

  const archive = tarGz(t, {
    "my-app/wrangler.jsonc": JSON.stringify({ name: "ignored", main: "src/index.js", compatibility_date: "2026-10-01" }),
    "my-app/src/index.js": `export default { fetch: () => new Response("from folder worker") };`,
  });
  const tar = await app.callTool(app.token, sessionId, "deploy_site", { site: "mcp-folder-tar", tar_gz_base64: archive.toString("base64") });
  assert.equal(tar.isError, false, tar.isError ? tar.error : "");
  assert.equal(tar.data.static, false);
  assert.notEqual(app.sites.get("mcp-folder-tar")!.get()!.manifest.main, null);
  assert.equal(await (await app.site("mcp-folder-tar.localhost")).text(), "from folder worker");
  assert.deepEqual(
    (await app.repos.tree("mcp-folder-tar", "main")).map((f) => f.path),
    ["src/index.js", "wrangler.jsonc"],
  );

  const files = await app.callTool(app.token, sessionId, "deploy_site", {
    site: "mcp-folder-files",
    files: [{ path: "dist/index.html", content: "<h1>from dist folder</h1>" }],
  });
  assert.equal(files.isError, false, files.isError ? files.error : "");
  assert.equal(files.data.static, true);
  assert.equal(await (await app.site("mcp-folder-files.localhost")).text(), "<h1>from dist folder</h1>");
  assert.deepEqual(
    (await app.repos.tree("mcp-folder-files", "main")).map((f) => f.path),
    ["public/index.html", "wrangler.jsonc"],
  );
});

test("4. 大きな本文の受信は intake の中で 1 つずつ行い、小さな initialize は詰まらせない", async (t) => {
  const app = await start(t);
  const { sessionId } = await app.initialize();
  const bigBody = `${JSON.stringify({ jsonrpc: "2.0", id: 7, method: "ping" })}${" ".repeat(100 * 1024)}`;
  const slow = slowRawPost(app.base, app.token, bigBody, sessionId);
  try {
    await sleep(150);
    // 大きな本文の受信が intake を占めている間、ほかの intake は始まらない
    let marker = false;
    const markerDone = app.deployer.intake(async () => {
      marker = true;
    });
    await sleep(100);
    assert.equal(marker, false, "本文の受信中は intake が空かない");

    const small = await app.post(app.token, {
      jsonrpc: "2.0",
      id: 2,
      method: "initialize",
      params: { protocolVersion: "2025-06-18", capabilities: {}, clientInfo: { name: "small", version: "1" } },
    });
    assert.equal(small.status, 200, "小さな initialize は巨大な本文の送信を待たない");
    await small.arrayBuffer();

    const result = await slow.finish();
    assert.equal(result.status, 200, result.body);
    assert.deepEqual((JSON.parse(result.body) as RpcPayload).result, {});
    await markerDone;
    assert.equal(marker, true, "本文の受信が終わると intake が進む");
  } finally {
    slow.abort();
  }
});

test("4. 大きな本文の tools/call は intake の中で処理されデッドロックしない", async (t) => {
  const app = await start(t);
  const { sessionId } = await app.initialize();
  await app.callTool(app.token, sessionId, "create_site", { name: "mcp-large" });
  const content = "x".repeat(100 * 1024);
  const deployed = await app.callTool(app.token, sessionId, "deploy_site", {
    site: "mcp-large",
    files: [{ path: "index.html", content }],
  });
  assert.equal(deployed.isError, false, deployed.isError ? deployed.error : "");
  assert.equal((await (await app.site("mcp-large.localhost")).text()).length, content.length);
  const listed = await app.callTool(app.token, sessionId, "list_sites");
  assert.equal(listed.isError, false);
});

test("5. 本文の受信後に権限をやり直し、待っている間に管理者でなくなったらサイトを作らない", async (t) => {
  const app = await start(t);

  // (a) 本文の受信中にトークンを取り消すと list_sites は 401 になり、古い access を使わない
  const created = await app.state.createUserToken(app.state.setupUserId, "slow", null);
  const { sessionId: slowSession } = await app.initialize(created.token);
  const listBody = JSON.stringify({ jsonrpc: "2.0", id: 20, method: "tools/call", params: { name: "list_sites", arguments: {} } });
  const slowList = slowRawPost(app.base, created.token, listBody, slowSession);
  await sleep(150);
  await app.state.revokeUserToken(app.state.setupUserId, created.info.id);
  const listed = await slowList.finish();
  assert.equal(listed.status, 401);
  assert.equal(app.sites.has("stale-site"), false);

  // (b) 本文の受信中に管理者からメンバーに外されると create_site は断る
  const otherAdmin = await app.state.createUser("もう一人の管理者", "admin");
  assert.ok(otherAdmin);
  const { sessionId } = await app.initialize();
  const createBody = JSON.stringify({
    jsonrpc: "2.0",
    id: 21,
    method: "tools/call",
    params: { name: "create_site", arguments: { name: "stale-site" } },
  });
  const slowCreate = slowRawPost(app.base, app.token, createBody, sessionId);
  await sleep(150);
  await app.state.updateUser(app.state.setupUserId, { role: "member" });
  const createRes = await slowCreate.finish();
  assert.equal(createRes.status, 200);
  const parsed = JSON.parse(createRes.body) as RpcPayload;
  assert.equal(parsed.result.isError, true);
  assert.match(parsed.result.content[0].text, /管理者/);
  assert.equal(app.sites.has("stale-site"), false);
});

test("5. create_and_deploy_site は intake の順番待ちの後にも管理者かを確かめる", async (t) => {
  const app = await start(t);
  const otherAdmin = await app.state.createUser("もう一人の管理者", "admin");
  assert.ok(otherAdmin);
  const { sessionId } = await app.initialize();
  let release!: () => void;
  const held = new Promise<void>((r) => (release = r));
  void app.deployer.intake(() => held);
  const pending = app.callTool(app.token, sessionId, "create_and_deploy_site", {
    name: "demoted-site",
    files: [{ path: "index.html", content: "x" }],
  });
  await sleep(200);
  await app.state.updateUser(app.state.setupUserId, { role: "member" });
  release();
  const result = await pending;
  assert.equal(result.isError, true);
  assert.match(result.error, /管理者/);
  assert.equal(app.sites.has("demoted-site"), false);
});

test("6a. 公開に成功したあとに URL を作れなくても、公開済みサイトを消さず成功として返す", async (t) => {
  const app = await start(t);
  const { sessionId } = await app.initialize();
  const originalUrls = app.sites.urls.bind(app.sites);
  app.sites.urls = () => {
    throw new Error("URL を作れません");
  };
  let result: Awaited<ReturnType<typeof app.callTool>>;
  try {
    result = await app.callTool(app.token, sessionId, "create_and_deploy_site", {
      name: "mcp-keep",
      files: [{ path: "index.html", content: "<h1>published</h1>" }],
    });
  } finally {
    app.sites.urls = originalUrls;
  }
  assert.equal(result.isError, false, result.isError ? result.error : "");
  assert.equal(app.sites.has("mcp-keep"), true);
  assert.equal(await (await app.site("mcp-keep.localhost")).text(), "<h1>published</h1>");
});

test("6b. 別の経路で作られた同名サイトは、失敗しても片付けない", async (t) => {
  const app = await start(t);
  const { sessionId } = await app.initialize();
  const origEnsure = app.sites.ensure.bind(app.sites);
  let injected = false;
  const sitesAny = app.sites as any;
  if (typeof sitesAny.create === "function") {
    const origCreate = sitesAny.create.bind(app.sites);
    sitesAny.create = async (name: string) => {
      if (name === "race-site" && !injected) {
        injected = true;
        await origEnsure(name);
        return null;
      }
      return origCreate(name);
    };
  } else {
    app.sites.ensure = async (name: string) => {
      if (name === "race-site" && !injected) {
        injected = true;
        await origEnsure(name);
      }
      return origEnsure(name);
    };
  }
  const result = await app.callTool(app.token, sessionId, "create_and_deploy_site", {
    name: "race-site",
    files: [{ path: "wrangler.jsonc", content: "{not valid json" }],
  });
  assert.equal(result.isError, true);
  assert.equal(injected, true);
  assert.equal(app.sites.has("race-site"), true, "別の経路で作られたサイトを消さない");
});

test("6b. 自分が作ったサイトでも、リリースがあるときは片付けない", async (t) => {
  const app = await start(t);
  const { sessionId } = await app.initialize();
  let release!: () => void;
  const held = new Promise<void>((r) => (release = r));
  const exclusive = app.deployer.exclusive("release-race", () => held);
  const pending = app.callTool(app.token, sessionId, "create_and_deploy_site", {
    name: "release-race",
    files: [{ path: "wrangler.jsonc", content: "{not valid json" }],
  });
  await sleep(200);
  const store = app.sites.get("release-race")!;
  const published = await store.createRelease(manifest({ name: "release-race" }), [{ path: "index.cjs", data: Buffer.from("") }]);
  await store.activate(published);
  release();
  await exclusive;
  const result = await pending;
  assert.equal(result.isError, true);
  assert.equal(app.sites.has("release-race"), true, "リリースがあるサイトは消さない");
  assert.equal(app.sites.get("release-race")!.get()?.id, published.id);
});

test("6c. create_and_deploy_site が失敗したら、アクセス権・リポジトリ・履歴も片付ける", async (t) => {
  const app = await start(t);
  const { sessionId } = await app.initialize();
  const member = await app.state.createUser("参加者", "member", ["cleanup-site"]);
  await app.state.createInvite("cleanup-site", app.state.setupUserId);
  const result = await app.callTool(app.token, sessionId, "create_and_deploy_site", {
    name: "cleanup-site",
    files: [{ path: "wrangler.jsonc", content: "{not valid json" }],
  });
  assert.equal(result.isError, true);
  assert.equal(app.sites.has("cleanup-site"), false);
  assert.equal(await app.repos.exists("cleanup-site"), false);
  assert.deepEqual(app.history.list("cleanup-site"), []);
  assert.equal(app.state.user(member.id)!.sites.includes("cleanup-site"), false);
  assert.deepEqual(app.state.invites("cleanup-site"), []);
});

test("7. deploy_site は順番待ちの間に公開されたリリースを confirm なしで上書きしない", async (t) => {
  const app = await start(t);
  const { sessionId } = await app.initialize();
  await app.callTool(app.token, sessionId, "create_site", { name: "waited" });
  let release!: () => void;
  const held = new Promise<void>((r) => (release = r));
  const exclusive = app.deployer.exclusive("waited", () => held);
  const pending = app.callTool(app.token, sessionId, "deploy_site", {
    site: "waited",
    files: [{ path: "index.html", content: "<h1>new</h1>" }],
  });
  await sleep(200);
  const store = app.sites.get("waited")!;
  const release0 = await store.createRelease(
    manifest({
      name: "waited",
      main: null,
      assets: { binding: null, htmlHandling: "auto-trailing-slash", notFoundHandling: "none", runWorkerFirst: false },
    }),
    [
      { path: "wrangler.jsonc", data: Buffer.from(JSON.stringify({ name: "waited", compatibility_date: "2026-10-01", assets: { directory: "public" } })) },
      { path: "assets/index.html", data: Buffer.from("existing") },
    ],
  );
  await store.activate(release0);
  release();
  await exclusive;
  const result = await pending;
  assert.equal(result.isError, true);
  assert.match(result.error, /confirm: true/);
  assert.equal(await (await app.site("waited.localhost")).text(), "existing");
});

test("8. deploySiteFiles は受け付け時の byAdmin ではなく反映時の access.admin を使う", async (t) => {
  const app = await start(t);
  await app.sites.ensure("shop");
  const user = app.state.user(app.state.setupUserId)!;
  const input = {
    siteName: "shop",
    files: [
      { path: "wrangler.jsonc", data: Buffer.from(JSON.stringify({ name: "shop", compatibility_date: "2026-10-01", assets: { directory: "public" } })) },
      { path: "public/index.html", data: Buffer.from("x") },
    ],
    hasConfig: true,
    message: "test",
    user,
    guard: () => ({ ok: true as const, admin: false }),
    byAdmin: true,
  } as unknown as Parameters<typeof deploySiteFiles>[1];
  const outcome = await deploySiteFiles({ repos: app.repos, deployer: app.deployer, sites: app.sites }, input);
  assert.equal(outcome.ok, true);
  assert.equal(app.sites.memberDeployed("shop"), true);
});

test("9. MCP のセッション上限はユーザーごとで、使った順に古いものから消す", async (t) => {
  const app = await start(t);
  const member = await app.state.createUser("参加者", "member", []);
  const { token: memberToken } = await app.state.createUserToken(member.id, "member", null);
  const { sessionId: memberSession } = await app.initialize(memberToken);
  const ids: string[] = [];
  for (let i = 0; i < 1000; i++) {
    const res = await app.post(app.token, {
      jsonrpc: "2.0",
      id: i,
      method: "initialize",
      params: { protocolVersion: "2025-06-18", capabilities: {}, clientInfo: { name: "loop", version: "1" } },
    });
    assert.equal(res.status, 200);
    const sid = res.headers.get("mcp-session-id")!;
    if (i < 2) ids.push(sid);
    await res.arrayBuffer();
  }
  // 別のユーザーのセッションは追い出されない
  const memberList = await app.rpc(memberToken, memberSession, { jsonrpc: "2.0", id: 1, method: "tools/list" });
  assert.equal(memberList.res.status, 200);
  // 最後に使ったセッションは残り、次に古いものが消える
  const touched = await app.rpc(app.token, ids[0], { jsonrpc: "2.0", id: 2, method: "tools/list" });
  assert.equal(touched.res.status, 200);
  const extra = await app.post(app.token, {
    jsonrpc: "2.0",
    id: 1001,
    method: "initialize",
    params: { protocolVersion: "2025-06-18", capabilities: {}, clientInfo: { name: "loop", version: "1" } },
  });
  assert.equal(extra.status, 200);
  await extra.arrayBuffer();
  const stillTouched = await app.rpc(app.token, ids[0], { jsonrpc: "2.0", id: 3, method: "tools/list" });
  assert.equal(stillTouched.res.status, 200, "使ったばかりのセッションは残る");
  const evicted = await app.rpc(app.token, ids[1], { jsonrpc: "2.0", id: 4, method: "tools/list" });
  assert.equal(evicted.res.status, 404, "次に古いセッションが消える");
});

test("10. 未対応のプロトコルバージョンは既定の対応版に交渉する", async (t) => {
  const app = await start(t);
  const old = await app.initialize(undefined, "2025-03-26");
  assert.equal(old.init.protocolVersion, "2025-06-18");
  const batch = await app.post(app.token, JSON.stringify([{ jsonrpc: "2.0", id: 1, method: "ping" }]));
  assert.equal(batch.status, 400);
});

test("11. 深いパスの先頭フォルダ除去は 1 回の走査で終わり、結果は今までと同じ", () => {
  const depth = Math.floor((39 * 1024 - 5) / 2);
  const deepPath = `${"a/".repeat(depth)}file`;
  const started = performance.now();
  const result = stripCommonTopFolder([{ path: deepPath, data: Buffer.from("x") }]);
  const elapsed = performance.now() - started;
  assert.equal(result[0].path, "file", "ファイル名は残す");
  assert.ok(elapsed < 200, `${elapsed.toFixed(1)}ms`);

  const files = [
    { path: "a/b/c/index.html", data: Buffer.from("1") },
    { path: "a/b/c/d/app.js", data: Buffer.from("2") },
  ];
  assert.deepEqual(
    stripCommonTopFolder(files).map((f) => f.path),
    ["index.html", "d/app.js"],
  );
  assert.equal(
    stripCommonTopFolder([
      { path: "a/b", data: Buffer.from("") },
      { path: "a/b/c", data: Buffer.from("") },
    ])[0].path,
    "b",
  );
  assert.equal(stripCommonTopFolder([{ path: "index.html", data: Buffer.from("") }])[0].path, "index.html");
});

test("11. MCP は長すぎる・深すぎるパスを files と tar_gz_base64 の両方で先頭フォルダを外す前に断る", async (t) => {
  const app = await start(t);
  const { sessionId } = await app.initialize();
  await app.callTool(app.token, sessionId, "create_site", { name: "mcp-path-limit" });
  await app.callTool(app.token, sessionId, "create_site", { name: "mcp-path-limit-tar" });

  const deepPath = `${"a/".repeat(65)}index.html`;
  const longPath = `${Array.from({ length: 32 }, () => "a".repeat(40)).join("/")}/index.html`;

  const deepFiles = await app.callTool(app.token, sessionId, "deploy_site", {
    site: "mcp-path-limit",
    files: [{ path: deepPath, content: "x" }],
  });
  assert.equal(deepFiles.isError, true);
  assert.match(deepFiles.error, /深すぎ/);

  const longFiles = await app.callTool(app.token, sessionId, "deploy_site", {
    site: "mcp-path-limit",
    files: [{ path: longPath, content: "x" }],
  });
  assert.equal(longFiles.isError, true);
  assert.match(longFiles.error, /長すぎ/);

  const deepTar = await app.callTool(app.token, sessionId, "deploy_site", {
    site: "mcp-path-limit-tar",
    tar_gz_base64: paxTarGz({ [deepPath]: "x" }).toString("base64"),
  });
  assert.equal(deepTar.isError, true);
  assert.match(deepTar.error, /深すぎ/);

  const longTar = await app.callTool(app.token, sessionId, "deploy_site", {
    site: "mcp-path-limit-tar",
    tar_gz_base64: paxTarGz({ [longPath]: "x" }).toString("base64"),
  });
  assert.equal(longTar.isError, true);
  assert.match(longTar.error, /長すぎ/);

  assert.equal(app.sites.get("mcp-path-limit")!.get(), undefined);
  assert.equal(app.sites.get("mcp-path-limit-tar")!.get(), undefined);
});

test("12. 大きな本文は intake の順番待ちに入る前にトークン・セッション・サイズを確かめて断る", async (t) => {
  const app = await start(t);
  const { sessionId } = await app.initialize();
  const member = await app.state.createUser("参加者", "member", []);
  const { token: memberToken } = await app.state.createUserToken(member.id, "member", null);
  const { sessionId: memberSession } = await app.initialize(memberToken);
  const { token: otherToken } = await app.state.createUserToken(app.state.setupUserId, "other", null);
  const { sessionId: otherSession } = await app.initialize(otherToken);

  let release!: () => void;
  const held = new Promise<void>((r) => (release = r));
  const holding = app.deployer.intake(() => held);
  const rejectFast = async (promise: Promise<{ status: number }>, expected: number, closed: Promise<void>) => {
    const res = await settleWithin(promise);
    assert.ok(res, `intake を待たずに ${expected} を返す`);
    assert.equal(res.status, expected);
    assert.ok(await closedWithin(closed), "断ったら接続を閉じる");
  };
  try {
    const noDeployToken = openPost(app.base, memberToken, { sessionId: memberSession, contentLength: 100 * 1024 }, "{");
    await rejectFast(noDeployToken.response, 403, noDeployToken.closed);
    noDeployToken.abort();

    const noDeployChunked = openPost(app.base, memberToken, { contentLength: null }, "{");
    await rejectFast(noDeployChunked.response, 403, noDeployChunked.closed);
    noDeployChunked.abort();

    const noSession = openPost(app.base, app.token, { contentLength: 100 * 1024 }, "{");
    await rejectFast(noSession.response, 400, noSession.closed);
    noSession.abort();

    const missingSession = openPost(app.base, app.token, { sessionId: "bogus-session", contentLength: 100 * 1024 }, "{");
    await rejectFast(missingSession.response, 404, missingSession.closed);
    missingSession.abort();

    const wrongToken = openPost(app.base, app.token, { sessionId: otherSession, contentLength: 100 * 1024 }, "{");
    await rejectFast(wrongToken.response, 404, wrongToken.closed);
    wrongToken.abort();

    const tooLarge = openPost(app.base, app.token, { sessionId, contentLength: 200 * 1024 * 1024 }, "{");
    await rejectFast(tooLarge.response, 413, tooLarge.closed);
    tooLarge.abort();

    const realNow = Date.now;
    Date.now = () => realNow() + 25 * 60 * 60 * 1000;
    try {
      const expired = openPost(app.base, app.token, { sessionId, contentLength: 100 * 1024 }, "{");
      await rejectFast(expired.response, 404, expired.closed);
      expired.abort();
    } finally {
      Date.now = realNow;
    }
  } finally {
    release();
    await holding;
  }
});

test("12. Content-Length のない小さな initialize は chunked でも動き、大きな本文は intake の外で断る", async (t) => {
  const app = await start(t);
  const initBody = JSON.stringify({
    jsonrpc: "2.0",
    id: 1,
    method: "initialize",
    params: { protocolVersion: "2025-06-18", capabilities: {}, clientInfo: { name: "chunked", version: "1" } },
  });
  const initRes = await openPost(app.base, app.token, { contentLength: null }, initBody).finish();
  assert.equal(initRes.status, 200, initRes.body);
  assert.equal(JSON.parse(initRes.body).result.protocolVersion, "2025-06-18");
  const chunkedSession = initRes.headers["mcp-session-id"];
  assert.ok(chunkedSession);

  let release!: () => void;
  const held = new Promise<void>((r) => (release = r));
  const holding = app.deployer.intake(() => held);
  try {
    const oversized = openPost(app.base, app.token, { contentLength: null }, "x".repeat(65 * 1024));
    const res = await settleWithin(oversized.response);
    assert.ok(res, "intake を待たずに断る");
    assert.equal(res.status, 400);
    assert.ok(await closedWithin(oversized.closed));
    oversized.abort();
  } finally {
    release();
    await holding;
  }

  // セッションがある chunked の大きな本文は今までどおり intake の中で処理できる
  const bigPing = `${JSON.stringify({ jsonrpc: "2.0", id: 2, method: "ping" })}${" ".repeat(100 * 1024)}`;
  const pingRes = await openPost(app.base, app.token, { sessionId: chunkedSession as string, contentLength: null }, bigPing).finish();
  assert.equal(pingRes.status, 200, pingRes.body);
  assert.deepEqual(JSON.parse(pingRes.body).result, {});
});
