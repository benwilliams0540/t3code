// @effect-diagnostics nodeBuiltinImport:off - Token hashing and constant-time comparison use node:crypto.
import * as NodeCrypto from "node:crypto";
import {
  AuthSettingsWriteScope,
  AuthProvidersManageScope,
  ROOM_ACCOUNT_COOKIE,
  ROOM_API_PREFIX,
  roomSessionCookieName,
} from "@t3tools/contracts";
import * as Effect from "effect/Effect";
import * as Option from "effect/Option";
import type { HttpServerRequest } from "effect/http/HttpServerRequest";

import { EnvironmentAuth } from "../auth/EnvironmentAuth.ts";
import * as PayloadSigner from "../auth/PayloadSigner.ts";
import { RoomError } from "./RoomsError.ts";
import { activeSessionExpiry, workosConfig } from "./RoomsWorkOs.ts";
import { now, type RoomsStore } from "./RoomsStore.ts";

export const isCrossOriginBrowserRequest = (request: HttpServerRequest) =>
  request.headers["sec-fetch-site"] === "same-site" ||
  request.headers["sec-fetch-site"] === "cross-site";

export const hashToken = (token: string) =>
  NodeCrypto.createHash("sha256").update(token).digest("hex");

export const makeRoomPrincipalResolver = Effect.fn("makeRoomPrincipalResolver")(function* (
  store: RoomsStore,
) {
  const auth = yield* EnvironmentAuth;
  const signer = yield* PayloadSigner.make("rooms-signing-key");
  const issue = Effect.fn("RoomPrincipalResolver.issue")(function* (
    purpose: "invite" | "session" | "account",
  ) {
    const nonce = NodeCrypto.randomBytes(32).toString("base64url");
    const signature = yield* signer.sign(`rooms:${purpose}:${nonce}`);
    return `${nonce}.${signature}`;
  });
  const verify = (purpose: "invite" | "session" | "account", token: string) => {
    const match = /^([\w-]{43})\.([\w-]{43})$/.exec(token);
    return match ? signer.verify(`rooms:${purpose}:${match[1]}`, match[2]!) : Effect.succeed(false);
  };
  const owner = (request: HttpServerRequest) =>
    auth.authenticateHttpRequest(request).pipe(
      Effect.option,
      Effect.map(Option.getOrUndefined),
      Effect.map((session) =>
        session?.scopes.includes(AuthSettingsWriteScope) &&
        session.scopes.includes(AuthProvidersManageScope)
          ? session.subject
          : undefined,
      ),
    );
  const resolveUser = Effect.fn("RoomPrincipalResolver.resolveUser")(function* (
    request: HttpServerRequest,
  ) {
    const token = request.cookies[ROOM_ACCOUNT_COOKIE] ?? "";
    const config = workosConfig();
    if (!config || !token) return undefined;
    if (!(yield* verify("account", token))) return undefined;
    const hash = hashToken(token);
    const [session] = yield* store.userSession(hash);
    if (!session) return undefined;
    const { sid, workosUserId, checkedAt, ...user } = session;
    if (!(Date.parse(now()) - Date.parse(checkedAt) < 60_000)) {
      const expires = yield* Effect.tryPromise({
        try: () => activeSessionExpiry(config, workosUserId, sid),
        catch: () => new RoomError({ status: 503, message: "WorkOS session check unavailable." }),
      });
      if (!expires) {
        yield* store.revokeUserSession(hash);
        return undefined;
      }
      if (!(yield* store.confirmUserSession(hash, expires)).length) return undefined;
    }
    return user;
  });
  const resolve = Effect.fn("RoomPrincipalResolver.resolve")(function* (
    request: HttpServerRequest,
    roomId: string,
    ownerSubject: string,
  ) {
    if (!request.url.startsWith(`${ROOM_API_PREFIX}/`)) return undefined;
    if ((yield* owner(request)) === ownerSubject) {
      return (yield* store.members(roomId)).find((member) => member.role === "owner");
    }
    if (isCrossOriginBrowserRequest(request)) return undefined;
    if (workosConfig()) {
      const user = yield* resolveUser(request);
      return user ? (yield* store.memberByUser(roomId, user.id))[0] : undefined;
    }
    const roomToken = request.cookies[roomSessionCookieName(roomId)] ?? "";
    if (roomToken && (yield* verify("session", roomToken))) {
      return (yield* store.memberSession(roomId, hashToken(roomToken)))[0];
    }
    return undefined;
  });
  return { owner, resolve, resolveUser, issue, verify, stateSigner: signer };
});
export type RoomPrincipalResolver = Effect.Success<ReturnType<typeof makeRoomPrincipalResolver>>;
