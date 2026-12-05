// @effect-diagnostics nodeBuiltinImport:off - Builds a real git fixture on disk and signs test tokens.
import * as NodeCrypto from "node:crypto";
import * as NodeChildProcess from "node:child_process";
import * as NodeFS from "node:fs";
import * as NodeOS from "node:os";
import * as NodePath from "node:path";
import * as EffectNodeCrypto from "@effect/platform-node/NodeCrypto";
import * as NodeServices from "@effect/platform-node/NodeServices";
import {
  Room,
  RoomAgent,
  RoomChannel,
  RoomFileGit,
  RoomFileRead,
  RoomFileRoot,
  RoomMessage,
  RoomStreamEvent,
} from "@t3tools/contracts";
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
import { PeerLinks } from "../peer/PeerLinks.ts";
import { PeerMcpClient } from "../peer/PeerMcpClient.ts";
import { ProjectService } from "../project/ProjectService.ts";
import { GitVcsDriver, type ExecuteGitInput } from "../vcs/GitVcsDriver.ts";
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
    channels: Schema.Array(RoomChannel),
    agents: Schema.Array(RoomAgent),
    unread: Schema.Array(Schema.String),
  }),
);
const decodeRoom = Schema.decodeUnknownSync(Room);
const decodeChannel = Schema.decodeUnknownSync(RoomChannel);
const decodeAgent = Schema.decodeUnknownSync(RoomAgent);
const decodeFileRoots = Schema.decodeUnknownSync(Schema.Array(RoomFileRoot));
const decodeFileRead = Schema.decodeUnknownSync(RoomFileRead);
const decodeFileGit = Schema.decodeUnknownSync(RoomFileGit);
const decodeMessage = Schema.decodeUnknownSync(RoomMessage);
const decodeEvent = Schema.decodeUnknownSync(RoomStreamEvent);
const decodeOAuthStart = Schema.decodeUnknownSync(Schema.Struct({ url: Schema.String }));
const decodeMemberDetails = Schema.decodeUnknownSync(
  Schema.Struct({ member: Schema.Struct({ id: Schema.String }) }),
);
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
  const fixture = NodeFS.mkdtempSync(NodePath.join(NodeOS.tmpdir(), "rooms-files-"));
  const workspaceRoot = NodePath.join(fixture, "shared");
  NodeFS.mkdirSync(workspaceRoot);
  for (const name of [
    ".env",
    ".env.local",
    ".env.example",
    "cert.pem",
    "tls.key",
    "id_rsa",
    "id_ed25519",
  ]) {
    NodeFS.writeFileSync(NodePath.join(workspaceRoot, name), "fixture");
  }
  const git = (...args: string[]) =>
    NodeChildProcess.execFileSync("git", args, { cwd: fixture, encoding: "utf8" });
  git("init", "-q");
  NodeFS.writeFileSync(NodePath.join(fixture, "private.txt"), "private");
  NodeFS.writeFileSync(NodePath.join(workspaceRoot, "visible.txt"), "before\n");
  git("add", ".");
  git(
    "-c",
    "user.name=Fixture",
    "-c",
    "user.email=fixture@example.invalid",
    "commit",
    "-qm",
    "fixture",
  );
  NodeFS.writeFileSync(NodePath.join(workspaceRoot, "visible.txt"), "staged\n");
  git("add", "shared/visible.txt");
  NodeFS.writeFileSync(NodePath.join(workspaceRoot, "visible.txt"), "after\n");
  NodeFS.writeFileSync(NodePath.join(fixture, "private.txt"), "changed private");
  NodeFS.writeFileSync(NodePath.join(workspaceRoot, "large.txt"), "a".repeat(256 * 1024 + 8));
  NodeFS.symlinkSync(
    NodePath.join(fixture, "private.txt"),
    NodePath.join(workspaceRoot, "link.txt"),
  );
  const project = Layer.succeed(ProjectService, {
    snapshot: Effect.succeed({
      projects: [{ id: "project", title: "Fixture", workspaceRoot, deletedAt: null }],
    }),
  } as unknown as ProjectService["Service"]);
  const gitDriver = Layer.succeed(GitVcsDriver, {
    execute: ({ args }: ExecuteGitInput) =>
      Effect.sync(() => ({
        exitCode: 0,
        stdout: git(...args),
        stderr: "",
        stdoutTruncated: false,
        stderrTruncated: false,
      })),
  } as unknown as GitVcsDriver["Service"]);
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
      Layer.provide(
        Layer.mergeAll(orchestrator, registry, environments, project, gitDriver, peers, peerClient),
      ),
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
    expect((await call(`${path}/files/roots`, "GET", alice)).status).toBe(200);
    expect((await call(path, "PATCH", owner, { allowMemberFiles: false })).status).toBe(204);
    expect((await call(`${path}/files/roots`, "GET", alice)).status).toBe(403);
    expect((await call(path, "PATCH", alice, { allowMemberFiles: true })).status).toBe(403);
    expect((await call(path, "PATCH", owner, { allowMemberFiles: true })).status).toBe(204);
    const [root] = decodeFileRoots(await (await call(`${path}/files/roots`, "GET", alice)).json());
    const key = root!.key;
    const readFile = (file: string) =>
      call(`${path}/files/read?${new URLSearchParams({ root: key, path: file })}`, "GET", alice);
    expect((await readFile(".env.example")).status).toBe(200);
    for (const invalid of [
      ".env",
      ".env.local",
      "cert.pem",
      "tls.key",
      "id_rsa",
      "id_ed25519",
      "../private.txt",
      "/private.txt",
      ".git/config",
      "link.txt",
    ]) {
      expect((await readFile(invalid)).status).toBe(400);
    }
    const large = decodeFileRead(await (await readFile("large.txt")).json());
    expect(large.truncated).toBe(true);
    expect(large.text).toHaveLength(256 * 1024);
    const changes = decodeFileGit(
      await (await call(`${path}/files/git?root=${key}`, "GET", alice)).json(),
    );
    expect(changes.entries.map((entry: { path: string }) => entry.path)).toEqual([
      "visible.txt",
      "large.txt",
    ]);
    const patch = decodeFileGit(
      await (await call(`${path}/files/git?root=${key}&path=visible.txt`, "GET", alice)).json(),
    );
    expect(patch.staged).toContain("+staged");
    expect(patch.unstaged).toContain("+after");
    expect((await call(`${path}/peer-providers`, "GET", alice)).status).toBe(403);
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
      return events.find(predicate);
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
    // A provider agent is sent what the room said before the mention.
    await post(alice, "The invoice total looks wrong", "three");
    const followUp = await post(bob, "@local check what Alice said", "three");
    await readUntil(
      (event) =>
        event.type === "message" &&
        event.message.replyToMessageId === followUp.id &&
        event.message.bodyMarkdown === "Local reply",
    );
    const [firstTurn, secondTurn] = sent();
    expect(firstTurn!.text).toContain("[Alice] Hello\n[Bob] Hi\n");
    expect(firstTurn!.text).toContain("[Bot, agent] SDK reply");
    expect(firstTurn!.text.endsWith("Bob asks you:\n@local run")).toBe(true);
    expect(secondTurn!.text).toContain("[Local, agent] Local reply\n[Alice] The invoice total");
    expect(secondTurn!.text).not.toContain("Started a T3 Code turn.");
    expect(fetchMock).toHaveBeenCalledTimes(1);
    const agentPath = `${path}/agents/${decodeAgent(agentPayload).id}`;
    expect((await call(agentPath, "PATCH", bob, { enabled: false })).status).toBe(403);
    expect((await call(agentPath, "PATCH", owner, { enabled: false })).status).toBe(204);
    await readUntil((event) => event.type === "room.changed");
    expect(decodeRoomDetails(await (await call(path, "GET", bob)).json()).agents).toHaveLength(1);
    expect(decodeRoomDetails(await (await call(path, "GET", owner)).json()).agents).toContainEqual(
      expect.objectContaining({ id: decodeAgent(agentPayload).id, disabledAt: expect.any(String) }),
    );
    const peerInput = {
      sourceKind: "peer_provider",
      handle: "remote",
      displayName: "Remote",
      model: "mock",
      environmentId: "peer",
      remoteProjectId: "remote",
      providerInstanceId: "mock",
    };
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
    expect(decodeAgent(await peerResponse.json())).toMatchObject({
      environmentId: "peer",
      remoteProjectId: "remote",
      allowMemberInvoke: false,
      runtimeModeCeiling: "approval_required",
    });
    for (const requestId of ["peer-first", "peer-second", "peer-unavailable"]) {
      reachable = requestId !== "peer-unavailable";
      const sent = await post(owner, "@remote reply", requestId);
      const final = await readUntil(
        (event) =>
          event.type === "message" &&
          event.message.authorKind === "agent" &&
          event.message.replyToMessageId === sent.id,
      );
      expect(final).toMatchObject({
        message: reachable
          ? {
              bodyMarkdown: "Peer reply",
              linkedEnvironmentId: "peer",
              linkedThreadId: "peer-thread",
              linkedRunId: "peer-run",
            }
          : { bodyMarkdown: "The linked machine is unavailable or refused this turn." },
      });
    }
    expect(launches).toBe(1);
    // A peer agent's one thread gets only what it has not seen, and a turn that never ran is sent again.
    expect(peerPrompts[0]).toContain("[Alice] The invoice total looks wrong");
    expect(peerPrompts[1]).toBe("Host asks you:\n@remote reply");
    reachable = true;
    const retried = await post(owner, "@remote again", "peer-retried");
    await readUntil(
      (event) => event.type === "message" && event.message.replyToMessageId === retried.id,
    );
    expect(peerPrompts[2]).toContain("[Host] @remote reply\n\nHost asks you:\n@remote again");
    expect((await call(`${path}/members/${memberId}`, "DELETE", owner)).status).toBe(204);
    expect((await call(path, "GET", alice)).status).toBe(403);
    vi.stubEnv("T3_ROOMS_GITHUB_CLIENT_ID", "fixture-id");
    vi.stubEnv("T3_ROOMS_GITHUB_CLIENT_SECRET", "fixture-secret");
    vi.stubEnv("T3_ROOMS_GOOGLE_CLIENT_ID", "fixture-id");
    vi.stubEnv("T3_ROOMS_GOOGLE_CLIENT_SECRET", "fixture-secret");
    expect((await redeem("Blocked")).status).toBe(403);
    const claim = async (token: string | null, subject: number, provider = "github") => {
      const prefix = "/api/rooms/auth/" + provider;
      const start = await call(prefix + "/start", "POST", undefined, { invite: token });
      expect(start.status).toBe(200);
      const authorize = new URL(decodeOAuthStart(await start.json()).url);
      expect(authorize.searchParams.get("code_challenge_method")).toBe("S256");
      const cookie = cookieFrom(start);
      expect((await call(prefix + "/callback?code=x&state=bad", "GET", cookie)).status).toBe(403);
      fetchMock.mockImplementationOnce(async (_, init) => {
        const verifier = new URLSearchParams(init?.body as URLSearchParams).get("code_verifier");
        expect(NodeCrypto.createHash("sha256").update(verifier!).digest("base64url")).toBe(
          authorize.searchParams.get("code_challenge"),
        );
        return Response.json({ access_token: "fixture" });
      });
      fetchMock.mockResolvedValueOnce(
        Response.json({ id: subject, sub: String(subject), name: "Account " + subject }),
      );
      const callback = await call(
        prefix + "/callback?code=x&state=" + authorize.searchParams.get("state"),
        "GET",
        cookie,
      );
      expect(callback.status).toBe(302);
      return callback.headers
        .getSetCookie()
        .map((value) => value.split(";")[0]!)
        .find((value) => value.startsWith("rooms_account="))!;
    };
    const newInvite = await createInvite({ role: "member", label: "Team" });
    const peoplePayload = await (await call(path + "/people", "GET", owner)).json();
    expect(peoplePayload).toMatchObject({
      invites: expect.arrayContaining([expect.objectContaining({ label: "Team" })]),
    });
    const acct = await claim(newInvite.token, 100);
    const other = await claim(newInvite.token, 200, "google");
    const second = decodeRoom(
      await (await call("/api/rooms", "POST", owner, { name: "Second", slug: "second" })).json(),
    );
    const next = inviteResult(
      await (
        await call("/api/rooms/" + second.id + "/invites", "POST", owner, { role: "member" })
      ).json(),
    );
    await claim(next.token, 100);
    expect(await (await call("/api/rooms", "GET", acct)).json()).toHaveLength(2);
    for (const endpoint of ["/ws", "/mcp"])
      expect((await call(endpoint, "GET", acct)).status).toBe(401);
    expect(
      (await call("/api/rooms", "POST", acct, { name: "Forbidden", slug: "forbidden" })).status,
    ).toBe(403);
    const added = await call(path + "/agents", "POST", acct, {
      sourceKind: "byok_openai",
      handle: "personal",
      displayName: "Personal",
      model: "example",
      apiKey: "fixture",
    });
    expect(added.status).toBe(201);
    const privateAgent = decodeAgent(await added.json());
    const beforePrivate = fetchMock.mock.calls.length;
    await post(other, "@personal reply", "hidden-member");
    await post(owner, "@personal reply", "hidden-owner");
    fetchMock.mockImplementationOnce(async (url, init) => {
      expect(String(url)).toBe("https://api.openai.com/v1/chat/completions");
      expect(new Headers(init?.headers).get("authorization")).toBe("Bearer fixture");
      return new Response(
        'data: {"choices":[{"delta":{"content":"Personal reply"}}]}\ndata: [DONE]\n\n',
        { headers: { "content-type": "text/event-stream" } },
      );
    });
    await post(acct, "@personal reply", "private-owner");
    await vi.waitFor(() => expect(fetchMock.mock.calls.length).toBe(beforePrivate + 1));
    for (const requester of [other, owner]) {
      const details = decodeRoomDetails(await (await call(path, "GET", requester)).json());
      expect(details.agents.some((agent) => agent.id === privateAgent.id)).toBe(false);
    }
    expect(
      (
        await app.handler(
          new Request("https://rooms.test/api/rooms/auth/logout", {
            method: "POST",
            headers: { cookie: acct, origin: "https://elsewhere.test" },
          }),
        )
      ).status,
    ).toBe(403);
    const personalPath = path + "/agents/" + privateAgent.id;
    expect((await call(personalPath, "PATCH", owner, { enabled: false })).status).toBe(403);
    expect((await call(personalPath, "PATCH", acct, { enabled: false })).status).toBe(204);
    expect((await call(personalPath, "DELETE", acct)).status).toBe(204);
    const accountDetails = decodeMemberDetails(await (await call(path, "GET", other)).json());
    expect(
      (
        await call(path + "/members/" + accountDetails.member.id, "PATCH", owner, {
          role: "viewer",
        })
      ).status,
    ).toBe(204);
    expect(
      (await call(path + "/members/" + accountDetails.member.id, "DELETE", owner)).status,
    ).toBe(204);
    expect((await call(path, "GET", other)).status).toBe(403);
    expect((await call("/api/rooms/auth/logout", "POST", acct)).status).toBe(204);
    expect((await call(path, "GET", acct)).status).toBe(403);
    expect((await call(path, "GET", await claim(null, 100))).status).toBe(200);
  } finally {
    await reader?.cancel();
    vi.unstubAllEnvs();
    vi.unstubAllGlobals();
    await app.dispose();
    NodeFS.rmSync(fixture, { recursive: true, force: true });
  }
});
