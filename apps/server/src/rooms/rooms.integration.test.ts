import * as EffectNodeCrypto from "@effect/platform-node/NodeCrypto";
import * as NodeServices from "@effect/platform-node/NodeServices";
import {
  ROOM_ACCOUNT_COOKIE,
  Room,
  RoomAgent,
  RoomAuthSession,
  RoomAuthStartResult,
  RoomChannel,
  RoomMember,
  RoomMessage,
  RoomStreamEvent,
} from "@t3tools/contracts";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Redacted from "effect/Redacted";
import * as Schema from "effect/Schema";
import * as Stream from "effect/Stream";
import * as SqlClient from "effect/sql/SqlClient";
import { HttpRouter, HttpServerRequest, HttpServerResponse } from "effect/http";
import { expect, it } from "@effect/vitest";
import { vi } from "vite-plus/test";

import { EnvironmentAuth, layer as authLayer } from "../auth/EnvironmentAuth.ts";
import * as ServerSecretStore from "../auth/ServerSecretStore.ts";
import * as ServerConfig from "../config.ts";
import * as ServerEnvironment from "../environment/ServerEnvironment.ts";
import { DispatchModeLimit } from "../orchestration-v2/DispatchModeLimit.ts";
import * as Orchestrator from "../orchestration-v2/Orchestrator.ts";
import { PeerLinks } from "../peer/PeerLinks.ts";
import { PeerMcpClient } from "../peer/PeerMcpClient.ts";
import * as SqlitePersistence from "../persistence/Sqlite.ts";
import * as ManagedPolicy from "../policy/ManagedPolicy.ts";
import { ProviderInstanceRegistry } from "../provider/ProviderInstanceRegistry.ts";
import { ensureRoomsSchema } from "./RoomsSchema.ts";
import * as RoomsHttp from "./http.ts";

class MockPeerError extends Schema.TaggedError<MockPeerError>()("MockPeerError", {
  message: Schema.String,
}) {}

const inviteResult = Schema.decodeUnknownSync(
  Schema.Struct({
    id: Schema.String,
    token: Schema.String,
    path: Schema.String,
  }),
);
const redeemResult = Schema.decodeUnknownSync(Schema.Struct({ memberId: Schema.String }));
const cursorResult = Schema.decodeUnknownSync(Schema.Struct({ lastReadSeq: Schema.Number }));
const decodeRoomDetails = Schema.decodeUnknownSync(
  Schema.Struct({
    room: Room,
    member: RoomMember,
    channels: Schema.Array(RoomChannel),
    agents: Schema.Array(RoomAgent),
    unread: Schema.Array(Schema.String),
  }),
);
const decodeRoom = Schema.decodeUnknownSync(Room);
const decodeChannel = Schema.decodeUnknownSync(RoomChannel);
const decodeAgent = Schema.decodeUnknownSync(RoomAgent);
const decodeMessage = Schema.decodeUnknownSync(RoomMessage);
const decodeEvent = Schema.decodeUnknownSync(RoomStreamEvent);
const decodeAuthSession = Schema.decodeUnknownSync(RoomAuthSession);
const decodeAuthStartResult = Schema.decodeUnknownSync(RoomAuthStartResult);

const devToken = "rooms-integration-dev-token";
const config = Layer.effect(
  ServerConfig.ServerConfig,
  Effect.map(ServerConfig.ServerConfig, (current) => ({
    ...current,
    mode: "web" as const,
    devUrl: new URL("https://rooms.test"),
    devAuthToken: Redacted.make(devToken),
  })),
).pipe(Layer.provide(ServerConfig.layerTest(process.cwd(), { prefix: "t3-rooms-test-" })));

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

const ownerGate = (path: "/ws" | "/mcp") =>
  HttpRouter.add(
    "GET",
    path,
    Effect.gen(function* () {
      const auth = yield* EnvironmentAuth;
      const request = yield* HttpServerRequest.HttpServerRequest;
      const allowed = yield* (
        path === "/ws"
          ? auth.authenticateWebSocketUpgrade(request, "rpc").pipe(Effect.as(true))
          : auth.authenticateMcpClient(request).pipe(Effect.as(true))
      ).pipe(Effect.orElseSucceed(() => false));
      return HttpServerResponse.empty({ status: allowed ? 204 : 401 });
    }),
  );

it("connects invited members, enforces own-agent boundaries, streams chat and agent output, and isolates room cookies", async () => {
  let reachable = true;
  let launches = 0;
  const peerPrompts: string[] = [];
  const peers = Layer.succeed(PeerLinks, {
    enabled: Effect.succeed(true),
    list: Effect.succeed([
      { environmentId: "peer", label: "Build machine", status: "reachable" },
      { environmentId: "offline", label: "Offline machine", status: "reachable" },
    ]),
  } as unknown as PeerLinks["Service"]);
  const peerClient = Layer.succeed(PeerMcpClient, {
    call: ({
      tool,
      environmentId,
      arguments: args,
      success,
    }: Parameters<PeerMcpClient["Service"]["call"]>[0]) =>
      Effect.suspend((): Effect.Effect<unknown, MockPeerError> => {
        expect(success).toBeDefined();
        if (!reachable || environmentId === "offline")
          return Effect.fail(new MockPeerError({ message: "offline" }));
        switch (tool) {
          case "orchestrator_capabilities":
            return Effect.succeed({
              providers: [
                { providerInstanceId: "mock", displayName: "Mock", models: [{ id: "mock" }] },
              ],
            });
          case "t3_project_list":
            return Effect.succeed({ projects: [{ id: "remote", title: "Remote project" }] });
          case "t3_thread_launch":
            launches++;
            expect(args.message).toBeUndefined();
            return Effect.succeed({ threadId: "peer-thread" });
          case "t3_thread_send":
            expect(args.mode).toBe("queue");
            expect(args.threadId).toBe("peer-thread");
            peerPrompts.push(String(args.message));
            return Effect.succeed({ runId: "peer-run" });
          case "t3_thread_wait":
            return Effect.succeed({ timedOut: false, status: "completed" });
          case "t3_thread_read":
            return Effect.succeed({
              items: [{ runId: "peer-run", type: "assistant_message", text: "Peer reply" }],
            });
          default:
            return Effect.fail(new MockPeerError({ message: "unexpected MCP tool" }));
        }
      }),
  } as unknown as PeerMcpClient["Service"]);

  const commands: Array<{
    command: Parameters<Orchestrator.OrchestratorV2Shape["dispatch"]>[0];
    limit: unknown;
  }> = [];
  const sent = () =>
    commands.flatMap(({ command }) => (command.type === "message.dispatch" ? [command] : []));
  const orchestrator = Layer.succeed(Orchestrator.OrchestratorV2, {
    getThreadShell: () => Effect.succeed(null),
    streamStoredEventsFrom: () =>
      Stream.make({
        event: {
          type: "run.updated",
          payload: {
            id: "mock-run",
            userMessageId: sent().at(-1)?.messageId ?? "",
            status: "completed",
          },
        },
      }),
    getThreadProjection: () =>
      Effect.succeed({
        messages: [{ runId: "mock-run", text: "Local reply", role: "assistant", streaming: false }],
      }),
    dispatch: (command: Parameters<Orchestrator.OrchestratorV2Shape["dispatch"]>[0]) =>
      Effect.gen(function* () {
        const limit = yield* DispatchModeLimit;
        commands.push({ command, limit });
        return { sequence: commands.length, storedEvents: [] };
      }),
  } as unknown as Orchestrator.OrchestratorV2Shape);

  const registry = Layer.succeed(ProviderInstanceRegistry, {
    listInstances: Effect.succeed([
      {
        instanceId: "mock",
        driverKind: "codex",
        enabled: true,
        snapshot: {
          getSnapshot: Effect.succeed({ auth: { status: "authenticated" }, models: [] }),
        },
      },
    ]),
  } as unknown as ProviderInstanceRegistry["Service"]);

  const environments = authLayer.pipe(
    Layer.provide(ManagedPolicy.layerTest()),
    Layer.provide(ServerEnvironment.layerIdentity),
  );
  const app = HttpRouter.toWebHandler(
    Layer.mergeAll(
      RoomsHttp.layer,
      Layer.mergeAll(login, ownerGate("/ws"), ownerGate("/mcp")).pipe(
        HttpRouter.provideRequest(environments),
      ),
    ).pipe(
      Layer.provide(Layer.mergeAll(orchestrator, registry, environments, peers, peerClient)),
      Layer.provide(Layer.mergeAll(SqlitePersistence.layerMemory, ServerSecretStore.layer)),
      Layer.provide(config),
      Layer.provide(Layer.mergeAll(NodeServices.layer, EffectNodeCrypto.layer)),
    ),
    { disableLogger: true },
  );

  const fetchMock = vi.fn(async (request: Parameters<typeof fetch>[0], init?: RequestInit) => {
    expect(String(request)).toBe("https://mock.test/v1/chat/completions");
    expect(new Headers(init?.headers).get("authorization")).toBe("Bearer fake-test-key");
    const body = JSON.parse(String(init?.body));
    expect(body.messages.at(-1).content).toBe("@bot reply");
    return new Response(
      [
        'data: {"choices":[{"delta":{"content":"SDK "}}]}',
        'data: {"choices":[{"delta":{"content":"reply"}}]}',
        "data: [DONE]",
      ].join("\n\n") + "\n\n",
      { headers: { "content-type": "text/event-stream" } },
    );
  });
  vi.stubGlobal("fetch", fetchMock);

  const call = (path: string, method = "GET", cookie?: string, body?: unknown) =>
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
    );
  const cookieFrom = (response: Response) => response.headers.get("set-cookie")!.split(";")[0]!;
  let reader: ReadableStreamDefaultReader<Uint8Array> | undefined;

  try {
    const owner = cookieFrom(await call("/test-login", "POST"));
    const roomResponse = await call("/api/rooms", "POST", owner, {
      slug: "test",
      name: "Test",
      projectId: "project",
    });
    expect(roomResponse.status).toBe(201);
    const room = decodeRoom(await roomResponse.json());
    expect(await (await call("/api/rooms", "GET", owner)).json()).toHaveLength(1);

    const path = `/api/rooms/${room.id}`;
    const ownerDetails = decodeRoomDetails(await (await call(path, "GET", owner)).json());
    expect(ownerDetails.channels).toEqual([expect.objectContaining({ slug: "general" })]);
    const ownerMemberId = ownerDetails.member.id;

    const channel = decodeChannel(
      await (
        await call(`${path}/channels`, "POST", owner, { slug: "build", name: "Build" })
      ).json(),
    );
    const chat = `${path}/channels/${channel.id}`;

    const createInvite = async (body: unknown) =>
      inviteResult(await (await call(`${path}/invites`, "POST", owner, body)).json());
    const invite = await createInvite({ role: "member", maxUses: 2, label: "Team" });
    expect(invite.path).toBe(`/room/${room.id}#invite=${invite.token}`);
    expect(await (await call(`${path}/people`, "GET", owner)).json()).toMatchObject({
      invites: expect.arrayContaining([expect.objectContaining({ label: "Team" })]),
    });

    const redeem = (displayName: string) =>
      call("/api/rooms/redeem", "POST", undefined, { token: invite.token, displayName });
    const first = await redeem("Alice");
    const alice = cookieFrom(first);
    const { memberId: aliceId } = redeemResult(await first.json());
    expect(first.headers.get("set-cookie")).toMatch(/HttpOnly/i);
    expect(first.headers.get("set-cookie")).toMatch(/Secure/i);
    const second = await redeem("Bob");
    const bob = cookieFrom(second);
    const { memberId: bobId } = redeemResult(await second.json());
    expect((await redeem("Over limit")).status).toBe(403);

    // Cookie & origin isolation
    expect((await call("/ws", "GET", alice)).status).toBe(401);
    expect((await call("/mcp", "GET", alice)).status).toBe(401);
    expect((await call("/api/rooms", "GET", alice)).status).toBe(403);
    expect(
      (await call("/api/rooms", "POST", alice, { name: "Forbidden", slug: "forbidden" })).status,
    ).toBe(403);
    expect((await call(`${path}/peer-providers`, "GET", alice)).status).toBe(403);
    expect(
      (
        await app.handler(
          new Request(`https://rooms.test${chat}/messages`, {
            method: "POST",
            headers: { cookie: alice, origin: "https://elsewhere.test" },
            body: JSON.stringify({ bodyMarkdown: "csrf", clientRequestId: "csrf" }),
          }),
        )
      ).status,
    ).toBe(403);

    expect(await (await call(`${path}/peer-providers`, "GET", owner)).json()).toEqual([
      expect.objectContaining({ environmentId: "peer", status: "reachable" }),
      expect.objectContaining({ environmentId: "offline", status: "unreachable" }),
    ]);

    const spare = await createInvite({ role: "viewer" });
    expect((await call(`${path}/invites/${spare.id}`, "DELETE", owner)).status).toBe(204);
    expect(
      (
        await call("/api/rooms/redeem", "POST", undefined, {
          token: spare.token,
          displayName: "Revoked",
        })
      ).status,
    ).toBe(403);

    // Room-shared BYOK agent (owner)
    const sharedByokResponse = await call(`${path}/agents`, "POST", owner, {
      sourceKind: "byok_openai",
      handle: "bot",
      displayName: "Bot",
      model: "mock",
      apiKey: "fake-test-key",
      baseURL: "https://mock.test/v1",
    });
    expect(sharedByokResponse.status).toBe(201);
    const sharedByokPayload = await sharedByokResponse.json();
    expect(JSON.stringify(sharedByokPayload)).not.toContain("fake-test-key");
    const sharedByok = decodeAgent(sharedByokPayload);
    expect(sharedByok.sourceKind).toBe("byok_openai");
    expect(sharedByok.ownerMemberId).toBeNull();

    // Non-owner cannot add provider agents or custom baseURL BYOK agents
    expect(
      (
        await call(`${path}/agents`, "POST", alice, {
          sourceKind: "local_provider",
          handle: "alice-local",
          displayName: "Alice Local",
          model: "mock",
          providerInstanceId: "mock",
        })
      ).status,
    ).toBe(403);
    expect(
      (
        await call(`${path}/agents`, "POST", alice, {
          sourceKind: "byok_openai",
          handle: "alice-custom",
          displayName: "Alice Custom",
          model: "mock",
          apiKey: "secret",
          baseURL: "https://evil.test/v1",
        })
      ).status,
    ).toBe(403);

    // Owner adds local provider agent -> owned by ownerMemberId, hidden from Alice & Bob
    const localResponse = await call(`${path}/agents`, "POST", owner, {
      sourceKind: "local_provider",
      handle: "local",
      displayName: "Local",
      model: "mock",
      providerInstanceId: "mock",
    });
    expect(localResponse.status).toBe(201);
    const localAgent = decodeAgent(await localResponse.json());
    expect(localAgent.ownerMemberId).toBe(ownerMemberId);

    // Alice adds personal BYOK agent (personal forced true even if personal: false is sent)
    const personalResponse = await call(`${path}/agents`, "POST", alice, {
      sourceKind: "byok_openai",
      handle: "personal",
      displayName: "Personal",
      model: "example",
      apiKey: "alice-secret-key",
      personal: false,
    });
    expect(personalResponse.status).toBe(201);
    const personalAgent = decodeAgent(await personalResponse.json());
    expect(personalAgent.ownerMemberId).toBe(aliceId);

    // Visibility isolation: each member sees only room-shared agents + their own agents
    expect(
      decodeRoomDetails(await (await call(path, "GET", owner)).json()).agents.map((a) => a.handle),
    ).toEqual(["bot", "local"]);
    expect(
      decodeRoomDetails(await (await call(path, "GET", alice)).json()).agents.map((a) => a.handle),
    ).toEqual(["bot", "personal"]);
    expect(
      decodeRoomDetails(await (await call(path, "GET", bob)).json()).agents.map((a) => a.handle),
    ).toEqual(["bot"]);

    // Chat, idempotency, and read cursors
    const post = async (cookie: string, bodyMarkdown: string, clientRequestId: string) =>
      decodeMessage(
        await (
          await call(`${chat}/messages`, "POST", cookie, { bodyMarkdown, clientRequestId })
        ).json(),
      );
    const hello = await post(alice, "Hello", "one");
    expect(await post(alice, "Hello", "one")).toEqual(hello);
    expect((await post(bob, "Hi", "one")).seq).toBe(2);
    expect(
      cursorResult(await (await call(`${chat}/read`, "POST", bob, { lastReadSeq: 99 })).json())
        .lastReadSeq,
    ).toBe(2);
    expect(cursorResult(await (await call(`${chat}/read`, "GET", bob)).json()).lastReadSeq).toBe(2);
    expect(decodeRoomDetails(await (await call(path, "GET", bob)).json()).unread).toEqual([]);
    expect(decodeRoomDetails(await (await call(path, "GET", alice)).json()).unread).toEqual([
      channel.id,
    ]);
    expect(fetchMock).not.toHaveBeenCalled();
    expect(commands).toEqual([]);

    // SSE stream
    const sse = await call(`${chat}/stream?after=2`, "GET", bob);
    expect(sse.headers.get("content-type")).toContain("text/event-stream");
    reader = sse.body!.getReader();
    const decoder = new TextDecoder();
    const events: RoomStreamEvent[] = [];
    let buffer = "";
    const readUntil = async (predicate: (event: RoomStreamEvent) => boolean) => {
      while (!events.some(predicate)) {
        const { value, done } = await reader!.read();
        if (done) throw new Error("Stream ended early.");
        buffer += decoder.decode(value, { stream: true });
        const frames = buffer.split("\n\n");
        buffer = frames.pop()!;
        for (const frame of frames) {
          if (frame.startsWith("data: ")) events.push(decodeEvent(JSON.parse(frame.slice(6))));
        }
      }
      return events.find(predicate);
    };

    // Shared BYOK agent responds to Alice
    const mentioned = await post(alice, "@bot reply", "two");
    const sharedReply = await readUntil(
      (event) => event.type === "message" && event.message.bodyMarkdown === "SDK reply",
    );
    expect(sharedReply).toMatchObject({
      message: { authorNameSnapshot: "Bot" },
    });
    expect(
      events.some(
        (event) => event.type === "agent.delta" && event.replyToMessageId === mentioned.id,
      ),
    ).toBe(true);

    // Non-owner (Bob) CANNOT invoke owner's @local agent, and neither Bob nor owner can invoke Alice's @personal agent
    const beforeBlocked = fetchMock.mock.calls.length;
    await post(bob, "@local should not run", "blocked-local");
    await post(bob, "@personal should not run", "blocked-personal-bob");
    await post(owner, "@personal should not run", "blocked-personal-owner");

    // Alice invokes her own @personal BYOK agent -> succeeds and gets "Personal · Personal BYOK" badge
    fetchMock.mockImplementationOnce(async (url, init) => {
      expect(String(url)).toBe("https://api.openai.com/v1/chat/completions");
      expect(new Headers(init?.headers).get("authorization")).toBe("Bearer alice-secret-key");
      return new Response(
        'data: {"choices":[{"delta":{"content":"Personal reply"}}]}\n\ndata: [DONE]\n\n',
        { headers: { "content-type": "text/event-stream" } },
      );
    });
    const personalPrompt = await post(alice, "@personal reply", "alice-personal");
    const personalReply = await readUntil(
      (event) =>
        event.type === "message" &&
        event.message.replyToMessageId === personalPrompt.id &&
        event.message.bodyMarkdown === "Personal reply",
    );
    expect(personalReply).toMatchObject({
      message: { authorNameSnapshot: "Personal · Personal BYOK" },
    });
    expect(fetchMock.mock.calls.length).toBe(beforeBlocked + 1);
    expect(commands).toEqual([]);

    // Owner invokes owner's @local agent -> succeeds and receives earlier channel context
    await post(owner, "@local run", "owner-local-1");
    const localReply = await readUntil(
      (event) =>
        event.type === "message" &&
        event.message.linkedRunId === "mock-run" &&
        event.message.bodyMarkdown === "Local reply",
    );
    expect(localReply).toMatchObject({
      message: { authorNameSnapshot: "Local" },
    });
    expect(commands.map(({ command }) => command.type)).toEqual([
      "thread.create",
      "message.dispatch",
    ]);
    expect(commands.map(({ limit }) => limit)).toEqual(
      commands.map(() => ({ runtimeMode: "approval-required", interactionMode: "default" })),
    );

    await post(alice, "The invoice total looks wrong", "three");
    const followUp = await post(owner, "@local check what Alice said", "owner-local-2");
    await readUntil(
      (event) =>
        event.type === "message" &&
        event.message.replyToMessageId === followUp.id &&
        event.message.bodyMarkdown === "Local reply",
    );
    const [firstTurn, secondTurn] = sent();
    expect(firstTurn!.text).toContain("[Alice] Hello\n[Bob] Hi\n");
    expect(firstTurn!.text).toContain("[Bot, agent] SDK reply");
    expect(firstTurn!.text.endsWith("Host asks you:\n@local run")).toBe(true);
    expect(secondTurn!.text).toContain("[Local, agent] Local reply\n[Alice] The invoice total");
    expect(secondTurn!.text).not.toContain("Started a T3 Code turn.");

    // Agent management permissions:
    // Shared BYOK: owner can disable/delete, Bob cannot
    const sharedPath = `${path}/agents/${sharedByok.id}`;
    expect((await call(sharedPath, "PATCH", bob, { enabled: false })).status).toBe(403);
    expect((await call(sharedPath, "DELETE", bob)).status).toBe(403);
    expect((await call(sharedPath, "PATCH", owner, { enabled: false })).status).toBe(204);
    await readUntil((event) => event.type === "room.changed");
    expect(decodeRoomDetails(await (await call(path, "GET", bob)).json()).agents).toEqual([]);
    expect(decodeRoomDetails(await (await call(path, "GET", owner)).json()).agents).toContainEqual(
      expect.objectContaining({ id: sharedByok.id, disabledAt: expect.any(String) }),
    );
    expect((await call(sharedPath, "DELETE", owner)).status).toBe(204);

    // Personal BYOK: owner and Bob cannot disable/delete Alice's agent; Alice can
    const personalPath = `${path}/agents/${personalAgent.id}`;
    expect((await call(personalPath, "PATCH", owner, { enabled: false })).status).toBe(403);
    expect((await call(personalPath, "DELETE", owner)).status).toBe(403);
    expect((await call(personalPath, "PATCH", bob, { enabled: false })).status).toBe(403);
    expect((await call(personalPath, "PATCH", alice, { enabled: false })).status).toBe(204);
    expect((await call(personalPath, "DELETE", alice)).status).toBe(204);

    // Peer provider agent: owner-only creation & invocation, single thread, incremental history
    const peerInput = {
      sourceKind: "peer_provider",
      handle: "remote",
      displayName: "Remote",
      model: "mock",
      environmentId: "peer",
      remoteProjectId: "remote",
      providerInstanceId: "mock",
    };
    expect((await call(`${path}/agents`, "POST", bob, peerInput)).status).toBe(403);
    expect(
      (
        await call(`${path}/agents`, "POST", owner, {
          ...peerInput,
          runtimeModeCeiling: "read_only",
        })
      ).status,
    ).toBe(400);
    const peerResponse = await call(`${path}/agents`, "POST", owner, peerInput);
    expect(peerResponse.status).toBe(201);
    const peerAgent = decodeAgent(await peerResponse.json());
    expect(peerAgent).toMatchObject({
      ownerMemberId,
      environmentId: "peer",
      remoteProjectId: "remote",
      runtimeModeCeiling: "approval_required",
    });

    // Bob cannot see or invoke owner's peer agent
    expect(
      decodeRoomDetails(await (await call(path, "GET", bob)).json()).agents.some(
        (agent) => agent.id === peerAgent.id,
      ),
    ).toBe(false);
    await post(bob, "@remote should not run", "blocked-peer-bob");

    for (const requestId of ["peer-first", "peer-second", "peer-unavailable"]) {
      reachable = requestId !== "peer-unavailable";
      const asked = await post(owner, "@remote reply", requestId);
      const final = await readUntil(
        (event) =>
          event.type === "message" &&
          event.message.authorKind === "agent" &&
          event.message.replyToMessageId === asked.id,
      );
      expect(final).toMatchObject({
        message: reachable
          ? {
              authorNameSnapshot: "Remote",
              bodyMarkdown: "Peer reply",
              linkedEnvironmentId: "peer",
              linkedThreadId: "peer-thread",
              linkedRunId: "peer-run",
            }
          : { bodyMarkdown: "The linked machine is unavailable or refused this turn." },
      });
    }
    expect(launches).toBe(1);
    expect(peerPrompts[0]).toContain("[Alice] The invoice total looks wrong");
    expect(peerPrompts[1]).toBe("Host asks you:\n@remote reply");
    reachable = true;
    const retried = await post(owner, "@remote again", "peer-retried");
    await readUntil(
      (event) => event.type === "message" && event.message.replyToMessageId === retried.id,
    );
    expect(peerPrompts[2]).toContain("[Host] @remote reply\n\nHost asks you:\n@remote again");

    // Deleting a peer agent with thread bindings succeeds cleanly
    expect((await call(`${path}/agents/${peerAgent.id}`, "DELETE", owner)).status).toBe(204);

    // Role update: promote Bob to admin -> can add room-shared preset BYOK, cannot use custom baseURL
    expect((await call(`${path}/members/${bobId}`, "PATCH", owner, { role: "admin" })).status).toBe(
      204,
    );
    const adminShared = await call(`${path}/agents`, "POST", bob, {
      sourceKind: "byok_openai",
      handle: "admin-shared",
      displayName: "Admin Shared",
      model: "gpt-4o",
      apiKey: "admin-key",
      personal: false,
    });
    expect(adminShared.status).toBe(201);
    expect(decodeAgent(await adminShared.json()).ownerMemberId).toBeNull();

    // Demote Bob to viewer & revoke Alice
    expect(
      (await call(`${path}/members/${bobId}`, "PATCH", owner, { role: "viewer" })).status,
    ).toBe(204);
    expect(
      (await call(`${chat}/messages`, "POST", bob, { bodyMarkdown: "no", clientRequestId: "v" }))
        .status,
    ).toBe(403);
    expect((await call(`${path}/members/${aliceId}`, "DELETE", owner)).status).toBe(204);
    expect((await call(path, "GET", alice)).status).toBe(403);
  } finally {
    await reader?.cancel();
    vi.unstubAllGlobals();
    await app.dispose();
  }
});

it.effect("upgrades a legacy room_agents table to owner_member_id without losing agents", () =>
  Effect.gen(function* () {
    const sql = yield* SqlClient.SqlClient;
    yield* sql`CREATE TABLE rooms_schema_migrations (
      id INTEGER PRIMARY KEY,
      name TEXT NOT NULL,
      applied_at TEXT NOT NULL
    )`;
    yield* sql`INSERT INTO rooms_schema_migrations (id, name, applied_at) VALUES
      (1, 'RoomsBaseSchema', '2026-12-01T00:00:00.000Z'),
      (2, 'RoomAgentsDropOwnerSourceCheck', '2026-12-01T00:00:00.000Z')`;
    yield* sql`CREATE TABLE rooms (
      id TEXT PRIMARY KEY,
      slug TEXT NOT NULL UNIQUE,
      name TEXT NOT NULL,
      description TEXT NOT NULL,
      owner_subject TEXT NOT NULL,
      project_id TEXT,
      allow_member_files INTEGER NOT NULL DEFAULT 1,
      visibility TEXT NOT NULL DEFAULT 'invite_only',
      created_at TEXT NOT NULL,
      archived_at TEXT
    )`;
    yield* sql`CREATE TABLE room_members (
      id TEXT PRIMARY KEY,
      room_id TEXT NOT NULL REFERENCES rooms(id),
      user_id TEXT,
      display_name TEXT NOT NULL,
      avatar_color TEXT,
      role TEXT NOT NULL,
      session_token_hash TEXT UNIQUE,
      invited_by TEXT,
      joined_at TEXT NOT NULL,
      revoked_at TEXT
    )`;
    yield* sql`CREATE TABLE room_agents (
      id TEXT PRIMARY KEY,
      room_id TEXT NOT NULL REFERENCES rooms(id),
      owner_user_id TEXT,
      handle TEXT NOT NULL,
      display_name TEXT NOT NULL,
      accent_color TEXT,
      source_kind TEXT NOT NULL,
      environment_id TEXT,
      remote_project_id TEXT,
      provider_instance_id TEXT,
      model TEXT NOT NULL,
      system_prompt TEXT,
      secret_reference TEXT,
      base_url TEXT,
      runtime_mode_ceiling TEXT NOT NULL,
      allow_member_invoke INTEGER NOT NULL,
      added_by TEXT NOT NULL,
      disabled_at TEXT,
      UNIQUE (room_id, handle)
    )`;
    yield* sql`INSERT INTO rooms (id, slug, name, description, owner_subject, created_at)
      VALUES ('r1', 'legacy', 'Legacy', '', 'host', '2026-12-01T00:00:00.000Z')`;
    yield* sql`INSERT INTO room_members (id, room_id, display_name, role, joined_at)
      VALUES ('m-owner', 'r1', 'Host', 'owner', '2026-12-01T00:00:00.000Z'),
             ('m-alice', 'r1', 'Alice', 'member', '2026-12-01T00:00:00.000Z')`;
    yield* sql`INSERT INTO room_agents (
      id, room_id, owner_user_id, handle, display_name, source_kind,
      provider_instance_id, model, runtime_mode_ceiling, allow_member_invoke, added_by
    ) VALUES
      ('a-local', 'r1', NULL, 'local', 'Local', 'local_provider', 'inst', 'm', 'approval_required', 0, 'm-owner'),
      ('a-shared', 'r1', NULL, 'shared', 'Shared', 'byok_openai', NULL, 'm', 'read_only', 1, 'm-owner'),
      ('a-personal', 'r1', 'u-alice', 'personal', 'Personal', 'byok_openai', NULL, 'm', 'read_only', 1, 'm-alice')`;

    yield* ensureRoomsSchema;

    const rows = yield* sql<{ id: string; ownerMemberId: string | null }>`
      SELECT id, owner_member_id AS ownerMemberId FROM room_agents ORDER BY id`;
    expect(rows).toEqual([
      { id: "a-local", ownerMemberId: "m-owner" },
      { id: "a-personal", ownerMemberId: "m-alice" },
      { id: "a-shared", ownerMemberId: null },
    ]);
  }).pipe(Effect.provide(SqlitePersistence.layerMemory)),
);

it.effect(
  "applies WorkOS accounts migration 5 cleanly on a database already at migration 4 (RoomIssueThreads)",
  () =>
    Effect.gen(function* () {
      const sql = yield* SqlClient.SqlClient;
      // Simulate a live fcfdev database already at migrations 1, 3, and 4 (before WorkOS migration 5).
      yield* sql`CREATE TABLE rooms_schema_migrations (
      id INTEGER PRIMARY KEY,
      name TEXT NOT NULL,
      applied_at TEXT NOT NULL
    )`;
      yield* sql`CREATE TABLE rooms (
      id TEXT PRIMARY KEY,
      slug TEXT NOT NULL UNIQUE,
      name TEXT NOT NULL,
      description TEXT NOT NULL,
      owner_subject TEXT NOT NULL,
      project_id TEXT,
      visibility TEXT NOT NULL DEFAULT 'invite_only',
      created_at TEXT NOT NULL,
      archived_at TEXT
    )`;
      yield* sql`CREATE TABLE room_members (
      id TEXT PRIMARY KEY,
      room_id TEXT NOT NULL REFERENCES rooms(id),
      display_name TEXT NOT NULL,
      avatar_color TEXT,
      role TEXT NOT NULL,
      session_token_hash TEXT UNIQUE,
      invited_by TEXT,
      joined_at TEXT NOT NULL,
      revoked_at TEXT
    )`;
      yield* sql`CREATE TABLE room_channels (
      id TEXT PRIMARY KEY,
      room_id TEXT NOT NULL REFERENCES rooms(id),
      slug TEXT NOT NULL,
      name TEXT NOT NULL,
      topic TEXT NOT NULL,
      default_agent_id TEXT,
      position INTEGER NOT NULL,
      created_at TEXT NOT NULL,
      archived_at TEXT,
      UNIQUE (room_id, slug)
    )`;
      yield* sql`CREATE TABLE room_issue_threads (
      id TEXT PRIMARY KEY,
      room_id TEXT NOT NULL REFERENCES rooms(id),
      channel_id TEXT NOT NULL REFERENCES room_channels(id),
      created_by_member_id TEXT NOT NULL REFERENCES room_members(id),
      client_request_id TEXT NOT NULL,
      project_id TEXT NOT NULL,
      target_host TEXT NOT NULL DEFAULT 'local',
      issue_tracker TEXT NOT NULL,
      issue_host TEXT NOT NULL,
      issue_scope TEXT NOT NULL,
      issue_key TEXT NOT NULL,
      issue_url TEXT NOT NULL,
      issue_title TEXT NOT NULL,
      thread_id TEXT NOT NULL,
      command_id TEXT NOT NULL,
      branch TEXT,
      worktree_path TEXT,
      pr_url TEXT,
      pr_number INTEGER,
      pr_state TEXT,
      room_message_id TEXT,
      status TEXT NOT NULL DEFAULT 'starting',
      created_at TEXT NOT NULL,
      updated_at TEXT NOT NULL,
      UNIQUE (room_id, created_by_member_id, client_request_id)
    )`;
      yield* sql`INSERT INTO rooms_schema_migrations (id, name, applied_at) VALUES
      (1, 'RoomsBaseSchema', '2026-12-16T22:59:59.075Z'),
      (3, 'RoomAgentsOwnerMemberId', '2026-12-16T22:59:59.127Z'),
      (4, 'RoomIssueThreads', '2026-12-16T22:59:59.132Z')`;
      yield* sql`INSERT INTO rooms (id, slug, name, description, owner_subject, created_at)
      VALUES ('r-live', 'threadspace', 'ThreadSpace', '', 'host', '2026-12-16T22:59:59.075Z')`;
      yield* sql`INSERT INTO room_members (id, room_id, display_name, role, joined_at)
      VALUES ('m-host', 'r-live', 'Host', 'owner', '2026-12-16T22:59:59.075Z'),
             ('m-ben', 'r-live', 'Ben', 'member', '2026-12-16T23:00:00.000Z')`;

      yield* ensureRoomsSchema;

      const migrations = yield* sql<{ id: number; name: string }>`
      SELECT id, name FROM rooms_schema_migrations ORDER BY id`;
      expect(migrations).toEqual([
        { id: 1, name: "RoomsBaseSchema" },
        { id: 3, name: "RoomAgentsOwnerMemberId" },
        { id: 4, name: "RoomIssueThreads" },
        { id: 5, name: "RoomsWorkOsAccounts" },
      ]);
      const members = yield* sql<{ id: string; displayName: string; userId: string | null }>`
      SELECT id, display_name AS displayName, user_id AS userId FROM room_members ORDER BY id`;
      expect(members).toEqual([
        { id: "m-ben", displayName: "Ben", userId: null },
        { id: "m-host", displayName: "Host", userId: null },
      ]);
      const tables = yield* sql<{ name: string }>`
      SELECT name FROM sqlite_master WHERE type = 'table' AND name IN ('room_users', 'room_user_sessions', 'room_issue_threads') ORDER BY name`;
      expect(tables.map((row) => row.name)).toEqual([
        "room_issue_threads",
        "room_user_sessions",
        "room_users",
      ]);
    }).pipe(Effect.provide(SqlitePersistence.layerMemory)),
);

it("supports env-gated WorkOS AuthKit sign-in, multi-room switching, per-room revocation, and logout", async () => {
  process.env.T3_ROOMS_WORKOS_CLIENT_ID = "client_test_123";
  process.env.T3_ROOMS_WORKOS_API_KEY = "sk_test_123";
  process.env.T3_ROOMS_WORKOS_REDIRECT_URI = "https://rooms.test/api/rooms/auth/callback";

  const peers = Layer.succeed(PeerLinks, {
    enabled: Effect.succeed(false),
    list: Effect.succeed([]),
  } as unknown as PeerLinks["Service"]);
  const peerClient = Layer.succeed(PeerMcpClient, {
    call: () => Effect.fail(new MockPeerError({ message: "unused" })),
  } as unknown as PeerMcpClient["Service"]);
  const orchestrator = Layer.succeed(Orchestrator.OrchestratorV2, {
    streamStoredEventsFrom: () => Stream.empty,
    getThreadProjection: () => Effect.succeed({ messages: [] }),
    dispatch: () => Effect.succeed({ sequence: 1, storedEvents: [] }),
  } as unknown as Orchestrator.OrchestratorV2Shape);
  const registry = Layer.succeed(ProviderInstanceRegistry, {
    listInstances: Effect.succeed([]),
  } as unknown as ProviderInstanceRegistry["Service"]);

  const environments = authLayer.pipe(
    Layer.provide(ManagedPolicy.layerTest()),
    Layer.provide(ServerEnvironment.layerIdentity),
  );
  const app = HttpRouter.toWebHandler(
    Layer.mergeAll(
      RoomsHttp.layer,
      Layer.mergeAll(login, ownerGate("/ws"), ownerGate("/mcp")).pipe(
        HttpRouter.provideRequest(environments),
      ),
    ).pipe(
      Layer.provide(Layer.mergeAll(orchestrator, registry, environments, peers, peerClient)),
      Layer.provide(Layer.mergeAll(SqlitePersistence.layerMemory, ServerSecretStore.layer)),
      Layer.provide(config),
      Layer.provide(Layer.mergeAll(NodeServices.layer, EffectNodeCrypto.layer)),
    ),
    { disableLogger: true },
  );

  const authRequests: Array<Record<string, unknown>> = [];
  const fetchSpy = vi.spyOn(globalThis, "fetch").mockImplementation(async (input, init) => {
    const url = typeof input === "string" ? input : input instanceof URL ? input.href : input.url;
    if (url === "https://api.workos.com/user_management/authenticate") {
      authRequests.push(JSON.parse(String(init?.body ?? "{}")) as Record<string, unknown>);
      return new Response(
        JSON.stringify({
          user: {
            id: "user_workos_1",
            email: "moe@example.com",
            first_name: "Moe",
            last_name: "Khant",
            profile_picture_url: "https://example.com/moe.png",
          },
        }),
        { status: 200, headers: { "content-type": "application/json" } },
      );
    }
    throw new Error(`Unexpected fetch: ${url}`);
  });

  const call = (
    path: string,
    method: "GET" | "POST" | "PATCH" | "DELETE" = "GET",
    cookie?: string,
    body?: unknown,
  ) =>
    app.handler(
      new Request(`https://rooms.test${path}`, {
        method,
        headers: {
          ...(cookie ? { cookie } : {}),
          ...(body === undefined ? {} : { "content-type": "application/json" }),
        },
        ...(body === undefined ? {} : { body: JSON.stringify(body) }),
      }),
    );

  const cookiePair = (response: Response, name: string) =>
    response.headers
      .getSetCookie()
      .find((entry) => entry.startsWith(`${name}=`))
      ?.split(";")[0];

  try {
    // 1. Session reports WorkOS enabled, no signed-in user yet.
    const initialSession = decodeAuthSession(await (await call("/api/rooms/auth/session")).json());
    expect(initialSession).toEqual({ workosEnabled: true, user: null, rooms: [] });

    // Owner creates two rooms and invites.
    const ownerLogin = await call("/test-login", "POST");
    const ownerCookie = ownerLogin.headers.getSetCookie()[0]!.split(";")[0]!;

    const room1 = decodeRoom(
      await (
        await call("/api/rooms", "POST", ownerCookie, { slug: "workos-1", name: "BaoConnect" })
      ).json(),
    );
    const room2 = decodeRoom(
      await (
        await call("/api/rooms", "POST", ownerCookie, { slug: "workos-2", name: "ThreadSpace" })
      ).json(),
    );
    const invite1 = inviteResult(
      await (
        await call(`/api/rooms/${room1.id}/invites`, "POST", ownerCookie, { role: "member" })
      ).json(),
    );
    const invite2 = inviteResult(
      await (
        await call(`/api/rooms/${room2.id}/invites`, "POST", ownerCookie, { role: "member" })
      ).json(),
    );

    // 2. Anonymous redeem is rejected when WorkOS is enabled.
    const anonRedeem = await call("/api/rooms/redeem", "POST", undefined, {
      token: invite1.token,
      displayName: "Moe",
    });
    expect(anonRedeem.status).toBe(401);

    // 3. Start AuthKit flow with invite token -> PKCE + signed state cookie.
    const startRes = await call("/api/rooms/auth/start", "POST", undefined, {
      roomId: room1.id,
      inviteToken: invite1.token,
    });
    expect(startRes.status).toBe(200);
    const { authorizeUrl } = decodeAuthStartResult(await startRes.json());
    const authUrl = new URL(authorizeUrl);
    expect(authUrl.origin + authUrl.pathname).toBe(
      "https://api.workos.com/user_management/authorize",
    );
    expect(authUrl.searchParams.get("provider")).toBe("authkit");
    expect(authUrl.searchParams.get("client_id")).toBe("client_test_123");
    expect(authUrl.searchParams.get("code_challenge_method")).toBe("S256");
    const state = authUrl.searchParams.get("state")!;
    const stateCookie = cookiePair(startRes, "room_auth_state");
    expect(stateCookie).toBeTruthy();

    // Wrong state is rejected cleanly.
    const badCallback = await call(
      `/api/rooms/auth/callback?code=bad&state=wrong`,
      "GET",
      stateCookie,
    );
    expect(badCallback.status).toBe(302);
    expect(badCallback.headers.get("location")).toContain("authError=1");

    // 4. Valid callback exchanges code with PKCE verifier, sets account cookie, joins room1.
    const callbackRes = await call(
      `/api/rooms/auth/callback?code=workos_code_1&state=${encodeURIComponent(state)}`,
      "GET",
      stateCookie,
    );
    expect(callbackRes.status).toBe(302);
    expect(callbackRes.headers.get("location")).toBe(`/room/${room1.id}`);
    expect(authRequests).toHaveLength(1);
    expect(authRequests[0]?.grant_type).toBe("authorization_code");
    expect(authRequests[0]?.client_secret).toBe("sk_test_123");
    expect(typeof authRequests[0]?.code_verifier).toBe("string");

    const accountCookie = cookiePair(callbackRes, ROOM_ACCOUNT_COOKIE);
    expect(accountCookie).toBeTruthy();

    // 5. Account session lists room1, allows access & messaging, and joins room2 without re-auth.
    const session1 = decodeAuthSession(
      await (await call("/api/rooms/auth/session", "GET", accountCookie)).json(),
    );
    expect(session1.user?.email).toBe("moe@example.com");
    expect(session1.user?.displayName).toBe("Moe Khant");
    expect(session1.rooms.map((r) => r.id)).toEqual([room1.id]);

    const room1Details = decodeRoomDetails(
      await (await call(`/api/rooms/${room1.id}`, "GET", accountCookie)).json(),
    );
    const postRes = await call(
      `/api/rooms/${room1.id}/channels/${room1Details.channels[0]!.id}/messages`,
      "POST",
      accountCookie,
      { bodyMarkdown: "Hello via WorkOS", clientRequestId: "workos-msg-1" },
    );
    expect(postRes.status).toBe(201);

    const redeem2Res = await call("/api/rooms/redeem", "POST", accountCookie, {
      token: invite2.token,
    });
    expect(redeem2Res.status).toBe(200);
    const { memberId: room2MemberId } = redeemResult(await redeem2Res.json());
    expect(room2MemberId).toBeTruthy();

    const session2 = decodeAuthSession(
      await (await call("/api/rooms/auth/session", "GET", accountCookie)).json(),
    );
    expect(session2.rooms.map((r) => r.id)).toEqual([room1.id, room2.id]);

    // 6. Revoking member in room1 cuts off only room1; room2 stays accessible.
    const revokeRes = await call(
      `/api/rooms/${room1.id}/members/${room1Details.member.id}`,
      "DELETE",
      ownerCookie,
    );
    expect(revokeRes.status).toBe(204);
    expect((await call(`/api/rooms/${room1.id}`, "GET", accountCookie)).status).toBe(403);
    expect((await call(`/api/rooms/${room2.id}`, "GET", accountCookie)).status).toBe(200);
    const sessionAfterRevoke = decodeAuthSession(
      await (await call("/api/rooms/auth/session", "GET", accountCookie)).json(),
    );
    expect(sessionAfterRevoke.rooms.map((r) => r.id)).toEqual([room2.id]);

    // 7. Account cookie never grants host /ws or /mcp access.
    expect((await call("/ws", "GET", accountCookie)).status).toBe(401);
    expect((await call("/mcp", "GET", accountCookie)).status).toBe(401);

    // 8. Logout invalidates the account session across all rooms.
    expect((await call("/api/rooms/auth/logout", "POST", accountCookie)).status).toBe(204);
    expect((await call(`/api/rooms/${room2.id}`, "GET", accountCookie)).status).toBe(403);
    const sessionAfterLogout = decodeAuthSession(
      await (await call("/api/rooms/auth/session", "GET", accountCookie)).json(),
    );
    expect(sessionAfterLogout).toEqual({ workosEnabled: true, user: null, rooms: [] });
  } finally {
    fetchSpy.mockRestore();
    delete process.env.T3_ROOMS_WORKOS_CLIENT_ID;
    delete process.env.T3_ROOMS_WORKOS_API_KEY;
    delete process.env.T3_ROOMS_WORKOS_REDIRECT_URI;
    await app.dispose();
  }
});
