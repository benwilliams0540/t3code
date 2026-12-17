import {
  ROOM_ACCOUNT_COOKIE,
  ROOM_API_PREFIX,
  RoomAgentCreate,
  RoomAuthStart,
  RoomChannelCreate,
  RoomCreate,
  RoomInviteCreate,
  RoomIssueThreadCreate,
  RoomMessageCreate,
  RoomReadUpdate,
  RoomRedeem,
  RoomRoleUpdate,
  RoomStreamEvent,
  roomSessionCookieName,
  type RoomMember,
} from "@t3tools/contracts";
import * as ByteSize from "effect/ByteSize";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Schema from "effect/Schema";
import { HttpRouter, HttpServerRequest, HttpServerResponse } from "effect/http";
import { MaxBodySize } from "effect/http/HttpIncomingMessage";

import { CloudManagedEndpointRuntime } from "../cloud/ManagedEndpointRuntime.ts";
import { eventStreamResponse } from "../eventStreamResponse.ts";
import { requestUrl } from "../requestUrl.ts";
import { hashToken, isCrossOriginBrowserRequest } from "./RoomsAuth.ts";
import { RoomError, RoomsService, layer as serviceLayer } from "./RoomsService.ts";
import { now } from "./RoomsStore.ts";
import {
  ROOM_AUTH_STATE_COOKIE,
  buildAccountFromWorkOS,
  buildAuthorizeUrl,
  clearWorkosCookieOptions,
  createPkcePair,
  trustedRedirectUri,
  encodePendingState,
  exchangeCode,
  parsePendingState,
  logoutUrl,
  workosConfig,
  workosCookieOptions,
} from "./RoomsWorkOs.ts";

const headers = { "cache-control": "no-store" };
const json = (body: unknown, status = 200) => HttpServerResponse.json(body, { status, headers });
const empty = () => HttpServerResponse.empty({ status: 204, headers });
const encode = Schema.encodeEffect(Schema.fromJsonString(RoomStreamEvent));
const isRoomError = Schema.is(RoomError);
const RoomAgentToggle = Schema.Struct({ enabled: Schema.Boolean });

const read = Effect.fn("RoomsHttp.read")(function* <A>(schema: Schema.Codec<A, unknown>) {
  const request = yield* HttpServerRequest.HttpServerRequest;
  return yield* request.json.pipe(
    Effect.provideService(MaxBodySize, ByteSize.bytes(64 * 1024)),
    Effect.flatMap(Schema.decodeUnknownEffect(schema)),
    Effect.mapError(() => new RoomError({ status: 400, message: "Invalid request body." })),
  );
});

const respond = <E, R>(effect: Effect.Effect<HttpServerResponse.HttpServerResponse, E, R>) =>
  effect.pipe(
    Effect.catch((error) =>
      isRoomError(error)
        ? json({ message: error.message }, error.status)
        : json({ message: "Room request failed." }, 500),
    ),
  );

const route = <E, R>(
  method: "GET" | "POST" | "PATCH" | "DELETE",
  path: string,
  effect: Effect.Effect<HttpServerResponse.HttpServerResponse, E, R>,
) =>
  HttpRouter.add(
    method,
    `${ROOM_API_PREFIX}${path}`,
    respond(
      Effect.gen(function* () {
        const request = yield* HttpServerRequest.HttpServerRequest;
        if (
          method !== "GET" &&
          (!request.headers.authorization || request.headers.cookie !== undefined) &&
          (isCrossOriginBrowserRequest(request) ||
            (request.headers.origin !== undefined &&
              request.headers.origin !== Option.getOrUndefined(requestUrl(request))?.origin))
        )
          return yield* new RoomError({ status: 403, message: "Origin denied." });
        return yield* effect;
      }),
    ),
  );

const requireOwner = Effect.gen(function* () {
  const service = yield* RoomsService;
  const request = yield* HttpServerRequest.HttpServerRequest;
  const subject = yield* service.auth.owner(request);
  if (!subject)
    return yield* new RoomError({ status: 403, message: "Host authentication required." });
  return { service, subject };
});

const access = Effect.fn("RoomsHttp.access")(function* (roles?: ReadonlyArray<RoomMember["role"]>) {
  const service = yield* RoomsService;
  const request = yield* HttpServerRequest.HttpServerRequest;
  const params = yield* HttpRouter.params;
  const [room] = yield* service.store.room(params.roomId ?? "");
  const member = room && (yield* service.auth.resolve(request, room.id, room.ownerSubject));
  if (!member || (roles && !roles.includes(member.role))) {
    return yield* new RoomError({ status: 403, message: "Room access denied." });
  }
  const { ownerSubject: _, ...publicRoom } = room;
  return { service, member, room: publicRoom, params, request };
});

const channelAccess = Effect.fn("RoomsHttp.channelAccess")(function* (
  roles?: ReadonlyArray<RoomMember["role"]>,
) {
  const context = yield* access(roles);
  const [channel] = yield* context.service.store.channel(
    context.room.id,
    context.params.channelId ?? "",
  );
  if (!channel) return yield* new RoomError({ status: 404, message: "Channel is unavailable." });
  const after = Number(
    new URL(context.request.url, "http://rooms.invalid").searchParams.get("after") ?? "0",
  );
  if (!Number.isSafeInteger(after) || after < 0)
    return yield* new RoomError({ status: 400, message: "Invalid sequence." });
  return { ...context, channel, after };
});

const managers = ["owner", "admin"] as const;
const writers = ["owner", "admin", "member"] as const;
const channelPath = "/:roomId/channels/:channelId";

const routes = Layer.mergeAll(
  route(
    "GET",
    "",
    Effect.gen(function* () {
      const { service, subject } = yield* requireOwner;
      return yield* json(yield* service.store.listRooms(subject));
    }),
  ),
  route(
    "POST",
    "",
    Effect.gen(function* () {
      const { service, subject } = yield* requireOwner;
      const { ownerSubject: _, ...room } = yield* service.createRoom(
        subject,
        yield* read(RoomCreate),
      );
      return yield* json(room, 201);
    }),
  ),
  route(
    "POST",
    "/redeem",
    Effect.gen(function* () {
      const service = yield* RoomsService;
      const request = yield* HttpServerRequest.HttpServerRequest;
      if (isCrossOriginBrowserRequest(request)) {
        return yield* new RoomError({ status: 403, message: "Room access denied." });
      }
      const config = workosConfig();
      const input = yield* read(RoomRedeem);
      if (config !== null) {
        const user = yield* service.auth.resolveUser(request);
        if (!user) {
          return yield* new RoomError({
            status: 401,
            message: "Sign in with WorkOS to join this room.",
          });
        }
        const { roomId, memberId } = yield* service.redeemForUser(input.token, user);
        yield* service.changed(roomId);
        return yield* json({ roomId, memberId });
      }
      if (!input.displayName) {
        return yield* new RoomError({
          status: 400,
          message: "Display name is required.",
        });
      }
      const { roomId, memberId, token } = yield* service.redeem({
        token: input.token,
        displayName: input.displayName,
      });
      yield* service.changed(roomId);
      const response = yield* json({ roomId, memberId });
      return yield* HttpServerResponse.setCookie(response, roomSessionCookieName(roomId), token, {
        httpOnly: true,
        secure: true,
        sameSite: "strict",
        path: ROOM_API_PREFIX,
      });
    }),
  ),
  route(
    "GET",
    "/:roomId",
    Effect.gen(function* () {
      const { service, room, member } = yield* access();
      return yield* json({
        room,
        member,
        channels: yield* service.store.channels(room.id),
        agents: yield* service.store.agents(room.id, member.role === "owner", member.id),
        unread: (yield* service.store.sql<{ channelId: string }>`
          SELECT channel_id AS channelId FROM room_messages
          LEFT JOIN room_read_cursors USING (room_id, channel_id)
          WHERE room_messages.room_id = ${room.id}
          GROUP BY channel_id
          HAVING MAX(seq) > COALESCE(MAX(CASE WHEN member_id = ${member.id} THEN last_read_seq END), 0)
        `).map((row) => row.channelId),
      });
    }),
  ),
  route(
    "GET",
    "/:roomId/work",
    Effect.gen(function* () {
      const { service, room, member } = yield* access();
      return yield* json(yield* service.workSnapshot(room, member));
    }),
  ),
  route(
    "GET",
    "/:roomId/issue-threads",
    Effect.gen(function* () {
      const { service, room, member } = yield* access();
      return yield* json(yield* service.listIssueThreads(room.id, member));
    }),
  ),
  route(
    "POST",
    "/:roomId/issue-threads",
    Effect.gen(function* () {
      const { service, room, member } = yield* access(["owner"]);
      const result = yield* service.startIssueThread(
        room,
        member,
        yield* read(RoomIssueThreadCreate),
      );
      return yield* json(result.issueThread, result.created ? 201 : 200);
    }),
  ),
  route(
    "GET",
    "/:roomId/people",
    Effect.gen(function* () {
      const { service, member, room } = yield* access();
      return yield* json({
        members: yield* service.store.members(room.id),
        invites:
          member.role === "owner" || member.role === "admin"
            ? yield* service.store.invites(room.id)
            : [],
      });
    }),
  ),
  route(
    "POST",
    "/:roomId/invites",
    Effect.gen(function* () {
      const { service, member } = yield* access(managers);
      const input = yield* read(RoomInviteCreate);
      if (input.role === "admin" && member.role !== "owner") {
        return yield* new RoomError({ status: 403, message: "Only the host can invite admins." });
      }
      const { token, id } = yield* service.createInvite(member, input);
      const runtime = yield* Effect.serviceOption(CloudManagedEndpointRuntime);
      const connector = Option.isSome(runtime) ? yield* runtime.value.inspectConnector : null;
      const path = `/room/${encodeURIComponent(member.roomId)}#invite=${encodeURIComponent(token)}`;
      return yield* json(
        { id, token, path, origin: connector?.hostname ? `https://${connector.hostname}` : null },
        201,
      );
    }),
  ),
  route(
    "DELETE",
    "/:roomId/invites/:id",
    Effect.gen(function* () {
      const { service, member, room, params } = yield* access(managers);
      const { sql } = service.store;
      yield* sql`UPDATE room_invites SET revoked_at = ${now()} WHERE room_id = ${room.id}
      AND id = ${params.id ?? ""} AND revoked_at IS NULL AND (${member.role} = 'owner' OR role != 'admin')`;
      yield* service.changed(room.id);
      return empty();
    }),
  ),
  route(
    "PATCH",
    "/:roomId/members/:id",
    Effect.gen(function* () {
      const { service, member, room, params } = yield* access(managers);
      const { role } = yield* read(RoomRoleUpdate);
      const { sql } = service.store;
      const [updated] =
        yield* sql`UPDATE room_members SET role = ${role} WHERE room_id = ${room.id} AND id = ${params.id ?? ""}
      AND revoked_at IS NULL AND role != 'owner' AND (${member.role} = 'owner' OR (role != 'admin' AND ${role} != 'admin')) RETURNING id`;
      if (!updated)
        return yield* new RoomError({ status: 403, message: "Member cannot be managed." });
      yield* service.changed(room.id);
      return empty();
    }),
  ),
  route(
    "DELETE",
    "/:roomId/members/:id",
    Effect.gen(function* () {
      const { service, member, room, params } = yield* access(managers);
      const { sql } = service.store;
      yield* sql`UPDATE room_members SET revoked_at = ${now()}, session_token_hash = NULL WHERE room_id = ${room.id}
      AND id = ${params.id ?? ""} AND revoked_at IS NULL AND role != 'owner' AND (${member.role} = 'owner' OR role != 'admin')`;
      yield* service.changed(room.id);
      return empty();
    }),
  ),
  route(
    "GET",
    "/:roomId/providers",
    Effect.gen(function* () {
      const { service } = yield* access(["owner"]);
      return yield* json(yield* service.providers);
    }),
  ),
  route(
    "GET",
    "/:roomId/peer-providers",
    Effect.gen(function* () {
      const { service } = yield* access(["owner"]);
      return yield* json(yield* service.peerProviders);
    }),
  ),
  route(
    "POST",
    "/:roomId/agents",
    Effect.gen(function* () {
      const { service, member, room } = yield* access(writers);
      const agent = yield* service.addAgent(member, room.projectId, yield* read(RoomAgentCreate));
      yield* service.changed(room.id);
      return yield* json(agent, 201);
    }),
  ),
  route(
    "PATCH",
    "/:roomId/agents/:id",
    Effect.gen(function* () {
      const { service, room, params, member } = yield* access(writers);
      const { enabled } = yield* read(RoomAgentToggle);
      const [updated] = yield* service.store.sql`UPDATE room_agents
        SET disabled_at = ${enabled ? null : now()}
        WHERE room_id = ${room.id} AND id = ${params.id ?? ""}
          AND (owner_member_id = ${member.id} OR (${member.role} = 'owner' AND owner_member_id IS NULL))
        RETURNING id`;
      if (!updated) return yield* new RoomError({ status: 403, message: "Agent access denied." });
      yield* service.changed(room.id);
      return empty();
    }),
  ),
  route(
    "DELETE",
    "/:roomId/agents/:id",
    Effect.gen(function* () {
      const { service, room, member, params } = yield* access(writers);
      yield* service.deleteAgent(room.id, member, params.id ?? "");
      yield* service.changed(room.id);
      return empty();
    }),
  ),
  route(
    "POST",
    "/:roomId/channels",
    Effect.gen(function* () {
      const { service, room } = yield* access(managers);
      const channel = yield* service.createChannel(room.id, yield* read(RoomChannelCreate));
      yield* service.changed(room.id);
      return yield* json(channel, 201);
    }),
  ),
  route(
    "GET",
    channelPath + "/messages",
    Effect.gen(function* () {
      const { service, room, channel, after } = yield* channelAccess();
      return yield* json(yield* service.store.messages(room.id, channel.id, after));
    }),
  ),
  route(
    "POST",
    channelPath + "/messages",
    Effect.gen(function* () {
      const { service, member, room, channel } = yield* channelAccess(writers);
      return yield* json(
        yield* service.post(member, channel.id, room.projectId, yield* read(RoomMessageCreate)),
        201,
      );
    }),
  ),
  route(
    "GET",
    channelPath + "/read",
    Effect.gen(function* () {
      const { service, room, member, channel } = yield* channelAccess();
      const [cursor] = yield* service.store.readCursor(room.id, channel.id, member.id);
      return yield* json(cursor ?? null);
    }),
  ),
  route(
    "POST",
    channelPath + "/read",
    Effect.gen(function* () {
      const { service, room, member, channel } = yield* channelAccess();
      const { lastReadSeq } = yield* read(RoomReadUpdate);
      const [cursor] = yield* service.store.cursor(room.id, channel.id, member.id, lastReadSeq);
      return yield* json(cursor);
    }),
  ),
  route(
    "GET",
    channelPath + "/stream",
    Effect.gen(function* () {
      const { service, member, channel, after, request } = yield* channelAccess();
      const sessionActive =
        member.role !== "owner" && workosConfig()
          ? service.auth.resolveUser(request).pipe(
              Effect.map((user) => user !== undefined),
              Effect.orElseSucceed(() => false),
            )
          : Effect.succeed(true);
      return eventStreamResponse(service.stream(member, channel.id, after, sessionActive), encode);
    }),
  ),
  route(
    "POST",
    "/auth/start",
    Effect.gen(function* () {
      const config = workosConfig();
      if (!config) {
        return yield* new RoomError({
          status: 400,
          message: "WorkOS authentication is not configured.",
        });
      }
      const service = yield* RoomsService;
      const request = yield* HttpServerRequest.HttpServerRequest;
      const input = yield* read(RoomAuthStart);
      if (input.inviteToken) {
        const valid = yield* service.auth.verify("invite", input.inviteToken);
        if (!valid) {
          return yield* new RoomError({ status: 403, message: "Invite is unavailable." });
        }
      }
      const redirectUri = trustedRedirectUri(config, request);
      if (!redirectUri) {
        return yield* new RoomError({
          status: 400,
          message: "Configure the matching HTTPS WorkOS callback URL.",
        });
      }
      const { verifier, state, codeChallenge } = createPkcePair();
      const authorizeUrl = yield* Effect.try({
        try: () => buildAuthorizeUrl(config, state, codeChallenge, redirectUri),
        catch: () => new RoomError({ status: 500, message: "Invalid WorkOS API origin." }),
      });
      const encodedPayload = encodePendingState({
        state,
        verifier,
        redirectUri,
        ...(input.roomId !== undefined ? { roomId: input.roomId } : {}),
        ...(input.inviteToken !== undefined ? { inviteToken: input.inviteToken } : {}),
      });
      const signature = yield* service.auth.stateSigner.sign(encodedPayload);
      const response = yield* json({ authorizeUrl });
      return yield* HttpServerResponse.setCookie(
        response,
        ROOM_AUTH_STATE_COOKIE,
        `${encodedPayload}.${signature}`,
        { ...workosCookieOptions, maxAge: "10 minutes" },
      );
    }),
  ),
  route(
    "GET",
    "/auth/callback",
    Effect.gen(function* () {
      const config = workosConfig();
      const service = yield* RoomsService;
      const request = yield* HttpServerRequest.HttpServerRequest;
      const stateCookie = request.cookies[ROOM_AUTH_STATE_COOKIE] ?? "";
      const parsedUrl = Option.getOrUndefined(requestUrl(request));
      const code = parsedUrl?.searchParams.get("code") ?? null;
      const state = parsedUrl?.searchParams.get("state") ?? null;

      const failRedirect = (target: string) =>
        HttpServerResponse.setCookie(
          HttpServerResponse.empty({
            status: 302,
            headers: { ...headers, location: `${target}?authError=1` },
          }),
          ROOM_AUTH_STATE_COOKIE,
          "",
          clearWorkosCookieOptions,
        );

      const match = /^([\w-]+)\.([\w-]+)$/.exec(stateCookie);
      const pending =
        match && (yield* service.auth.stateSigner.verify(match[1]!, match[2]!))
          ? parsePendingState(match[1]!)
          : null;
      const initialTarget = pending?.roomId ? `/room/${encodeURIComponent(pending.roomId)}` : "/";

      if (
        !config ||
        !pending ||
        !code ||
        !state ||
        pending.state !== state ||
        pending.redirectUri !== trustedRedirectUri(config, request)
      ) {
        return yield* failRedirect(initialTarget);
      }

      const complete = Effect.gen(function* () {
        const {
          user: workosUser,
          sid,
          expiresAt,
        } = yield* Effect.tryPromise({
          try: () => exchangeCode(config, code, pending.verifier),
          catch: () => new RoomError({ status: 401, message: "WorkOS authentication failed." }),
        });
        const account = buildAccountFromWorkOS(workosUser);
        const accountToken = yield* service.auth.issue("account");
        const previous = request.cookies[ROOM_ACCOUNT_COOKIE];
        const redeemed = yield* service.store.sql.withTransaction(
          Effect.gen(function* () {
            const [user] = yield* service.store.upsertWorkOsUser({
              workosUserId: workosUser.id,
              ...account,
            });
            if (!user)
              return yield* new RoomError({ status: 500, message: "Failed to persist account." });
            const joined = pending.inviteToken
              ? yield* service.redeemForUser(pending.inviteToken, user)
              : null;
            if (previous) yield* service.store.revokeUserSession(hashToken(previous));
            yield* service.store.createUserSession(
              user.id,
              hashToken(accountToken),
              sid,
              expiresAt,
            );
            return joined;
          }),
        );
        if (redeemed) yield* service.changed(redeemed.roomId);
        const redirectTarget = redeemed
          ? `/room/${encodeURIComponent(redeemed.roomId)}`
          : initialTarget;
        const cleared = yield* HttpServerResponse.setCookie(
          HttpServerResponse.empty({
            status: 302,
            headers: { ...headers, location: redirectTarget },
          }),
          ROOM_AUTH_STATE_COOKIE,
          "",
          clearWorkosCookieOptions,
        );
        return yield* HttpServerResponse.setCookie(
          cleared,
          ROOM_ACCOUNT_COOKIE,
          accountToken,
          workosCookieOptions,
        );
      });

      return yield* complete.pipe(Effect.catch(() => failRedirect(initialTarget)));
    }),
  ),
  route(
    "GET",
    "/auth/session",
    Effect.gen(function* () {
      const service = yield* RoomsService;
      const request = yield* HttpServerRequest.HttpServerRequest;
      const workosEnabled = workosConfig() !== null;
      if (isCrossOriginBrowserRequest(request)) {
        return yield* json({ workosEnabled, user: null, rooms: [] });
      }
      const user = yield* service.auth.resolveUser(request);
      const rooms = user ? yield* service.store.listUserRooms(user.id) : [];
      return yield* json({
        workosEnabled,
        user: user ?? null,
        rooms,
      });
    }),
  ),
  route(
    "POST",
    "/auth/logout",
    Effect.gen(function* () {
      const service = yield* RoomsService;
      const request = yield* HttpServerRequest.HttpServerRequest;
      const token = request.cookies[ROOM_ACCOUNT_COOKIE];
      const [session] = token ? yield* service.store.revokeUserSession(hashToken(token)) : [];
      const config = workosConfig();
      const url = config && session?.sid ? logoutUrl(config, session.sid) : null;
      const response = yield* json({ logoutUrl: url });
      const cleared = yield* HttpServerResponse.setCookie(
        response,
        ROOM_AUTH_STATE_COOKIE,
        "",
        clearWorkosCookieOptions,
      );
      return yield* HttpServerResponse.setCookie(
        cleared,
        ROOM_ACCOUNT_COOKIE,
        "",
        clearWorkosCookieOptions,
      );
    }),
  ),
);
export const layer = routes.pipe(HttpRouter.provideRequest(serviceLayer));
