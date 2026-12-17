import {
  EnvironmentId,
  OrchestratorMcpCapabilitiesResult,
  OrchestratorMcpThreadReadResult,
  OrchestratorMcpThreadSendResult,
  OrchestratorMcpThreadWaitResult,
  type RoomAgent,
  type RoomMember,
  type RoomMessage,
  type RoomPeerProvider,
} from "@t3tools/contracts";
import * as Effect from "effect/Effect";
import * as Schema from "effect/Schema";
import * as KeyedLock from "@t3tools/shared/KeyedLock";
import { ProjectToolkit } from "../mcp/toolkits/project/tools.ts";
import { PeerLinks } from "../peer/PeerLinks.ts";
import { PeerMcpClient } from "../peer/PeerMcpClient.ts";
import type { RoomsMemberPeerLinks } from "./RoomsMemberPeerLinks.ts";
import { now, type RoomsStore } from "./RoomsStore.ts";

class RoomPeerAgentError extends Schema.TaggedError<RoomPeerAgentError>()("RoomPeerAgentError", {
  message: Schema.String,
}) {}

const modes = {
  approval_required: "approval-required",
  auto_accept_edits: "auto-accept-edits",
  auto: "auto",
} as const;

export const makeRoomsPeerAgents = Effect.fn("makeRoomsPeerAgents")(function* (
  memberPeers: RoomsMemberPeerLinks,
) {
  const links = yield* PeerLinks;
  const client = yield* PeerMcpClient;
  const launchLock = yield* KeyedLock.make<string>();
  const callHost = <S extends Schema.Decoder<unknown>>(
    environmentId: string,
    tool: string,
    success: S,
    args: Record<string, unknown>,
    runtimeMode: (typeof modes)[keyof typeof modes] = "approval-required",
    timeout = 10000,
  ) =>
    client
      .call({
        environmentId: EnvironmentId.make(environmentId),
        tool,
        arguments: args,
        limits: { runtimeMode, interactionMode: "default" },
        success,
      })
      .pipe(Effect.timeout(timeout));

  const discover = Effect.gen(function* () {
    if (!(yield* links.enabled)) return [];
    const peers = yield* links.list.pipe(Effect.timeout(10000));
    return yield* Effect.forEach(
      peers,
      (peer) => {
        const identity = { environmentId: peer.environmentId, label: peer.label };
        const unavailable: typeof RoomPeerProvider.Type = {
          ...identity,
          status: peer.status === "expired" ? ("expired" as const) : ("unreachable" as const),
          projects: [],
          providers: [],
        };
        if (peer.status !== "reachable") return Effect.succeed(unavailable);
        const id = peer.environmentId;
        return Effect.all(
          [
            callHost(id, "orchestrator_capabilities", OrchestratorMcpCapabilitiesResult, {}),
            callHost(id, "t3_project_list", ProjectToolkit.tools.t3_project_list.successSchema, {
              limit: 100,
            }),
          ],
          { concurrency: 2 },
        ).pipe(
          Effect.map(([capabilities, projects]) => ({
            ...identity,
            status: "reachable" as const,
            projects: projects.projects.map(({ id, title }) => ({ id, title })),
            providers: capabilities.providers.map((provider) => ({
              id: provider.providerInstanceId,
              displayName: provider.displayName ?? provider.driverKind,
              models: provider.models.map(({ id, label }) => ({ id, label: label ?? id })),
            })),
          })),
          Effect.orElseSucceed(() => unavailable),
        );
      },
      { concurrency: 4 },
    );
  });

  const run = Effect.fn("RoomsPeerAgents.run")(function* (
    store: RoomsStore,
    member: RoomMember,
    agent: RoomAgent,
    message: RoomMessage,
    prompt: string,
  ) {
    const { environmentId, remoteProjectId, providerInstanceId, runtimeModeCeiling } = agent;
    if (
      agent.ownerMemberId !== member.id ||
      !environmentId ||
      !remoteProjectId ||
      !providerInstanceId ||
      runtimeModeCeiling === "read_only"
    ) {
      return yield* new RoomPeerAgentError({ message: "Peer agent unavailable." });
    }
    const isHostPeer = member.role === "owner";
    if (isHostPeer && !(yield* links.enabled)) {
      return yield* new RoomPeerAgentError({ message: "Peer agent unavailable." });
    }
    const mode = modes[runtimeModeCeiling];
    const { sql } = store;
    const { roomId, channelId } = message;
    const agentId = agent.id;
    const callTool = <S extends Schema.Decoder<unknown>>(
      tool: string,
      success: S,
      args: Record<string, unknown>,
      timeout = 10000,
    ) =>
      isHostPeer
        ? callHost(environmentId, tool, success, args, mode, timeout)
        : memberPeers.call(roomId, member.id, environmentId, tool, success, args, mode, timeout);

    const threadId = yield* launchLock.withLock(
      `room:${roomId}:${channelId}:${agentId}`,
      Effect.gen(function* () {
        const [binding] = yield* sql<{ threadId: string; environmentId: string }>`
        SELECT remote_thread_id AS threadId, environment_id AS environmentId
        FROM room_peer_thread_bindings WHERE room_id = ${roomId}
        AND channel_id = ${channelId} AND agent_id = ${agentId}`;
        if (binding?.environmentId === environmentId) return binding.threadId;
        const launched = yield* callTool(
          "t3_thread_launch",
          ProjectToolkit.tools.t3_thread_launch.successSchema,
          {
            projectId: remoteProjectId,
            title: `Room / @${agent.handle}`,
            modelSelection: { instanceId: providerInstanceId, model: agent.model },
            runtimeMode: mode,
            generateTitle: false,
            clientRequestId: `room:${roomId}:${channelId}:${agentId}`,
          },
        );
        const timestamp = now();
        yield* sql`INSERT INTO room_peer_thread_bindings
        (room_id, channel_id, agent_id, environment_id, remote_thread_id, created_at, updated_at)
        VALUES (${roomId}, ${channelId}, ${agentId}, ${environmentId}, ${launched.threadId}, ${timestamp}, ${timestamp})
        ON CONFLICT (room_id, channel_id, agent_id) DO UPDATE SET
          environment_id = excluded.environment_id, remote_thread_id = excluded.remote_thread_id,
          updated_at = excluded.updated_at`;
        return launched.threadId;
      }),
    );
    const sent = yield* callTool("t3_thread_send", OrchestratorMcpThreadSendResult, {
      threadId,
      message: prompt,
      mode: "queue",
      clientRequestId: `room:${message.id}:${agentId}`,
    });
    const runId = sent.runId;
    for (let attempt = 0; attempt < 4; attempt++) {
      const waited = yield* callTool(
        "t3_thread_wait",
        OrchestratorMcpThreadWaitResult,
        {
          threadId,
          runId,
          timeoutMs: 20000,
        },
        25000,
      );
      if (waited.timedOut) continue;
      const result = yield* callTool("t3_thread_read", OrchestratorMcpThreadReadResult, {
        threadId,
        view: "messages",
        limit: 100,
        maxCharsPerItem: 16000,
      });
      const reply = result.items
        .filter((item) => item.runId === runId && item.type === "assistant_message")
        .map((item) => item.text)
        .filter(Boolean)
        .join("\n\n");
      return {
        threadId,
        runId,
        reply: reply || `Linked machine turn ${waited.status.replaceAll("_", " ")}.`,
      };
    }
    return { threadId, runId, reply: "The linked machine did not finish this reply in time." };
  });
  return { discover, run };
});
