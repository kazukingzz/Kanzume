<p align="center">
  <a href="https://docs.tekitou.app">
    <img src="web/admin/logo.svg" height="128" alt="Kanzume">
  </a>
</p>

<h1 align="center">Kanzume</h1>

<p align="center">
  Workers のコードを、自分のサーバーでそのまま。
</p>

<p align="center">
  <a href="https://github.com/kazukingzz/Kanzume/actions/workflows/ci.yml"><img alt="CI" src="https://github.com/kazukingzz/Kanzume/actions/workflows/ci.yml/badge.svg"></a>
  <a href="LICENSE"><img alt="License: MIT" src="https://img.shields.io/badge/license-MIT-blue.svg"></a>
</p>

## はじめに

Kanzume は、Cloudflare Workers 向けのコード（Worker・静的アセット・KV・R2）を書き換えずに動かせる、小さなセルフホスト環境です。

## MCP（HTTP）

MCP クライアントに `https://<Kanzume>/_mcp`（Streamable HTTP）を登録すると、サイトの一覧・作成・デプロイと、ログの閲覧ができます。

- ブラウザでの接続: クライアントから `https://<Kanzume>/_mcp` を追加すると Kanzume のログイン画面が開きます。パスキーでログインして「許可する」を押すと接続でき、トークンのコピペは不要です。許可した接続は管理画面の「設定 > MCP の接続」で一覧・取り消しができます
- 個人デプロイトークンでの接続: `Authorization: Bearer <個人デプロイトークン>` でも接続できます（管理画面の「設定 > トークン」で発行）
- ツール: `list_sites` / `create_site`（管理者のみ） / `deploy_site` / `create_and_deploy_site`（管理者のみ） / `get_site_logs` / `get_deploy_logs`（ログはどちらも読み取り専用）
- メンバーは、参加しているサイトの参照・デプロイ・ログの閲覧だけに制限されます。OAuth の接続は `/_mcp` だけで使え、git push や GitHub Actions には個人トークンを使ってください

## ドキュメント

立て方・デプロイ・機能の一覧は [docs.tekitou.app](https://docs.tekitou.app/docs/) を見てください。

## ライセンス

[MIT](LICENSE)
