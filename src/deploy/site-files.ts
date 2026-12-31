/** 管理画面のアップロードと MCP で共通の、ファイル群をサイトにデプロイする処理 */
import type { User } from "../admin/state.ts";
import { mib } from "../errors.ts";
import type { PendingCommit, Repos } from "../git/repos.ts";
import type { Sites } from "../sites.ts";
import type { UploadedFile } from "../store.ts";
import { deployFromFiles } from "./build.ts";
import { DeployLog, type Deployer, type DeployGuard } from "./deployer.ts";
import { CONFIG_FILES } from "./wrangler.ts";

export interface SiteFilesDeps {
  repos: Repos;
  deployer: Deployer;
  sites: Sites;
}

export const SKIP_UPLOAD_PATH = /(^|\/)(\.git|node_modules|__MACOSX)(\/|$)|(^|\/)\.DS_Store$/;

/** 管理画面の prepareUpload に寄せずここで外すのは、管理画面のアップロードの挙動を変えないため */
export function stripCommonTopFolder(files: UploadedFile[]): UploadedFile[] {
  if (!files.length) return files;
  const first = files[0].path.split("/");
  first.pop();
  let depth = first.length;
  const emptyAt = first.indexOf("");
  if (emptyAt !== -1) depth = Math.min(depth, emptyAt);
  for (let i = 1; i < files.length && depth > 0; i++) {
    const parts = files[i].path.split("/");
    const dirs = parts.length - 1;
    if (dirs < depth) depth = dirs;
    let common = 0;
    while (common < depth && parts[common] === first[common]) common++;
    depth = common;
  }
  if (depth === 0) return files;
  const prefixLength = first.slice(0, depth).join("/").length + 1;
  return files.map((f) => ({ path: f.path.slice(prefixLength), data: f.data }));
}

export interface PreparedSiteFiles {
  files: UploadedFile[];
  hasConfig: boolean;
  count: number;
}

/**
 * wrangler の設定がなければ、全体を静的サイトとして配信する形に包む。
 * 設定ファイルの有無だけを見る（どれを使うかはデプロイと同じく CONFIG_FILES の順で決まる）
 */
export function prepareSiteFiles(siteName: string, files: UploadedFile[]): PreparedSiteFiles {
  const hasConfig = files.some((f) => (CONFIG_FILES as readonly string[]).includes(f.path));
  const count = files.length;
  if (hasConfig) return { files, hasConfig, count };
  const today = new Date().toISOString().slice(0, 10);
  return {
    files: [
      {
        path: "wrangler.jsonc",
        data: Buffer.from(`${JSON.stringify({ name: siteName, compatibility_date: today, assets: { directory: "./public" } }, null, 2)}\n`),
      },
      ...files.map((f) => ({ path: `public/${f.path}`, data: f.data })),
    ],
    hasConfig,
    count,
  };
}

export interface DeploySiteFilesInput {
  siteName: string;
  files: UploadedFile[];
  hasConfig: boolean;
  /** リポジトリのコミットメッセージと履歴の source */
  message: string;
  /** 設定ファイルが見つからないときのメッセージに使う場所の説明 */
  where?: string;
  user: User;
  guard: DeployGuard;
  /** 管理画面のアップロードでは指定しない（画面側で確認済みなので、ここで断ると挙動が変わる） */
  confirm?: boolean;
}

export type DeploySiteFilesOutcome =
  | { ok: true; release: string; staticSite: boolean; commit: string | null; repoWarning: string | null }
  | { ok: false; status: number; error: string };

/**
 * ファイルをサイトのリポジトリのコミットにしてから、既存のビルド・デプロイ（deployFromFiles）に渡す。
 * 同じサイトの git push とは 1 つずつにする（コミット → デプロイ → ブランチを進める、の間に push を挟まない）
 */
export function deploySiteFiles(deps: SiteFilesDeps, input: DeploySiteFilesInput): Promise<DeploySiteFilesOutcome> {
  const { repos, deployer, sites } = deps;
  const { siteName, files, hasConfig, message, user, guard } = input;
  const overwriteError = `サイト ${siteName} には公開中のリリースがあります。置き換えるには confirm: true を指定してください`;
  return deployer.exclusive(siteName, async () => {
    // 本文を受け取る間・順番を待っている間に権限がなくなっていたら、コミットも作らない
    const access = deployer.checkAccess(guard, siteName);
    if (!access.ok) return { ok: false, status: 403, error: access.error };
    // 受け付け時の確認だけでは、順番待ちの間に公開されたリリースを上書きしてしまう
    if (input.confirm === false && sites.deployed(siteName)) return { ok: false, status: 409, error: overwriteError };

    // 手元にファイルがなくなっても clone で取り出せるように、サイトのリポジトリのコミットにする。
    // 取り込むのはデプロイに成功してから（リポジトリの先頭と動いているものをそろえる）
    let commit: PendingCommit | null = null;
    let repoWarning: string | null = null;
    const notSaved = "デプロイはしましたが、リポジトリに保存できませんでした";
    try {
      commit = await repos.commitFiles(siteName, files, { message, author: user.name, email: `${user.id}@users.kanzume` });
    } catch (err) {
      console.error("[deploy] リポジトリへのコミットに失敗:", err);
      repoWarning = notSaved;
    }
    const source = commit
      ? { repository: siteName, ref: commit.branch, sha: commit.sha, commitMessage: message, actor: user.name }
      : { actor: user.name, commitMessage: message };
    const discard = async () => {
      if (commit) await repos.discardCommit(commit).catch(() => {});
    };
    if (input.confirm === false && sites.deployed(siteName)) {
      await discard();
      return { ok: false, status: 409, error: overwriteError };
    }
    const result = await deployFromFiles(files, deployer, {
      source,
      log: new DeployLog(siteName),
      buildLog: [],
      where: input.where ?? "アップロードしたファイルのトップ",
      siteName,
      byAdmin: access.admin,
      guard,
    }).catch(async (err: unknown) => {
      await discard();
      throw err;
    });
    if (!result.ok) {
      // 取り込まない（このデプロイのために作ったリポジトリも消す）
      await discard();
      return { ok: false, status: 400, error: result.error };
    }
    if (commit) {
      // 公開はもう済んでいるので、リポジトリへの取り込みに失敗しても警告にとどめる
      const moved = await repos.updateBranch(commit).catch((err) => {
        console.error("[deploy] リポジトリへの取り込みに失敗:", err);
        return "error" as const;
      });
      if (moved === "error") repoWarning = notSaved;
      else if (moved === "quota") repoWarning = `デプロイはしましたが、リポジトリの容量の上限（${mib(repos.quotaBytes)}）を超えるので保存しませんでした`;
      else if (moved === "moved") repoWarning = "デプロイはしましたが、その間にリポジトリに push があったので保存しませんでした";
    }
    return {
      ok: true,
      release: result.release.id,
      staticSite: !hasConfig,
      commit: repoWarning ? null : (commit?.sha ?? null),
      repoWarning,
    };
  });
}
