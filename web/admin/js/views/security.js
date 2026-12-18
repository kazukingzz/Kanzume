import { api } from "../core/api.js";
import { h } from "../core/dom.js";
import { fmtDate } from "../core/format.js";
import { state } from "../core/state.js";
import { pageHead } from "../ui/common.js";

const PAGE = 50;

export async function viewSecurity(main) {
  const o = state.security;
  const page = h("div", { class: "page" });
  const filter = h(
    "div",
    { class: "segmented", role: "group", "aria-label": "表示するイベント" },
    ...[
      ["", "すべて"],
      ["1", "検知のみ"],
    ].map(([value, label]) =>
      h("button", {
        class: o.alerts === value ? "active" : "",
        "aria-pressed": String(o.alerts === value),
        text: label,
        onclick: () => {
          o.alerts = value;
          viewSecurity(main);
        },
      }),
    ),
  );
  const note = h("div");
  const list = h("div", { class: "events sec-events" });
  const more = h("button", { class: "more", text: "さらに読み込む" });
  page.append(pageHead("セキュリティ"), h("div", { class: "filters" }, filter), list, note);

  const query = (before) => {
    const p = new URLSearchParams({ limit: String(PAGE) });
    if (o.alerts) p.set("alerts", "1");
    if (before) p.set("before", String(before));
    return `/security/events?${p}`;
  };
  const r = await api(query());
  if (!main.current) return;
  list.append(
    h(
      "div",
      { class: "sec-row head" },
      h("span", { text: "日時" }),
      h("span", { text: "種類" }),
      h("span", { text: "ユーザー" }),
      h("span", { text: "IP" }),
      h("span", { text: "対象" }),
    ),
    ...r.events.map(secRow),
  );
  if (!r.events.length) list.append(h("div", { class: "empty", text: o.alerts ? "検知したイベントはありません" : "イベントはありません" }));
  let oldest = r.events.at(-1)?.id;
  if (r.events.length === PAGE) list.append(more);
  more.addEventListener("click", async () => {
    more.disabled = true;
    try {
      const next = await api(query(oldest));
      more.remove();
      more.textContent = "さらに読み込む";
      list.append(...next.events.map(secRow));
      oldest = next.events.at(-1)?.id ?? oldest;
      if (next.events.length === PAGE) list.append(more);
    } catch (err) {
      more.textContent = `読み込めませんでした（${err.message}）。もう一度試す`;
    } finally {
      more.disabled = false;
    }
  });
  note.append(
    h("p", {
      class: "muted hint",
      text: `${r.webhook ? "検知したイベントは KANZUME_ALERT_WEBHOOK_URL に通知します。" : "KANZUME_ALERT_WEBHOOK_URL が未設定なので、検知しても通知は送りません。"}記録は直近 ${r.retention.days} 日・最大 ${r.retention.maxEvents.toLocaleString("ja-JP")} 件まで残します。`,
    }),
  );
  main.replaceChildren(page);
}

function secRow(e) {
  const wrap = h("div");
  const detail = h(
    "div",
    { class: "event-detail" },
    h(
      "dl",
      { class: "kv" },
      ...[["検知", e.alert], ["User-Agent", e.userAgent], ...Object.entries(e.detail).map(([k, v]) => [k, typeof v === "string" ? v : JSON.stringify(v)])]
        .filter(([, v]) => v)
        .flatMap(([k, v]) => [h("dt", { class: "mono", text: k }), h("dd", { class: "mono", text: v })]),
    ),
  );
  detail.hidden = true;
  const row = h(
    "button",
    {
      class: `sec-row${e.alert ? " alert" : ""}`,
      "aria-expanded": "false",
      title: e.alert ?? undefined,
      onclick: () => {
        detail.hidden = !detail.hidden;
        row.setAttribute("aria-expanded", String(!detail.hidden));
      },
    },
    h("span", { class: "time mono", text: fmtDate(e.ts) }),
    h("span", { class: "kind" }, e.alert ? h("span", { class: "status bad", text: "検知" }) : null, e.label),
    h("span", { class: "user", text: e.userName ?? "–" }),
    h("span", { class: "ip mono", text: e.ip || "–" }),
    h("span", { class: "target", text: e.target ?? "" }),
  );
  wrap.append(row, detail);
  return wrap;
}
