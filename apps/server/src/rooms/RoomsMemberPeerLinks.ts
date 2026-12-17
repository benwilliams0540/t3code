import {
  AuthMcpRegistrationError,
  AuthMcpTokenError,
  MCP_PEER_LINK_SOFTWARE_ID,
  OrchestratorMcpCapabilitiesResult,
  PeerLinkError,
  type Room,
  type RoomMember,
  type RoomMemberPeerAccess,
  type RoomMemberPeerLink,
  type RoomMemberPeerLinkCreate,
  type RoomRuntimeMode,
} from "@t3tools/contracts";
import * as DateTime from "effect/DateTime";
import * as Digest from "effect/crypto/Digest";
import * as Duration from "effect/Duration";
import * as Effect from "effect/Effect";
import * as Base64Url from "effect/encoding/Base64Url";
import * as Hex from "effect/encoding/Hex";
import * as Option from "effect/Option";
import * as Redacted from "effect/Redacted";
import * as Schema from "effect/Schema";
import * as SecureRandom from "effect/crypto/SecureRandom";
import * as FetchHttpClient from "effect/http/FetchHttpClient";
import * as HttpClient from "effect/http/HttpClient";
import * as HttpApiClient from "effect/http-api/HttpApiClient";

import { ServerSecretStore } from "../auth/ServerSecretStore.ts";
import { ServerEnvironment, ServerEnvironmentIdentity } from "../environment/ServerEnvironment.ts";
import { ProjectToolkit } from "../mcp/toolkits/project/tools.ts";
import * as PeerLinks from "../peer/PeerLinks.ts";
import { makePeerMcpCaller } from "../peer/PeerMcpClient.ts";
import { RoomError } from "./RoomsError.ts";
import { now, type RoomsStore, type StoredRoomMemberPeerLink } from "./RoomsStore.ts";

const isRegistrationError = Schema.is(AuthMcpRegistrationError);
const isTokenError = Schema.is(AuthMcpTokenError);
const LIST_PROBE_TIMEOUT = Duration.seconds(3);

const accessRank: Record<RoomMemberPeerAccess, number> = {
  "approval-required": 0,
  "auto-accept-edits": 1,
  auto: 2,
};

const ceilingRank: Record<Exclude<typeof RoomRuntimeMode.Type, "read_only">, number> = {
  approval_required: 0,
  auto_accept_edits: 1,
  auto: 2,
};

export const memberPeerAccessAllowsCeiling = (
  access: RoomMemberPeerAccess,
  ceiling: typeof RoomRuntimeMode.Type,
): boolean => ceiling !== "read_only" && ceilingRank[ceiling] <= accessRank[access];

const sessionScopeKey = (roomId: string, memberId: string, environmentId: string) =>
  `room-member:${roomId}:${memberId}:${environmentId}`;

export const makeRoomsMemberPeerLinks = Effect.fn("makeRoomsMemberPeerLinks")(function* (
  store: RoomsStore,
) {
  const secrets = yield* ServerSecretStore;
  const random = yield* SecureRandom.SecureRandom;
  const digest = yield* Digest.Digest;
  const baseHttpClient = yield* HttpClient.HttpClient;
  const environment = yield* Effect.serviceOption(ServerEnvironment);
  const environmentIdentity = yield* Effect.serviceOption(ServerEnvironmentIdentity);
  const isOwnLoopback = yield* PeerLinks.LoopbackHost;
  const { sql } = store;

  const getSelfIdentity = Effect.gen(function* () {
    if (Option.isSome(environment)) {
      const descriptor = yield* environment.value.getDescriptor;
      return { environmentId: descriptor.environmentId, label: descriptor.label };
    }
    if (Option.isSome(environmentIdentity)) {
      return {
        environmentId: yield* environmentIdentity.value.getEnvironmentId,
        label: "T3 Code",
      };
    }
    return { environmentId: null, label: "T3 Code" };
  });

  // Never follow redirects when sending a pairing code or bearer token.
  const peerHttpClient = HttpClient.transform(baseHttpClient, (response) =>
    response.pipe(Effect.provideService(FetchHttpClient.RequestInit, { redirect: "manual" })),
  );
  const mcpCaller = yield* makePeerMcpCaller.pipe(
    Effect.provideService(HttpClient.HttpClient, peerHttpClient),
  );

  const clientFor = (origin: string) =>
    HttpApiClient.make(PeerLinks.PeerHttpApi, { baseUrl: origin }).pipe(
      Effect.provideService(HttpClient.HttpClient, peerHttpClient),
    );

  const probe = (origin: string, timeout: Duration.Duration = PeerLinks.probeTimeout(origin)) =>
    clientFor(origin).pipe(
      Effect.flatMap((client) => client.metadata.descriptor()),
      Effect.timeout(timeout),
      Effect.mapError((error) => PeerLinks.probeFailure(origin, error, timeout)),
    );

  const answersAs = (
    origin: string,
    environmentId: string,
    timeout: Duration.Duration = PeerLinks.probeTimeout(origin),
  ) =>
    probe(origin, timeout).pipe(
      Effect.option,
      Effect.map((found) =>
        Option.filter(
          found,
          (peer) => peer.environmentId === environmentId && PeerLinks.linkLimitsHold(peer),
        ),
      ),
    );

  const validateOrigin = Effect.fn("RoomsMemberPeerLinks.validateOrigin")(function* (url: string) {
    const parsed = URL.parse(url.trim());
    if (parsed === null || parsed.username || parsed.password || parsed.search || parsed.hash) {
      return yield* new RoomError({
        status: 400,
        message: "Server URL must be an http or https origin without credentials, query, or hash.",
      });
    }
    const origin = yield* Effect.suspend(() => PeerLinks.peerOrigin(parsed.origin)).pipe(
      Effect.mapError((error) => new RoomError({ status: 400, message: error.message })),
    );
    if (isOwnLoopback(new URL(origin).hostname)) {
      return yield* new RoomError({
        status: 400,
        message: "Enter an https or Tailscale address for your machine.",
      });
    }
    return origin;
  });

  const signIn = Effect.fn("RoomsMemberPeerLinks.signIn")(function* (
    origin: string,
    access: RoomMemberPeerAccess,
    pairingCode: string,
    clientName: string,
  ) {
    const client = yield* clientFor(origin);
    const registered = yield* client.mcpOAuth
      .register({
        payload: {
          client_name: clientName,
          redirect_uris: [PeerLinks.LINK_REDIRECT_URI],
          software_id: MCP_PEER_LINK_SOFTWARE_ID,
        },
      })
      .pipe(
        Effect.catchIf(isRegistrationError, (error) =>
          Effect.fail(
            new RoomError({
              status: 400,
              message: `The machine refused registration: ${error.message}`,
            }),
          ),
        ),
      );
    const verifier = Base64Url.encode(yield* random.randomBytes(32));
    const challenge = Base64Url.encode(
      yield* digest.digest(Digest.sha256, new TextEncoder().encode(verifier)).pipe(Effect.orDie),
    );
    const state = Base64Url.encode(yield* random.randomBytes(16));
    const resource = `${origin}/mcp`;
    const decided = yield* client.mcpOAuth
      .decision({
        headers: {},
        payload: {
          authorization: {
            response_type: "code",
            client_id: registered.client_id,
            redirect_uri: PeerLinks.LINK_REDIRECT_URI,
            code_challenge: challenge,
            code_challenge_method: "S256",
            state: Redacted.make(state),
            resource,
          },
          decision: {
            _tag: "pairing-code",
            access,
            code: pairingCode.trim(),
          },
        },
      })
      .pipe(
        Effect.catchTags({
          AuthMcpApprovalError: (error) =>
            Effect.fail(new RoomError({ status: 400, message: error.message })),
        }),
      );
    const redirect = URL.parse(decided.redirectTo);
    if (redirect === null) {
      return yield* new RoomError({
        status: 400,
        message: `${origin} answered sign-in in a shape this version cannot read.`,
      });
    }
    const code = redirect.searchParams.get("code");
    if (code === null || redirect.searchParams.get("state") !== state) {
      return yield* new RoomError({
        status: 400,
        message:
          redirect.searchParams.get("error_description") ??
          "The machine did not approve the link. Check the pairing code and try again.",
      });
    }
    return yield* client.mcpOAuth
      .token({
        payload: {
          grant_type: "authorization_code",
          code: Redacted.make(code),
          redirect_uri: PeerLinks.LINK_REDIRECT_URI,
          client_id: registered.client_id,
          code_verifier: Redacted.make(verifier),
          resource,
        },
      })
      .pipe(
        Effect.catchIf(isTokenError, (error) =>
          Effect.fail(
            new RoomError({
              status: 400,
              message: `The machine refused sign-in: ${error.message}`,
            }),
          ),
        ),
      );
  });

  const revokeAtPeer = (url: string, environmentId: string, token: string) =>
    answersAs(url, environmentId).pipe(
      Effect.flatMap(Effect.fromOption),
      Effect.andThen(clientFor(url)),
      Effect.flatMap((client) =>
        client.mcpOAuth
          .revoke({ payload: { token: Redacted.make(token) } })
          .pipe(Effect.timeout(PeerLinks.probeTimeout(url))),
      ),
      Effect.asVoid,
      Effect.ignore,
    );

  const updateLabel = (id: string, current: string, next: string) =>
    current === next
      ? Effect.void
      : sql`UPDATE room_member_peer_links SET label = ${next} WHERE id = ${id}`.pipe(
          Effect.asVoid,
          Effect.ignore,
        );

  const recordOutcome = (id: string, outcome: { readonly error: string | null }) =>
    DateTime.now.pipe(
      Effect.flatMap((currentNow) =>
        outcome.error === null
          ? sql`UPDATE room_member_peer_links
              SET last_reached_at = ${DateTime.formatIso(currentNow)}, last_error = NULL
              WHERE id = ${id}`
          : sql`UPDATE room_member_peer_links
              SET last_error = ${outcome.error}
              WHERE id = ${id}`,
      ),
      Effect.asVoid,
      Effect.ignore,
    );

  const recordExpiry = (id: string, expiresAt: DateTime.Utc) =>
    sql`UPDATE room_member_peer_links
      SET expires_at = ${DateTime.formatIso(expiresAt)}
      WHERE id = ${id} AND expires_at < ${DateTime.formatIso(expiresAt)}`.pipe(
      Effect.asVoid,
      Effect.ignore,
    );

  const resolve = Effect.fn("RoomsMemberPeerLinks.resolve")(function* (
    roomId: string,
    memberId: string,
    environmentId: string,
  ) {
    const [row] = yield* store.memberPeerLinkByEnv(roomId, memberId, environmentId).pipe(
      Effect.mapError(
        (cause) =>
          new PeerLinkError({
            reason: "storage",
            message: "Could not read your linked machine.",
            cause,
          }),
      ),
    );
    if (!row) {
      return yield* new PeerLinkError({
        reason: "unknown_link",
        message: "This machine is not linked to your room account.",
      });
    }
    const expiresAt = DateTime.makeUnsafe(row.expiresAt);
    if (DateTime.isLessThanOrEqualTo(expiresAt, yield* DateTime.now)) {
      return yield* new PeerLinkError({
        reason: "expired",
        message: `The link to ${row.label} expired. Reconnect it with a new pairing code.`,
      });
    }
    const stored = yield* secrets.get(row.secretReference).pipe(
      Effect.mapError(
        (cause) =>
          new PeerLinkError({
            reason: "storage",
            message: "Could not read your linked machine credential.",
            cause,
          }),
      ),
    );
    if (Option.isNone(stored)) {
      return yield* new PeerLinkError({
        reason: "unknown_link",
        message: `The link to ${row.label} lost its credential. Reconnect it.`,
      });
    }
    const peer = yield* probe(row.url);
    if (peer.environmentId !== row.environmentId) {
      return yield* new PeerLinkError({
        reason: "unreachable",
        message: `${row.url} answered as another environment (${peer.label}).`,
      });
    }
    if (!PeerLinks.linkLimitsHold(peer)) {
      return yield* new PeerLinkError({
        reason: "incompatible",
        message: `${peer.label} runs a T3 Code version that cannot keep a linked agent's limits.`,
      });
    }
    yield* updateLabel(row.id, row.label, peer.label);
    return {
      row,
      url: row.url,
      token: new TextDecoder().decode(stored.value),
      expiresAt,
    };
  });

  const call = Effect.fn("RoomsMemberPeerLinks.call")(
    function* <S extends Schema.Decoder<unknown>>(
      roomId: string,
      memberId: string,
      environmentId: string,
      tool: string,
      success: S,
      args: Record<string, unknown>,
      runtimeMode: RoomMemberPeerAccess = "approval-required",
      _timeout?: number,
    ) {
      const [row] = yield* store.memberPeerLinkByEnv(roomId, memberId, environmentId).pipe(
        Effect.mapError(
          (cause) =>
            new PeerLinkError({
              reason: "storage",
              message: "Could not read your linked machine.",
              cause,
            }),
        ),
      );
      const linkId = row?.id;
      return yield* mcpCaller.callEndpoint({
        sessionScopeKey: sessionScopeKey(roomId, memberId, environmentId),
        resolve: resolve(roomId, memberId, environmentId),
        tool,
        arguments: args,
        limits: { runtimeMode, interactionMode: "default" },
        success,
        ...(linkId === undefined
          ? {}
          : {
              hooks: {
                onExpiry: (expiresAt) => recordExpiry(linkId, expiresAt),
                onOutcome: (outcome) => recordOutcome(linkId, outcome),
              },
            }),
      });
    },
    (
      effect,
      _roomId,
      _memberId,
      _environmentId,
      _tool,
      _success,
      _args,
      _runtimeMode,
      timeout = 10000,
    ) => effect.pipe(Effect.timeout(timeout)),
  );

  const inspectRow = Effect.fn("RoomsMemberPeerLinks.inspectRow")(function* (
    row: StoredRoomMemberPeerLink,
    currentNow: DateTime.Utc,
  ): Effect.fn.Return<RoomMemberPeerLink> {
    const base = {
      id: row.id,
      roomId: row.roomId,
      memberId: row.memberId,
      environmentId: row.environmentId,
      label: row.label,
      url: row.url,
      access: row.access,
      linkedAt: row.linkedAt,
      expiresAt: row.expiresAt,
      lastReachedAt: row.lastReachedAt,
      lastError: row.lastError,
      projects: [],
      providers: [],
    };
    if (DateTime.isLessThanOrEqualTo(DateTime.makeUnsafe(row.expiresAt), currentNow)) {
      return { ...base, status: "expired" as const };
    }
    const answered = yield* answersAs(row.url, row.environmentId, LIST_PROBE_TIMEOUT);
    if (Option.isNone(answered)) {
      return { ...base, status: "unreachable" as const };
    }
    const label = answered.value.label;
    yield* updateLabel(row.id, row.label, label);
    return yield* Effect.all(
      [
        call(
          row.roomId,
          row.memberId,
          row.environmentId,
          "orchestrator_capabilities",
          OrchestratorMcpCapabilitiesResult,
          {},
          "approval-required",
        ),
        call(
          row.roomId,
          row.memberId,
          row.environmentId,
          "t3_project_list",
          ProjectToolkit.tools.t3_project_list.successSchema,
          { limit: 100 },
          "approval-required",
        ),
      ],
      { concurrency: 2 },
    ).pipe(
      Effect.map(([capabilities, projects]) => ({
        ...base,
        label,
        status: "reachable" as const,
        projects: projects.projects.map(({ id, title }) => ({ id, title })),
        providers: capabilities.providers.map((provider) => ({
          id: provider.providerInstanceId,
          displayName: provider.displayName ?? provider.driverKind,
          models: provider.models.map(({ id, label: modelLabel }) => ({
            id,
            label: modelLabel ?? id,
          })),
        })),
      })),
      Effect.orElseSucceed(() => ({ ...base, label, status: "unreachable" as const })),
    );
  });

  const discover = Effect.fn("RoomsMemberPeerLinks.discover")(function* (
    roomId: string,
    memberId: string,
  ) {
    const rows = yield* store.memberPeerLinks(roomId, memberId);
    const currentNow = yield* DateTime.now;
    return yield* Effect.forEach(rows, (row) => inspectRow(row, currentNow), { concurrency: 4 });
  });

  const statuses = Effect.fn("RoomsMemberPeerLinks.statuses")(function* (
    roomId: string,
    memberId: string,
  ) {
    const rows = yield* store.memberPeerLinks(roomId, memberId);
    const currentNow = yield* DateTime.now;
    const entries = yield* Effect.forEach(
      rows,
      (row) =>
        Effect.gen(function* () {
          if (DateTime.isLessThanOrEqualTo(DateTime.makeUnsafe(row.expiresAt), currentNow)) {
            return [row.environmentId, "expired" as const] as const;
          }
          const answered = yield* answersAs(row.url, row.environmentId, LIST_PROBE_TIMEOUT);
          return [
            row.environmentId,
            Option.isSome(answered) ? ("reachable" as const) : ("unreachable" as const),
          ] as const;
        }),
      { concurrency: 4 },
    );
    return new Map(entries);
  });

  const removeLinkRow = Effect.fn("RoomsMemberPeerLinks.removeLinkRow")(function* (
    row: StoredRoomMemberPeerLink,
  ) {
    const timestamp = now();
    yield* sql.withTransaction(
      Effect.gen(function* () {
        yield* sql`DELETE FROM room_peer_thread_bindings
          WHERE room_id = ${row.roomId}
            AND agent_id IN (
              SELECT id FROM room_agents
              WHERE room_id = ${row.roomId}
                AND owner_member_id = ${row.memberId}
                AND source_kind = 'peer_provider'
                AND environment_id = ${row.environmentId}
            )`;
        yield* sql`UPDATE room_agents
          SET disabled_at = COALESCE(disabled_at, ${timestamp})
          WHERE room_id = ${row.roomId}
            AND owner_member_id = ${row.memberId}
            AND source_kind = 'peer_provider'
            AND environment_id = ${row.environmentId}`;
        yield* sql`DELETE FROM room_member_peer_links WHERE id = ${row.id}`;
      }),
    );
    yield* mcpCaller.dropSession(sessionScopeKey(row.roomId, row.memberId, row.environmentId));
    const token = yield* secrets
      .get(row.secretReference)
      .pipe(Effect.orElseSucceed(() => Option.none()));
    yield* secrets.remove(row.secretReference).pipe(Effect.ignore);
    if (Option.isSome(token)) {
      yield* revokeAtPeer(row.url, row.environmentId, new TextDecoder().decode(token.value));
    }
  });

  const connect = Effect.fn("RoomsMemberPeerLinks.connect")(function* (
    room: Room,
    member: RoomMember,
    input: RoomMemberPeerLinkCreate,
  ) {
    if (member.role === "viewer") {
      return yield* new RoomError({ status: 403, message: "Linked machine access denied." });
    }
    const origin = yield* validateOrigin(input.url);
    const peer = yield* probe(origin).pipe(
      Effect.mapError((error) => new RoomError({ status: 400, message: error.message })),
    );
    const self = yield* getSelfIdentity;
    if (self.environmentId !== null && peer.environmentId === self.environmentId) {
      return yield* new RoomError({
        status: 400,
        message: "Cannot link the room host machine.",
      });
    }
    if (!PeerLinks.linkLimitsHold(peer)) {
      return yield* new RoomError({
        status: 400,
        message: `${peer.label} runs a T3 Code version that cannot keep a linked agent's limits. Update it, then link again.`,
      });
    }
    const access: RoomMemberPeerAccess = input.access ?? "approval-required";
    const clientName = `${PeerLinks.LINK_CLIENT_NAME_PREFIX}${self.label} (${room.slug} · ${member.displayName})`;
    const issued = yield* signIn(origin, access, input.pairingCode, clientName).pipe(
      Effect.catchTags({
        SchemaError: () =>
          Effect.fail(
            new RoomError({
              status: 400,
              message: `${origin} answered in a shape this version does not understand.`,
            }),
          ),
        HttpClientError: () =>
          Effect.fail(
            new RoomError({
              status: 400,
              message: `${origin} stopped answering while linking.`,
            }),
          ),
      }),
    );

    const currentNow = yield* DateTime.now;
    const linkedAt = DateTime.formatIso(currentNow);
    const expiresAt = DateTime.formatIso(DateTime.add(currentNow, { seconds: issued.expires_in }));
    const id = yield* random.uuidV4();
    const secretReference = `room-member-peer-${Hex.encode(yield* random.randomBytes(16))}`;

    yield* secrets
      .set(secretReference, new TextEncoder().encode(issued.access_token))
      .pipe(
        Effect.mapError(
          () => new RoomError({ status: 500, message: "Could not store linked machine token." }),
        ),
      );

    const previous = yield* Effect.gen(function* () {
      const [existing] = yield* store.memberPeerLinkByEnv(room.id, member.id, peer.environmentId);
      yield* sql.withTransaction(
        Effect.gen(function* () {
          yield* sql`INSERT INTO room_member_peer_links (
              id, room_id, member_id, environment_id, label, url, access, secret_reference,
              linked_at, expires_at, last_reached_at, last_error
            ) VALUES (
              ${id}, ${room.id}, ${member.id}, ${peer.environmentId}, ${peer.label}, ${origin},
              ${access}, ${secretReference}, ${linkedAt}, ${expiresAt}, ${linkedAt}, NULL
            )
            ON CONFLICT (room_id, member_id, environment_id) DO UPDATE SET
              label = excluded.label,
              url = excluded.url,
              access = excluded.access,
              secret_reference = excluded.secret_reference,
              linked_at = excluded.linked_at,
              expires_at = excluded.expires_at,
              last_reached_at = excluded.last_reached_at,
              last_error = NULL`;
          // A new OAuth link session cannot send to threads fenced to the old session.
          if (existing) {
            yield* sql`DELETE FROM room_peer_thread_bindings
              WHERE room_id = ${room.id}
                AND agent_id IN (
                  SELECT id FROM room_agents
                  WHERE room_id = ${room.id}
                    AND owner_member_id = ${member.id}
                    AND source_kind = 'peer_provider'
                    AND environment_id = ${peer.environmentId}
                )`;
          }
        }),
      );
      return existing;
    }).pipe(Effect.onError(() => secrets.remove(secretReference).pipe(Effect.ignore)));

    if (previous && previous.secretReference !== secretReference) {
      yield* mcpCaller.dropSession(sessionScopeKey(room.id, member.id, peer.environmentId));
      yield* secrets.remove(previous.secretReference).pipe(Effect.ignore);
    }

    const [saved] = yield* store.memberPeerLinkByEnv(room.id, member.id, peer.environmentId);
    return yield* inspectRow(saved!, currentNow);
  });

  const disconnect = Effect.fn("RoomsMemberPeerLinks.disconnect")(function* (
    roomId: string,
    member: RoomMember,
    linkId: string,
  ) {
    const [row] = yield* store.memberPeerLinkById(roomId, linkId);
    if (!row) {
      return yield* new RoomError({ status: 404, message: "Linked machine unavailable." });
    }
    if (row.memberId !== member.id) {
      return yield* new RoomError({ status: 403, message: "Linked machine access denied." });
    }
    yield* removeLinkRow(row);
  });

  const cleanupForMember = Effect.fn("RoomsMemberPeerLinks.cleanupForMember")(function* (
    roomId: string,
    targetMemberId: string,
  ) {
    const rows = yield* store.memberPeerLinks(roomId, targetMemberId);
    for (const row of rows) {
      yield* removeLinkRow(row);
    }
    const timestamp = now();
    yield* sql.withTransaction(
      Effect.gen(function* () {
        yield* sql`DELETE FROM room_peer_thread_bindings
          WHERE room_id = ${roomId}
            AND agent_id IN (
              SELECT id FROM room_agents
              WHERE room_id = ${roomId} AND owner_member_id = ${targetMemberId}
            )`;
        yield* sql`UPDATE room_agents
          SET disabled_at = COALESCE(disabled_at, ${timestamp})
          WHERE room_id = ${roomId} AND owner_member_id = ${targetMemberId}`;
      }),
    );
  });

  return {
    connect,
    discover,
    statuses,
    disconnect,
    cleanupForMember,
    call,
  };
});

export type RoomsMemberPeerLinks = Effect.Success<ReturnType<typeof makeRoomsMemberPeerLinks>>;
