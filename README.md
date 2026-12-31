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

管理画面で発行した個人デプロイトークンを使って、MCP クライアントから `POST /_mcp`（Streamable HTTP）でサイトの一覧・作成・デプロイができます。

- 認証: `Authorization: Bearer <個人デプロイトークン>`
- ツール: `list_sites` / `create_site`（管理者のみ） / `deploy_site` / `create_and_deploy_site`（管理者のみ）
- メンバーのトークンは、参加しているサイトの参照・デプロイだけに制限されます

## ドキュメント

立て方・デプロイ・機能の一覧は [docs.tekitou.app](https://docs.tekitou.app/docs/) を見てください。

## ライセンス

[MIT](LICENSE)
