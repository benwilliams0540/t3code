import {
  ThreadId,
  type OrchestrationV2PendingRuntimeRequestSummary,
  type OrchestrationV2ThreadShell,
  type Room,
  type RoomMember,
  type RoomNeedsYouAvailability,
  type RoomNeedsYouItem,
  type RoomWorkItem,
  type RoomWorkSnapshot,
  type RoomWorkStatus,
} from "@t3tools/contracts";
import * as Effect from "effect/Effect";
import * as Result from "effect/Result";

import { OrchestratorV2 } from "../orchestration-v2/Orchestrator.ts";
import { PeerLinks } from "../peer/PeerLinks.ts";
import { extractThreadPr } from "./RoomsIssueThreads.ts";
import type { RoomsMemberPeerLinks } from "./RoomsMemberPeerLinks.ts";
import { now, type RoomsStore } from "./RoomsStore.ts";

function mapShellWorkStatus(shell: OrchestrationV2ThreadShell): RoomWorkStatus {
  if (shell.pendingRuntimeRequest !== null || shell.status === "waiting") return "waiting";
  switch (shell.status) {
    case "preparing":
    case "starting":
      return "preparing";
    case "queued":
      return "queued";
    case "running":
      return "running";
    case "completed":
    case "idle":
      return "completed";
    case "failed":
    case "interrupted":
    case "cancelled":
    case "rolled_back":
      return "failed";
  }
}

function describePendingRequest(request: OrchestrationV2PendingRuntimeRequestSummary): {
  readonly kind: RoomNeedsYouItem["kind"];
  readonly summary: string;
} {
  switch (request.kind) {
    case "command":
      return { kind: "approval", summary: "Command approval needed" };
    case "file-read":
      return { kind: "approval", summary: "File read approval needed" };
    case "file-change":
      return { kind: "approval", summary: "File change approval needed" };
    case "permission":
      return { kind: "approval", summary: "Permission approval needed" };
    case "dynamic_tool_call":
      return { kind: "approval", summary: "Tool approval needed" };
    case "mcp-elicitation":
      return { kind: "input", summary: "Tool input needed" };
    case "user_input":
      return { kind: "input", summary: "Input needed" };
    case "auth_refresh":
      return { kind: "blocked", summary: "Sign-in refresh needed" };
  }
}

export const makeRoomsWork = Effect.fn("makeRoomsWork")(function* (
  store: RoomsStore,
  memberPeers: RoomsMemberPeerLinks,
) {
  const orchestrator = yield* OrchestratorV2;
  const peerLinks = yield* PeerLinks;

  const snapshot = Effect.fn("RoomsWork.snapshot")(function* (room: Room, viewer: RoomMember) {
    const checkedAt = now();
    const channels = yield* store.channels(room.id);
    const channelNames = new Map(channels.map((channel) => [channel.id, channel.name]));
    const issueRows = yield* store.issueThreads(room.id);
    const agentTurns = yield* store.linkedAgentTurns(room.id);
    const viewerAgents = yield* store.agents(room.id, viewer.role === "owner", viewer.id);

    let availability: RoomNeedsYouAvailability = "live";
    let unavailableReason: string | null = null;
    const markUnavailable = (reason: string) => {
      availability = "unavailable";
      unavailableReason ??= reason;
    };

    // Check linked peer environments if this viewer owns peer agents in the room.
    const peerEnvStatus = new Map<string, "reachable" | "unreachable" | "expired">();
    const ownedPeerAgents = viewerAgents.filter(
      (agent) =>
        agent.sourceKind === "peer_provider" &&
        agent.ownerMemberId === viewer.id &&
        agent.disabledAt === null &&
        agent.environmentId !== null,
    );
    if (ownedPeerAgents.length > 0) {
      if (viewer.role === "owner") {
        const enabled = yield* peerLinks.enabled.pipe(Effect.orElseSucceed(() => false));
        if (!enabled) {
          markUnavailable("Linked machine status is unavailable.");
        } else {
          const listed = yield* peerLinks.list.pipe(Effect.result);
          if (Result.isFailure(listed)) {
            markUnavailable("Could not reach linked machine status.");
          } else {
            for (const peer of listed.success) {
              peerEnvStatus.set(peer.environmentId, peer.status);
            }
            for (const agent of ownedPeerAgents) {
              const status = peerEnvStatus.get(agent.environmentId!);
              if (status !== "reachable") {
                markUnavailable(
                  status === "expired"
                    ? "A linked machine session expired; pending items cannot be confirmed."
                    : "A linked machine is offline; pending items cannot be confirmed.",
                );
              }
            }
          }
        }
      } else {
        const listed = yield* memberPeers.statuses(room.id, viewer.id).pipe(Effect.result);
        if (Result.isFailure(listed)) {
          markUnavailable("Could not reach linked machine status.");
        } else {
          for (const [envId, status] of listed.success) {
            peerEnvStatus.set(envId, status);
          }
          for (const agent of ownedPeerAgents) {
            const status = peerEnvStatus.get(agent.environmentId!);
            if (status !== "reachable") {
              markUnavailable(
                status === "expired"
                  ? "A linked machine session expired; pending items cannot be confirmed."
                  : "A linked machine is offline; pending items cannot be confirmed.",
              );
            }
          }
        }
      }
    }

    const items: RoomWorkItem[] = [];
    const needsYouItems: RoomNeedsYouItem[] = [];
    const seenThreads = new Set<string>();

    const inspectLocalShell = (threadId: string) =>
      orchestrator.getThreadShell(ThreadId.make(threadId)).pipe(Effect.result);

    const recordNeedsYou = (
      shell: OrchestrationV2ThreadShell,
      meta: {
        readonly id: string;
        readonly title: string;
        readonly channelId: string;
        readonly channelName: string;
        readonly messageId: string | null;
        readonly threadId: string;
        readonly issueUrl: string | null;
        readonly updatedAt: string;
      },
    ) => {
      if (shell.pendingRuntimeRequest !== null) {
        const desc = describePendingRequest(shell.pendingRuntimeRequest);
        needsYouItems.push({
          id: `${meta.id}:${shell.pendingRuntimeRequest.id}`,
          kind: desc.kind,
          summary: desc.summary,
          title: meta.title,
          channelId: meta.channelId,
          channelName: meta.channelName,
          messageId: meta.messageId,
          threadId: meta.threadId,
          environmentId: null,
          issueUrl: meta.issueUrl,
          createdAt: String(shell.pendingRuntimeRequest.createdAt),
        });
      } else if (shell.hasActionableProposedPlan) {
        needsYouItems.push({
          id: `${meta.id}:plan`,
          kind: "plan",
          summary: "Proposed plan ready",
          title: meta.title,
          channelId: meta.channelId,
          channelName: meta.channelName,
          messageId: meta.messageId,
          threadId: meta.threadId,
          environmentId: null,
          issueUrl: meta.issueUrl,
          createdAt: meta.updatedAt,
        });
      } else if (shell.status === "waiting") {
        needsYouItems.push({
          id: `${meta.id}:waiting`,
          kind: "blocked",
          summary: "Waiting for your input",
          title: meta.title,
          channelId: meta.channelId,
          channelName: meta.channelName,
          messageId: meta.messageId,
          threadId: meta.threadId,
          environmentId: null,
          issueUrl: meta.issueUrl,
          createdAt: meta.updatedAt,
        });
      }
    };

    // 1. Issue-linked worktree threads
    for (const row of issueRows) {
      seenThreads.add(row.threadId);
      const isOwner = viewer.id === row.createdByMemberId && viewer.role === "owner";
      const channelName = channelNames.get(row.channelId) ?? "general";
      const shellResult = yield* inspectLocalShell(row.threadId);
      let shell: OrchestrationV2ThreadShell | null = null;
      let status: RoomWorkStatus = "preparing";
      if (Result.isFailure(shellResult)) {
        status = "unavailable";
        if (isOwner) markUnavailable("Could not read local thread state.");
      } else {
        shell = shellResult.success;
        status = shell ? mapShellWorkStatus(shell) : "preparing";
      }

      const pr = extractThreadPr(shell);
      const branch = shell?.branch ?? row.branch;
      const worktreePath = shell?.worktreePath ?? row.worktreePath;
      const prUrl = pr.prUrl ?? row.prUrl;
      const prNumber = pr.prNumber ?? row.prNumber;
      const prState = pr.prState ?? row.prState;
      const waitingOnOwner =
        shell !== null &&
        (shell.pendingRuntimeRequest !== null ||
          shell.hasActionableProposedPlan ||
          shell.status === "waiting");

      if (shell && isOwner && waitingOnOwner) {
        recordNeedsYou(shell, {
          id: `issue:${row.id}`,
          title: `${row.issueScope}#${row.issueKey} · ${row.issueTitle}`,
          channelId: row.channelId,
          channelName,
          messageId: row.roomMessageId,
          threadId: row.threadId,
          issueUrl: row.issueUrl,
          updatedAt: row.updatedAt,
        });
      }

      items.push({
        id: `issue:${row.id}`,
        kind: "issue_thread",
        channelId: row.channelId,
        channelName,
        messageId: row.roomMessageId,
        title: row.issueTitle,
        agentHandle: null,
        agentDisplayName: null,
        status: waitingOnOwner ? "waiting" : status,
        sharedWaitingSummary: waitingOnOwner ? "Waiting on host" : null,
        issueUrl: row.issueUrl,
        issueDisplayKey: `#${row.issueKey}`,
        branch,
        prUrl,
        prNumber,
        prState,
        canOpenThread: isOwner,
        threadId: isOwner ? row.threadId : null,
        environmentId: null,
        worktreePath: isOwner ? worktreePath : null,
        updatedAt: row.updatedAt,
      });
    }

    // 2. Agent-linked turns (deduplicated per threadId, newest message first)
    for (const turn of agentTurns) {
      if (seenThreads.has(turn.linkedThreadId)) continue;
      seenThreads.add(turn.linkedThreadId);
      const isOwner = viewer.id === turn.agentOwnerMemberId && viewer.role === "owner";

      let status: RoomWorkStatus = turn.linkedRunId ? "completed" : "running";
      let waitingOnOwner = false;
      let branch: string | null = null;
      let worktreePath: string | null = null;
      let prUrl: string | null = null;
      let prNumber: number | null = null;
      let prState: string | null = null;

      if (turn.linkedEnvironmentId) {
        const peerStatus = peerEnvStatus.get(turn.linkedEnvironmentId);
        if (peerStatus && peerStatus !== "reachable") {
          status = "unavailable";
        }
      } else {
        const shellResult = yield* inspectLocalShell(turn.linkedThreadId);
        if (Result.isFailure(shellResult)) {
          status = "unavailable";
          if (isOwner) markUnavailable("Could not read local thread state.");
        } else if (shellResult.success) {
          const shell = shellResult.success;
          status = mapShellWorkStatus(shell);
          branch = shell.branch;
          worktreePath = shell.worktreePath;
          const pr = extractThreadPr(shell);
          prUrl = pr.prUrl;
          prNumber = pr.prNumber;
          prState = pr.prState;
          waitingOnOwner =
            shell.pendingRuntimeRequest !== null ||
            shell.hasActionableProposedPlan ||
            shell.status === "waiting";
          if (isOwner && waitingOnOwner) {
            recordNeedsYou(shell, {
              id: `turn:${turn.messageId}`,
              title: turn.agentHandle
                ? `@${turn.agentHandle} in #${turn.channelName}`
                : turn.agentDisplayName,
              channelId: turn.channelId,
              channelName: turn.channelName,
              messageId: turn.messageId,
              threadId: turn.linkedThreadId,
              issueUrl: null,
              updatedAt: turn.createdAt,
            });
          }
        }
      }

      items.push({
        id: `turn:${turn.messageId}`,
        kind: "agent_turn",
        channelId: turn.channelId,
        channelName: turn.channelName,
        messageId: turn.messageId,
        title: turn.agentHandle
          ? `@${turn.agentHandle} in #${turn.channelName}`
          : turn.agentDisplayName,
        agentHandle: turn.agentHandle,
        agentDisplayName: turn.agentDisplayName,
        status: waitingOnOwner ? "waiting" : status,
        sharedWaitingSummary: waitingOnOwner ? "Waiting on host" : null,
        issueUrl: null,
        issueDisplayKey: null,
        branch,
        prUrl,
        prNumber,
        prState,
        canOpenThread: isOwner,
        threadId: isOwner ? turn.linkedThreadId : null,
        environmentId: isOwner ? turn.linkedEnvironmentId : null,
        worktreePath: isOwner ? worktreePath : null,
        updatedAt: turn.createdAt,
      });
    }

    const result: RoomWorkSnapshot = {
      checkedAt,
      items,
      needsYou: {
        availability,
        unavailableReason,
        items: needsYouItems,
      },
    };
    return result;
  });

  return { snapshot };
});
export type RoomsWork = Effect.Success<ReturnType<typeof makeRoomsWork>>;
