import type { SecurityEvent } from "./audit.ts";

export interface Alert {
  key: string;
  title: string;
  event: SecurityEvent;
}

export interface NotifierOptions {
  fetch?: typeof fetch;
  windowMs?: number;
  timeoutMs?: number;
}

/** Discord の content は 2000 文字まで */
const MAX_TEXT = 1900;
const MAX_LISTED = 5;

const fmtJst = (ts: number) => `${new Date(ts).toLocaleString("ja-JP", { timeZone: "Asia/Tokyo" })} JST`;

/**
 * 名前・User-Agent などは訪問者やメンバーが決められるので、Slack / Discord のメンション（@everyone・<!channel>・<@id>）や
 * リンク・コードの記法として効かないよう、全角の似た文字に置き換える（エスケープは Slack と Discord で書き方が違い、両方では効かないため）
 */
const neutral = (s: string) =>
  s.replace(/[@<>`[\]*_~|]/g, (c) => ({ "@": "＠", "<": "‹", ">": "›", "`": "'", "[": "［", "]": "］", "*": "＊", _: "＿", "~": "～", "|": "｜" })[c] ?? c);

export function describeEvent(e: SecurityEvent): string {
  return [
    `日時: ${fmtJst(e.ts)}`,
    `種類: ${e.label}`,
    e.userName ? `ユーザー: ${neutral(e.userName)}` : null,
    e.ip ? `IP: ${neutral(e.ip)}` : null,
    e.device ? `端末: ${neutral(e.device)}` : null,
    e.target ? `対象: ${neutral(e.target)}` : null,
  ]
    .filter(Boolean)
    .join("\n");
}

export class AlertNotifier {
  readonly url: string | null;
  readonly windowMs: number;
  #fetch: typeof fetch;
  #timeoutMs: number;
  #groups = new Map<string, { title: string; pending: SecurityEvent[]; timer: NodeJS.Timeout }>();
  #inflight = new Set<Promise<void>>();

  constructor(url: string | null, options: NotifierOptions = {}) {
    this.url = url;
    this.windowMs = options.windowMs ?? 10 * 60_000;
    this.#fetch = options.fetch ?? fetch;
    this.#timeoutMs = options.timeoutMs ?? 10_000;
  }

  notify(alert: Alert): void {
    if (!this.url) return;
    const group = this.#groups.get(alert.key);
    if (group) {
      group.pending.push(alert.event);
      return;
    }
    const timer = setTimeout(() => this.#flush(alert.key), this.windowMs);
    timer.unref();
    this.#groups.set(alert.key, { title: alert.title, pending: [], timer });
    this.#send(alert.title, describeEvent(alert.event), [alert.event]);
  }

  #flush(key: string): void {
    const group = this.#groups.get(key);
    this.#groups.delete(key);
    if (!group?.pending.length) return;
    const { title, pending } = group;
    const minutes = Math.round(this.windowMs / 60_000);
    const listed = pending.slice(-MAX_LISTED);
    const text = [
      `直近 ${minutes} 分にさらに ${pending.length} 件ありました${pending.length > listed.length ? `（新しい ${listed.length} 件を表示）` : ""}`,
      ...listed.map((e) => `\n${describeEvent(e)}`),
    ].join("\n");
    this.#send(`${title}（ほか ${pending.length} 件）`, text, pending);
  }

  #send(title: string, body: string, events: SecurityEvent[]): void {
    const full = `[Kanzume] ${title}\n${body}`;
    const text = full.length > MAX_TEXT ? `${full.slice(0, MAX_TEXT)}…` : full;
    const payload = {
      title: `Kanzume: ${title}`,
      text,
      content: text,
      allowed_mentions: { parse: [] },
      events: events.slice(-MAX_LISTED).map((e) => ({ ts: new Date(e.ts).toISOString(), type: e.type, user: e.userName, ip: e.ip, target: e.target })),
    };
    const run = (async () => {
      try {
        const res = await this.#fetch(this.url as string, {
          method: "POST",
          headers: { "content-type": "application/json" },
          body: JSON.stringify(payload),
          signal: AbortSignal.timeout(this.#timeoutMs),
        });
        await res.body?.cancel().catch(() => {});
        // URL には Webhook の秘密が入っているのでログに出さない
        if (!res.ok) console.warn(`[security] 通知の送信に失敗しました（HTTP ${res.status}）`);
      } catch (err) {
        console.warn(`[security] 通知を送れませんでした: ${(err as Error)?.name ?? "Error"}`);
      }
    })();
    this.#inflight.add(run);
    run.finally(() => this.#inflight.delete(run));
  }

  async idle(): Promise<void> {
    while (this.#inflight.size) await Promise.all([...this.#inflight]);
  }

  close(): void {
    for (const g of this.#groups.values()) clearTimeout(g.timer);
    this.#groups.clear();
  }
}
