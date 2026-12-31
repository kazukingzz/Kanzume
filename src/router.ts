import type { IncomingMessage, ServerResponse } from "node:http";
import path from "node:path";
import { ADMIN_PATH } from "./admin/handler.ts";
import { assetPath, matchAsset, notFoundAsset, serveAssets } from "./bindings/assets.ts";
import type { AdminState } from "./admin/state.ts";
import type { Config } from "./config.ts";
import { clientIp, configuredRootHost, requestHost, requestOrigin, rootOrigin, sendText, sendWebResponse, toWebRequest } from "./http.ts";
import { Invocation, runInvocation, type Observability } from "./observability/events.ts";
import type { Runtime } from "./runtime/runtime.ts";
import { GIT_PATH, HOOK_PATH } from "./git/server.ts";
import { matchHost, parentHost, type Sites } from "./sites.ts";
import type { Release } from "./store.ts";
import { DONE_TIMEOUT_MS } from "./runtime/protocol.ts";
import { siteDataSignature } from "./backup/data-watch.ts";
import { MANAGED_PATHS, resolveManagedFile } from "./managed-files.ts";
import { SITE_SESSION_COOKIE, type SiteAuth, siteRpId } from "./site-auth.ts";
import { HOST_SESSION_COOKIE, SESSION_COOKIE } from "./admin/session.ts";
import { isOAuthEndpointPath, isOAuthMetadataPath, MCP_PATH } from "./mcp/constants.ts";

interface Deps {
  config: Config;
  state: AdminState;
  sites: Sites;
  runtime: Runtime;
  handleAdmin(req: IncomingMessage, res: ServerResponse, pathname: string): Promise<void>;
  handleDeploy(req: IncomingMessage, res: ServerResponse): Promise<void>;
  handleReport(req: IncomingMessage, res: ServerResponse): Promise<void>;
  handleMcp(req: IncomingMessage, res: ServerResponse): Promise<void>;
  handleOAuth(req: IncomingMessage, res: ServerResponse, pathname: string, search: string): Promise<boolean>;
  handleGit(req: IncomingMessage, res: ServerResponse, pathname: string, search: string): Promise<void>;
  handleHook(req: IncomingMessage, res: ServerResponse): Promise<void>;
  observability: Observability;
  siteAuth: SiteAuth;
  /** Worker を呼ぶ前に呼ぶ。返した関数は、その呼び出しで KV / R2 に書き込みがあったときに呼ぶ（サイトごとの間隔でバックアップするため） */
  watchSiteData?: (site: string) => (() => void) | undefined;
}

const EMPTY = `<!doctype html><html lang="ja"><meta charset="utf-8"><meta name="viewport" content="width=device-width, initial-scale=1"><title>Kanzume</title>
<body style="font-family:system-ui,sans-serif;margin:0;min-height:100vh;display:grid;place-items:center;color:#1d1d1b;background:#f6f6f4">
<main style="padding:16px;text-align:center"><h1 style="font-size:20px">Kanzume</h1><p>まだサイトがデプロイされていません。</p><p><a href="${ADMIN_PATH}" style="color:#c2410c">管理画面を開く</a></p></main></body></html>`;

/**
 * run_worker_first のパターン（* は / を含む 0 文字以上）に合うか。正規表現（.*）にすると * が並ぶパターンで後戻りが
 * 指数的に増え、本体のイベントループが止まるので、* で区切った部分を左から順に一番手前で探す（* だけのパターンはこれで正しく決まる）
 */
export function globMatch(pattern: string, s: string): boolean {
  const parts = pattern.split("*");
  if (parts.length === 1) return pattern === s;
  const first = parts[0];
  const last = parts[parts.length - 1];
  if (s.length < first.length + last.length || !s.startsWith(first) || !s.endsWith(last)) return false;
  const end = s.length - last.length;
  let pos = first.length;
  for (let i = 1; i < parts.length - 1; i++) {
    const at = s.indexOf(parts[i], pos);
    if (at === -1 || at + parts[i].length > end) return false;
    pos = at + parts[i].length;
  }
  return true;
}

/** pathname は assetPath で作ったもの（アセットを探すのと同じパス）。作れないパスは呼ぶ側で Worker に回す */
export function runWorkerFirst(rule: boolean | string[], pathname: string): boolean {
  if (typeof rule === "boolean") return rule;
  let matched = false;
  for (const pattern of rule) {
    if (pattern.startsWith("!")) {
      if (globMatch(pattern.slice(1), pathname)) return false;
    } else if (globMatch(pattern, pathname)) {
      matched = true;
    }
  }
  return matched;
}

const KANZUME_COOKIES = new Set([HOST_SESSION_COOKIE, SESSION_COOKIE, SITE_SESSION_COOKIE]);

/** Kanzume のログインの Cookie（管理画面のセッション・サイトのログイン）を外した Cookie ヘッダー。何も残らなければ undefined */
export function withoutKanzumeCookies(cookie: string | undefined): string | undefined {
  if (!cookie) return cookie;
  const kept = cookie.split(";").filter((part) => {
    const eq = part.indexOf("=");
    return !KANZUME_COOKIES.has((eq === -1 ? part : part.slice(0, eq)).trim());
  });
  return kept.length ? kept.join(";").trim() : undefined;
}

function workerFailure(release: Release, error: unknown): Response {
  console.error(`[${release.manifest.name}] Worker で例外:`, error);
  return new Response("Worker threw exception", { status: 500, headers: { "content-type": "text/plain; charset=utf-8" } });
}

export function createRouter({
  config,
  state,
  sites,
  runtime,
  handleAdmin,
  handleDeploy,
  handleReport,
  handleMcp,
  handleOAuth,
  handleGit,
  handleHook,
  observability,
  siteAuth,
  watchSiteData,
}: Deps) {
  async function handleSite(req: IncomingMessage, res: ServerResponse, release: Release, pathname: string, search: string) {
    // 管理画面のセッション（https では Path=/ なので、ルートのサイトへのリクエストにも付く）とログインの Cookie は、サイトの Worker に見せない。
    // toWebRequest の extraHeaders で上書きしないのは、Cookie が 1 つも残らないときにヘッダーごと消せないため（ログインの確認は済んでいる）
    const cookie = withoutKanzumeCookies(req.headers.cookie);
    if (cookie === undefined) delete req.headers.cookie;
    else req.headers.cookie = cookie;
    // サイトの URL はリクエストされたホストのまま渡す（KANZUME_ORIGIN はルートドメインの URL なので使わない）
    // 応答を送り終える前に接続が閉じたら（訪問者が離れたら）、子プロセスの Worker へのリクエストも切る
    const visitor = new AbortController();
    res.once("close", () => {
      if (!res.writableFinished) visitor.abort();
    });
    const request = toWebRequest(req, `${requestOrigin(req)}${pathname}${search}`, { "cf-connecting-ip": clientIp(req) }, visitor.signal);
    const invocation = new Invocation(release.manifest.name, release.id, request, `${pathname}${search}`);
    let waitUntil: Promise<unknown>[] = [];
    const { kvNamespaces, r2Buckets } = release.manifest;
    const onData = kvNamespaces.length > 0 || r2Buckets.length > 0 ? watchSiteData?.(path.basename(release.siteDir)) : undefined;
    const dataBefore = onData ? siteDataSignature(release.siteDir) : "";
    const finished = (status: number, duration: number) => {
      observability.record(invocation, status, duration);
      if (onData && siteDataSignature(release.siteDir) !== dataBefore) onData();
    };

    const response = await runInvocation(invocation, async () => {
      const { manifest } = release;
      // robots.txt・security.txt: サイトのファイルにあればそれを返し、なくて設定が有効なら Kanzume が用意したものを返す
      // （Worker があっても呼ばない。bot がこれらを取りに来るたびに、Worker の子プロセスを起こさないため）
      const managedKind = req.method === "GET" || req.method === "HEAD" ? MANAGED_PATHS[pathname] : undefined;
      if (managedKind) {
        const asset = await matchAsset(release, request);
        if (asset) return asset;
        const text = resolveManagedFile(managedKind, state.managedFiles, sites.settings(manifest.name).managedFiles);
        if (text !== null) return new Response(text, { headers: { "content-type": "text/plain; charset=utf-8", "cache-control": "public, max-age=300" } });
      }
      if (!manifest.main) return serveAssets(release, request);
      // run_worker_first は、アセットを探すのと同じパスで照らし合わせる（Worker が守るパスのファイルを、別の書き方で直接出させない）。
      // パスを決められない（%2f などを含む）ときはアセットを出さず Worker に渡す
      const assetPathname = assetPath(new URL(request.url).pathname);
      if (manifest.assets && assetPathname !== null && !runWorkerFirst(manifest.assets.runWorkerFirst, assetPathname)) {
        const asset = await matchAsset(release, request);
        if (asset) return asset;
        if (manifest.assets.notFoundHandling === "single-page-application" && request.headers.get("sec-fetch-mode") === "navigate") {
          const spa = await notFoundAsset(release, request);
          if (spa) return spa;
        }
      }
      invocation.kind = "worker";
      try {
        const worker = await runtime.get(release);
        const result = await worker.fetch(request);
        waitUntil = result.waitUntil;
        if (result.response) return result.response;
        if (visitor.signal.aborted) {
          invocation.outcome = "canceled";
          return new Response(null, { status: 499 });
        }
        invocation.exception(result.error);
        invocation.outcome = /Script execution timed out/.test(String((result.error as Error)?.message ?? result.error)) ? "exceededCpu" : "exception";
        if (result.passThrough) return serveAssets(release, request);
        return workerFailure(release, result.error);
      } catch (err) {
        invocation.exception(err);
        invocation.outcome = "exception";
        return workerFailure(release, err);
      }
    });

    invocation.response(response);
    await sendWebResponse(res, response, req.method);
    if (!res.writableFinished && invocation.outcome === "ok") invocation.outcome = "canceled";

    const status = response.status;
    const duration = performance.now() - invocation.startedAt;
    if (waitUntil.length) {
      // 子プロセスの Worker は done（waitUntil の終わり）を待つ。done は子が waitUntil を待つ上限に余裕を足して必ず来る
      let timer: NodeJS.Timeout | undefined;
      const limit = new Promise((resolve) => {
        timer = setTimeout(resolve, DONE_TIMEOUT_MS);
        timer.unref();
      });
      void Promise.race([Promise.allSettled(waitUntil), limit]).then(() => {
        clearTimeout(timer);
        finished(status, duration);
      });
    } else {
      finished(status, duration);
    }
  }

  return async function handle(req: IncomingMessage, res: ServerResponse): Promise<void> {
    const raw = req.url ?? "/";
    const q = raw.indexOf("?");
    const pathname = q === -1 ? raw : raw.slice(0, q);
    const search = q === -1 ? "" : raw.slice(q);

    if (pathname === "/_health") return sendText(res, 200, "ok");
    // git のフックからの内部の呼び出し。ホスト名でサイトを選ぶ前に受ける（IP アドレスの先頭の数字と同じ名前のサイトに横取りさせない）
    if (pathname === HOOK_PATH) return handleHook(req, res);

    // デプロイと git はトークンを受け取るので、どのホストでも Kanzume が受ける（サイトの Worker に Authorization を渡さない）
    if (pathname === "/_api/deploy") return handleDeploy(req, res);
    if (pathname === "/_api/deploy/report") return handleReport(req, res);
    if (isOAuthMetadataPath(pathname) || isOAuthEndpointPath(pathname)) {
      const rootHost = configuredRootHost(config.origin, state.domain);
      const host = requestHost(req);
      const match = matchHost(host, (label) => sites.resolve(label), rootHost);
      // サイトの Worker が自分で OAuth を持つ場合（/.well-known/ や /oauth など）の邪魔をしない。
      // ただし /_mcp の下は Kanzume のものなので、サイトのホストでも Worker には渡さない
      if (match.kind !== "site") {
        if (await handleOAuth(req, res, pathname, search)) return;
        if (isOAuthEndpointPath(pathname)) return sendText(res, 404, "Not Found");
      } else if (isOAuthEndpointPath(pathname)) {
        return sendText(res, 404, "Not Found");
      }
    }
    if (pathname === MCP_PATH || pathname.startsWith(`${MCP_PATH}/`)) return handleMcp(req, res);
    if (pathname.startsWith(`${GIT_PATH}/`)) return handleGit(req, res, pathname, search);

    const isAdmin = pathname === ADMIN_PATH || pathname.startsWith(`${ADMIN_PATH}/`);
    const host = requestHost(req);
    // ルートドメインは管理画面で設定でき、保存したらすぐ効くように毎回読む
    const rootHost = configuredRootHost(config.origin, state.domain);
    const match = matchHost(host, (label) => sites.resolve(label), rootHost);
    if (match.kind === "site") {
      // 管理画面はサイトと別のオリジンだけで開く
      if (isAdmin) {
        const proto = requestOrigin(req).split("://")[0];
        const admin = rootHost ? rootOrigin(req, config.origin, state.domain) : `${proto}://${parentHost(host)}`;
        res.writeHead(302, { location: `${admin}${ADMIN_PATH}` });
        res.end();
        return;
      }
      const release = sites.get(match.name)?.get();
      if (!release) return sendText(res, 404, "Not Found");
      if (await siteAuth.gate(req, res, match.name, pathname, search, siteRpId(rootHost ?? parentHost(host)))) return;
      return handleSite(req, res, release, pathname, search);
    }

    if (isAdmin) return handleAdmin(req, res, pathname);
    if (pathname.startsWith("/_api/")) return sendText(res, 404, "Not Found");

    // ルートのサイトはルートドメインでだけ配信する（fa.example.com のような、サイトでもルートでもないホストでは出さない）
    if (match.kind === "other") return sendText(res, 404, "Not Found");
    const release = sites.root ? sites.get(sites.root)?.get() : undefined;
    if (!release) {
      if (pathname !== "/") return sendText(res, 404, "Not Found");
      res.writeHead(200, { "content-type": "text/html; charset=utf-8" });
      res.end(EMPTY);
      return;
    }
    if (await siteAuth.gate(req, res, sites.root!, pathname, search, siteRpId(rootHost ?? host))) return;
    await handleSite(req, res, release, pathname, search);
  };
}
