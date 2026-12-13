import { creationOptions, credentialJSON } from "../auth.js";
import { api } from "../core/api.js";
import { fill, h } from "../core/dom.js";
import { fmtDate } from "../core/format.js";
import { isAdmin, siteApi } from "../core/state.js";
import { armed } from "../ui/common.js";

// ---------- サイトのログイン（パスキー） ----------
// パスキーが 1 つでもあればログインが必須になり、すべて削除すると誰でも開けるようになる

async function registerSitePasskey() {
  const options = await api(siteApi("/access/register/options"), { method: "POST", body: "{}" });
  const cred = await navigator.credentials.create({ publicKey: creationOptions(options) });
  await api(siteApi("/access/register/verify"), { method: "POST", body: JSON.stringify({ response: credentialJSON(cred) }) });
}

const failure = (err) => (err?.name === "NotAllowedError" ? "パスキーの登録を中止しました" : err.message);

export async function siteAccessCard() {
  const note = h("p", { class: "muted" });
  const list = h("ul", { class: "passkeys" });
  const add = h("button");
  const error = h("div", { class: "error" });
  let info;

  const load = async () => {
    info = await api(siteApi("/access"));
    render();
  };

  const render = () => {
    const { passkeys } = info;
    add.textContent = passkeys.length ? "＋ パスキーを追加" : "＋ パスキーを登録";
    add.disabled = false;
    note.textContent = passkeys.length
      ? "登録したパスキーでログインした人だけがサイトを開けます。すべて削除すると、誰でも開けるようになります。"
      : info.enabled
        ? "ログインが必須のままパスキーがない（設定が読めない、または登録したメンバーが外れた）ため、今は誰もサイトを開けません。パスキーを登録し直してください。"
        : "パスキーを登録すると、そのパスキーでログインした人だけがサイトを開けるようになります。今は誰でも開けます。";
    list.hidden = !passkeys.length;
    fill(
      list,
      ...passkeys.map((p, i) =>
        h(
          "li",
          { class: "passkey" },
          h(
            "div",
            { class: "grow" },
            h("div", { class: "passkey-name", text: p.name || `パスキー ${i + 1}` }),
            h("div", { class: "muted passkey-meta", text: `登録 ${fmtDate(p.createdAt).slice(0, 10)}` }),
          ),
          armed(
            h("button", { class: "ghost danger" }),
            "削除",
            passkeys.length === 1 ? "もう一度押すと削除（誰でも開けるようになります）" : "もう一度押すと削除",
            async () => {
              error.textContent = "";
              try {
                await api(siteApi(`/access/passkeys/${encodeURIComponent(p.id)}`), { method: "DELETE" });
                await load();
              } catch (err) {
                error.textContent = err.message;
              }
            },
          ),
        ),
      ),
    );
  };

  add.addEventListener("click", async () => {
    error.textContent = "";
    add.disabled = true;
    try {
      await registerSitePasskey();
      await load();
    } catch (err) {
      error.textContent = failure(err);
      add.disabled = false;
    }
  });

  await load();
  return h(
    "section",
    { class: "card" },
    h("h2", { text: "ログイン" }),
    note,
    list,
    h("div", { class: "actions" }, add),
    error,
    isAdmin() ? await exceptionsSection() : null,
  );
}

/** ログインなしで Worker に通すパス（管理者だけ）。1 行に 1 つ */
async function exceptionsSection() {
  const { paths } = await api(siteApi("/access/exceptions"));
  const input = h("textarea", {
    rows: "3",
    spellcheck: "false",
    autocomplete: "off",
    autocapitalize: "off",
    placeholder: "/mcp\n/oauth/token",
    "aria-label": "ログインなしで通すパス",
  });
  input.value = paths.join("\n");
  const error = h("div", { class: "error" });
  const done = h("p", { class: "muted hint" });
  const save = h("button", { class: "primary", text: "保存" });
  save.addEventListener("click", async () => {
    error.textContent = "";
    done.textContent = "";
    save.disabled = true;
    try {
      const lines = input.value
        .split("\n")
        .map((l) => l.trim())
        .filter(Boolean);
      const saved = await api(siteApi("/access/exceptions"), { method: "PUT", body: JSON.stringify({ paths: lines }) });
      input.value = saved.paths.join("\n");
      done.textContent = "保存しました。";
    } catch (err) {
      error.textContent = err.message;
    } finally {
      save.disabled = false;
    }
  });
  return h(
    "div",
    {},
    h("div", { class: "log-title", text: "ログインなしで通すパス" }),
    h("p", {
      class: "muted",
      text: "ログインが必須でも、ここに書いたパスはログインなしで Worker に届きます（誰でも開けるので、Worker の側で守ってください）。1 行に 1 つ、/mcp のような完全一致か、/oauth/* のような末尾が /* の前方一致で書きます。",
    }),
    input,
    h("div", { class: "actions" }, save),
    error,
    done,
  );
}
