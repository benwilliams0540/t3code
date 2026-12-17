// @effect-diagnostics nodeBuiltinImport:off - Integration test creates a real temp Git repository and real HTTP disconnect.
import * as NodeChildProcess from "node:child_process";
import * as NodeFS from "node:fs";
import * as NodeHttp from "node:http";
import * as NodeOS from "node:os";
import * as NodePath from "node:path";
import * as EffectNodeCrypto from "@effect/platform-node/NodeCrypto";
import * as NodeServices from "@effect/platform-node/NodeServices";
import {
  CommandId,
  ProjectId,
  ProviderDriverKind,
  ProviderInstanceId,
  Room,
  RoomChannel,
  RoomIssueThread,
  RoomWorkSnapshot,
  RuntimeRequestId,
  ThreadId,
} from "@t3tools/contracts";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Redacted from "effect/Redacted";
import * as Schema from "effect/Schema";
import * as SqlClient from "effect/sql/SqlClient";
import { HttpRouter, HttpServerRequest, HttpServerResponse } from "effect/http";
import { expect, it } from "@effect/vitest";

import { EnvironmentAuth, layer as authLayer } from "../auth/EnvironmentAuth.ts";
import * as ServerSecretStore from "../auth/ServerSecretStore.ts";
import * as CheckpointStore from "../checkpointing/CheckpointStore.ts";
import * as ServerConfig from "../config.ts";
import * as ServerEnvironment from "../environment/ServerEnvironment.ts";
import * as GitWorkflow from "../git/GitWorkflowService.ts";
import * as ManagedProjectFolders from "../project/ManagedProjectFolders.ts";
import * as ProjectCloneTracker from "../project/ProjectCloneTracker.ts";
import * as ProjectService from "../project/ProjectService.ts";
import * as ProjectSetupScriptRunner from "../project/ProjectSetupScriptRunner.ts";
import * as WorktreeSetupTracker from "../project/WorktreeSetupTracker.ts";
import * as CommandReceiptStore from "../orchestration-v2/CommandReceiptStore.ts";
import * as EffectOutbox from "../orchestration-v2/EffectOutbox.ts";
import * as IdAllocator from "@t3tools/provider-core/server/IdAllocator";
import * as Orchestrator from "../orchestration-v2/Orchestrator.ts";
import * as ProjectionStore from "../orchestration-v2/ProjectionStore.ts";
import * as ProviderAdapterRegistry from "../orchestration-v2/ProviderAdapterRegistry.ts";
import { CodexProviderCapabilitiesV2 } from "../orchestration-v2/Adapters/CodexAdapterV2.ts";
import * as ThreadIssueService from "../orchestration-v2/ThreadIssueService.ts";
import * as ThreadLaunch from "../orchestration-v2/ThreadLaunchService.ts";
import * as ThreadManagement from "../orchestration-v2/ThreadManagementService.ts";
import * as ProviderReplayHarness from "../orchestration-v2/testkit/ProviderReplayHarness.ts";
import { PeerLinks } from "../peer/PeerLinks.ts";
import { PeerMcpClient } from "../peer/PeerMcpClient.ts";
import * as SqlitePersistence from "../persistence/Sqlite.ts";
import * as ManagedPolicy from "../policy/ManagedPolicy.ts";
import { ProviderInstanceRegistry } from "../provider/ProviderInstanceRegistry.ts";
import * as ProviderRegistryMock from "../provider/testUtils/providerRegistryMock.ts";
import * as ServerSettings from "../serverSettings.ts";
import * as TerminalManager from "../terminal/Manager.ts";
import * as TextGeneration from "../textGeneration/TextGeneration.ts";
import * as GitVcsDriver from "../vcs/GitVcsDriver.ts";
import * as TaskFolders from "../workspace/TaskFolders.ts";
import * as RoomsHttp from "./http.ts";
import type * as ProviderAdapter from "@t3tools/provider-core/server/ProviderAdapter";

const decodeRoom = Schema.decodeUnknownSync(Room);
const decodeChannel = Schema.decodeUnknownSync(RoomChannel);
const decodeIssueThread = Schema.decodeUnknownSync(RoomIssueThread);
const decodeWorkSnapshot = Schema.decodeUnknownSync(RoomWorkSnapshot);
const decodeInvite = Schema.decodeUnknownSync(
  Schema.Struct({ id: Schema.String, token: Schema.String }),
);

function runGit(cwd: string, args: ReadonlyArray<string>): string {
  return NodeChildProcess.execFileSync("git", [...args], {
    cwd,
    encoding: "utf8",
    stdio: ["ignore", "pipe", "pipe"],
  }).trim();
}

function listWorktrees(repoDir: string): string[] {
  const output = runGit(repoDir, ["worktree", "list", "--porcelain"]);
  return output
    .split("\n")
    .filter((line) => line.startsWith("worktree "))
    .map((line) => line.slice("worktree ".length).trim());
}

it("survives disconnect before confirmation with exactly one thread and worktree, links issue/PR, and enforces Needs You privacy & offline honesty", async () => {
  const tempRoot = NodeFS.realpathSync(
    NodeFS.mkdtempSync(NodePath.join(NodeOS.tmpdir(), "t3-rooms-issue-wt-")),
  );
  const repoDir = NodePath.join(tempRoot, "repo");
  const worktreesDir = NodePath.join(tempRoot, "worktrees");
  NodeFS.mkdirSync(repoDir, { recursive: true });
  NodeFS.mkdirSync(worktreesDir, { recursive: true });

  // Create a real Git repository on main with a secret .env file that must NOT be copied.
  runGit(repoDir, ["init", "-b", "main"]);
  runGit(repoDir, ["config", "user.name", "Test User"]);
  runGit(repoDir, ["config", "user.email", "test@example.com"]);
  NodeFS.writeFileSync(NodePath.join(repoDir, "README.md"), "# Test Repo\n");
  NodeFS.writeFileSync(NodePath.join(repoDir, ".env"), "SECRET_API_KEY=do-not-copy\n");
  NodeFS.writeFileSync(NodePath.join(repoDir, ".gitignore"), ".env\n");
  runGit(repoDir, ["add", "README.md", ".gitignore"]);
  runGit(repoDir, ["commit", "-m", "initial commit"]);

  const projectId = ProjectId.make("project:rooms-issue-test");
  const modelSelection = {
    instanceId: ProviderInstanceId.make("codex"),
    model: "gpt-5.1-codex",
  } as const;
  const project = {
    id: projectId,
    title: "ThreadSpace Repo",
    workspaceRoot: repoDir,
    repositoryIdentity: null,
    faviconPath: null,
    defaultModelSelection: modelSelection,
    defaultThreadEnvMode: null,
    scripts: [],
    trackedFolders: [],
    pinnedAt: null,
    archivedAt: null,
    createdAt: "2026-12-13T00:00:00.000Z",
    updatedAt: "2026-12-13T00:00:00.000Z",
    deletedAt: null,
  } as const;

  const devToken = "rooms-issue-wt-dev-token";
  const layerConfig = Layer.effect(
    ServerConfig.ServerConfig,
    Effect.map(ServerConfig.ServerConfig, (current) => ({
      ...current,
      mode: "web" as const,
      devUrl: new URL("http://127.0.0.1"),
      devAuthToken: Redacted.make(devToken),
      worktreesDir,
    })),
  ).pipe(Layer.provide(ServerConfig.layerTest(tempRoot, { prefix: "t3-rooms-issue-cfg-" })));

  const layerDatabase = SqlitePersistence.layerMemory;
  const adapter = {
    instanceId: modelSelection.instanceId,
    driver: ProviderDriverKind.make("codex"),
    getCapabilities: () => Effect.succeed(CodexProviderCapabilitiesV2),
    planSelectionTransition: () => Effect.succeed({ type: "apply_on_next_turn" as const }),
    openSession: () => Effect.die("provider execution is not needed for empty worktree launch"),
  } as ProviderAdapter.ProviderAdapterV2["Service"];
  const layerRegistry = ProviderAdapterRegistry.layerFromAdapters([adapter]);
  const layerOrchestrator = ProviderReplayHarness.layerWithRegistry(
    { name: "rooms-issue-worktree" },
    layerRegistry,
    { databaseLayer: layerDatabase, runEffectWorker: false },
  );
  const layerServerSettings = ServerSettings.layerTest();
  const layerReceipts = CommandReceiptStore.layer.pipe(Layer.provide(layerDatabase));
  const layerThreadManagement = ThreadManagement.layer.pipe(
    Layer.provide(layerOrchestrator),
    Layer.provide(layerServerSettings),
    Layer.provide(layerReceipts),
  );
  const layerOutbox = EffectOutbox.layer.pipe(Layer.provide(layerDatabase));
  const layerGitVcs = GitVcsDriver.layer.pipe(Layer.provide(layerServerSettings));
  let worktreeCounter = 0;
  const layerGitWorkflow = Layer.mock(GitWorkflow.GitWorkflowService)({
    repositoryRoot: (cwd) => Effect.succeed(cwd),
    hasCommit: ({ cwd, refName }) =>
      Effect.sync(() => {
        try {
          runGit(cwd, ["rev-parse", "--verify", "--quiet", `${refName}^{commit}`]);
          return true;
        } catch {
          return false;
        }
      }),
    currentBranch: (cwd) =>
      Effect.sync(() => {
        try {
          return runGit(cwd, ["symbolic-ref", "--quiet", "--short", "HEAD"]);
        } catch {
          return null;
        }
      }),
    resolveWorktreeBaseRemote: () => Effect.succeed(null),
    resolvePrimaryRemoteName: () => Effect.succeed("origin"),
    resolveDefaultBranchName: () => Effect.succeed("main"),
    remoteExists: () => Effect.succeed(false),
    remoteBranchExists: () => Effect.succeed(false),
    listLocalBranchNames: (cwd) =>
      Effect.sync(() =>
        runGit(cwd, ["for-each-ref", "--format=%(refname:short)", "refs/heads"])
          .split("\n")
          .filter(Boolean),
      ),
    createWorktree: (input) =>
      Effect.sync(() => {
        worktreeCounter += 1;
        const branchName = input.newRefName ?? `rooms-wt-${worktreeCounter}`;
        const targetPath = NodePath.join(worktreesDir, `wt-${worktreeCounter}`);
        runGit(input.cwd, ["worktree", "add", "-b", branchName, targetPath, input.refName]);
        const headSha = runGit(targetPath, ["rev-parse", "HEAD"]);
        return {
          worktree: {
            path: targetPath,
            refName: branchName,
            headSha,
          },
        } as never;
      }),
    renameBranch: ({ cwd, oldBranch, newBranch }) =>
      Effect.sync(() => {
        runGit(cwd, ["branch", "-m", oldBranch, newBranch]);
        return { branch: newBranch };
      }),
    removeWorktree: () => Effect.void,
    deleteLocalBranch: () => Effect.void,
  });

  const layerProjectService = Layer.succeed(ProjectService.ProjectService, {
    create: () => Effect.die("unused"),
    bootstrap: () => Effect.die("unused"),
    update: () => Effect.die("unused"),
    delete: () => Effect.die("unused"),
    listPage: () => Effect.die("unused"),
    getById: (id) => Effect.succeed(id === projectId ? Option.some(project) : Option.none()),
    getByWorkspaceRoot: () => Effect.succeedSome(project),
    workspaceScanDirectory: () => Effect.die("unused"),
    snapshot: Effect.die("unused"),
    getShell: () => Effect.die("unused"),
    listShells: () => Effect.die("unused"),
    topologyRevision: Effect.succeed(0),
  });

  const layerThreadLaunch = ThreadLaunch.layer.pipe(
    Layer.provide(
      Layer.mergeAll(
        layerThreadManagement,
        layerOrchestrator,
        layerProjectService,
        layerGitWorkflow,
        WorktreeSetupTracker.layer,
        Layer.mock(ProjectCloneTracker.ProjectCloneTracker)({ get: () => Effect.succeed(null) }),
        Layer.mock(TerminalManager.TerminalManager)({ close: () => Effect.void }),
        Layer.mock(CheckpointStore.CheckpointStore)({
          isGitRepository: () => Effect.succeed(true),
        }),
        Layer.succeed(ProjectSetupScriptRunner.ProjectSetupScriptRunner, {
          runForThread: () => Effect.succeed({ status: "no-script" as const }),
        }),
        Layer.mock(TextGeneration.TextGeneration)({
          generateThreadTitle: () => Effect.succeed({ title: "Issue thread" }),
          generateBranchName: () => Effect.succeed({ branch: "issue-67-branch" }),
        }),
        layerServerSettings,
        ProviderRegistryMock.layer(),
        Layer.mock(TaskFolders.TaskFolders)({ plan: () => Effect.succeed(null) }),
        Layer.mock(ManagedProjectFolders.ManagedProjectFolders)({
          namedProjectsRoot: tempRoot,
          isScratchProject: () => Effect.succeed(false),
          folderForThread: () => Effect.succeedNone,
        }),
        layerReceipts,
        layerOutbox,
        ProjectionStore.layer.pipe(
          Layer.provide(EffectNodeCrypto.layer),
          Layer.provide(layerDatabase),
        ),
        IdAllocator.layer,
      ),
    ),
  );

  const layerThreadIssue = ThreadIssueService.layer.pipe(
    Layer.provide(Layer.mergeAll(layerOrchestrator, layerDatabase)),
  );

  let peerStatus: "reachable" | "unreachable" = "reachable";
  const layerPeers = Layer.succeed(PeerLinks, {
    enabled: Effect.succeed(true),
    list: Effect.sync(() => [
      { environmentId: "peer-box", label: "Build box", status: peerStatus },
    ]),
  } as unknown as PeerLinks["Service"]);
  const layerPeerClient = Layer.succeed(PeerMcpClient, {
    call: () => Effect.die("unused"),
  } as unknown as PeerMcpClient["Service"]);

  const layerProviderInstances = Layer.succeed(ProviderInstanceRegistry, {
    listInstances: Effect.succeed([
      {
        instanceId: "codex",
        driverKind: "codex",
        enabled: true,
        snapshot: {
          getSnapshot: Effect.succeed({
            auth: { status: "authenticated" },
            models: [{ id: "gpt-5.1-codex", label: "GPT-5.1 Codex" }],
          }),
        },
      },
    ]),
  } as unknown as ProviderInstanceRegistry["Service"]);

  const layerEnvironments = authLayer.pipe(
    Layer.provide(ManagedPolicy.layerTest()),
    Layer.provideMerge(ServerEnvironment.layerIdentity),
  );

  const loginRoute = HttpRouter.add(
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

  // Helper test routes to inspect DB thread count, inject a pending approval, and link a PR
  const testHelpers = Layer.mergeAll(
    HttpRouter.add(
      "GET",
      "/test/thread-count",
      Effect.gen(function* () {
        const sql = yield* SqlClient.SqlClient;
        const [row] = yield* sql<{ count: number }>`
            SELECT COUNT(*) AS count FROM orchestration_v2_projection_threads WHERE deleted_at IS NULL`;
        return yield* HttpServerResponse.json({ count: Number(row?.count ?? 0) });
      }),
    ),
    HttpRouter.add(
      "POST",
      "/test/simulate-approval",
      Effect.gen(function* () {
        const request = yield* HttpServerRequest.HttpServerRequest;
        const body = (yield* request.json.pipe(Effect.orDie)) as { threadId: string };
        const orchestrator = yield* Orchestrator.OrchestratorV2;
        const sql = yield* SqlClient.SqlClient;
        const threadId = ThreadId.make(body.threadId);
        const createdAt = DateTime.formatIso(yield* DateTime.now);
        const reqId = RuntimeRequestId.make("req-approval-1");
        const payload = {
          id: reqId,
          nodeId: "node-1",
          providerTurnId: null,
          nativeRequestRef: null,
          kind: "command",
          status: "pending",
          responseCapability: { type: "message" },
          createdAt,
          resolvedAt: null,
        };
        yield* sql`
            INSERT INTO orchestration_v2_projection_runtime_requests (
              runtime_request_id, thread_id, node_id, provider_turn_id, kind, status,
              created_at, resolved_at, payload_json
            ) VALUES (
              ${reqId}, ${threadId}, 'node-1', NULL, 'command', 'pending',
              ${createdAt}, NULL, ${JSON.stringify(payload)}
            )`;
        const shell = yield* orchestrator.getThreadShell(threadId).pipe(Effect.orDie);
        return yield* HttpServerResponse.json({
          status: shell?.status ?? null,
          pendingKind: shell?.pendingRuntimeRequest?.kind ?? null,
        });
      }),
    ),
    HttpRouter.add(
      "POST",
      "/test/link-pr",
      Effect.gen(function* () {
        const request = yield* HttpServerRequest.HttpServerRequest;
        const body = (yield* request.json.pipe(Effect.orDie)) as {
          threadId: string;
          prUrl: string;
          prNumber: number;
        };
        const orchestrator = yield* Orchestrator.OrchestratorV2;
        yield* orchestrator
          .dispatch({
            type: "thread.pull-request.link",
            commandId: CommandId.make(`test:link-pr:${body.threadId}`),
            threadId: ThreadId.make(body.threadId),
            host: "github.com",
            repository: "benwilliams0540/t3code",
            number: body.prNumber,
            url: body.prUrl,
            source: "manual",
          })
          .pipe(Effect.orDie);
        return HttpServerResponse.empty({ status: 204 });
      }),
    ),
    HttpRouter.add(
      "POST",
      "/test/insert-peer-agent",
      Effect.gen(function* () {
        const request = yield* HttpServerRequest.HttpServerRequest;
        const body = (yield* request.json.pipe(Effect.orDie)) as {
          roomId: string;
          ownerMemberId: string;
        };
        const sql = yield* SqlClient.SqlClient;
        yield* sql`INSERT INTO room_agents (
            id, room_id, owner_member_id, handle, display_name, source_kind,
            environment_id, remote_project_id, provider_instance_id, model,
            runtime_mode_ceiling, added_by
          ) VALUES (
            'agent-peer-offline', ${body.roomId}, ${body.ownerMemberId}, 'buildbox', 'Build Box',
            'peer_provider', 'peer-box', 'remote-proj', 'codex', 'gpt-5.1-codex',
            'approval_required', ${body.ownerMemberId}
          )`;
        return HttpServerResponse.empty({ status: 204 });
      }),
    ),
  );

  const appLayer = Layer.mergeAll(
    RoomsHttp.layer,
    loginRoute.pipe(HttpRouter.provideRequest(layerEnvironments)),
    testHelpers.pipe(HttpRouter.provideRequest(Layer.mergeAll(layerDatabase, layerOrchestrator))),
  ).pipe(
    Layer.provide(
      Layer.mergeAll(
        layerOrchestrator,
        layerThreadLaunch,
        layerThreadIssue,
        layerProjectService,
        layerGitVcs,
        layerProviderInstances,
        layerEnvironments,
        layerPeers,
        layerPeerClient,
      ),
    ),
    Layer.provide(Layer.mergeAll(layerDatabase, ServerSecretStore.layer)),
    Layer.provide(layerConfig),
    Layer.provide(Layer.mergeAll(NodeServices.layer, EffectNodeCrypto.layer)),
  );

  const app = HttpRouter.toWebHandler(appLayer, { disableLogger: true });

  // Wrap the WebHandler in a real Node HTTP server so we can drop the TCP socket before confirmation arrives!
  let dropNextIssueThreadResponse = false;
  let firstDroppedSignal: (() => void) | undefined;
  const firstResponseDropped = new Promise<void>((resolve) => {
    firstDroppedSignal = resolve;
  });

  const server = NodeHttp.createServer(async (req, res) => {
    const chunks: Buffer[] = [];
    for await (const chunk of req) chunks.push(Buffer.from(chunk));
    const body = chunks.length > 0 ? Buffer.concat(chunks) : undefined;
    const host = req.headers.host ?? "127.0.0.1";
    const headers = new Headers();
    for (const [k, v] of Object.entries(req.headers)) {
      if (Array.isArray(v)) {
        for (const item of v) headers.append(k, item);
      } else if (v !== undefined) {
        headers.set(k, v);
      }
    }
    const webReq = new Request(`http://${host}${req.url ?? "/"}`, {
      method: req.method ?? "GET",
      headers,
      ...(body && req.method !== "GET" && req.method !== "HEAD" ? { body } : {}),
    });
    const webRes = await app.handler(webReq);

    // Simulate network disconnect AFTER the server executed the issue-thread launch,
    // right BEFORE the HTTP confirmation reaches the client!
    if (
      dropNextIssueThreadResponse &&
      req.method === "POST" &&
      req.url?.includes("/issue-threads")
    ) {
      dropNextIssueThreadResponse = false;
      res.socket?.destroy();
      firstDroppedSignal?.();
      return;
    }

    const outHeaders: Record<string, string | string[]> = {};
    webRes.headers.forEach((value, key) => {
      if (key.toLowerCase() === "set-cookie") {
        const current = outHeaders[key];
        outHeaders[key] = Array.isArray(current)
          ? [...current, value]
          : current
            ? [current, value]
            : [value];
      } else {
        outHeaders[key] = value;
      }
    });
    res.writeHead(webRes.status, outHeaders);
    const resBuf = Buffer.from(await webRes.arrayBuffer());
    res.end(resBuf);
  });

  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  const address = server.address();
  if (!address || typeof address === "string") throw new Error("Expected TCP address");
  const baseUrl = `http://127.0.0.1:${address.port}`;

  const httpCall = (path: string, method = "GET", cookie?: string, body?: unknown) =>
    // @effect-diagnostics-next-line globalFetch:off - Real local HTTP client exercises TCP socket drop before confirmation.
    fetch(`${baseUrl}${path}`, {
      method,
      headers: {
        "sec-fetch-site": "same-origin",
        "content-type": "application/json",
        ...(cookie ? { cookie } : {}),
      },
      ...(body === undefined ? {} : { body: JSON.stringify(body) }),
    });

  const httpJson = async (path: string, method = "GET", cookie?: string, body?: unknown) => {
    const res = await httpCall(path, method, cookie, body);
    const text = await res.text();
    if (!text) {
      throw new Error(`Empty body on ${method} ${path} (status ${res.status})`);
    }
    try {
      return { res, data: JSON.parse(text) as unknown };
    } catch {
      throw new Error(`Non-JSON body on ${method} ${path} (status ${res.status}): ${text}`);
    }
  };

  const cookieFrom = (response: Response) => response.headers.get("set-cookie")!.split(";")[0]!;

  try {
    const ownerCookie = cookieFrom(await httpCall("/test-login", "POST"));
    const { data: roomData } = await httpJson("/api/rooms", "POST", ownerCookie, {
      slug: "issue-flow",
      name: "Issue Flow",
      projectId,
    });
    const room = decodeRoom(roomData);
    const roomPath = `/api/rooms/${room.id}`;
    const details = (await httpJson(roomPath, "GET", ownerCookie)).data as {
      member: { id: string };
      channels: Array<RoomChannel>;
    };
    const channel = decodeChannel(details.channels[0]);
    const ownerMemberId = details.member.id;

    // Invite a non-owner member (Alice)
    const invite = decodeInvite(
      (await httpJson(`${roomPath}/invites`, "POST", ownerCookie, { role: "member" })).data,
    );
    const aliceCookie = cookieFrom(
      await httpCall("/api/rooms/redeem", "POST", undefined, {
        token: invite.token,
        displayName: "Alice",
      }),
    );

    // Permission check: non-owner cannot start a worktree thread
    const forbiddenMember = await httpCall(`${roomPath}/issue-threads`, "POST", aliceCookie, {
      clientRequestId: "alice-attempt",
      channelId: channel.id,
      issueUrl: "https://github.com/benwilliams0540/t3code/issues/67",
      providerInstanceId: "codex",
      model: "gpt-5.1-codex",
    });
    expect(forbiddenMember.status).toBe(403);

    // Permission check: wrong projectId is rejected
    const forbiddenProject = await httpCall(`${roomPath}/issue-threads`, "POST", ownerCookie, {
      clientRequestId: "wrong-project",
      channelId: channel.id,
      projectId: "project:unauthorized",
      issueUrl: "https://github.com/benwilliams0540/t3code/issues/67",
      providerInstanceId: "codex",
      model: "gpt-5.1-codex",
    });
    expect(forbiddenProject.status).toBe(403);

    // 1. Start an issue-linked thread + worktree, and DROP the connection before confirmation arrives!
    const issuePayload = {
      clientRequestId: "disconnect-retry-key-1",
      channelId: channel.id,
      issueUrl: "https://github.com/benwilliams0540/t3code/issues/67",
      issueTitle: "Start an issue-linked T3 thread and worktree",
      projectId,
      baseRef: "main",
      providerInstanceId: "codex",
      model: "gpt-5.1-codex",
    };

    dropNextIssueThreadResponse = true;
    await expect(
      httpCall(`${roomPath}/issue-threads`, "POST", ownerCookie, issuePayload),
    ).rejects.toThrow();
    await firstResponseDropped;

    // 2. Retry the exact same request with the same clientRequestId after the disconnect!
    const retryRes = await httpCall(`${roomPath}/issue-threads`, "POST", ownerCookie, issuePayload);
    expect(retryRes.status).toBe(200);
    const firstIssueThread = decodeIssueThread(await retryRes.json());
    expect(firstIssueThread.resumed).toBe(true);
    expect(firstIssueThread.threadId).toBeTruthy();
    expect(firstIssueThread.issueUrl).toBe("https://github.com/benwilliams0540/t3code/issues/67");
    expect(firstIssueThread.issueDisplayKey).toBe("#67");

    // Wait for T3's background worktree preparation to bind branch + worktreePath on the thread.
    let hydrated: RoomIssueThread | undefined;
    await expect
      .poll(async () => {
        const list = (await httpJson(`${roomPath}/issue-threads`, "GET", ownerCookie))
          .data as Array<RoomIssueThread>;
        const match = list.find((entry) => entry.id === firstIssueThread.id);
        if (match?.worktreePath) hydrated = decodeIssueThread(match);
        return hydrated?.worktreePath ?? null;
      })
      .toBeTruthy();
    expect(hydrated!.branch).toBeTruthy();
    expect(hydrated!.worktreePath).toBeTruthy();

    // Re-retrying a third time STILL returns the exact same thread and worktree!
    const thirdRes = await httpCall(`${roomPath}/issue-threads`, "POST", ownerCookie, issuePayload);
    expect(thirdRes.status).toBe(200);
    const thirdIssueThread = decodeIssueThread(await thirdRes.json());
    expect(thirdIssueThread.threadId).toBe(hydrated!.threadId);
    expect(thirdIssueThread.worktreePath).toBe(hydrated!.worktreePath);
    expect(thirdIssueThread.branch).toBe(hydrated!.branch);

    // Verify EXACTLY ONE thread in SQLite and EXACTLY ONE created worktree in Git!
    const threadCount = (await httpJson("/test/thread-count", "GET")).data as {
      count: number;
    };
    expect(threadCount.count).toBe(1);
    const worktreesAfterRetry = listWorktrees(repoDir);
    expect(worktreesAfterRetry).toHaveLength(2); // main repo + exactly 1 created worktree
    expect(worktreesAfterRetry).toContain(NodeFS.realpathSync(hydrated!.worktreePath!));

    // Verify NO secret .env file was copied into the created worktree, and only 1 announcement message exists!
    expect(NodeFS.existsSync(NodePath.join(hydrated!.worktreePath!, ".env"))).toBe(false);
    expect(NodeFS.existsSync(NodePath.join(hydrated!.worktreePath!, "README.md"))).toBe(true);
    const messages = (
      await httpJson(`${roomPath}/channels/${channel.id}/messages`, "GET", ownerCookie)
    ).data as Array<{ id: string; bodyMarkdown: string }>;
    expect(messages).toHaveLength(1);
    expect(messages[0]!.bodyMarkdown).toContain("benwilliams0540/t3code#67");

    // Reusing the same clientRequestId with a different issueUrl must fail with 409 Conflict
    const conflictRes = await httpCall(`${roomPath}/issue-threads`, "POST", ownerCookie, {
      ...issuePayload,
      issueUrl: "https://github.com/benwilliams0540/t3code/issues/66",
    });
    expect(conflictRes.status).toBe(409);

    // Link an eventual PR to the thread and confirm it surfaces in issue-threads & work!
    const linkPrRes = await httpCall("/test/link-pr", "POST", undefined, {
      threadId: hydrated!.threadId,
      prUrl: "https://github.com/benwilliams0540/t3code/pull/99",
      prNumber: 99,
    });
    expect(linkPrRes.status).toBe(204);

    const listWithPr = (await httpJson(`${roomPath}/issue-threads`, "GET", ownerCookie))
      .data as Array<RoomIssueThread>;
    expect(listWithPr[0]!.prUrl).toBe("https://github.com/benwilliams0540/t3code/pull/99");
    expect(listWithPr[0]!.prNumber).toBe(99);

    // Parallel implementation with a NEW clientRequestId creates a 2nd separate worktree & thread!
    const { res: parallelRes, data: parallelData } = await httpJson(
      `${roomPath}/issue-threads`,
      "POST",
      ownerCookie,
      {
        ...issuePayload,
        clientRequestId: "parallel-impl-key-2",
      },
    );
    expect(parallelRes.status).toBe(201);
    const parallelThread = decodeIssueThread(parallelData);
    expect(parallelThread.threadId).not.toBe(hydrated!.threadId);
    let parallelHydrated: RoomIssueThread | undefined;
    await expect
      .poll(async () => {
        const list = (await httpJson(`${roomPath}/issue-threads`, "GET", ownerCookie))
          .data as Array<RoomIssueThread>;
        const match = list.find((entry) => entry.id === parallelThread.id);
        if (match?.worktreePath) parallelHydrated = decodeIssueThread(match);
        return parallelHydrated?.worktreePath ?? null;
      })
      .toBeTruthy();
    expect(parallelHydrated!.worktreePath).not.toBe(hydrated!.worktreePath);
    expect(listWorktrees(repoDir)).toHaveLength(3); // main + 2 separate worktrees

    // A retry sent while the first copy of the request is still running shares its launch.
    const racePayload = { ...issuePayload, clientRequestId: "race-key-3" };
    const raced = await Promise.all([
      httpJson(`${roomPath}/issue-threads`, "POST", ownerCookie, racePayload),
      httpJson(`${roomPath}/issue-threads`, "POST", ownerCookie, racePayload),
    ]);
    expect(raced.map(({ res }) => res.status).toSorted()).toEqual([200, 201]);
    const racedThreads = raced.map(({ data }) => decodeIssueThread(data));
    expect(racedThreads[0]!.threadId).toBe(racedThreads[1]!.threadId);
    expect(((await httpJson("/test/thread-count", "GET")).data as { count: number }).count).toBe(3);
    await expect
      .poll(async () => {
        const list = (await httpJson(`${roomPath}/issue-threads`, "GET", ownerCookie))
          .data as Array<RoomIssueThread>;
        return list.find((entry) => entry.id === racedThreads[0]!.id)?.worktreePath ?? null;
      })
      .toBeTruthy();
    expect(listWorktrees(repoDir)).toHaveLength(4); // main + 3, not 5

    // 3. Needs You privacy & offline honesty (#66)
    // Simulate a pending command approval on the owner's thread.
    const { res: simRes } = await httpJson("/test/simulate-approval", "POST", undefined, {
      threadId: hydrated!.threadId,
    });
    expect(simRes.status).toBe(200);

    // Owner sees the private approval in Needs You AND can open the thread & see worktreePath.
    const ownerWork = decodeWorkSnapshot(
      (await httpJson(`${roomPath}/work`, "GET", ownerCookie)).data,
    );
    expect(ownerWork.needsYou.availability).toBe("live");
    expect(ownerWork.needsYou.items).toEqual([
      expect.objectContaining({
        kind: "approval",
        summary: "Command approval needed",
        threadId: hydrated!.threadId,
        issueUrl: "https://github.com/benwilliams0540/t3code/issues/67",
      }),
    ]);
    const ownerIssueWorkItem = ownerWork.items.find((item) => item.threadId === hydrated!.threadId);
    expect(ownerIssueWorkItem).toMatchObject({
      status: "waiting",
      canOpenThread: true,
      worktreePath: hydrated!.worktreePath,
      prUrl: "https://github.com/benwilliams0540/t3code/pull/99",
    });

    // Non-owner (Alice) NEVER sees private approvals, threadId, or local worktreePath!
    const aliceWorkRaw = await (await httpCall(`${roomPath}/work`, "GET", aliceCookie)).text();
    expect(aliceWorkRaw).not.toContain(hydrated!.threadId!);
    expect(aliceWorkRaw).not.toContain(hydrated!.worktreePath!);
    expect(aliceWorkRaw).not.toContain("Command approval");
    const aliceWork = decodeWorkSnapshot(JSON.parse(aliceWorkRaw));
    expect(aliceWork.needsYou.items).toEqual([]);
    expect(aliceWork.items[0]).toMatchObject({
      canOpenThread: false,
      threadId: null,
      worktreePath: null,
    });
    expect(
      aliceWork.items.some(
        (item) => item.status === "waiting" && item.sharedWaitingSummary === "Waiting on host",
      ),
    ).toBe(true);

    // Offline host honesty: when an owner's linked peer machine goes unreachable,
    // Needs You MUST report availability: "unavailable", NEVER "live" all-clear!
    expect(
      (
        await httpCall("/test/insert-peer-agent", "POST", undefined, {
          roomId: room.id,
          ownerMemberId,
        })
      ).status,
    ).toBe(204);
    peerStatus = "unreachable";
    const offlineOwnerWork = decodeWorkSnapshot(
      await (await httpCall(`${roomPath}/work`, "GET", ownerCookie)).json(),
    );
    expect(offlineOwnerWork.needsYou.availability).toBe("unavailable");
    expect(offlineOwnerWork.needsYou.unavailableReason).toMatch(/offline/i);
  } finally {
    await new Promise<void>((resolve) => server.close(() => resolve()));
    await app.dispose();
    NodeFS.rmSync(tempRoot, { recursive: true, force: true });
  }
});
