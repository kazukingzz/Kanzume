import type { AdminState } from "../admin/state.ts";
import type { Repos } from "../git/repos.ts";
import type { Observability } from "../observability/events.ts";
import type { Runtime } from "../runtime/runtime.ts";
import type { Sites } from "../sites.ts";
import type { Store } from "../store.ts";
import type { DeployHistory } from "./history.ts";

export interface SiteCleanupDeps {
  state: Pick<AdminState, "removeSiteAccess">;
  sites: Pick<Sites, "remove">;
  repos: Pick<Repos, "remove">;
  runtime: Pick<Runtime, "evict">;
  history: Pick<DeployHistory, "clear">;
  observability: Pick<Observability, "clear">;
}

/** MCP の失敗時にも同じ片付けを使うのは、sites.remove だけではアクセス権・リポジトリ・履歴・観測データが残るため */
export async function removeSiteData(deps: SiteCleanupDeps, name: string, store: Store): Promise<void> {
  deps.runtime.evict(store.siteDir, { now: true });
  await deps.state.removeSiteAccess(name);
  await deps.sites.remove(name);
  // リポジトリはサイトに属するので一緒に消す（残すと次の起動で空のサイトとして戻ってくる）
  await deps.repos.remove(name);
  deps.history.clear(name);
  deps.observability.clear(name);
}
