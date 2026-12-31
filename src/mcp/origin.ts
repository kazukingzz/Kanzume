import type { IncomingMessage } from "node:http";
import type { AdminState } from "../admin/state.ts";
import type { Config } from "../config.ts";
import { configuredRootHost, requestHost, requestOrigin, rootOrigin } from "../http.ts";
import { matchHost, type Sites } from "../sites.ts";

/**
 * MCP と OAuth の URL の基準になるオリジン。
 * サイトではなく管理画面を開けるホスト（ルートドメインの設定があるときの other）なら、
 * 管理画面と同じく要求されたホストのオリジンを使う
 */
export function mcpOrigin(req: IncomingMessage, config: Config, state: AdminState, sites: Sites): string {
  const configured = config.origin;
  const domain = state.domain;
  if (configured || !domain) return rootOrigin(req, configured, domain).replace(/\/+$/, "");
  const rootHost = configuredRootHost(configured, domain);
  const match = matchHost(requestHost(req), (label) => sites.resolve(label), rootHost);
  // サイトのホストを issuer や resource にせず、KANZUME_ORIGIN の固定も保つため、other のときだけ要求ホストを使う
  if (match.kind === "other") return requestOrigin(req).replace(/\/+$/, "");
  return rootOrigin(req, configured, domain).replace(/\/+$/, "");
}
