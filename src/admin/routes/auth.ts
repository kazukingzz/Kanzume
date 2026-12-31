/** ログイン（パスキーの登録・サインイン）・ログアウト・招待リンクの確認 */
import { randomBytes } from "node:crypto";
import { UserFacingError } from "../../errors.ts";
import { audit, type Ctx, fail, reply, type Route } from "../context.ts";
import { allowCredentialsFor, describeDevice, discoverableOf, providerName } from "../passkeys.ts";
import { type ChallengePurpose, SESSION_COOKIE, SESSION_COOKIE_MAX_AGE, sessionCookieName } from "../session.ts";
import { normalizeName, safeEqual, type User } from "../state.ts";

export const ROOT_SITE_MEMBERS = "ルートドメインで配信しているサイトには、メンバーを追加できません（管理画面と同じオリジンで動くため）";
const INVALID_INVITE = "招待リンクが無効です（使用済み・期限切れ・取り消し済みのいずれか）";

/**
 * パスキーのライブラリは、登録・サインインのときにだけ読み込む（読み込むだけでメモリを数 MiB 使い、
 * ログインしていない間は要らないため）
 */
const webauthn = () => import("@simplewebauthn/server");

// https の __Host- は Path=/ が必須。http でも MCP の OAuth の許可画面（/_mcp/oauth/authorize）にセッションを送るため Path=/ にする。
// ルートのサイトの Worker にも送られるが、router.ts がサイトに渡す前に外す
const sessionCookie = (origin: string, value: string, maxAge: number) =>
  origin.startsWith("https:")
    ? `${sessionCookieName(origin)}=${value}; Path=/; HttpOnly; SameSite=Strict; Secure; Max-Age=${maxAge}`
    : `${SESSION_COOKIE}=${value}; Path=/; HttpOnly; SameSite=Strict; Max-Age=${maxAge}`;

/** セッションを作り、Cookie を付けて返す。管理者なら、このホストを覚える（このホストのラベルをサイトに取らせない） */
async function login(ctx: Ctx, userId: string) {
  const { state } = ctx.deps;
  if (state.user(userId)?.role === "admin") await state.addAdminHost(ctx.rpID);
  return reply(200, { ok: true }, { "set-cookie": sessionCookie(ctx.origin, await state.createSession(userId), SESSION_COOKIE_MAX_AGE) });
}

/**
 * パスキーを登録できるか。誰のパスキーになるかも決める
 * - ログイン中: 自分のパスキーを足す
 * - 初回（パスキーが 1 つもない）: セットアップトークンで最初の管理者
 * - 招待トークン: そのサイトのメンバー（新しいユーザー）
 */
type Registration = { kind: "self"; userId: string } | { kind: "setup" } | { kind: "invite"; token: string };

/** 今のセッションのユーザー。リクエストを受けたときにログインしていたのに、セッションが消えていたら 401 */
function currentUser(ctx: Ctx): User | null {
  if (!ctx.user) return null;
  return ctx.deps.state.sessionUser(ctx.sessionId) ?? fail(401, "ログインしてください");
}

function allowedToRegister(ctx: Ctx, user: User | null, body: Record<string, unknown>): Registration {
  const { state, config, sites } = ctx.deps;
  if (user) return { kind: "self", userId: user.id };
  if (state.credentials.length === 0) {
    if (safeEqual(String(body.setupToken ?? ""), config.setupToken)) return { kind: "setup" };
    audit(ctx, { type: "setup_token.mismatch", user: null });
    return fail(403, "セットアップトークンが違います");
  }
  if (typeof body.inviteToken === "string" && body.inviteToken) {
    const invite = state.checkInvite(body.inviteToken);
    if (!invite) return fail(403, INVALID_INVITE);
    if (invite.site === sites.root) return fail(403, ROOT_SITE_MEMBERS);
    return { kind: "invite", token: body.inviteToken };
  }
  return fail(403, "パスキーを登録するには、管理者から届いた招待リンクを開いてください");
}

/**
 * パスキーの応答を確かめる。challenge は検証の始めに押さえ（同じ応答を同時に送っても 1 つしか通さない）、
 * 失敗したら外し、成功したら使用済みにする
 */
async function verify<T extends { verified: boolean }>(
  ctx: Ctx,
  purpose: ChallengePurpose,
  run: (expectedChallenge: (c: string) => boolean) => Promise<T>,
): Promise<T> {
  const attempt = ctx.deps.challenges.attempt(purpose);
  let result: T;
  try {
    result = await run(attempt.expected);
  } catch (err) {
    attempt.release();
    return fail(400, (err as Error).message);
  }
  if (!result.verified) {
    attempt.release();
    return fail(400, "パスキーを検証できませんでした");
  }
  attempt.markUsed();
  return result;
}

export const authRoutes: Route[] = [
  {
    method: "GET",
    path: "/api/state",
    auth: "public",
    handle: (ctx) => {
      const { state, config } = ctx.deps;
      const authenticated = ctx.user !== null;
      // 書き直すのは確かめたセッションの ID だけ（前の名前の Cookie から読んだセッションは、ここで __Host- の Cookie に移る）
      const renew: Record<string, string> = authenticated ? { "set-cookie": sessionCookie(ctx.origin, ctx.sessionId!, SESSION_COOKIE_MAX_AGE) } : {};
      return reply(200, { registered: state.credentials.length > 0, authenticated, domainFromEnv: !!config.origin }, renew);
    },
  },
  {
    method: "POST",
    path: "/api/register/options",
    auth: "public",
    handle: async (ctx) => {
      const { state, challenges } = ctx.deps;
      const body = await ctx.body();
      allowedToRegister(ctx, ctx.user, body);
      return (await webauthn()).generateRegistrationOptions({
        rpName: "Kanzume",
        rpID: ctx.rpID,
        userName: `Kanzume（${ctx.rpID}）`,
        userDisplayName: ctx.user?.name ?? (normalizeName(body.name) || "Kanzume メンバー"),
        userID: randomBytes(16),
        challenge: challenges.create("register"),
        attestationType: "none",
        // 同じ認証器で別のユーザーとして登録するのは止めない（自分のパスキーの重複だけ防ぐ）
        excludeCredentials: (ctx.user ? state.credentialsOf(ctx.user.id) : []).map((c) => ({ id: c.id, transports: c.transports })),
        authenticatorSelection: { residentKey: "preferred", userVerification: "preferred" },
      });
    },
  },
  {
    method: "POST",
    path: "/api/register/verify",
    auth: "public",
    handle: async (ctx) => {
      const { state } = ctx.deps;
      const body = await ctx.body(256 * 1024);
      // オプションを取ったあとに招待が使われた・本文を送っている間にログアウトした（ユーザーが消された）などを防ぐため、もう一度確かめる
      const allowed = allowedToRegister(ctx, currentUser(ctx), body);
      const result = await verify(ctx, "register", async (expectedChallenge) =>
        (await webauthn()).verifyRegistrationResponse({
          response: body.response as never,
          expectedChallenge,
          expectedOrigin: ctx.origin,
          expectedRPID: ctx.rpID,
          requireUserVerification: false,
        }),
      );
      const { credential, aaguid } = result.registrationInfo!;
      const device = describeDevice(ctx.req.headers["user-agent"]);
      // 検証している間に変わっていないか（ユーザーが消された・ログアウトした・ほかの人が初回のパスキーを登録した）
      const still = allowedToRegister(ctx, currentUser(ctx), body);
      if (still.kind !== allowed.kind || (still.kind === "self" && allowed.kind === "self" && still.userId !== allowed.userId)) {
        return fail(403, "パスキーを登録できませんでした。もう一度ログインしてから試してください");
      }
      // ほかの人のパスキーと同じ ID は登録しない（招待のときは、使えないパスキーでメンバーが作られないよう、招待を使う前に確かめる）
      if (state.credentials.some((c) => c.id === credential.id)) return fail(400, "このパスキーはすでに登録されています");
      let owner: string;
      if (allowed.kind === "self") owner = allowed.userId;
      else if (allowed.kind === "setup") owner = state.setupUserId;
      else {
        const site = state.checkInvite(allowed.token)?.site;
        const member = await state.redeemInviteAsNewUser(allowed.token, String(body.name ?? ""));
        if (!member) return fail(403, INVALID_INVITE);
        owner = member.id;
        audit(ctx, { type: "invite.use", user: member, target: `site:${site}` });
        audit(ctx, { type: "user.add", user: member, target: `user:${member.name}`, detail: { role: member.role, via: "invite", site } });
      }
      await state.addCredential({
        userId: owner,
        id: credential.id,
        publicKey: Buffer.from(credential.publicKey).toString("base64url"),
        counter: credential.counter,
        transports: credential.transports,
        createdAt: new Date().toISOString(),
        name: providerName(aaguid) ?? device ?? "",
        aaguid,
        device,
        discoverable: discoverableOf(body.response),
      });
      const ownerUser = state.user(owner) ?? null;
      audit(ctx, { type: "passkey.add", user: ownerUser, target: "管理画面", detail: { via: allowed.kind, device } });
      // ログイン中に足したパスキーは、セッションをそのまま使う
      if (allowed.kind === "self") return { ok: true };
      audit(ctx, { type: "admin.login.success", user: ownerUser, detail: { via: "register" } });
      return login(ctx, owner);
    },
  },
  {
    method: "POST",
    path: "/api/login/options",
    auth: "public",
    handle: async (ctx) => {
      const { state, challenges } = ctx.deps;
      if (state.credentials.length === 0) return fail(400, "パスキーが未登録です");
      return (await webauthn()).generateAuthenticationOptions({
        rpID: ctx.rpID,
        challenge: challenges.create("login"),
        allowCredentials: allowCredentialsFor(state.credentials),
        userVerification: "preferred",
      });
    },
  },
  {
    method: "POST",
    path: "/api/login/verify",
    auth: "public",
    handle: async (ctx) => {
      try {
        return await loginVerify(ctx);
      } catch (err) {
        if (err instanceof UserFacingError) audit(ctx, { type: "admin.login.failure", user: null, detail: { reason: err.message } });
        throw err;
      }
    },
  },
  {
    method: "POST",
    path: "/api/logout",
    auth: "public",
    handle: async (ctx) => {
      try {
        await ctx.deps.state.removeSession(ctx.sessionId);
      } catch (err) {
        console.error("[kanzume] ログアウトの保存に失敗:", err);
        return reply(500, { error: "ログアウトできませんでした。もう一度試してください" });
      }
      return reply(200, { ok: true }, { "set-cookie": sessionCookie(ctx.origin, "", 0) });
    },
  },
  {
    // 招待リンクを開いた人に、どのサイトへの招待かを見せる（ログイン前でも）
    method: "GET",
    path: "/api/invite",
    auth: "public",
    handle: (ctx) => {
      const invite = ctx.deps.state.checkInvite(ctx.query.get("token") ?? "");
      return invite ? { valid: true, site: invite.site, expiresAt: invite.expiresAt } : { valid: false };
    },
  },
];

async function loginVerify(ctx: Ctx) {
  const { state } = ctx.deps;
  const body = await ctx.body(256 * 1024);
  const response = body.response as { id?: string } | undefined;
  const stored = state.credentials.find((c) => c.id === response?.id);
  if (!stored) return fail(400, "登録されていないパスキーです");
  const result = await verify(ctx, "login", async (expectedChallenge) =>
    (await webauthn()).verifyAuthenticationResponse({
      response: response as never,
      expectedChallenge,
      expectedOrigin: ctx.origin,
      expectedRPID: ctx.rpID,
      credential: {
        id: stored.id,
        publicKey: Buffer.from(stored.publicKey, "base64url"),
        counter: stored.counter,
        transports: stored.transports,
      },
      requireUserVerification: false,
    }),
  );
  const user = stored.userId ? state.user(stored.userId) : null;
  if (!stored.userId || !user) return fail(400, "このパスキーのユーザーは削除されています");
  await state.updateCounter(stored.id, stored.userId, result.authenticationInfo.newCounter);
  audit(ctx, { type: "admin.login.success", user });
  return login(ctx, stored.userId);
}
