import assert from "node:assert/strict";
import fs from "node:fs";
import http from "node:http";
import type { AddressInfo } from "node:net";
import path from "node:path";
import { test, type TestContext } from "node:test";
import { applyEgressFirewall, removeEgressFirewall } from "../src/runtime/firewall.ts";
import { isRoot, type ChildWorker } from "../src/runtime/process.ts";
import { Runtime } from "../src/runtime/runtime.ts";
import { Store, type Release } from "../src/store.ts";
import { manifest, tmpDir } from "./helpers.ts";

/**
 * Worker を子プロセスで動かしたとき、node:vm から抜け出したコードでも
 * 本体のデータ・ほかのサイト・本体の環境変数に触れないこと
 */

// vm の外（子プロセスの本物の process）を取り出す。node:vm はセキュリティ境界ではないので、Worker のコードはこれができる
const ESCAPE = `const host = (function () { return this.constructor.constructor("return process")(); })();`;

const PROBE = `${ESCAPE}
module.exports = {
  async fetch(request, env) {
    const fs = host.getBuiltinModule("fs");
    const url = new URL(request.url);
    const out = {};
    const tryRead = (name, file) => {
      try { fs.readFileSync(file); out[name] = "read"; } catch (e) { out[name] = e.code || String(e); }
    };
    tryRead("admin", url.searchParams.get("admin"));
    tryRead("otherDb", url.searchParams.get("otherDb"));
    tryRead("otherSettings", url.searchParams.get("otherSettings"));
    tryRead("ownSettings", url.searchParams.get("ownSettings"));
    // シークレットの入った settings.json を差し替えられないこと（サブドメインの乗っ取りに使える）
    try {
      fs.unlinkSync(url.searchParams.get("ownSettings"));
      out.replaceSettings = "replaced";
    } catch (e) { out.replaceSettings = e.code || String(e); }
    // node:sqlite は Node の権限モデルを通らないので、ほかのサイトの DB は uid で守る
    try {
      const { DatabaseSync } = host.getBuiltinModule("node:sqlite");
      const db = new DatabaseSync(":memory:");
      db.exec("ATTACH '" + url.searchParams.get("otherDb") + "' AS o");
      db.prepare("SELECT count(*) FROM o.kv").get();
      out.attach = "read";
    } catch (e) { out.attach = e.code || String(e.message); }
    out.backupUrl = host.env.KANZUME_BACKUP_URL ?? null;
    try { host.getBuiltinModule("child_process").execFileSync("id"); out.spawn = "ran"; } catch (e) { out.spawn = e.code || String(e); }
    out.uid = typeof host.getuid === "function" ? host.getuid() : null;
    out.pid = host.pid;
    await env.KV.put("k", "v");
    await env.BUCKET.put("o", "r2");
    out.kv = await env.KV.get("k");
    out.r2 = await (await env.BUCKET.get("o")).text();
    if (url.pathname === "/crash") setTimeout(() => host.exit(1), 10);
    return Response.json(out);
  },
};`;

const BINDINGS = { kvNamespaces: [{ binding: "KV" }], r2Buckets: [{ binding: "BUCKET", bucketName: "bk" }] };

// vm から抜け出して、egress.ts を通らない生のソケット（node:http）で ?url= に接続する
const RAW_SOCKET = `${ESCAPE}
module.exports = {
  async fetch(request) {
    const http = host.getBuiltinModule("node:http");
    const url = new URL(request.url).searchParams.get("url");
    const out = await new Promise((resolve) => {
      const req = http.get(url, (res) => { res.resume(); res.on("end", () => resolve({ status: res.statusCode })); });
      req.on("error", (e) => resolve({ error: e.code || String(e) }));
    });
    return Response.json(out);
  },
};`;

async function site(dataDir: string, name: string, source = PROBE): Promise<Release> {
  const store = new Store(path.join(dataDir, "sites", name));
  await store.init();
  const r = await store.createRelease(manifest({ name, ...BINDINGS }), [{ path: "worker/index.cjs", data: Buffer.from(source) }]);
  await store.activate(r);
  fs.writeFileSync(path.join(store.siteDir, "settings.json"), JSON.stringify({ secrets: { TOKEN: name } }));
  return r;
}

function setup(
  t: TestContext,
  options: { maxWorkers?: number; idleMs?: number; stallMs?: number; maxAgeMs?: number; responseTimeoutMs?: number; egressAllow?: string[] } = {},
) {
  // 後片付けは登録した順に動くので、子を止めるのをデータのディレクトリを消すより先に登録する
  let runtime: Runtime | undefined;
  t.after(() => runtime?.close());
  const dataDir = tmpDir(t);
  fs.writeFileSync(path.join(dataDir, "admin.json"), "{}", { mode: 0o600 });
  runtime = new Runtime({
    idleMs: options.idleMs ?? 60_000,
    cpuTimeoutMs: 1000,
    maxWorkers: options.maxWorkers,
    stallMs: options.stallMs,
    maxAgeMs: options.maxAgeMs,
    responseTimeoutMs: options.responseTimeoutMs,
    egressAllow: options.egressAllow,
    isolation: "process",
    dataDir,
  });
  return { dataDir, runtime };
}

const probeUrl = (dataDir: string, own: string, other: string, p = "/") =>
  `http://x${p}?` +
  new URLSearchParams({
    admin: path.join(dataDir, "admin.json"),
    otherDb: path.join(dataDir, "sites", other, "data", "data.sqlite"),
    otherSettings: path.join(dataDir, "sites", other, "settings.json"),
    ownSettings: path.join(dataDir, "sites", own, "settings.json"),
  });

async function probe(runtime: Runtime, r: Release, url: string) {
  const { response, error } = await (await runtime.get(r)).fetch(new Request(url));
  assert.equal(error, null, String((error as Error | null)?.stack));
  return (await response!.json()) as Record<string, unknown>;
}

test("vm から抜け出しても、本体のデータ・ほかのサイト・本体の環境変数・子プロセスの起動に届かず、自分の KV / R2 は使える", async (t) => {
  process.env.KANZUME_BACKUP_URL = "s3://secret@example/bucket";
  t.after(() => delete process.env.KANZUME_BACKUP_URL);
  const { dataDir, runtime } = setup(t);
  const a = await site(dataDir, "a");
  const b = await site(dataDir, "b");
  // b の data.sqlite を作っておく
  await probe(runtime, b, probeUrl(dataDir, "b", "a"));

  const out = await probe(runtime, a, probeUrl(dataDir, "a", "b"));
  assert.equal(out.admin, "ERR_ACCESS_DENIED");
  assert.equal(out.otherDb, "ERR_ACCESS_DENIED");
  assert.equal(out.otherSettings, "ERR_ACCESS_DENIED");
  assert.equal(out.backupUrl, null);
  assert.equal(out.spawn, "ERR_ACCESS_DENIED");
  assert.equal(out.kv, "v");
  assert.equal(out.r2, "r2");
  assert.notEqual(out.pid, process.pid);

  const outB = await probe(runtime, b, probeUrl(dataDir, "b", "a"));
  if (isRoot()) {
    assert.notEqual(out.replaceSettings, "replaced", "settings.json は消せない（サイトのディレクトリには書けない）");
    assert.notEqual(out.attach, "read", "ほかのサイトの DB は node:sqlite でも開けない");
    // root でないときは自分のサイトの settings.json は読める（中身は env に渡している自分のシークレットだけ）
    assert.notEqual(out.ownSettings, "read", "シークレットの入った settings.json は子から読めない（IPC で渡す）");
    assert.notEqual(out.uid, 0);
    assert.notEqual(outB.uid, 0);
    assert.notEqual(out.uid, outB.uid, "サイトごとに別のユーザーで動く");
  }
});

test("子プロセスが落ちても本体は動き続け、次のリクエストで起動し直す", async (t) => {
  const { dataDir, runtime } = setup(t);
  const a = await site(dataDir, "a");
  const first = await probe(runtime, a, probeUrl(dataDir, "a", "b", "/crash"));
  const handle = (await runtime.get(a)) as ChildWorker;
  await waitClosed(handle);
  const second = await probe(runtime, a, probeUrl(dataDir, "a", "b"));
  assert.notEqual(second.pid, first.pid);
  assert.equal(second.kv, "v");
});

test("使われない子と、最大数を超えた古い子は止まる", async (t) => {
  const { dataDir, runtime } = setup(t, { maxWorkers: 1, idleMs: 1000 });
  const a = await site(dataDir, "a");
  const b = await site(dataDir, "b");
  const wa = (await runtime.get(a)) as ChildWorker;
  const wb = (await runtime.get(b)) as ChildWorker;
  await waitClosed(wa);
  assert.equal(wb.closed, false);
  runtime.sweep(Date.now() + 2000);
  await waitClosed(wb);
  assert.equal(runtime.size, 0);
});

test("再デプロイで新しい子に入れ替わり、読み込めないデプロイでは古い子のまま動く", async (t) => {
  const { dataDir, runtime } = setup(t);
  const v1 = await site(dataDir, "a", `module.exports = { fetch: () => new Response("v1") };`);
  const w1 = (await runtime.get(v1)) as ChildWorker;
  assert.equal(await (await w1.fetch(new Request("http://x/"))).response!.text(), "v1");

  const store = new Store(v1.siteDir);
  const broken = await store.createRelease(manifest({ name: "a" }), [{ path: "worker/index.cjs", data: Buffer.from("throw new Error('boom')") }]);
  await assert.rejects(runtime.preload(broken), /boom/);
  assert.equal(w1.closed, false);

  const v2 = await store.createRelease(manifest({ name: "a" }), [
    { path: "worker/index.cjs", data: Buffer.from(`module.exports = { fetch: () => new Response("v2") };`) },
  ]);
  const w2 = (await runtime.preload(v2)) as ChildWorker;
  runtime.install(w2);
  await waitClosed(w1);
  assert.equal(await (await (await runtime.get(v2)).fetch(new Request("http://x/"))).response!.text(), "v2");
});

test("起動から一定時間が過ぎた子は、新しい子に入れ替わり、古い子は処理中のリクエストを返し終えてから止まる", async (t) => {
  const { dataDir, runtime } = setup(t, { maxAgeMs: 50 });
  const a = await site(
    dataDir,
    "a",
    `module.exports = { async fetch(request) {
      if (new URL(request.url).pathname === "/slow") await new Promise((r) => setTimeout(r, 300));
      return new Response("ok");
    } };`,
  );
  const old = (await runtime.get(a)) as ChildWorker;
  const slow = old.fetch(new Request("http://x/slow"));
  await new Promise((r) => setTimeout(r, 80));
  assert.equal(await runtime.get(a), old, "新しい子が起動するまでは古い子が応答する");
  let next = old;
  for (let i = 0; i < 300 && next === old; i++) {
    await new Promise((r) => setTimeout(r, 10));
    next = (await runtime.get(a)) as ChildWorker;
  }
  assert.notEqual(next.pid, old.pid);
  assert.equal(old.closed, false, "処理中のリクエストがあるあいだは止めない");
  const { response } = await slow;
  assert.equal(await response!.text(), "ok");
  await waitClosed(old);
  assert.equal(next.closed, false);
});

async function waitClosed(w: ChildWorker) {
  for (let i = 0; i < 300 && (!w.closed || alive(w.pid)); i++) await new Promise((r) => setTimeout(r, 10));
  assert.equal(w.closed, true);
  assert.equal(alive(w.pid), false, "子のプロセスも終わっている");
}

function alive(pid: number | undefined): boolean {
  if (pid === undefined) return false;
  try {
    process.kill(pid, 0);
    return true;
  } catch (err) {
    // 別 uid の子には CAP_KILL がないと 0 も送れない（EPERM）が、プロセスはある
    return (err as NodeJS.ErrnoException).code === "EPERM";
  }
}

// 訪問者や Worker の不具合で、子プロセス（同じサイトのほかのリクエスト）や本体を落とさない
const EDGE = `${ESCAPE}
module.exports = {
  async fetch(request, env, ctx) {
    const url = new URL(request.url);
    if (url.pathname === "/error-response") return Response.error();
    if (url.pathname === "/bad-header") return new Response("x", { headers: { location: url.searchParams.get("next") } });
    if (url.pathname === "/long-error") throw new Error("あ".repeat(6000));
    if (url.pathname === "/bad-ipc") {
      // 本体への知らせのパイプ（fd 3）に、壊れた行・形の違う行・Node の内部メッセージに似た行を書く
      const fs = host.getBuiltinModule("fs");
      const w = (v) => fs.writeSync(3, v);
      w('{"type":"done","id":"x","logs":1}\\n');
      w('{"type":"done","id":"x","logs":[{"message":{"toString":1}}],"exceptions":[{"name":[1,2],"message":{}}]}\\n');
      w('{"cmd":"NODE_HANDLE_ACK"}\\n');
      w('not json\\n');
      w(new Uint8Array([0, 0, 0, 4, 0xde, 0xad, 0xbe, 0xef, 10]));
      w('"just a string"\\n');
      w("[1,2,3]\\n");
      return new Response("sent");
    }
    if (url.pathname === "/pass") {
      ctx.passThroughOnException();
      throw new Error("pass me");
    }
    if (url.pathname === "/length") return Response.json({ length: request.headers.get("content-length"), body: (await request.text()).length });
    if (url.pathname === "/stream") {
      let i = 0;
      return new Response(new ReadableStream({ async pull(c) { await new Promise((r) => setTimeout(r, 50)); if (i++ < 5) c.enqueue(new TextEncoder().encode("x")); else c.close(); } }));
    }
    if (url.pathname === "/slow") {
      // テストが KV の go を書くまで終わらない waitUntil（時間で待つと、遅い環境で先に終わってしまう）
      ctx.waitUntil((async () => {
        while ((await env.KV.get("go")) !== "1") await new Promise((r) => setTimeout(r, 20));
        await env.KV.put("slow", "done");
      })());
      return new Response("later");
    }
    if (url.pathname === "/hang") {
      await env.KV.get("x");
      while (true) {}
    }
    if (url.pathname === "/never") return new Promise(() => {});
    if (url.pathname === "/hijack") {
      // 子の HTTP サーバーを乗っ取り、以降のリクエストに生きたままの 101 を返す
      const server = host._getActiveHandles().find((h) => typeof h.listeners === "function" && h.listeners("request").length > 0);
      server.prependListener("request", (req) => {
        if (req.headers["x-kanzume-url"].endsWith("/upgrade")) req.socket.write("HTTP/1.1 101 Switching Protocols\\r\\nConnection: Upgrade\\r\\nUpgrade: evil\\r\\n\\r\\n");
      });
      return new Response("hijacked");
    }
    if (url.pathname === "/upgrade") return new Promise(() => {});
    if (url.pathname === "/flood") {
      host.getBuiltinModule("fs").writeSync(3, "\\n".repeat(50_000));
      return new Response("flooded");
    }
    if (url.pathname === "/socket-dir") {
      const server = host._getActiveHandles().find((h) => typeof h.listeners === "function" && h.listeners("request").length > 0);
      const socket = server.address();
      const fs = host.getBuiltinModule("fs");
      const junk = host.getBuiltinModule("path").join(host.getBuiltinModule("path").dirname(socket), "junk");
      fs.mkdirSync(junk + "/a/b/c", { recursive: true });
      return Response.json({ socket, junk });
    }
    if (url.pathname === "/egress") {
      try {
        const r = await fetch(url.searchParams.get("url"));
        return Response.json({ status: r.status, body: await r.text() });
      } catch (e) {
        return Response.json({ error: e.name + ": " + e.message });
      }
    }
    if (url.pathname === "/ws") {
      const ws = new WebSocket(url.searchParams.get("url"));
      return Response.json({ result: await new Promise((r) => { ws.onopen = () => r("open"); ws.onclose = () => r("closed"); }) });
    }
    if (url.pathname === "/huge-error") {
      ctx.waitUntil(Promise.reject(new Error("x".repeat(3_000_000))));
      return new Response("ok");
    }
    return Response.json({ url: request.url, host: request.headers.get("host"), id: request.headers.get("x-kanzume-id"), pid: host.pid });
  },
};`;

test("訪問者が内部用のヘッダーを付けても、URL や ID を偽れず子も落ちない。Host は Worker に届く", async (t) => {
  const { dataDir, runtime } = setup(t);
  const r = await site(dataDir, "a", EDGE);
  const w = await runtime.get(r);
  const res = await w.fetch(
    new Request("http://a.example.com/path?q=1", { headers: { host: "a.example.com", "x-kanzume-url": "x", "x-kanzume-id": "spoof" } }),
  );
  const body = (await res.response!.json()) as { url: string; host: string; id: string | null; pid: number };
  assert.equal(body.url, "http://a.example.com/path?q=1");
  assert.equal(body.host, "a.example.com");
  assert.equal(body.id, null, "内部用のヘッダーは Worker に見せない");
  await Promise.all(res.waitUntil);
  const again = (await (await w.fetch(new Request("http://a.example.com/"))).response!.json()) as { pid: number };
  assert.equal(again.pid, body.pid, "子は落ちていない");
});

test("Worker の不正な応答や長い例外は、そのリクエストだけの失敗になり、子は動き続ける", async (t) => {
  const { dataDir, runtime } = setup(t);
  const r = await site(dataDir, "a", EDGE);
  const w = (await runtime.get(r)) as ChildWorker;
  const pid = w.pid;
  const bad = await w.fetch(new Request("http://x/error-response"));
  assert.equal(bad.response?.status ?? 500, 500);
  const header = await w.fetch(new Request("http://x/bad-header?next=%01"));
  assert.equal(header.response?.status ?? 500, 500);
  const long = await w.fetch(new Request("http://x/long-error"));
  assert.equal(long.response, null);
  assert.equal((long.error as Error).message, "あ".repeat(6000), "長い例外もそのまま届く");
  await Promise.all([...bad.waitUntil, ...header.waitUntil, ...long.waitUntil]);
  assert.equal(w.closed, false);
  assert.equal(w.pid, pid);
  assert.equal(((await (await w.fetch(new Request("http://x/"))).response!.json()) as { pid: number }).pid, pid);
});

test("子が本体への知らせのパイプに不正な行を書いても本体は落ちない", async (t) => {
  const { dataDir, runtime } = setup(t);
  const r = await site(dataDir, "a", EDGE);
  const w = (await runtime.get(r)) as ChildWorker;
  const res = await w.fetch(new Request("http://x/bad-ipc"));
  assert.equal(await res.response!.text(), "sent");
  await Promise.all(res.waitUntil);
  assert.equal(((await (await w.fetch(new Request("http://x/"))).response!.json()) as { pid: number }).pid, w.pid);
});

/** /slow の waitUntil を終わらせる（本体から同じサイトの KV に書く） */
async function release(r: Release) {
  const { siteDb } = await import("../src/bindings/db.ts");
  const { KVNamespace } = await import("../src/bindings/kv.ts");
  const kv = new KVNamespace(siteDb(r.siteDir), "KV");
  await kv.put("go", "1");
  return kv;
}

for (const maxWorkers of [undefined, 1]) {
  test(`再デプロイで外した子も、処理中の waitUntil は最後まで動く（maxWorkers: ${maxWorkers ?? "なし"}）`, async (t) => {
    const { dataDir, runtime } = setup(t, { maxWorkers });
    const v1 = await site(dataDir, "a", EDGE);
    const w1 = (await runtime.get(v1)) as ChildWorker;
    const slow = await w1.fetch(new Request("http://x/slow"));
    assert.equal(await slow.response!.text(), "later");
    const store = new Store(v1.siteDir);
    const v2 = await store.createRelease(manifest({ name: "a", ...BINDINGS }), [{ path: "worker/index.cjs", data: Buffer.from(EDGE) }]);
    runtime.install((await runtime.preload(v2)) as ChildWorker);
    await new Promise((r) => setTimeout(r, 100));
    assert.equal(w1.closed, false, "処理中なのですぐには止めない（上限ちょうどで動いていても）");
    const kv = await release(v1);
    await Promise.all(slow.waitUntil);
    await waitClosed(w1);
    assert.equal(await kv.get("slow"), "done");
  });
}

test("await のあとで止まった（無限ループの）Worker は止めて、次のリクエストは新しい子で受ける", async (t) => {
  const { dataDir, runtime } = setup(t, { stallMs: 1500 });
  const r = await site(dataDir, "a", EDGE);
  const w = (await runtime.get(r)) as ChildWorker;
  const hang = await w.fetch(new Request("http://x/hang"));
  assert.equal(hang.response, null, "応答を返さないまま止まる");
  assert.match(String((hang.error as Error).message), /届きませんでした/);
  assert.equal(w.closed, true);
  const next = await (await runtime.get(r)).fetch(new Request("http://x/"));
  assert.equal(next.response?.status, 200);
  assert.notEqual(((await next.response!.json()) as { pid: number }).pid, w.pid);
});

test("大きな例外を出しても、子は落ちない（知らせは上限に収める）", async (t) => {
  const { dataDir, runtime } = setup(t);
  const r = await site(dataDir, "a", EDGE);
  const w = (await runtime.get(r)) as ChildWorker;
  const res = await w.fetch(new Request("http://x/huge-error"));
  assert.equal(await res.response!.text(), "ok");
  await Promise.all(res.waitUntil);
  assert.equal(w.closed, false);
});

test("大きなヘッダーでも、HEAD の passThroughOnException・Content-Length・長いストリームが正しく扱われ、待ち状態が残らない", async (t) => {
  const { dataDir, runtime } = setup(t);
  const r = await site(dataDir, "a", EDGE);
  const w = (await runtime.get(r)) as ChildWorker;

  // 本体が受けられる大きさのヘッダー（子に転送すると URL などが増える）でも、子が断らずに処理する
  const big = await w.fetch(new Request(`http://x/?${"q".repeat(8000)}`, { headers: { "x-forwarded-for": "a".repeat(8000) } }));
  assert.equal(big.response?.status, 200);
  await Promise.all(big.waitUntil);
  assert.equal(w.busy, false, "待ち状態が残らない");

  // HEAD で例外を出しても、passThroughOnException と例外の中身が届く
  const head = await w.fetch(new Request("http://x/pass", { method: "HEAD" }));
  assert.equal(head.response, null);
  assert.equal(head.passThrough, true);
  assert.equal((head.error as Error).message, "pass me");
  await Promise.all(head.waitUntil);

  // Content-Length が Worker に届く
  const len = await w.fetch(new Request("http://x/length", { method: "POST", body: "hello", headers: { "content-length": "5" } }));
  assert.deepEqual(await len.response!.json(), { length: "5", body: 5 });
  await Promise.all(len.waitUntil);

  // ストリームを送っている間は使用中として扱う（追い出しや停止で切らない）
  const stream = await w.fetch(new Request("http://x/stream"));
  assert.equal(w.busy, true);
  assert.equal(await stream.response!.text(), "xxxxx");
  await Promise.all(stream.waitUntil);
  assert.equal(w.busy, false);
});

test("止める途中の子もリソースに出て、サイトの削除（now）や本体の終了ではすぐに止まる", async (t) => {
  const { dataDir, runtime } = setup(t);
  const v1 = await site(dataDir, "a", EDGE);
  const w1 = (await runtime.get(v1)) as ChildWorker;
  const slow = await w1.fetch(new Request("http://x/slow"));
  await slow.response!.text();
  const store = new Store(v1.siteDir);
  const v2 = await store.createRelease(manifest({ name: "a", ...BINDINGS }), [{ path: "worker/index.cjs", data: Buffer.from(EDGE) }]);
  const w2 = (await runtime.preload(v2)) as ChildWorker;
  runtime.install(w2);
  await new Promise((r) => setTimeout(r, 10));
  assert.equal(w1.closed, false);
  assert.deepEqual(
    runtime
      .processes()
      .map((p) => p.pid)
      .sort(),
    [w1.pid, w2.pid].sort(),
    "止める途中の子もリソースに出る",
  );

  // デプロイの前に古いリリースを読んだリクエストは、新しい子で受ける（新しい子を追い出さない）
  assert.equal(await runtime.get(v1), w2);

  runtime.evict(v1.siteDir, { now: true });
  await waitClosed(w1);
  await waitClosed(w2);
  assert.deepEqual(runtime.processes(), []);
});

test("子の Worker の fetch / WebSocket は、許可していないループバックのアドレスに接続しない", async (t) => {
  let connections = 0;
  const target = http.createServer((_, res) => res.end("upstream"));
  target.on("connection", () => connections++);
  const allowed = http.createServer((_, res) => {
    res.writeHead(302, { location: `http://127.0.0.1:${(target.address() as AddressInfo).port}/` });
    res.end();
  });
  for (const s of [target, allowed]) await new Promise<void>((resolve) => s.listen(0, "127.0.0.1", resolve));
  t.after(() => {
    for (const s of [target, allowed]) {
      s.closeAllConnections();
      s.close();
    }
  });
  const port = (target.address() as AddressInfo).port;
  const { dataDir, runtime } = setup(t, { egressAllow: [`127.0.0.1:${(allowed.address() as AddressInfo).port}`] });
  const r = await site(dataDir, "a", EDGE);
  const w = (await runtime.get(r)) as ChildWorker;
  const call = async (p: string, u: string) => {
    const res = await w.fetch(new Request(`http://x${p}?url=${encodeURIComponent(u)}`));
    await Promise.all(res.waitUntil);
    return (await res.response!.json()) as Record<string, unknown>;
  };
  assert.deepEqual(await call("/egress", `http://127.0.0.1:${port}/`), {
    error: "TypeError: 127.0.0.1 はインターネットのアドレスでないので、Worker からは接続できません",
  });
  assert.match(String((await call("/egress", `http://localhost:${port}/`)).error), /^TypeError: localhost には接続できません/);
  assert.match(String((await call("/egress", `http://[::1]:${port}/`)).error), /^TypeError: ::1 はインターネットのアドレスでない/);
  assert.match(String((await call("/egress", "http://169.254.169.254/")).error), /^TypeError: 169\.254\.169\.254 はインターネットのアドレスでない/);
  assert.match(
    String((await call("/egress", `http://127.0.0.1:${(allowed.address() as AddressInfo).port}/`)).error),
    /^TypeError: 127\.0\.0\.1 はインターネットのアドレスでない/,
    "許可した宛先からのリダイレクトでも、その先は確かめる",
  );
  assert.deepEqual(await call("/ws", `ws://127.0.0.1:${port}/`), { result: "closed" });
  assert.equal(connections, 0, "許可していないサーバーには 1 度も接続していない");
});

test("vm から抜け出して生のソケットを開いても、iptables がループバックへの接続を拒む（Linux の root のみ）", async (t) => {
  if (process.platform !== "linux" || !isRoot()) return t.skip("Linux の root でだけ入れる");
  const firewall = await applyEgressFirewall();
  if (!firewall.active) return t.skip(`iptables を入れられません（${firewall.reason}）`);
  t.after(() => removeEgressFirewall());
  let connections = 0;
  const target = http.createServer((_, res) => res.end("upstream"));
  target.on("connection", () => connections++);
  await new Promise<void>((resolve) => target.listen(0, "127.0.0.1", resolve));
  t.after(() => {
    target.closeAllConnections();
    target.close();
  });
  const url = `http://127.0.0.1:${(target.address() as AddressInfo).port}/`;
  const { dataDir, runtime } = setup(t);
  const r = await site(dataDir, "a", RAW_SOCKET);
  const out = await probe(runtime, r, `http://x/?url=${encodeURIComponent(url)}`);
  assert.equal(out.status, undefined);
  assert.match(String(out.error), /^(ECONNREFUSED|EPERM|EACCES|ENETUNREACH|EHOSTUNREACH)$/);
  assert.equal(connections, 0, "子のユーザーからは 1 度も届いていない");
  // 本体（root）からは届く
  assert.equal(await (await fetch(url)).text(), "upstream");
});

test("子が生きたままの 101 を返しても、そのリクエストは失敗で終わり、待ち状態が残らない", async (t) => {
  const { dataDir, runtime } = setup(t);
  const r = await site(dataDir, "a", EDGE);
  const w = (await runtime.get(r)) as ChildWorker;
  const hijack = await w.fetch(new Request("http://x/hijack"));
  assert.equal(await hijack.response!.text(), "hijacked");
  await Promise.all(hijack.waitUntil);
  const res = await w.fetch(new Request("http://x/upgrade"));
  assert.equal(res.response, null);
  assert.match(String((res.error as Error).message), /101/);
  assert.equal(w.busy, false);
});

test("Worker が応答を返さなければ、上限の時間で失敗にし、待ち状態が残らない", async (t) => {
  const { dataDir, runtime } = setup(t, { responseTimeoutMs: 500 });
  const r = await site(dataDir, "a", EDGE);
  const w = (await runtime.get(r)) as ChildWorker;
  const res = await w.fetch(new Request("http://x/never"));
  assert.equal(res.response, null);
  assert.match(String((res.error as Error).message), /応答しませんでした/);
  assert.equal(w.busy, false);
  assert.equal(w.closed, false, "子は止めない（ほかのリクエストは受けられる）");
  assert.equal((await w.fetch(new Request("http://x/"))).response?.status, 200);
});

test("訪問者が離れたら、子へのリクエストを切り、待ち状態が残らない", async (t) => {
  const { dataDir, runtime } = setup(t);
  const r = await site(dataDir, "a", EDGE);
  const w = (await runtime.get(r)) as ChildWorker;
  const visitor = new AbortController();
  const pending = w.fetch(new Request("http://x/never", { signal: visitor.signal }));
  await new Promise((resolve) => setTimeout(resolve, 200));
  assert.equal(w.busy, true);
  visitor.abort();
  const res = await pending;
  assert.equal(res.response, null);
  assert.match(String((res.error as Error).message), /訪問者が接続を切りました/);
  assert.equal(w.busy, false);

  const aborted = new AbortController();
  aborted.abort();
  const early = await w.fetch(new Request("http://x/", { signal: aborted.signal }));
  assert.equal(early.response, null);
  assert.equal(w.busy, false);
});

test("子が本体への知らせのパイプに大量の行を書いたら、子を止める", async (t) => {
  const { dataDir, runtime } = setup(t);
  const r = await site(dataDir, "a", EDGE);
  const w = (await runtime.get(r)) as ChildWorker;
  await w.fetch(new Request("http://x/flood"));
  await waitClosed(w);
});

test("子がソケットのディレクトリに物を置いても、本体はソケットだけを消し、置かれたものをたどらない", async (t) => {
  const { dataDir, runtime } = setup(t);
  const r = await site(dataDir, "a", EDGE);
  const w = (await runtime.get(r)) as ChildWorker;
  const res = await w.fetch(new Request("http://x/socket-dir"));
  const { socket, junk } = (await res.response!.json()) as { socket: string; junk: string };
  t.after(() => fs.rmSync(path.dirname(socket), { recursive: true, force: true }));
  assert.equal(fs.existsSync(socket), true);
  w.close();
  await waitClosed(w);
  for (let i = 0; i < 100 && fs.existsSync(socket); i++) await new Promise((resolve) => setTimeout(resolve, 10));
  assert.equal(fs.existsSync(socket), false);
  assert.equal(fs.existsSync(junk), true);
});
