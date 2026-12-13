import { api } from "../core/api.js";
import { fill, h } from "../core/dom.js";
import { siteApi } from "../core/state.js";

/** サイトごとのバックアップの間隔（管理者だけ）。バックアップが無効なら出さない */
export async function siteBackupCard() {
  const data = await api(siteApi("/backup"));
  if (!data.enabled) return null;
  const card = h("section", { class: "card" });
  const render = (d, message = "") => {
    const input = h("input", {
      type: "number",
      inputmode: "numeric",
      min: String(d.min),
      max: String(d.max),
      step: "1",
      value: d.intervalMinutes ?? "",
      placeholder: "未設定",
      "aria-label": "バックアップの間隔（分）",
    });
    const error = h("div", { class: "error" });
    const done = h("p", { class: "muted hint", text: message });
    const put = async (button, intervalMinutes) => {
      error.textContent = "";
      button.disabled = true;
      try {
        render(await api(siteApi("/backup"), { method: "PUT", body: JSON.stringify({ intervalMinutes }) }), "保存しました。");
      } catch (err) {
        error.textContent = err.message;
        button.disabled = false;
      }
    };
    const save = h("button", { class: "primary", text: "保存" });
    const submit = () => {
      const raw = input.value.trim();
      if (!raw) return put(save, null);
      const n = Number(raw);
      if (!Number.isInteger(n) || n < d.min || n > d.max) {
        error.textContent = `${d.min}〜${d.max} の整数（分）にしてください`;
        return;
      }
      return put(save, n);
    };
    save.addEventListener("click", submit);
    input.addEventListener("keydown", (e) => e.key === "Enter" && !e.isComposing && submit());
    const clear = d.intervalMinutes ? h("button", { text: "解除" }) : null;
    clear?.addEventListener("click", () => put(clear, null));
    fill(
      card,
      h("h2", { text: "バックアップ" }),
      h("p", {
        class: "muted",
        text: `全体の定期バックアップは ${d.globalIntervalMinutes} 分ごとです。間隔を設定すると、このサイトの Worker が KV / R2 に書き込んだとき、前回のバックアップからその分数が過ぎたところでもバックアップします（ほかのサイトも含めた全体を 1 世代として保存します）。空にすると定期バックアップだけになります。`,
      }),
      h("div", { class: "row narrow" }, h("div", { class: "grow suffix-input" }, input, h("span", { class: "suffix", text: "分" })), save, clear),
      error,
      done,
    );
  };
  render(data);
  return card;
}
