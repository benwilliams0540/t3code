// @effect-diagnostics nodeBuiltinImport:off - Room and invite ids come from node:crypto, as in the rest of Rooms.
import * as NodeCrypto from "node:crypto";
import type {
  Room,
  RoomAgentCreate,
  RoomChannelCreate,
  RoomCreate,
  RoomInviteCreate,
  RoomMember,
  RoomMemberPeerLinkCreate,
  RoomMessageCreate,
  RoomRedeem,
  RoomStreamEvent,
} from "@t3tools/contracts";
import * as Clock from "effect/Clock";
import * as Context from "effect/Context";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as FetchHttpClient from "effect/http/FetchHttpClient";
import * as Layer from "effect/Layer";
import * as PubSub from "effect/PubSub";
import * as Scope from "effect/Scope";
import * as Stream from "effect/Stream";

import { ServerSecretStore } from "../auth/ServerSecretStore.ts";
import { ProviderInstanceRegistry } from "../provider/ProviderInstanceRegistry.ts";
import { makeRoomsAgentDispatcher } from "./RoomsAgentDispatcher.ts";
import { hashToken, makeRoomPrincipalResolver } from "./RoomsAuth.ts";
import { RoomError } from "./RoomsError.ts";
import { makeRoomsIssueThreads } from "./RoomsIssueThreads.ts";
import { makeRoomsMemberPeerLinks, memberPeerAccessAllowsCeiling } from "./RoomsMemberPeerLinks.ts";
import { makeRoomsPeerAgents } from "./RoomsPeerAgents.ts";
import { makeRoomsStore, now } from "./RoomsStore.ts";
import { makeRoomsWork } from "./RoomsWork.ts";

export { RoomError };

const make = Effect.gen(function* () {
  const store = yield* makeRoomsStore;
  const auth = yield* makeRoomPrincipalResolver(store);
  const registry = yield* ProviderInstanceRegistry;
  const secrets = yield* ServerSecretStore;
  const scope = yield* Scope.Scope;
  const events = yield* PubSub.sliding<RoomStreamEvent>(256);
  const publish = (event: RoomStreamEvent) => PubSub.publish(events, event).pipe(Effect.asVoid);
  const memberPeers = yield* makeRoomsMemberPeerLinks(store);
  const peers = yield* makeRoomsPeerAgents(memberPeers);
  const dispatch = yield* makeRoomsAgentDispatcher(store, publish, peers);
  const work = yield* makeRoomsWork(store, memberPeers);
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

  const issueThreads = yield* makeRoomsIssueThreads(store, publish, providers, scope);

  const createRoom = (subject: string, input: typeof RoomCreate.Type) =>
    sql.withTransaction(
      Effect.gen(function* () {
        const id = NodeCrypto.randomUUID();
        const [created] =
          yield* sql`INSERT INTO rooms (id, slug, name, description, owner_subject, project_id, created_at)
        VALUES (${id}, ${input.slug}, ${input.name}, ${input.description ?? ""}, ${subject}, ${input.projectId ?? null}, ${now()})
        ON CONFLICT(slug) DO NOTHING RETURNING id`;
        if (!created)
          return yield* new RoomError({ status: 409, message: "Room slug already exists." });
        yield* sql`INSERT INTO room_members (id, room_id, display_name, role, joined_at)
        VALUES (${NodeCrypto.randomUUID()}, ${id}, 'Host', 'owner', ${now()})`;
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
      return yield* new RoomError({ status: 400, message: "Default agent is unavailable." });
    }
    const id = NodeCrypto.randomUUID();
    const [created] =
      yield* sql`INSERT INTO room_channels (id, room_id, slug, name, topic, default_agent_id, position, created_at)
      SELECT ${id}, ${roomId}, ${input.slug}, ${input.name}, ${input.topic ?? ""}, ${input.defaultAgentId ?? null},
        COALESCE(MAX(position), -1) + 1, ${now()} FROM room_channels WHERE room_id = ${roomId}
      ON CONFLICT(room_id, slug) DO NOTHING RETURNING id`;
    if (!created)
      return yield* new RoomError({ status: 409, message: "Channel slug already exists." });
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
      return yield* new RoomError({ status: 400, message: "Invite expiry must be in the future." });
    }
    const token = yield* auth.issue("invite");
    const id = NodeCrypto.randomUUID();
    yield* sql`INSERT INTO room_invites (id, room_id, token_hash, role, max_uses, expires_at, created_by, label)
      VALUES (${id}, ${member.roomId}, ${hashToken(token)}, ${input.role}, ${input.maxUses ?? null},
        ${timestamp === null ? null : DateTime.formatIso(DateTime.makeUnsafe(timestamp))}, ${member.id}, ${input.label?.trim() || null})`;
    return { id, token };
  });

  const redeem = Effect.fn("redeemRoomInvite")(function* (input: typeof RoomRedeem.Type) {
    if (!(yield* auth.verify("invite", input.token)))
      return yield* new RoomError({ status: 403, message: "Invite is unavailable." });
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
        if (!invite)
          return yield* new RoomError({ status: 403, message: "Invite is unavailable." });
        const id = NodeCrypto.randomUUID();
        yield* sql`INSERT INTO room_members (id, room_id, display_name, role, session_token_hash, invited_by, joined_at)
        VALUES (${id}, ${invite.roomId}, ${input.displayName}, ${invite.role}, ${hashToken(token)}, ${invite.createdBy}, ${now()})`;
        return { roomId: invite.roomId, memberId: id, token };
      }),
    );
  });

  const addAgent = Effect.fn("addRoomAgent")(function* (
    member: RoomMember,
    projectId: string | null,
    input: typeof RoomAgentCreate.Type,
  ) {
    if (member.role === "viewer") {
      return yield* new RoomError({ status: 403, message: "Agent access denied." });
    }
    if (input.sourceKind === "local_provider" && member.role !== "owner") {
      return yield* new RoomError({
        status: 403,
        message: "Only the room host can add local provider agents.",
      });
    }
    if (input.sourceKind === "byok_openai" && member.role !== "owner" && input.baseURL) {
      return yield* new RoomError({
        status: 403,
        message: "Custom API base URLs require host access.",
      });
    }
    const ownerMemberId =
      input.sourceKind !== "byok_openai"
        ? member.id
        : member.role === "member" || (input.personal ?? member.role !== "owner")
          ? member.id
          : null;
    const id = NodeCrypto.randomUUID();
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
        return yield* new RoomError({
          status: 400,
          message:
            "Local agents require a project, a signed-in provider, and a supported runtime ceiling.",
        });
      }
    } else if (input.sourceKind === "peer_provider") {
      let peer:
        | {
            readonly environmentId: string;
            readonly projects: ReadonlyArray<{ readonly id: string }>;
            readonly providers: ReadonlyArray<{
              readonly id: string;
              readonly models: ReadonlyArray<{ readonly id: string }>;
            }>;
          }
        | undefined;
      if (member.role === "owner") {
        peer = (yield* peers.discover).find((entry) => entry.environmentId === input.environmentId);
      } else {
        const [ownedLink] = yield* store.memberPeerLinkByEnv(
          member.roomId,
          member.id,
          input.environmentId,
        );
        if (!ownedLink) {
          return yield* new RoomError({
            status: 403,
            message: "Linked machine is not connected to your account.",
          });
        }
        if (!memberPeerAccessAllowsCeiling(ownedLink.access, ceiling)) {
          return yield* new RoomError({
            status: 400,
            message: "Runtime ceiling exceeds this linked machine's paired access.",
          });
        }
        peer = (yield* memberPeers.discover(member.roomId, member.id)).find(
          (entry) => entry.environmentId === input.environmentId,
        );
      }
      if (
        ceiling === "read_only" ||
        !peer?.projects.some((project) => project.id === input.remoteProjectId) ||
        !peer.providers.some(
          (provider) =>
            provider.id === input.providerInstanceId &&
            provider.models.some((model) => model.id === input.model),
        )
      ) {
        return yield* new RoomError({
          status: 400,
          message:
            "Choose an available linked machine, project, provider, model, and runtime ceiling.",
        });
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
        return yield* new RoomError({
          status: 400,
          message: "API base URL must use HTTPS without credentials, query, or fragment.",
        });
      }
      baseURL = parsed.href;
      reference = `room-agent-${id}`;
      yield* secrets.set(reference, new TextEncoder().encode(input.apiKey));
    }
    const save = Effect.gen(function* () {
      const [created] =
        yield* sql`INSERT INTO room_agents (id, room_id, owner_member_id, handle, display_name, source_kind,
        provider_instance_id, environment_id, remote_project_id, model, system_prompt, secret_reference, base_url, runtime_mode_ceiling, added_by)
        VALUES (${id}, ${member.roomId}, ${ownerMemberId}, ${input.handle}, ${input.displayName}, ${input.sourceKind},
          ${input.sourceKind === "byok_openai" ? null : input.providerInstanceId},
          ${input.sourceKind === "peer_provider" ? input.environmentId : null},
          ${input.sourceKind === "peer_provider" ? input.remoteProjectId : null}, ${input.model},
          ${input.systemPrompt ?? null}, ${reference}, ${baseURL}, ${ceiling}, ${member.id})
        ON CONFLICT(room_id, handle) DO NOTHING RETURNING id`;
      if (!created)
        return yield* new RoomError({ status: 409, message: "Agent handle already exists." });
      return id;
    });
    const cleanup =
      reference === null ? Effect.void : secrets.remove(reference).pipe(Effect.ignore);
    yield* save.pipe(Effect.onError(() => cleanup));
    return (yield* store.agents(member.roomId, false, member.id)).find((agent) => agent.id === id)!;
  });

  const deleteAgent = Effect.fn("deleteRoomAgent")(function* (
    roomId: string,
    member: RoomMember,
    id: string,
  ) {
    const [agent] = yield* sql<{
      ref: string | null;
      ownerMemberId: string | null;
    }>`SELECT secret_reference AS ref, owner_member_id AS ownerMemberId
      FROM room_agents WHERE room_id = ${roomId} AND id = ${id}`;
    if (!agent) return yield* new RoomError({ status: 404, message: "Agent unavailable." });
    const allowed =
      agent.ownerMemberId === member.id ||
      (member.role === "owner" && agent.ownerMemberId === null);
    if (!allowed) return yield* new RoomError({ status: 403, message: "Agent access denied." });
    yield* sql.withTransaction(
      Effect.gen(function* () {
        yield* sql`UPDATE room_channels SET default_agent_id = NULL
          WHERE room_id = ${roomId} AND default_agent_id = ${id}`;
        yield* sql`DELETE FROM room_peer_thread_bindings
          WHERE room_id = ${roomId} AND agent_id = ${id}`;
        yield* sql`DELETE FROM room_agents WHERE id = ${id} AND room_id = ${roomId}`;
      }),
    );
    if (agent.ref) yield* secrets.remove(agent.ref);
  });

  const toggleAgent = Effect.fn("toggleRoomAgent")(function* (
    roomId: string,
    member: RoomMember,
    id: string,
    enabled: boolean,
  ) {
    const [agent] = yield* sql<{
      ownerMemberId: string | null;
      sourceKind: string;
      environmentId: string | null;
    }>`SELECT owner_member_id AS ownerMemberId, source_kind AS sourceKind, environment_id AS environmentId
      FROM room_agents WHERE room_id = ${roomId} AND id = ${id}`;
    const allowed =
      agent !== undefined &&
      (agent.ownerMemberId === member.id ||
        (member.role === "owner" && agent.ownerMemberId === null));
    if (!allowed) return yield* new RoomError({ status: 403, message: "Agent access denied." });
    if (
      enabled &&
      agent.sourceKind === "peer_provider" &&
      member.role !== "owner" &&
      agent.environmentId !== null
    ) {
      const [ownedLink] = yield* store.memberPeerLinkByEnv(roomId, member.id, agent.environmentId);
      if (!ownedLink) {
        return yield* new RoomError({
          status: 400,
          message: "Reconnect your linked machine before enabling this agent.",
        });
      }
    }
    yield* sql`UPDATE room_agents SET disabled_at = ${enabled ? null : now()}
      WHERE room_id = ${roomId} AND id = ${id}`;
  });

  const revokeMember = Effect.fn("revokeRoomMember")(function* (
    roomId: string,
    actor: RoomMember,
    targetMemberId: string,
  ) {
    const [revoked] = yield* sql<{
      id: string;
    }>`UPDATE room_members SET revoked_at = ${now()}, session_token_hash = NULL
      WHERE room_id = ${roomId} AND id = ${targetMemberId} AND revoked_at IS NULL AND role != 'owner'
        AND (${actor.role} = 'owner' OR role != 'admin')
      RETURNING id`;
    if (revoked) {
      yield* memberPeers.cleanupForMember(roomId, revoked.id);
    }
  });

  const post = Effect.fn("postRoomMessage")(function* (
    member: RoomMember,
    channelId: string,
    projectId: string | null,
    input: typeof RoomMessageCreate.Type,
  ) {
    const [channel] = yield* store.channel(member.roomId, channelId);
    if (!channel) return yield* new RoomError({ status: 404, message: "Channel is unavailable." });
    if (input.replyToMessageId) {
      const [reply] = yield* sql`SELECT id FROM room_messages WHERE id = ${input.replyToMessageId}
        AND room_id = ${member.roomId} AND channel_id = ${channelId}`;
      if (!reply)
        return yield* new RoomError({ status: 400, message: "Reply target is unavailable." });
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
      return yield* new RoomError({
        status: 409,
        message: "Request ID already used for another message.",
      });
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

  const stream = (member: RoomMember, channelId: string, after: number) =>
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
                yield* sql`SELECT id FROM room_members WHERE room_id = ${member.roomId} AND id = ${member.id} AND revoked_at IS NULL`;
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
    memberPeerLinks: {
      list: (roomId: string, memberId: string) => memberPeers.discover(roomId, memberId),
      connect: (room: Room, member: RoomMember, input: RoomMemberPeerLinkCreate) =>
        memberPeers.connect(room, member, input),
      disconnect: (roomId: string, member: RoomMember, linkId: string) =>
        memberPeers.disconnect(roomId, member, linkId),
    },
    changed: (roomId: string) => publish({ type: "room.changed", roomId }),
    createRoom,
    createChannel,
    createInvite,
    redeem,
    addAgent,
    toggleAgent,
    deleteAgent,
    revokeMember,
    post,
    stream,
    startIssueThread: issueThreads.start,
    listIssueThreads: issueThreads.list,
    workSnapshot: work.snapshot,
  };
});

export class RoomsService extends Context.Service<RoomsService, Effect.Success<typeof make>>()(
  "t3/rooms/RoomsService",
) {}
export const layer = Layer.effect(RoomsService, make).pipe(Layer.provide(FetchHttpClient.layer));
