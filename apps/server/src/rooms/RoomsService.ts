// @effect-diagnostics nodeBuiltinImport:off - Room and invite ids come from node:crypto, as in the rest of Rooms.
import * as NodeCrypto from "node:crypto";
import type {
  RoomAgentCreate,
  RoomChannelCreate,
  RoomCreate,
  RoomInviteCreate,
  RoomMember,
  RoomMessageCreate,
  RoomRedeem,
  RoomStreamEvent,
} from "@t3tools/contracts";
import * as Clock from "effect/Clock";
import * as Context from "effect/Context";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as PubSub from "effect/PubSub";
import * as Schema from "effect/Schema";
import * as Scope from "effect/Scope";
import * as Stream from "effect/Stream";

import { ServerSecretStore } from "../auth/ServerSecretStore.ts";
import { ProviderInstanceRegistry } from "../provider/ProviderInstanceRegistry.ts";
import { makeRoomsAgentDispatcher } from "./RoomsAgentDispatcher.ts";
import { hashToken, makeRoomPrincipalResolver } from "./RoomsAuth.ts";
import { makeRoomsPeerAgents } from "./RoomsPeerAgents.ts";
import { makeRoomsFiles } from "./RoomsFiles.ts";
import { makeRoomsStore, now } from "./RoomsStore.ts";

export class RoomError extends Schema.TaggedError<RoomError>()("RoomError", {
  status: Schema.Number,
  message: Schema.String,
}) {}

const make = Effect.gen(function* () {
  const store = yield* makeRoomsStore;
  const auth = yield* makeRoomPrincipalResolver(store);
  const registry = yield* ProviderInstanceRegistry;
  const secrets = yield* ServerSecretStore;
  const scope = yield* Scope.Scope;
  const events = yield* PubSub.sliding<RoomStreamEvent>(256);
  const publish = (event: RoomStreamEvent) => PubSub.publish(events, event).pipe(Effect.asVoid);
  const peers = yield* makeRoomsPeerAgents;
  const files = yield* makeRoomsFiles;
  const dispatch = yield* makeRoomsAgentDispatcher(store, publish, peers);
  const { sql } = store;

  const providers = Effect.gen(function* () {
    const instances = yield* registry.listInstances;
    const entries = yield* Effect.forEach(instances, (instance) =>
      instance.snapshot.getSnapshot.pipe(
        Effect.map((snapshot) =>
          instance.enabled && snapshot.auth.status === "authenticated"
            ? {
                id: instance.instanceId,
                driverKind: instance.driverKind,
                displayName: instance.displayName ?? snapshot.displayName ?? instance.driverKind,
                models: snapshot.models,
              }
            : undefined,
        ),
      ),
    );
    return entries.filter((entry) => entry !== undefined);
  });

  const createRoom = (subject: string, input: typeof RoomCreate.Type) =>
    sql.withTransaction(
      Effect.gen(function* () {
        const id = NodeCrypto.randomUUID();
        const [created] =
          yield* sql`INSERT INTO rooms (id, slug, name, description, owner_subject, project_id, allow_member_files, created_at)
        VALUES (${id}, ${input.slug}, ${input.name}, ${input.description ?? ""}, ${subject}, ${input.projectId ?? null}, 1, ${now()})
        ON CONFLICT(slug) DO NOTHING RETURNING id`;
        if (!created) return yield* newRoomError(409, "Room slug already exists.");
        yield* sql`INSERT OR IGNORE INTO room_users(id,host_subject,display_name,created_at) VALUES(${NodeCrypto.randomUUID()},${subject},'Host',${now()})`;
        yield* sql`INSERT INTO room_members (id, room_id, display_name, role, joined_at,user_id)
        VALUES (${NodeCrypto.randomUUID()}, ${id}, 'Host', 'owner', ${now()},(SELECT id FROM room_users WHERE host_subject=${subject}))`;
        yield* sql`INSERT INTO room_channels (id, room_id, slug, name, topic, position, created_at)
        VALUES (${NodeCrypto.randomUUID()}, ${id}, 'general', 'general', '', 0, ${now()})`;
        const [room] = yield* store.room(id);
        return room!;
      }),
    );

  const createChannel = Effect.fn("createRoomChannel")(function* (
    roomId: string,
    input: typeof RoomChannelCreate.Type,
  ) {
    if (
      input.defaultAgentId &&
      !(yield* store.agents(roomId)).some((agent) => agent.id === input.defaultAgentId)
    ) {
      return yield* newRoomError(400, "Default agent is unavailable.");
    }
    const id = NodeCrypto.randomUUID();
    const [created] =
      yield* sql`INSERT INTO room_channels (id, room_id, slug, name, topic, default_agent_id, position, created_at)
      SELECT ${id}, ${roomId}, ${input.slug}, ${input.name}, ${input.topic ?? ""}, ${input.defaultAgentId ?? null},
        COALESCE(MAX(position), -1) + 1, ${now()} FROM room_channels WHERE room_id = ${roomId}
      ON CONFLICT(room_id, slug) DO NOTHING RETURNING id`;
    if (!created) return yield* newRoomError(409, "Channel slug already exists.");
    return (yield* store.channel(roomId, id))[0]!;
  });

  const createInvite = Effect.fn("createRoomInvite")(function* (
    member: RoomMember,
    input: typeof RoomInviteCreate.Type,
  ) {
    const timestamp = input.expiresAt === undefined ? null : Date.parse(input.expiresAt);
    if (
      timestamp !== null &&
      (!Number.isFinite(timestamp) || timestamp <= (yield* Clock.currentTimeMillis))
    ) {
      return yield* newRoomError(400, "Invite expiry must be in the future.");
    }
    const token = yield* auth.issue("invite");
    const id = NodeCrypto.randomUUID();
    yield* sql`INSERT INTO room_invites (id, room_id, token_hash, role, max_uses, expires_at, created_by, label)
      VALUES (${id}, ${member.roomId}, ${hashToken(token)}, ${input.role}, ${input.maxUses ?? null},
        ${timestamp === null ? null : DateTime.formatIso(DateTime.makeUnsafe(timestamp))}, ${member.id}, ${input.label?.trim() || null})`;
    return { id, token };
  });

  const redeem = Effect.fn("redeemRoomInvite")(function* (
    input: typeof RoomRedeem.Type,
    userId: string | null = null,
  ) {
    if (!(yield* auth.verify("invite", input.token)))
      return yield* newRoomError(403, "Invite is unavailable.");
    const token = yield* auth.issue("session");
    return yield* sql.withTransaction(
      Effect.gen(function* () {
        const [invite] = yield* sql<{ roomId: string; role: string; createdBy: string }>`
        UPDATE room_invites SET use_count = use_count + 1
        WHERE token_hash = ${hashToken(input.token)} AND revoked_at IS NULL
          AND (max_uses IS NULL OR use_count < max_uses)
          AND (expires_at IS NULL OR expires_at > ${now()})
          AND room_id IN (SELECT id FROM rooms WHERE archived_at IS NULL)
        RETURNING room_id AS roomId, role, created_by AS createdBy`;
        if (!invite) return yield* newRoomError(403, "Invite is unavailable.");
        const id = NodeCrypto.randomUUID();
        yield* sql`INSERT INTO room_members (id, room_id, display_name, role, session_token_hash, invited_by, joined_at,user_id)
        VALUES (${id}, ${invite.roomId}, ${input.displayName}, ${invite.role}, ${userId ? null : hashToken(token)}, ${invite.createdBy}, ${now()},${userId})`;
        return { roomId: invite.roomId, memberId: id, token };
      }),
    );
  });

  const addAgent = Effect.fn("addRoomAgent")(function* (
    member: RoomMember,
    projectId: string | null,
    input: typeof RoomAgentCreate.Type,
  ) {
    const id = NodeCrypto.randomUUID();
    const personal =
      input.sourceKind === "byok_openai" && (input.personal ?? member.role !== "owner");
    if (
      member.role !== "owner" &&
      !personal &&
      !(member.role === "admin" && input.sourceKind === "byok_openai" && !input.baseURL)
    )
      return yield* newRoomError(403, "Shared agent access denied.");
    if (
      personal &&
      (!member.userId ||
        input.sourceKind !== "byok_openai" ||
        input.baseURL ||
        member.role === "viewer")
    )
      return yield* newRoomError(403, "A personal account and BYOK provider are required.");
    const ceiling =
      input.runtimeModeCeiling ??
      (input.sourceKind === "byok_openai" ? "read_only" : "approval_required");
    let baseURL: string | null = null;
    let reference: string | null = null;
    if (input.sourceKind === "local_provider") {
      if (
        !projectId ||
        ceiling === "read_only" ||
        !(yield* providers).some((provider) => provider.id === input.providerInstanceId)
      ) {
        return yield* newRoomError(
          400,
          "Local agents require a project, a signed-in provider, and a supported runtime ceiling.",
        );
      }
    } else if (input.sourceKind === "peer_provider") {
      const peer = (yield* peers.discover).find(
        (entry) => entry.environmentId === input.environmentId,
      );
      if (
        ceiling === "read_only" ||
        !peer?.projects.some((project) => project.id === input.remoteProjectId) ||
        !peer.providers.some(
          (provider) =>
            provider.id === input.providerInstanceId &&
            provider.models.some((model) => model.id === input.model),
        )
      ) {
        return yield* newRoomError(
          400,
          "Choose an available linked machine, project, provider, model, and runtime ceiling.",
        );
      }
    } else {
      const parsed = yield* Effect.try({
        try: () =>
          new URL(
            input.baseURL ??
              (input.preset === "openrouter"
                ? "https://openrouter.ai/api/v1"
                : "https://api.openai.com/v1"),
          ),
        catch: () => new RoomError({ status: 400, message: "Invalid API base URL." }),
      });
      if (
        parsed.protocol !== "https:" ||
        parsed.username ||
        parsed.password ||
        parsed.search ||
        parsed.hash
      ) {
        return yield* newRoomError(
          400,
          "API base URL must use HTTPS without credentials, query, or fragment.",
        );
      }
      baseURL = parsed.href;
      reference = `room-agent-${id}`;
      yield* secrets.set(reference, new TextEncoder().encode(input.apiKey));
    }
    const save = Effect.gen(function* () {
      const [created] =
        yield* sql`INSERT INTO room_agents (id, room_id, handle, display_name, source_kind,
        provider_instance_id, environment_id, remote_project_id, model, system_prompt, secret_reference, base_url, runtime_mode_ceiling, allow_member_invoke, added_by,owner_user_id)
        VALUES (${id}, ${member.roomId}, ${input.handle}, ${input.displayName}, ${input.sourceKind},
          ${input.sourceKind === "byok_openai" ? null : input.providerInstanceId},
          ${input.sourceKind === "peer_provider" ? input.environmentId : null},
          ${input.sourceKind === "peer_provider" ? input.remoteProjectId : null}, ${input.model},
          ${input.systemPrompt ?? null}, ${reference}, ${baseURL}, ${ceiling},
          ${(input.allowMemberInvoke ?? input.sourceKind === "byok_openai") ? 1 : 0}, ${member.id},${personal ? member.userId! : null})
        ON CONFLICT(room_id, handle) DO NOTHING RETURNING id`;
      if (!created) return yield* newRoomError(409, "Agent handle already exists.");
      return id;
    });
    const cleanup =
      reference === null ? Effect.void : secrets.remove(reference).pipe(Effect.ignore);
    yield* save.pipe(Effect.onError(() => cleanup));
    return (yield* store.agents(member.roomId, false, member.userId)).find(
      (agent) => agent.id === id,
    )!;
  });

  const post = Effect.fn("postRoomMessage")(function* (
    member: RoomMember,
    channelId: string,
    projectId: string | null,
    input: typeof RoomMessageCreate.Type,
  ) {
    const [channel] = yield* store.channel(member.roomId, channelId);
    if (!channel) return yield* newRoomError(404, "Channel is unavailable.");
    if (input.replyToMessageId) {
      const [reply] = yield* sql`SELECT id FROM room_messages WHERE id = ${input.replyToMessageId}
        AND room_id = ${member.roomId} AND channel_id = ${channelId}`;
      if (!reply) return yield* newRoomError(400, "Reply target is unavailable.");
    }
    const result = yield* store.append(
      {
        roomId: member.roomId,
        channelId,
        authorKind: "human",
        authorId: member.id,
        authorNameSnapshot: member.displayName,
        bodyMarkdown: input.bodyMarkdown,
        replyToMessageId: input.replyToMessageId ?? null,
        linkedEnvironmentId: null,
        linkedThreadId: null,
        linkedRunId: null,
      },
      input.clientRequestId,
    );
    if (
      result.message.channelId !== channelId ||
      result.message.bodyMarkdown !== input.bodyMarkdown ||
      result.message.replyToMessageId !== (input.replyToMessageId ?? null)
    ) {
      return yield* newRoomError(409, "Request ID already used for another message.");
    }
    if (result.created) {
      yield* publish({ type: "message", message: result.message });
      yield* dispatch(result.message, channel, member, projectId).pipe(
        Effect.catch(() => Effect.logWarning("Room dispatch could not load agents.")),
        Effect.forkIn(scope),
      );
    }
    return result.message;
  });

  const stream = (member: RoomMember, channelId: string, after: number, sessionHash: string) =>
    Stream.unwrap(
      Effect.sync(() => {
        let cursor = after;
        const live = Stream.fromPubSub(events).pipe(
          Stream.filter((event) =>
            event.type === "message"
              ? event.message.roomId === member.roomId
              : event.type === "room.changed"
                ? event.roomId === member.roomId
                : event.channelId === channelId,
          ),
        );
        return Stream.merge(live, Stream.tick("2 seconds").pipe(Stream.map(() => null))).pipe(
          Stream.mapEffect((event) =>
            Effect.gen(function* () {
              const [active] =
                yield* sql`SELECT id FROM room_members WHERE room_id = ${member.roomId} AND id = ${member.id} AND revoked_at IS NULL AND (role='owner' OR user_id IS NULL OR user_id IN (SELECT user_id FROM room_user_sessions WHERE token_hash=${sessionHash} AND revoked_at IS NULL AND expires_at>${now()}))`;
              if (!active) return null;
              const rows = yield* store.messages(member.roomId, channelId, cursor);
              cursor = rows.at(-1)?.seq ?? cursor;
              const batch: RoomStreamEvent[] = rows.map((message) => ({
                type: "message",
                message,
              }));
              if (event && event.type !== "message") batch.push(event);
              if (event?.type === "message" && event.message.channelId !== channelId) {
                batch.push({ type: "room.changed", roomId: member.roomId });
              }
              return batch;
            }),
          ),
          Stream.takeWhile((batch): batch is RoomStreamEvent[] => batch !== null),
          Stream.flattenIterable,
          Stream.catch(() => Stream.empty),
        );
      }),
    );

  return {
    store,
    auth,
    providers,
    peerProviders: peers.discover,
    files,
    changed: (roomId: string) => publish({ type: "room.changed", roomId }),
    createRoom,
    createChannel,
    createInvite,
    redeem,
    deletePersonal: Effect.fn(function* (roomId: string, userId: string | null, id: string) {
      const [agent] = yield* sql<{
        ref: string | null;
      }>`SELECT secret_reference AS ref FROM room_agents WHERE room_id=${roomId} AND id=${id} AND owner_user_id=${userId}`;
      if (!agent) return yield* newRoomError(404, "Agent unavailable.");
      if (agent.ref) yield* secrets.remove(agent.ref);
      yield* sql`DELETE FROM room_agents WHERE id=${id} AND room_id=${roomId} AND owner_user_id=${userId}`;
    }),
    addAgent,
    post,
    stream,
  };
});

const newRoomError = (status: number, message: string) =>
  Effect.fail(new RoomError({ status, message }));

export class RoomsService extends Context.Service<RoomsService, Effect.Success<typeof make>>()(
  "t3/rooms/RoomsService",
) {}
export const layer = Layer.effect(RoomsService, make);
