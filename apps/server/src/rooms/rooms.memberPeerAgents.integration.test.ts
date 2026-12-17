import * as EffectNodeCrypto from "@effect/platform-node/NodeCrypto";
import { NodeHttpServer } from "@effect/platform-node";
import * as NodeServices from "@effect/platform-node/NodeServices";
import {
  Room,
  RoomAgent,
  RoomMemberPeerLink,
  RoomMessage,
  RoomStreamEvent,
  RoomWorkSnapshot,
} from "@t3tools/contracts";
import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Redacted from "effect/Redacted";
import * as Schema from "effect/Schema";
import * as SqlClient from "effect/sql/SqlClient";
import * as Stream from "effect/Stream";
import { Tool, Toolkit } from "effect/ai";
import { HttpRouter, HttpServerResponse } from "effect/http";
import { expect, it } from "@effect/vitest";

import { EnvironmentAuth, layer as authLayer } from "../auth/EnvironmentAuth.ts";
import * as ServerSecretStore from "../auth/ServerSecretStore.ts";
import * as ServerConfig from "../config.ts";
import * as ServerEnvironment from "../environment/ServerEnvironment.ts";
import * as McpHttpServer from "../mcp/McpHttpServer.ts";
import * as McpInvocationContext from "../mcp/McpInvocationContext.ts";
import * as McpToolAccess from "../mcp/McpToolAccess.ts";
import * as Orchestrator from "../orchestration-v2/Orchestrator.ts";
import * as PeerLinks from "../peer/PeerLinks.ts";
import { descriptorOf, servePeer } from "../peer/PeerLinks.testkit.ts";
import { PeerMcpClient } from "../peer/PeerMcpClient.ts";
import * as SqlitePersistence from "../persistence/Sqlite.ts";
import * as ManagedPolicy from "../policy/ManagedPolicy.ts";
import { ProviderInstanceRegistry } from "../provider/ProviderInstanceRegistry.ts";
import * as RoomsHttp from "./http.ts";

const decodeRoom = Schema.decodeUnknownSync(Room);
const decodeAgent = Schema.decodeUnknownSync(RoomAgent);
const decodeAgents = Schema.decodeUnknownSync(Schema.Array(RoomAgent));
const decodeMessage = Schema.decodeUnknownSync(RoomMessage);
const decodeEvent = Schema.decodeUnknownSync(RoomStreamEvent);
const decodeMemberPeerLink = Schema.decodeUnknownSync(RoomMemberPeerLink);
const decodeMemberPeerLinks = Schema.decodeUnknownSync(Schema.Array(RoomMemberPeerLink));
const decodeWorkSnapshot = Schema.decodeUnknownSync(RoomWorkSnapshot);
const decodeInvite = Schema.decodeUnknownSync(
  Schema.Struct({ id: Schema.String, token: Schema.String }),
);
const decodeRedeem = Schema.decodeUnknownSync(Schema.Struct({ memberId: Schema.String }));
const decodeRoomDetails = Schema.decodeUnknownSync(
  Schema.Struct({
    room: Room,
    channels: Schema.Array(Schema.Struct({ id: Schema.String, slug: Schema.String })),
    agents: Schema.Array(RoomAgent),
  }),
);

const devToken = "rooms-member-peer-dev-token";

const memberPeerTools = Toolkit.make(
  Tool.make("orchestrator_capabilities", {
    description: "Lists remote providers.",
    success: Schema.Record(Schema.String, Schema.Unknown),
    dependencies: [McpInvocationContext.McpInvocationContext],
  }),
  Tool.make("t3_project_list", {
    description: "Lists remote projects.",
    parameters: Schema.Struct({ limit: Schema.optionalKey(Schema.Number) }),
    success: Schema.Record(Schema.String, Schema.Unknown),
    dependencies: [McpInvocationContext.McpInvocationContext],
  }),
  Tool.make("t3_thread_launch", {
    description: "Launches a thread.",
    parameters: Schema.Struct({
      projectId: Schema.String,
      title: Schema.optionalKey(Schema.String),
      modelSelection: Schema.Struct({ instanceId: Schema.String, model: Schema.String }),
      runtimeMode: Schema.String,
      generateTitle: Schema.optionalKey(Schema.Boolean),
      clientRequestId: Schema.optionalKey(Schema.String),
    }),
    success: Schema.Record(Schema.String, Schema.Unknown),
    dependencies: [McpInvocationContext.McpInvocationContext],
  }),
  Tool.make("t3_thread_send", {
    description: "Sends a prompt to a thread.",
    parameters: Schema.Struct({
      threadId: Schema.String,
      message: Schema.String,
      mode: Schema.String,
      clientRequestId: Schema.optionalKey(Schema.String),
    }),
    success: Schema.Record(Schema.String, Schema.Unknown),
    dependencies: [McpInvocationContext.McpInvocationContext],
  }),
  Tool.make("t3_thread_wait", {
    description: "Waits for a thread run.",
    parameters: Schema.Struct({
      threadId: Schema.String,
      runId: Schema.String,
      timeoutMs: Schema.optionalKey(Schema.Number),
    }),
    success: Schema.Record(Schema.String, Schema.Unknown),
    dependencies: [McpInvocationContext.McpInvocationContext],
  }),
  Tool.make("t3_thread_read", {
    description: "Reads messages from a thread.",
    parameters: Schema.Struct({
      threadId: Schema.String,
      view: Schema.String,
      limit: Schema.optionalKey(Schema.Number),
      maxCharsPerItem: Schema.optionalKey(Schema.Number),
    }),
    success: Schema.Record(Schema.String, Schema.Unknown),
    dependencies: [McpInvocationContext.McpInvocationContext],
  }),
);

it.live(
  "connects a member's own peer Mac over a fenced link, enforces strict owner/member isolation, reuses one thread with incremental history, and cleans up secrets on disconnect or revocation",
  () =>
    Effect.scoped(
      Effect.gen(function* () {
        const observedModes: Array<{
          readonly tool: string;
          readonly linked: boolean;
          readonly access: string | undefined;
          readonly runtimeMode: string;
        }> = [];
        const sentPrompts: Array<{ readonly threadId: string; readonly message: string }> = [];
        let launchCount = 0;
        let sendCount = 0;

        const recordScope = (tool: string) =>
          McpInvocationContext.McpInvocationContext.pipe(
            Effect.tap((scope) =>
              Effect.sync(() => {
                const ceiling = McpInvocationContext.clientModeCeiling(scope.client);
                observedModes.push({
                  tool,
                  linked: scope.client?.linked === true,
                  access: scope.client?.access,
                  runtimeMode: ceiling.runtimeMode,
                });
              }),
            ),
          );

        const benHandlers = McpToolAccess.toLayer(memberPeerTools, {
          orchestrator_capabilities: McpToolAccess.reads(() =>
            recordScope("orchestrator_capabilities").pipe(
              Effect.as({
                parentThreadId: null,
                inheritedProviderInstanceId: null,
                inheritedModel: null,
                runtimeMode: "approval-required",
                interactionMode: "default",
                providers: [
                  {
                    providerInstanceId: "codex-ben",
                    driverKind: "codex",
                    displayName: "Codex",
                    models: [{ id: "gpt-5.1-codex", label: "GPT-5.1 Codex" }],
                    canRunChildTask: true,
                    canRunCrossProviderChildTask: true,
                    constraints: [],
                  },
                ],
                features: {
                  appOwnedSubagents: true,
                  asyncPolling: true,
                  cancellation: true,
                  batchThreadCreation: true,
                  threadManagement: true,
                  incrementalThreadRead: true,
                  scheduledTasks: true,
                  maxBatchThreads: 8,
                },
              } as Record<string, unknown>),
            ),
          ),
          t3_project_list: McpToolAccess.reads(() =>
            recordScope("t3_project_list").pipe(
              Effect.as({
                projects: [
                  {
                    id: "proj-ben-app",
                    title: "Ben Local App",
                    workspaceRoot: "/Users/ben/app",
                    defaultModelSelection: null,
                    scripts: [],
                    createdAt: "2026-12-17T00:00:00.000Z",
                    updatedAt: "2026-12-17T00:00:00.000Z",
                    deletedAt: null,
                  },
                ],
                nextCursor: null,
              } as Record<string, unknown>),
            ),
          ),
          t3_thread_launch: McpToolAccess.reads((params) =>
            recordScope("t3_thread_launch").pipe(
              Effect.map(() => {
                launchCount++;
                return {
                  threadId: `ben-remote-thread-${launchCount}`,
                  projectId: params.projectId,
                  modelSelection: params.modelSelection,
                  runId: null,
                  status: null,
                } as Record<string, unknown>;
              }),
            ),
          ),
          t3_thread_send: McpToolAccess.reads((params) =>
            recordScope("t3_thread_send").pipe(
              Effect.map(() => {
                sendCount++;
                sentPrompts.push({ threadId: params.threadId, message: params.message });
                return {
                  threadId: params.threadId,
                  messageId: `msg-${sendCount}`,
                  runId: `ben-run-${sendCount}`,
                  status: "queued",
                  delivery: "queued",
                } as Record<string, unknown>;
              }),
            ),
          ),
          t3_thread_wait: McpToolAccess.reads((params) =>
            recordScope("t3_thread_wait").pipe(
              Effect.as({
                threadId: params.threadId,
                runId: params.runId,
                status: "completed",
                timedOut: false,
              } as Record<string, unknown>),
            ),
          ),
          t3_thread_read: McpToolAccess.reads((params) =>
            recordScope("t3_thread_read").pipe(
              Effect.map(
                () =>
                  ({
                    thread: {
                      threadId: params.threadId,
                      projectId: "proj-ben-app",
                      title: "Room / @ben-codex",
                      createdBy: "agent",
                      creationSource: "mcp",
                      status: "completed",
                      latestRunId: `ben-run-${sendCount}`,
                      activeRunId: null,
                      providerInstanceId: "codex-ben",
                      model: "gpt-5.1-codex",
                      runtimeMode: "approval-required",
                      interactionMode: "default",
                      linkedPullRequest: null,
                      titleRegeneration: null,
                      branch: null,
                      worktreePath: null,
                      parentThreadId: null,
                      relationshipToParent: null,
                      runCount: sendCount,
                      itemCount: 1,
                      pendingRequestCount: 0,
                      archived: false,
                      settled: false,
                      settledAt: null,
                      snoozed: false,
                      snoozedUntil: null,
                      createdAt: "2026-12-17T00:00:00.000Z",
                      updatedAt: "2026-12-17T00:00:00.000Z",
                    },
                    recentRuns: [],
                    items: [
                      {
                        position: 0,
                        visibility: "local",
                        sourceThreadId: params.threadId,
                        itemId: `item-${sendCount}`,
                        runId: `ben-run-${sendCount}`,
                        messageId: `msg-reply-${sendCount}`,
                        createdBy: "agent",
                        creationSource: "provider",
                        type: "assistant_message",
                        status: "completed",
                        title: null,
                        text: `Ben Codex reply #${sendCount}`,
                        textTruncated: false,
                        updatedAt: "2026-12-17T00:00:00.000Z",
                      },
                    ],
                    nextPosition: null,
                    hasMore: false,
                  }) as Record<string, unknown>,
              ),
            ),
          ),
        });

        const serveOnOwnPort = (descriptor: ReturnType<typeof descriptorOf>) =>
          Layer.build(Layer.fresh(NodeHttpServer.layerTest)).pipe(
            Effect.flatMap((serverCtx) =>
              servePeer(
                descriptor,
                McpHttpServer.toolkitRegistration(memberPeerTools, benHandlers),
              ).pipe(Effect.provide(serverCtx)),
            ),
          );
        const benPeer = yield* serveOnOwnPort(
          descriptorOf("env-ben-mac", "benjamins-macbook-pro-2"),
        );
        const unfencedPeer = yield* serveOnOwnPort(
          descriptorOf("env-old-peer", "Old Mac", { linkFence: false }),
        );
        const hostDescriptor = descriptorOf("env-host-room", "Monroe Host");
        const selfEchoPeer = yield* serveOnOwnPort(hostDescriptor);

        let hostPeerMcpCalls = 0;
        let hostPeerListCalls = 0;
        const hostPeerLinks = Layer.succeed(PeerLinks.PeerLinks, {
          enabled: Effect.succeed(true),
          list: Effect.sync(() => {
            hostPeerListCalls++;
            return [{ environmentId: "host-fcfdev", label: "FCFDEV", status: "reachable" }];
          }),
        } as unknown as PeerLinks.PeerLinks["Service"]);
        const hostPeerClient = Layer.succeed(PeerMcpClient, {
          call: () =>
            Effect.sync(() => {
              hostPeerMcpCalls++;
              throw new Error("Host PeerMcpClient must not be called for member peer agents");
            }),
        } as unknown as PeerMcpClient["Service"]);

        const orchestrator = Layer.succeed(Orchestrator.OrchestratorV2, {
          getThreadShell: () => Effect.succeed(null),
          streamStoredEventsFrom: () => Stream.empty,
          getThreadProjection: () => Effect.succeed({ messages: [] }),
          dispatch: () => Effect.succeed({ sequence: 1, storedEvents: [] }),
        } as unknown as Orchestrator.OrchestratorV2Shape);

        const registry = Layer.succeed(ProviderInstanceRegistry, {
          listInstances: Effect.succeed([]),
        } as unknown as ProviderInstanceRegistry["Service"]);

        const config = Layer.effect(
          ServerConfig.ServerConfig,
          Effect.map(ServerConfig.ServerConfig, (current) => ({
            ...current,
            mode: "web" as const,
            devUrl: new URL("https://rooms.test"),
            devAuthToken: Redacted.make(devToken),
          })),
        ).pipe(
          Layer.provide(ServerConfig.layerTest(process.cwd(), { prefix: "t3-rooms-member-peer-" })),
        );

        const hostEnvLayer = Layer.succeed(ServerEnvironment.ServerEnvironment, {
          getEnvironmentId: Effect.succeed(hostDescriptor.environmentId),
          getDescriptor: Effect.succeed(hostDescriptor),
        });
        const hostEnvIdentityLayer = Layer.succeed(ServerEnvironment.ServerEnvironmentIdentity, {
          getEnvironmentId: Effect.succeed(hostDescriptor.environmentId),
        });
        const environments = authLayer.pipe(
          Layer.provide(ManagedPolicy.layerTest()),
          Layer.provideMerge(hostEnvIdentityLayer),
          Layer.provideMerge(hostEnvLayer),
        );
        const login = HttpRouter.add(
          "POST",
          "/test-login",
          Effect.gen(function* () {
            const auth = yield* EnvironmentAuth;
            const session = yield* auth
              .createBrowserSession(devToken, { deviceType: "unknown" })
              .pipe(Effect.orDie);
            return yield* HttpServerResponse.setCookie(
              HttpServerResponse.empty(),
              session.cookieName!,
              session.sessionToken,
            );
          }),
        );

        const sharedDbAndSecrets = Layer.mergeAll(
          SqlitePersistence.layerMemory,
          ServerSecretStore.layer,
        ).pipe(
          Layer.provide(config),
          Layer.provide(Layer.mergeAll(NodeServices.layer, EffectNodeCrypto.layer)),
        );
        const sharedContext = yield* Layer.build(sharedDbAndSecrets);
        const sql = Context.get(sharedContext, SqlClient.SqlClient);
        const secretStore = Context.get(sharedContext, ServerSecretStore.ServerSecretStore);

        const app = HttpRouter.toWebHandler(
          Layer.mergeAll(RoomsHttp.layer, login.pipe(HttpRouter.provideRequest(environments))).pipe(
            Layer.provide(
              Layer.mergeAll(
                orchestrator,
                registry,
                environments,
                hostPeerLinks,
                hostPeerClient,
                Layer.succeed(PeerLinks.LoopbackHost, (host) => host === "localhost"),
              ),
            ),
            Layer.provide(Layer.succeedContext(sharedContext)),
            Layer.provide(config),
            Layer.provide(Layer.mergeAll(NodeServices.layer, EffectNodeCrypto.layer)),
          ),
          { disableLogger: true },
        );

        const call = (path: string, method = "GET", cookie?: string, body?: unknown) =>
          Effect.promise(() =>
            app.handler(
              new Request(`https://rooms.test${path}`, {
                method,
                headers: {
                  "sec-fetch-site": "same-origin",
                  ...(cookie ? { cookie } : {}),
                  "content-type": "application/json",
                },
                ...(body === undefined ? {} : { body: JSON.stringify(body) }),
              }),
            ),
          );
        const cookieFrom = (response: Response) =>
          response.headers.get("set-cookie")!.split(";")[0]!;
        let ownerSseReader: ReadableStreamDefaultReader<Uint8Array> | undefined;

        yield* Effect.addFinalizer(() =>
          Effect.promise(async () => {
            await ownerSseReader?.cancel();
            await app.dispose();
          }),
        );

        const ownerCookie = cookieFrom(yield* call("/test-login", "POST"));
        const roomRes = yield* call("/api/rooms", "POST", ownerCookie, {
          slug: "threadspace",
          name: "ThreadSpace",
        });
        expect(roomRes.status).toBe(201);
        const room = decodeRoom(yield* Effect.promise(() => roomRes.json()));
        const base = `/api/rooms/${room.id}`;
        const ownerDetails = decodeRoomDetails(
          yield* Effect.promise(async () =>
            (
              await app.handler(
                new Request(`https://rooms.test${base}`, { headers: { cookie: ownerCookie } }),
              )
            ).json(),
          ),
        );
        const channelId = ownerDetails.channels[0]!.id;
        const chat = `${base}/channels/${channelId}`;

        // Invite Ben (member), Alice (member), and Vic (viewer)
        const memberInviteRes = yield* call(`${base}/invites`, "POST", ownerCookie, {
          role: "member",
          maxUses: 2,
        });
        const memberInvite = decodeInvite(yield* Effect.promise(() => memberInviteRes.json()));
        const viewerInviteRes = yield* call(`${base}/invites`, "POST", ownerCookie, {
          role: "viewer",
          maxUses: 1,
        });
        const viewerInvite = decodeInvite(yield* Effect.promise(() => viewerInviteRes.json()));
        const benRedeem = yield* call("/api/rooms/redeem", "POST", undefined, {
          token: memberInvite.token,
          displayName: "Ben",
        });
        const benCookie = cookieFrom(benRedeem);
        const { memberId: benId } = decodeRedeem(yield* Effect.promise(() => benRedeem.json()));

        const aliceRedeem = yield* call("/api/rooms/redeem", "POST", undefined, {
          token: memberInvite.token,
          displayName: "Alice",
        });
        const aliceCookie = cookieFrom(aliceRedeem);

        const viewerRedeem = yield* call("/api/rooms/redeem", "POST", undefined, {
          token: viewerInvite.token,
          displayName: "Vic",
        });
        const viewerCookie = cookieFrom(viewerRedeem);

        // 1. Non-owner cannot discover or target host peer links
        expect((yield* call(`${base}/peer-providers`, "GET", benCookie)).status).toBe(403);
        expect(
          (yield* call(`${base}/agents`, "POST", benCookie, {
            sourceKind: "peer_provider",
            handle: "steal-host",
            displayName: "Steal",
            model: "gpt-5.1-codex",
            environmentId: "host-fcfdev",
            remoteProjectId: "any",
            providerInstanceId: "any",
          })).status,
        ).toBe(403);
        expect(hostPeerListCalls).toBe(0);
        expect(hostPeerMcpCalls).toBe(0);

        // 2. Security validation on member peer link creation
        expect((yield* call(`${base}/member-peer-links`, "GET", viewerCookie)).status).toBe(403);
        expect(
          (yield* call(`${base}/member-peer-links`, "POST", benCookie, {
            url: benPeer.url,
            pairingCode: "unused",
            access: "full-access",
          })).status,
        ).toBe(400);
        expect(
          (yield* call(`${base}/member-peer-links`, "POST", benCookie, {
            url: benPeer.url,
            pairingCode: "unused",
            access: "read-only",
          })).status,
        ).toBe(400);
        expect(
          (yield* call(`${base}/member-peer-links`, "POST", benCookie, {
            url: "http://localhost:9999",
            pairingCode: "unused",
          })).status,
        ).toBe(400);
        expect(
          (yield* call(`${base}/member-peer-links`, "POST", benCookie, {
            url: selfEchoPeer.url,
            pairingCode: "unused",
          })).status,
        ).toBe(400);
        const unfencedCode = yield* unfencedPeer.auth.issuePairingCredential({
          access: "approval-required",
          purpose: "peer-link",
        });
        expect(
          (yield* call(`${base}/member-peer-links`, "POST", benCookie, {
            url: unfencedPeer.url,
            pairingCode: unfencedCode.credential,
          })).status,
        ).toBe(400);

        // 3. Ben connects his Mac at approval-required with a real peer-link pairing code
        const benCode = yield* benPeer.auth.issuePairingCredential({
          access: "approval-required",
          purpose: "peer-link",
        });
        const connectRes = yield* call(`${base}/member-peer-links`, "POST", benCookie, {
          url: benPeer.url,
          pairingCode: benCode.credential,
          access: "approval-required",
        });
        expect(connectRes.status).toBe(201);
        const connectPayload = yield* Effect.promise(() => connectRes.json());
        expect(JSON.stringify(connectPayload)).not.toContain(benCode.credential);
        expect(JSON.stringify(connectPayload)).not.toContain("secretReference");
        const benLink = decodeMemberPeerLink(connectPayload);
        expect(benLink).toMatchObject({
          roomId: room.id,
          memberId: benId,
          environmentId: "env-ben-mac",
          label: "benjamins-macbook-pro-2",
          access: "approval-required",
          status: "reachable",
          projects: [{ id: "proj-ben-app", title: "Ben Local App" }],
          providers: [
            {
              id: "codex-ben",
              displayName: "Codex",
              models: [{ id: "gpt-5.1-codex", label: "GPT-5.1 Codex" }],
            },
          ],
        });

        // Verify token is stored in ServerSecretStore and NOT in SQLite
        const [storedRow] = yield* sql<{ secretReference: string }>`
          SELECT secret_reference AS secretReference FROM room_member_peer_links WHERE id = ${benLink.id}`;
        expect(storedRow?.secretReference).toMatch(/^room-member-peer-/);
        const storedSecret = yield* secretStore.get(storedRow!.secretReference);
        expect(Option.isSome(storedSecret)).toBe(true);

        // 4. Isolation: owner and Alice NEVER see Ben's link and get 403 trying to delete it
        expect(
          decodeMemberPeerLinks(
            yield* Effect.promise(async () =>
              (
                await app.handler(
                  new Request(`https://rooms.test${base}/member-peer-links`, {
                    headers: { cookie: ownerCookie },
                  }),
                )
              ).json(),
            ),
          ),
        ).toEqual([]);
        expect(
          decodeMemberPeerLinks(
            yield* Effect.promise(async () =>
              (
                await app.handler(
                  new Request(`https://rooms.test${base}/member-peer-links`, {
                    headers: { cookie: aliceCookie },
                  }),
                )
              ).json(),
            ),
          ),
        ).toEqual([]);
        expect(
          (yield* call(`${base}/member-peer-links/${benLink.id}`, "DELETE", ownerCookie)).status,
        ).toBe(403);
        expect(
          (yield* call(`${base}/member-peer-links/${benLink.id}`, "DELETE", aliceCookie)).status,
        ).toBe(403);

        // 5. Ben creates @ben-codex (rejects ceiling above link access, succeeds at approval_required)
        expect(
          (yield* call(`${base}/agents`, "POST", benCookie, {
            sourceKind: "peer_provider",
            handle: "ben-codex",
            displayName: "Ben · Codex",
            model: "gpt-5.1-codex",
            environmentId: "env-ben-mac",
            remoteProjectId: "proj-ben-app",
            providerInstanceId: "codex-ben",
            runtimeModeCeiling: "auto",
          })).status,
        ).toBe(400);

        const addAgentRes = yield* call(`${base}/agents`, "POST", benCookie, {
          sourceKind: "peer_provider",
          handle: "ben-codex",
          displayName: "Ben · Codex",
          model: "gpt-5.1-codex",
          environmentId: "env-ben-mac",
          remoteProjectId: "proj-ben-app",
          providerInstanceId: "codex-ben",
          runtimeModeCeiling: "approval_required",
        });
        expect(addAgentRes.status).toBe(201);
        const benAgent = decodeAgent(yield* Effect.promise(() => addAgentRes.json()));
        expect(benAgent).toMatchObject({
          ownerMemberId: benId,
          handle: "ben-codex",
          sourceKind: "peer_provider",
          environmentId: "env-ben-mac",
          remoteProjectId: "proj-ben-app",
          runtimeModeCeiling: "approval_required",
        });

        // Visibility isolation: ONLY Ben sees @ben-codex in GET /:roomId/agents and GET /:roomId
        expect(
          decodeAgents(
            yield* Effect.promise(async () =>
              (
                await app.handler(
                  new Request(`https://rooms.test${base}/agents`, {
                    headers: { cookie: benCookie },
                  }),
                )
              ).json(),
            ),
          ).map((agent) => agent.handle),
        ).toEqual(["ben-codex"]);
        expect(
          decodeAgents(
            yield* Effect.promise(async () =>
              (
                await app.handler(
                  new Request(`https://rooms.test${base}/agents`, {
                    headers: { cookie: ownerCookie },
                  }),
                )
              ).json(),
            ),
          ),
        ).toEqual([]);
        expect(
          decodeAgents(
            yield* Effect.promise(async () =>
              (
                await app.handler(
                  new Request(`https://rooms.test${base}/agents`, {
                    headers: { cookie: aliceCookie },
                  }),
                )
              ).json(),
            ),
          ),
        ).toEqual([]);

        // Owner and Alice get 403 trying to toggle or delete Ben's peer agent
        expect(
          (yield* call(`${base}/agents/${benAgent.id}`, "PATCH", ownerCookie, { enabled: false }))
            .status,
        ).toBe(403);
        expect((yield* call(`${base}/agents/${benAgent.id}`, "DELETE", ownerCookie)).status).toBe(
          403,
        );
        expect(
          (yield* call(`${base}/agents/${benAgent.id}`, "PATCH", aliceCookie, { enabled: false }))
            .status,
        ).toBe(403);
        expect((yield* call(`${base}/agents/${benAgent.id}`, "DELETE", aliceCookie)).status).toBe(
          403,
        );

        // 6. Open SSE stream as owner (Monroe) to observe shared replies
        const ownerSse = yield* call(`${chat}/stream?after=0`, "GET", ownerCookie);
        ownerSseReader = ownerSse.body!.getReader();
        const decoder = new TextDecoder();
        const events: RoomStreamEvent[] = [];
        let buffer = "";
        const readUntil = (predicate: (event: RoomStreamEvent) => boolean) =>
          Effect.promise(async () => {
            while (!events.some(predicate)) {
              const { value, done } = await ownerSseReader!.read();
              if (done) throw new Error("Stream ended early");
              buffer += decoder.decode(value, { stream: true });
              const frames = buffer.split("\n\n");
              buffer = frames.pop()!;
              for (const frame of frames) {
                if (frame.startsWith("data: ")) {
                  events.push(decodeEvent(JSON.parse(frame.slice(6))));
                }
              }
            }
            return events.find(predicate)!;
          });

        const post = (cookie: string, bodyMarkdown: string, clientRequestId: string) =>
          call(`${chat}/messages`, "POST", cookie, { bodyMarkdown, clientRequestId }).pipe(
            Effect.flatMap((res) => Effect.promise(() => res.json())),
            Effect.map(decodeMessage),
          );

        // Owner and Alice mentioning @ben-codex must NOT invoke Ben's Mac
        yield* post(ownerCookie, "@ben-codex hello from host", "host-blocked");
        yield* post(aliceCookie, "@ben-codex hello from alice", "alice-blocked");
        expect(launchCount).toBe(0);
        expect(sendCount).toBe(0);

        // Ben mentions @ben-codex -> launches ONE thread, sends channel history, posts reply to shared channel
        const benAsk1 = yield* post(benCookie, "@ben-codex summarize the thread", "ben-ask-1");
        const reply1 = yield* readUntil(
          (event) =>
            event.type === "message" &&
            event.message.authorKind === "agent" &&
            event.message.replyToMessageId === benAsk1.id,
        );
        expect(reply1).toMatchObject({
          message: {
            authorNameSnapshot: "Ben · Codex",
            bodyMarkdown: "Ben Codex reply #1",
            linkedEnvironmentId: "env-ben-mac",
            linkedThreadId: "ben-remote-thread-1",
            linkedRunId: "ben-run-1",
          },
        });
        expect(launchCount).toBe(1);
        expect(sentPrompts[0]!.message).toContain("[Host] @ben-codex hello from host");
        expect(sentPrompts[0]!.message).toContain("[Alice] @ben-codex hello from alice");
        expect(
          sentPrompts[0]!.message.endsWith("Ben asks you:\n@ben-codex summarize the thread"),
        ).toBe(true);
        expect(hostPeerMcpCalls).toBe(0);

        // Verify all MCP calls on Ben's Mac carried fenced peerLink + approval-required mode limit
        expect(observedModes.length).toBeGreaterThan(0);
        for (const callInfo of observedModes) {
          expect(callInfo.linked).toBe(true);
          expect(callInfo.access).toBe("approval-required");
          expect(callInfo.runtimeMode).toBe("approval-required");
        }

        // Incremental history on second turn in same channel reuses the single remote thread
        yield* post(ownerCookie, "Look at the billing parser next.", "host-context-2");
        const benAsk2 = yield* post(benCookie, "@ben-codex check what Host said", "ben-ask-2");
        const reply2 = yield* readUntil(
          (event) =>
            event.type === "message" &&
            event.message.authorKind === "agent" &&
            event.message.replyToMessageId === benAsk2.id,
        );
        expect(reply2).toMatchObject({
          message: {
            bodyMarkdown: "Ben Codex reply #2",
            linkedThreadId: "ben-remote-thread-1",
            linkedRunId: "ben-run-2",
          },
        });
        expect(launchCount).toBe(1);
        expect(sentPrompts[1]!.threadId).toBe("ben-remote-thread-1");
        expect(sentPrompts[1]!.message).toContain("[Host] Look at the billing parser next.");
        expect(sentPrompts[1]!.message).not.toContain("hello from host");
        expect(sentPrompts[1]!.message).not.toContain("Ben Codex reply #1");

        // RoomsWork checks Ben's member peer link (not host PeerLinks) and hides Ben's machine from owner
        const benWork = decodeWorkSnapshot(
          yield* Effect.promise(async () =>
            (
              await app.handler(
                new Request(`https://rooms.test${base}/work`, { headers: { cookie: benCookie } }),
              )
            ).json(),
          ),
        );
        expect(benWork.needsYou.availability).toBe("live");
        expect(hostPeerListCalls).toBe(0);
        const ownerWork = decodeWorkSnapshot(
          yield* Effect.promise(async () =>
            (
              await app.handler(
                new Request(`https://rooms.test${base}/work`, { headers: { cookie: ownerCookie } }),
              )
            ).json(),
          ),
        );
        const benTurnForOwner = ownerWork.items.find((item) => item.agentHandle === "ben-codex");
        expect(benTurnForOwner).toMatchObject({
          canOpenThread: false,
          threadId: null,
          environmentId: null,
        });

        // 7. Disconnect cleans up secret, revokes remote peer session, disables agent & clears bindings
        expect((yield* benPeer.linkedSessions).length).toBe(1);
        expect(
          (yield* call(`${base}/member-peer-links/${benLink.id}`, "DELETE", benCookie)).status,
        ).toBe(204);
        expect(Option.isNone(yield* secretStore.get(storedRow!.secretReference))).toBe(true);
        expect((yield* benPeer.linkedSessions).length).toBe(0);
        const [disabledAgent] = yield* sql<{ disabledAt: string | null }>`
          SELECT disabled_at AS disabledAt FROM room_agents WHERE id = ${benAgent.id}`;
        expect(disabledAgent?.disabledAt).not.toBeNull();
        expect(
          yield* sql`SELECT * FROM room_peer_thread_bindings WHERE agent_id = ${benAgent.id}`,
        ).toEqual([]);
        // Cannot re-enable while disconnected
        expect(
          (yield* call(`${base}/agents/${benAgent.id}`, "PATCH", benCookie, { enabled: true }))
            .status,
        ).toBe(400);
        yield* post(benCookie, "@ben-codex should stay silent", "ben-after-disconnect");
        expect(sendCount).toBe(2);

        // 8. Reconnect with a plain pairing code, re-enable, run a fresh fenced thread, then revoke member
        const relinkCode = yield* benPeer.auth.issuePairingCredential();
        const relinkRes = yield* call(`${base}/member-peer-links`, "POST", benCookie, {
          url: benPeer.url,
          pairingCode: relinkCode.credential,
        });
        expect(relinkRes.status).toBe(201);
        const relinked = decodeMemberPeerLink(yield* Effect.promise(() => relinkRes.json()));
        const [relinkRow] = yield* sql<{ secretReference: string }>`
          SELECT secret_reference AS secretReference FROM room_member_peer_links WHERE id = ${relinked.id}`;
        expect(Option.isSome(yield* secretStore.get(relinkRow!.secretReference))).toBe(true);
        expect(
          (yield* call(`${base}/agents/${benAgent.id}`, "PATCH", benCookie, { enabled: true }))
            .status,
        ).toBe(204);
        const benAsk3 = yield* post(benCookie, "@ben-codex back online", "ben-ask-3");
        yield* readUntil(
          (event) =>
            event.type === "message" &&
            event.message.authorKind === "agent" &&
            event.message.replyToMessageId === benAsk3.id,
        );
        expect(launchCount).toBe(2);

        // Owner revokes Ben -> cleans up member peer link, secret, remote session, and disables agent
        expect((yield* call(`${base}/members/${benId}`, "DELETE", ownerCookie)).status).toBe(204);
        expect(Option.isNone(yield* secretStore.get(relinkRow!.secretReference))).toBe(true);
        expect((yield* benPeer.linkedSessions).length).toBe(0);
        expect(yield* sql`SELECT * FROM room_member_peer_links WHERE member_id = ${benId}`).toEqual(
          [],
        );
        const [revokedAgent] = yield* sql<{ disabledAt: string | null }>`
          SELECT disabled_at AS disabledAt FROM room_agents WHERE id = ${benAgent.id}`;
        expect(revokedAgent?.disabledAt).not.toBeNull();
        expect((yield* call(`${base}/member-peer-links`, "GET", benCookie)).status).toBe(403);
        expect(hostPeerMcpCalls).toBe(0);
      }),
    ),
);
