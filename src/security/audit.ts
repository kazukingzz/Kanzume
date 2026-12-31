import type { IncomingMessage } from "node:http";
import type { DatabaseSync, StatementSync } from "node:sqlite";
import { describeDevice } from "../admin/passkeys.ts";
import { clientIp } from "../http.ts";
import type { Alert, AlertNotifier } from "./notify.ts";

export const EVENT_TYPES = {
  "admin.login.success": "管理画面ログイン",
  "admin.login.failure": "管理画面ログイン失敗",
  "passkey.add": "パスキー追加",
  "passkey.remove": "パスキー削除",
  "site_passkey.add": "サイトのパスキー追加",
  "site_passkey.remove": "サイトのパスキー削除",
  "invite.create": "招待の発行",
  "invite.use": "招待の使用",
  "user.add": "ユーザー追加",
  "user.remove": "ユーザー削除",
  "token.create": "API トークン発行",
  "token.remove": "API トークン削除",
  "token.use": "API トークンでのアクセス",
  "oauth.connect": "MCP の接続を許可",
  "oauth.revoke": "MCP の接続を取り消し",
  "oauth.token.reuse": "MCP の更新トークン使い回し",
  "setup_token.mismatch": "セットアップトークン不一致",
  "git.push": "Git push",
  deploy: "デプロイ",
  "site.login_exceptions": "ログイン例外パスの変更",
  "site.secrets": "シークレットの変更",
} as const;

export type EventType = keyof typeof EVENT_TYPES;

export interface SecurityEventInput {
  type: EventType;
  user?: { id: string; name: string } | null;
  ip?: string;
  userAgent?: string;
  target?: string | null;
  detail?: Record<string, unknown>;
}

export interface SecurityEvent {
  id: number;
  ts: number;
  type: EventType;
  label: string;
  userId: string | null;
  userName: string | null;
  ip: string;
  userAgent: string;
  device: string;
  target: string | null;
  detail: Record<string, unknown>;
  alert: string | null;
}

export interface SecurityLogOptions {
  maxEvents?: number;
  maxFailures?: number;
  maxAgeMs?: number;
  burstWindowMs?: number;
  burstThreshold?: number;
  tokenUseIntervalMs?: number;
  now?: () => number;
}

const SCHEMA = `
CREATE TABLE IF NOT EXISTS security_events (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  ts INTEGER NOT NULL,
  type TEXT NOT NULL,
  user_id TEXT,
  user_name TEXT,
  ip TEXT NOT NULL,
  user_agent TEXT NOT NULL,
  device TEXT NOT NULL,
  target TEXT,
  detail TEXT NOT NULL,
  alert TEXT
);
CREATE INDEX IF NOT EXISTS security_events_ts ON security_events (ts);
CREATE INDEX IF NOT EXISTS security_events_user_type ON security_events (user_id, type);
CREATE INDEX IF NOT EXISTS security_events_ip_type_ts ON security_events (ip, type, ts);
CREATE INDEX IF NOT EXISTS security_events_target_type ON security_events (target, type);
`;

const ALWAYS_ALERT: Partial<Record<EventType, string>> = {
  "passkey.add": "管理画面のパスキーが追加されました",
  "site_passkey.add": "サイトのパスキーが追加されました",
  "user.add": "ユーザーが追加されました",
  "invite.create": "招待が発行されました",
  "token.create": "API トークンが発行されました",
  "oauth.connect": "MCP の接続が許可されました",
  "oauth.token.reuse": "MCP の更新用トークンが使い回されました",
  "site.login_exceptions": "サイトのログイン例外パスが変更されました",
};

const BURST_TYPES: EventType[] = ["admin.login.failure", "setup_token.mismatch"];
const MAX_UA = 512;
const MAX_TARGET = 256;
const PRUNE_EVERY = 100;

export const requestInfo = (req: IncomingMessage) => ({ ip: clientIp(req), userAgent: String(req.headers["user-agent"] ?? "") });

type Row = Record<string, string | number | null>;

function toEvent(row: Row): SecurityEvent {
  const type = row.type as EventType;
  let detail: Record<string, unknown> = {};
  try {
    detail = JSON.parse(String(row.detail));
  } catch {}
  return {
    id: Number(row.id),
    ts: Number(row.ts),
    type,
    label: EVENT_TYPES[type] ?? type,
    userId: (row.user_id as string | null) ?? null,
    userName: (row.user_name as string | null) ?? null,
    ip: String(row.ip),
    userAgent: String(row.user_agent),
    device: String(row.device),
    target: (row.target as string | null) ?? null,
    detail,
    alert: (row.alert as string | null) ?? null,
  };
}

export class SecurityLog {
  readonly notifier: AlertNotifier;
  readonly maxEvents: number;
  readonly maxFailures: number;
  readonly maxAgeMs: number;
  readonly burstWindowMs: number;
  readonly burstThreshold: number;
  readonly tokenUseIntervalMs: number;
  #now: () => number;
  #db: DatabaseSync;
  #insert: StatementSync;
  #inserted = 0;
  #recentTokenUse = new Map<string, number>();

  constructor(db: DatabaseSync, notifier: AlertNotifier, options: SecurityLogOptions = {}) {
    this.#db = db;
    this.notifier = notifier;
    this.maxEvents = options.maxEvents ?? 10_000;
    this.maxFailures = options.maxFailures ?? 2_000;
    this.maxAgeMs = options.maxAgeMs ?? 90 * 86_400_000;
    this.burstWindowMs = options.burstWindowMs ?? 10 * 60_000;
    this.burstThreshold = options.burstThreshold ?? 5;
    this.tokenUseIntervalMs = options.tokenUseIntervalMs ?? 10 * 60_000;
    this.#now = options.now ?? Date.now;
    db.exec(SCHEMA);
    this.#insert = db.prepare(
      "INSERT INTO security_events (ts, type, user_id, user_name, ip, user_agent, device, target, detail, alert) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)",
    );
    this.prune();
  }

  /** 失敗しても呼び出し元の処理は止めない（監査ログの都合でログインやデプロイを失敗させない） */
  record(input: SecurityEventInput): SecurityEvent | null {
    try {
      return this.#record(input);
    } catch (err) {
      console.error("[security] 監査ログに記録できませんでした:", (err as Error)?.message ?? err);
      return null;
    }
  }

  #record(input: SecurityEventInput): SecurityEvent | null {
    const ts = this.#now();
    const ip = input.ip ?? "";
    const userAgent = (input.userAgent ?? "").slice(0, MAX_UA);
    const device = describeDevice(userAgent) ?? userAgent.slice(0, 80);
    const target = input.target ? input.target.slice(0, MAX_TARGET) : null;
    if (input.type === "token.use" && this.#seenTokenUseRecently(target, ip, input.detail?.via, ts)) return null;
    const alert = this.#detect(input.type, input.user?.id ?? null, ip, device, target, input.detail ?? {}, ts);
    const result = this.#insert.run(
      ts,
      input.type,
      input.user?.id ?? null,
      input.user?.name ?? null,
      ip,
      userAgent,
      device,
      target,
      JSON.stringify(input.detail ?? {}),
      alert?.title ?? null,
    );
    if (++this.#inserted % PRUNE_EVERY === 0) this.prune();
    const event: SecurityEvent = {
      id: Number(result.lastInsertRowid),
      ts,
      type: input.type,
      label: EVENT_TYPES[input.type],
      userId: input.user?.id ?? null,
      userName: input.user?.name ?? null,
      ip,
      userAgent,
      device,
      target,
      detail: input.detail ?? {},
      alert: alert?.title ?? null,
    };
    if (alert) this.notifier.notify({ ...alert, event } satisfies Alert);
    return event;
  }

  #seenTokenUseRecently(target: string | null, ip: string, via: unknown, ts: number): boolean {
    const key = `${target}\0${ip}\0${String(via ?? "")}`;
    const last = this.#recentTokenUse.get(key);
    if (last !== undefined && ts - last < this.tokenUseIntervalMs) return true;
    this.#recentTokenUse.set(key, ts);
    if (this.#recentTokenUse.size > 1000) {
      for (const [k, v] of this.#recentTokenUse) if (ts - v >= this.tokenUseIntervalMs) this.#recentTokenUse.delete(k);
    }
    return false;
  }

  #detect(
    type: EventType,
    userId: string | null,
    ip: string,
    device: string,
    target: string | null,
    detail: Record<string, unknown>,
    ts: number,
  ): Omit<Alert, "event"> | null {
    const fixed = ALWAYS_ALERT[type];
    if (fixed) return { key: type, title: fixed };
    if (type === "admin.login.success" && userId && detail.via !== "register") {
      const seen = (column: "ip" | "device", value: string) =>
        !!this.#db.prepare(`SELECT 1 FROM security_events WHERE user_id = ? AND type = 'admin.login.success' AND ${column} = ? LIMIT 1`).get(userId, value);
      const newIp = !seen("ip", ip);
      const newDevice = !seen("device", device);
      const what = newIp && newDevice ? " IP・端末（User-Agent）" : newIp ? " IP " : newDevice ? "端末（User-Agent）" : null;
      if (what) return { key: `${type}:unknown`, title: `未知の${what}から管理画面にログインしました` };
    }
    if (type === "token.use" && target) {
      const seen = this.#db.prepare("SELECT 1 FROM security_events WHERE target = ? AND type = 'token.use' AND ip = ? LIMIT 1").get(target, ip);
      if (!seen) return { key: `${type}:unknown`, title: "未知の IP から API トークンが使われました" };
    }
    if (BURST_TYPES.includes(type) && ip) {
      const placeholders = BURST_TYPES.map(() => "?").join(", ");
      const row = this.#db
        .prepare(`SELECT COUNT(*) AS n FROM security_events WHERE ip = ? AND type IN (${placeholders}) AND ts >= ?`)
        .get(ip, ...BURST_TYPES, ts - this.burstWindowMs) as { n: number };
      const count = Number(row.n) + 1;
      if (count >= this.burstThreshold) {
        return { key: `burst:${ip}`, title: `同じ IP からログインの失敗が続いています（${Math.round(this.burstWindowMs / 60_000)} 分で ${count} 回）` };
      }
    }
    return null;
  }

  list(options: { before?: number; limit?: number; alertsOnly?: boolean } = {}): SecurityEvent[] {
    const limit = Math.min(Math.max(Math.floor(options.limit ?? 50), 1), 200);
    const where: string[] = [];
    const params: (number | string)[] = [];
    if (options.before !== undefined && Number.isFinite(options.before)) {
      where.push("id < ?");
      params.push(options.before);
    }
    if (options.alertsOnly) where.push("alert IS NOT NULL");
    const sql = `SELECT * FROM security_events ${where.length ? `WHERE ${where.join(" AND ")}` : ""} ORDER BY id DESC LIMIT ?`;
    return (this.#db.prepare(sql).all(...params, limit) as Row[]).map(toEvent);
  }

  /**
   * ログインの失敗とセットアップトークンの不一致は、ログインしていない誰でも増やせる。件数の上限を共有すると、
   * 失敗を大量に送るだけでほかの記録を押し出して消せるので、別々に数える
   */
  prune(): void {
    this.#db.prepare("DELETE FROM security_events WHERE ts < ?").run(this.#now() - this.maxAgeMs);
    const types = BURST_TYPES.map(() => "?").join(", ");
    const keepNewest = (filter: string, keep: number) =>
      this.#db
        .prepare(`DELETE FROM security_events WHERE ${filter} AND id <= (SELECT id FROM security_events WHERE ${filter} ORDER BY id DESC LIMIT 1 OFFSET ?)`)
        .run(...BURST_TYPES, ...BURST_TYPES, keep);
    keepNewest(`type IN (${types})`, this.maxFailures);
    keepNewest(`type NOT IN (${types})`, this.maxEvents);
  }

  close(): void {
    this.notifier.close();
  }
}
