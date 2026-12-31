/** 管理画面からのデプロイ: GitHub の公開リポジトリから・ファイルのアップロードから */
import { DeployLog } from "../../deploy/deployer.ts";
import { deployFromGitHub, fetchFromGitHub, inspectFiles } from "../../deploy/github.ts";
import { sessionGuard } from "../../deploy/guard.ts";
import { deploySiteFiles, prepareSiteFiles } from "../../deploy/site-files.ts";
import { extractTarGz } from "../../deploy/tar.ts";
import { tooLarge } from "../../errors.ts";
import { readBody } from "../../http.ts";
import { normalizeSiteName, siteNotFound, type SiteSettings } from "../../sites.ts";
import { audit, type Ctx, fail, forbidden, reply, type Route, str, userOf } from "../context.ts";
import { auditSecrets, envPatch } from "./sites.ts";

const githubOptions = (ctx: Ctx) => ({ maxBytes: ctx.deps.config.maxUploadBytes, ...ctx.deps.github });

/** GitHub の URL からデプロイする。環境変数を一緒に変えるときは、失敗したら元に戻す */
async function deployGitHub(ctx: Ctx) {
  const { sites, runtime, deployer } = ctx.deps;
  const body = await ctx.body();
  const url = str(body.url);
  if (!url) return fail(400, "GitHub の URL を入力してください");
  // デプロイ先は管理画面で追加済みのサイトだけ（wrangler の name は使わない）
  const siteName = normalizeSiteName(body.name);
  if (!siteName) return fail(400, "デプロイ先のサイトを指定してください");
  if (!ctx.canSite(siteName)) return forbidden();
  if (!sites.has(siteName)) throw siteNotFound(siteName);
  if (sites.deployed(siteName) && body.confirm !== true)
    return reply(409, { error: `サイト ${siteName} には公開中のリリースがあります。置き換えるには確認してください`, exists: true });
  const patch = envPatch(body);
  const guard = sessionGuard(ctx.deps.state, sites, ctx.sessionId, siteName);
  const evict = () => {
    const store = sites.get(siteName);
    if (store) runtime.evict(store.siteDir);
  };

  // ダウンロードと展開は本体で 1 つずつ。同じサイトのほかのデプロイ（git push・アップロード）とも 1 つずつ
  return deployer.intake(() =>
    deployer.exclusive(siteName, async () => {
      // 失敗したときに戻す、デプロイ前の設定（今動いているリリースは、この設定のまま動かし続ける）
      let before: SiteSettings | null = null;
      const rollback = async () => {
        if (!before) return;
        await sites.restoreSettings(siteName, before);
        evict();
      };
      try {
        // 順番を待っている間に権限がなくなっていたら、環境変数も書き換えない
        const access = deployer.checkAccess(guard, siteName);
        if (!access.ok) return fail(403, access.error);
        if (patch.vars || patch.secrets) {
          // 最初に読み込む Worker から新しい環境変数を使うように、デプロイの前に設定を書く
          before = sites.settings(siteName);
          await sites.updateSettings(siteName, patch);
          evict();
        }
        const result = await deployFromGitHub(url, deployer, { ...githubOptions(ctx), siteName, byAdmin: ctx.isAdmin, guard });
        if (!result.ok) {
          await rollback();
          return fail(400, result.error);
        }
        auditSecrets(ctx, siteName, patch);
        audit(ctx, { type: "deploy", target: `site:${siteName}`, detail: { via: "GitHub", url, release: result.release.id } });
        return { site: siteName, release: result.release.id, url: sites.urls(ctx.siteRoot, siteName).url };
      } catch (err) {
        await rollback().catch(() => {});
        throw err;
      }
    }),
  );
}

/**
 * ファイルのドラッグ＆ドロップでデプロイする（本文は管理画面で作った tar.gz）。
 * wrangler の設定があればそれに従い、なければ全体を静的サイトとして配信する。サイトのリポジトリのコミットにもする
 */
async function upload(ctx: Ctx) {
  const { config, repos, deployer, sites } = ctx.deps;
  const { name } = ctx.site;
  const user = userOf(ctx);
  const guard = sessionGuard(ctx.deps.state, sites, ctx.sessionId, name);
  // 本文の受け取りと展開は本体で 1 つずつ（展開したファイルとビルドでメモリを多く使うため）
  return deployer.intake(async () => {
    const body = await readBody(ctx.req, config.maxUploadBytes);
    if (!body) throw tooLarge(config.maxUploadBytes);
    const extracted = extractTarGz(body, config.maxUploadBytes, { skipLinks: true });
    if (!extracted.length) return fail(400, "ファイルがありません");
    const prepared = prepareSiteFiles(name, extracted);
    const message = `ファイルをアップロード（${prepared.count} ファイル${prepared.hasConfig ? "" : "・静的サイト"}）`;
    // 同じサイトの git push とは 1 つずつ（コミット → デプロイ → ブランチを進める、の間に push を挟まない）
    const outcome = await deploySiteFiles(
      { repos, deployer, sites },
      { siteName: name, files: prepared.files, hasConfig: prepared.hasConfig, message, user, guard, byAdmin: ctx.isAdmin },
    );
    if (!outcome.ok) return fail(outcome.status, outcome.error);
    audit(ctx, { type: "deploy", target: `site:${name}`, detail: { via: "upload", files: prepared.count, release: outcome.release } });
    return {
      site: name,
      release: outcome.release,
      url: sites.urls(ctx.siteRoot, name).url,
      static: outcome.staticSite,
      commit: outcome.commit,
      repoWarning: outcome.repoWarning,
    };
  });
}

export const deployRoutes: Route[] = [
  { method: "POST", path: "/api/deploy-github", auth: "user", handle: deployGitHub },
  {
    // デプロイ前の設定画面: 取得したリポジトリの wrangler の設定（vars）だけを返す（ほかのサイトの情報は混ぜない）
    method: "POST",
    path: "/api/deploy-github/inspect",
    auth: "user",
    handle: async (ctx) => {
      const url = str((await ctx.body()).url);
      if (!url) return fail(400, "GitHub の URL を入力してください");
      // サイトを扱えないユーザー（参加しているサイトのないメンバー）には使わせない
      if (!ctx.isAdmin && userOf(ctx).sites.length === 0) return forbidden();
      return ctx.deps.deployer.intake(async () => inspectFiles(await fetchFromGitHub(url, githubOptions(ctx), new DeployLog("inspect"))));
    },
  },
  { method: "POST", path: "/api/sites/:site/deploy-upload", auth: "site", handle: upload },
];
