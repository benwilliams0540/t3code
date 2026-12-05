// @effect-diagnostics nodeBuiltinImport:off globalDateInEffect:off globalJsonInEffect:off globalFetchInEffect:off - Prototype OAuth sign-in: plain fetch, Date and JSON until this flow moves onto HttpClient and Clock with time-controlled tests.
import * as NodeCrypto from "node:crypto";
import * as Effect from "effect/Effect";
import * as Schema from "effect/Schema";
import * as Option from "effect/Option";
import { HttpServerRequest, HttpServerResponse, HttpRouter } from "effect/http";
import { requestUrl } from "../requestUrl.ts";
import { RoomsService, RoomError } from "./RoomsService.ts";
import { accountCookie, hashToken } from "./RoomsAuth.ts";
import { now } from "./RoomsStore.ts";

import { oauthConfig } from "./RoomsOAuthConfig.ts";
const tokenResponse = Schema.decodeUnknownSync(Schema.Struct({ access_token: Schema.String }));
const optionalText = Schema.optional(Schema.NullOr(Schema.String));
const profileResponse = Schema.decodeUnknownSync(
  Schema.Struct({
    id: Schema.optional(Schema.Number),
    sub: optionalText,
    name: optionalText,
    login: optionalText,
    email: optionalText,
    avatar_url: optionalText,
    picture: optionalText,
  }),
);
const options = { httpOnly: true, secure: true, sameSite: "lax", path: "/api/rooms" } as const;
const failure = () =>
  new RoomError({ status: 403, message: "Sign-in failed. Open the invite and try again." });
export const oauth = Effect.fn("RoomsOAuth.authorize")(function* (callback: boolean) {
  const request = yield* HttpServerRequest.HttpServerRequest;
  const url = Option.getOrUndefined(requestUrl(request));
  const { provider } = yield* HttpRouter.params;
  const app = oauthConfig(provider ?? "");
  if (!url || !app) return yield* failure();

  const redirect = url.origin + "/api/rooms/auth/" + app.name + "/callback";
  const [authorize, tokenEndpoint, profileEndpoint, scope] = app.endpoints;
  const service = yield* RoomsService;
  const signer = service.auth.oauthSigner;
  if (!callback) {
    const body = yield* request.json.pipe(Effect.mapError(failure));
    const invite = typeof body === "object" && body && "invite" in body ? body.invite : null;
    if (
      invite !== null &&
      (typeof invite !== "string" || !(yield* service.auth.verify("invite", invite)))
    )
      return yield* failure();
    const state = NodeCrypto.randomBytes(32).toString("base64url");
    const verifier = NodeCrypto.randomBytes(32).toString("base64url");
    const payload = Buffer.from(
      JSON.stringify({ state, verifier, invite, redirect, expiry: Date.now() + 600000 }),
    ).toString("base64url");
    const target = new URL(authorize);
    target.search = new URLSearchParams({
      client_id: app.id,
      redirect_uri: redirect,
      response_type: "code",
      scope,
      state,
      code_challenge_method: "S256",
      code_challenge: NodeCrypto.createHash("sha256").update(verifier).digest("base64url"),
    }).toString();
    const response = yield* HttpServerResponse.json(
      { url: target.href },
      { headers: { "cache-control": "no-store" } },
    );
    return yield* HttpServerResponse.setCookie(
      response,
      "rooms_oauth",
      payload + "." + (yield* signer.sign(payload)),
      options,
    );
  }
  const [payload, signature] = (request.cookies.rooms_oauth ?? "").split(".");
  if (!payload || !signature || !(yield* signer.verify(payload, signature)))
    return yield* failure();
  const pending = JSON.parse(Buffer.from(payload, "base64url").toString("utf8")) as {
    state: string;
    verifier: string;
    redirect: string;
    invite: string | null;
    expiry: number;
  };
  const code = url.searchParams.get("code");
  if (
    !code ||
    pending.state !== url.searchParams.get("state") ||
    pending.redirect !== redirect ||
    pending.expiry <= Date.now()
  )
    return yield* failure();
  const identity = yield* Effect.tryPromise({
    try: async () => {
      const token = await fetch(tokenEndpoint, {
        method: "POST",
        redirect: "error",
        signal: AbortSignal.timeout(15000),
        headers: { Accept: "application/json" },
        body: new URLSearchParams({
          client_id: app.id,
          client_secret: app.secret,
          code,
          code_verifier: pending.verifier,
          redirect_uri: redirect,
          grant_type: "authorization_code",
        }),
      });
      if (!token.ok) throw failure();
      const { access_token } = tokenResponse(await token.json());
      if (typeof access_token !== "string") throw failure();
      const profile = await fetch(profileEndpoint, {
        redirect: "error",
        signal: AbortSignal.timeout(15000),
        headers: { Authorization: "Bearer " + access_token, Accept: "application/json" },
      });
      if (!profile.ok) throw failure();
      const data = profileResponse(await profile.json());
      const subject =
        app.name === "github" && Number.isSafeInteger(data.id)
          ? String(data.id)
          : app.name === "google"
            ? data.sub
            : null;
      if (typeof subject !== "string" || !subject) throw failure();
      return {
        subject,
        name: String(data.name || data.login || subject),
        email: data.email ?? null,
        avatar: data.avatar_url ?? data.picture ?? null,
      };
    },
    catch: failure,
  });
  const sql = service.store.sql;
  const session = yield* service.auth.issue("account");
  const roomId = yield* sql.withTransaction(
    Effect.gen(function* () {
      const [existing] = yield* sql<{
        id: string;
      }>`SELECT user_id AS id FROM room_user_identities WHERE provider=${app.name} AND provider_subject=${identity.subject}`;
      const userId = existing?.id ?? NodeCrypto.randomUUID();
      yield* sql`INSERT INTO room_users(id,display_name,created_at) VALUES(${userId},${identity.name},${now()}) ON CONFLICT(id) DO UPDATE SET display_name=excluded.display_name`;
      yield* sql`INSERT INTO room_user_identities(provider,provider_subject,user_id,email,display_name,avatar_url) VALUES(${app.name},${identity.subject},${userId},${identity.email},${identity.name},${identity.avatar}) ON CONFLICT(provider,provider_subject) DO UPDATE SET email=excluded.email, display_name=excluded.display_name, avatar_url=excluded.avatar_url`;
      const [joined] = yield* sql<{
        roomId: string;
      }>`SELECT m.room_id AS roomId FROM room_members m JOIN room_invites i ON i.room_id=m.room_id WHERE i.token_hash=${hashToken(pending.invite ?? "")} AND m.user_id=${userId} AND m.revoked_at IS NULL`;
      const room =
        joined ??
        (pending.invite
          ? yield* service.redeem({ token: pending.invite, displayName: identity.name }, userId)
          : undefined);
      const destination = room?.roomId ?? (yield* service.store.listMemberships(userId))[0]?.id;
      if (!destination) return yield* failure();
      yield* sql`INSERT INTO room_user_sessions(token_hash,user_id,expires_at) VALUES(${hashToken(session)},${userId},${new Date(Date.now() + 2592000000).toISOString()})`;
      return destination;
    }),
  );
  yield* service.changed(roomId);
  const response = HttpServerResponse.redirect("/room/" + encodeURIComponent(roomId), {
    headers: { "cache-control": "no-store" },
  });
  const cleared = yield* HttpServerResponse.setCookie(response, "rooms_oauth", "", {
    ...options,
    expires: new Date(0),
  });
  return yield* HttpServerResponse.setCookie(cleared, accountCookie, session, {
    ...options,
    expires: new Date(Date.now() + 2592000000),
  });
});
