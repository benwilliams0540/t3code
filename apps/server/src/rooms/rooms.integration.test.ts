import * as NodeCrypto from "@effect/platform-node/NodeCrypto";
import * as NodeServices from "@effect/platform-node/NodeServices";
import { Room, RoomAgent, RoomChannel, RoomMessage, RoomStreamEvent } from "@t3tools/contracts";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Redacted from "effect/Redacted";
import * as Stream from "effect/Stream";
import * as Schema from "effect/Schema";
import { HttpRouter, HttpServerRequest, HttpServerResponse } from "effect/http";
import { expect, it, vi } from "vite-plus/test";

import { EnvironmentAuth, layer as authLayer } from "../auth/EnvironmentAuth.ts";
import * as ServerSecretStore from "../auth/ServerSecretStore.ts";
import * as ServerConfig from "../config.ts";
import * as ServerEnvironment from "../environment/ServerEnvironment.ts";
import * as Orchestrator from "../orchestration-v2/Orchestrator.ts";
import { DispatchModeLimit } from "../orchestration-v2/DispatchModeLimit.ts";
import * as SqlitePersistence from "../persistence/Sqlite.ts";
import * as ManagedPolicy from "../policy/ManagedPolicy.ts";
import { ProviderInstanceRegistry } from "../provider/ProviderInstanceRegistry.ts";
import * as RoomsHttp from "./http.ts";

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
const devToken = "rooms-integration-dev-token";
const config = Layer.effect(
  ServerConfig.ServerConfig,
  Effect.map(ServerConfig.ServerConfig, (config) => ({
    ...config,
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

it("connects two invited people, streams chat and agent output, and isolates room cookies", async () => {
  const commands: Array<{
    command: Parameters<Orchestrator.OrchestratorV2Shape["dispatch"]>[0];
    limit: unknown;
  }> = [];
  const orchestrator = Layer.succeed(Orchestrator.OrchestratorV2, {
    streamStoredEventsFrom: () =>
      Stream.make({
        event: {
          type: "run.updated",
          payload: {
            id: "mock-run",
            userMessageId:
              commands[1]?.command.type === "message.dispatch" ? commands[1].command.messageId : "",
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
      Layer.provide(Layer.mergeAll(orchestrator, registry, environments)),
      Layer.provide(Layer.mergeAll(SqlitePersistence.layerMemory, ServerSecretStore.layer)),
      Layer.provide(config),
      Layer.provide(Layer.mergeAll(NodeServices.layer, NodeCrypto.layer)),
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
        headers: { ...(cookie ? { cookie } : {}), "content-type": "application/json" },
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
    const path = `/api/rooms/${room.id}`;
    expect(decodeRoomDetails(await (await call(path, "GET", owner)).json()).channels).toEqual([
      expect.objectContaining({ slug: "general" }),
    ]);
    const channel = decodeChannel(
      await (
        await call(`${path}/channels`, "POST", owner, { slug: "build", name: "Build" })
      ).json(),
    );
    const chat = `${path}/channels/${channel.id}`;
    const createInvite = async (body: unknown) =>
      inviteResult(await (await call(`${path}/invites`, "POST", owner, body)).json());
    const invite = await createInvite({ role: "member", maxUses: 2 });
    expect(invite.path).toBe(`/room/${room.id}#invite=${invite.token}`);
    const redeem = (displayName: string) =>
      call("/api/rooms/redeem", "POST", undefined, { token: invite.token, displayName });
    const first = await redeem("Alice");
    const alice = cookieFrom(first);
    const { memberId } = redeemResult(await first.json());
    expect(first.headers.get("set-cookie")).toMatch(/HttpOnly/i);
    expect(first.headers.get("set-cookie")).toMatch(/Secure/i);
    const bob = cookieFrom(await redeem("Bob"));
    expect((await redeem("Over limit")).status).toBe(403);
    expect((await call("/ws", "GET", alice)).status).toBe(401);
    expect((await call("/mcp", "GET", alice)).status).toBe(401);
    expect((await call("/api/rooms", "GET", alice)).status).toBe(403);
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

    const agent = await call(`${path}/agents`, "POST", owner, {
      sourceKind: "byok_openai",
      handle: "bot",
      displayName: "Bot",
      model: "mock",
      apiKey: "fake-test-key",
      baseURL: "https://mock.test/v1",
    });
    expect(agent.status).toBe(201);
    const agentPayload = await agent.json();
    expect(JSON.stringify(agentPayload)).not.toContain("fake-test-key");
    expect(decodeAgent(agentPayload).sourceKind).toBe("byok_openai");
    expect(
      (
        await call(`${path}/agents`, "POST", owner, {
          sourceKind: "local_provider",
          handle: "local",
          displayName: "Local",
          model: "mock",
          providerInstanceId: "mock",
          allowMemberInvoke: true,
        })
      ).status,
    ).toBe(201);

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
    };

    const mentioned = await post(alice, "@bot reply", "two");
    await readUntil(
      (event) => event.type === "message" && event.message.bodyMarkdown === "SDK reply",
    );
    expect(
      events.some(
        (event) => event.type === "agent.delta" && event.replyToMessageId === mentioned.id,
      ),
    ).toBe(true);
    await post(bob, "@local run", "two");
    await readUntil(
      (event) =>
        event.type === "message" &&
        event.message.linkedRunId === "mock-run" &&
        event.message.bodyMarkdown === "Local reply",
    );
    expect(commands.map(({ command }) => command.type)).toEqual([
      "thread.create",
      "message.dispatch",
    ]);
    expect(commands.map(({ limit }) => limit)).toEqual(
      commands.map(() => ({ runtimeMode: "approval-required", interactionMode: "default" })),
    );
    expect(fetchMock).toHaveBeenCalledTimes(1);
    const agentPath = `${path}/agents/${decodeAgent(agentPayload).id}`;
    expect((await call(agentPath, "PATCH", bob, { enabled: false })).status).toBe(403);
    expect((await call(agentPath, "PATCH", owner, { enabled: false })).status).toBe(204);
    await readUntil((event) => event.type === "room.changed");
    expect(decodeRoomDetails(await (await call(path, "GET", bob)).json()).agents).toHaveLength(1);
    expect(decodeRoomDetails(await (await call(path, "GET", owner)).json()).agents).toContainEqual(
      expect.objectContaining({ id: decodeAgent(agentPayload).id, disabledAt: expect.any(String) }),
    );
    expect((await call(`${path}/members/${memberId}`, "DELETE", owner)).status).toBe(204);
    expect((await call(path, "GET", alice)).status).toBe(403);
  } finally {
    await reader?.cancel();
    vi.unstubAllGlobals();
    await app.dispose();
  }
});
