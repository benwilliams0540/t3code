// @effect-diagnostics nodeBuiltinImport:off - Deterministic launch ids use node:crypto SHA-256.
import * as NodeCrypto from "node:crypto";
import {
  CommandId,
  IssueTrackerKind,
  MessageId,
  ProjectId,
  ProviderInstanceId,
  ThreadId,
  type OrchestrationV2ThreadShell,
  type Room,
  type RoomIssueThread,
  type RoomIssueThreadCreate,
  type RoomIssueThreadStatus,
  type RoomMember,
  type RoomStreamEvent,
} from "@t3tools/contracts";
import * as KeyedLock from "@t3tools/shared/KeyedLock";
import * as Effect from "effect/Effect";
import * as Fiber from "effect/Fiber";
import * as Option from "effect/Option";
import * as Schema from "effect/Schema";
import * as Scope from "effect/Scope";

import { DispatchModeLimit } from "../orchestration-v2/DispatchModeLimit.ts";
import { OrchestratorV2 } from "../orchestration-v2/Orchestrator.ts";
import { ThreadIssueService } from "../orchestration-v2/ThreadIssueService.ts";
import {
  ThreadLaunchBaseRefError,
  ThreadLaunchBranchConflictError,
  ThreadLaunchBranchExistsError,
  ThreadLaunchNotRepositoryError,
  ThreadLaunchRepositoryUnusableError,
  ThreadLaunchService,
} from "../orchestration-v2/ThreadLaunchService.ts";
import { ProjectService } from "../project/ProjectService.ts";
import { GitVcsDriver } from "../vcs/GitVcsDriver.ts";
import { RoomError } from "./RoomsError.ts";
import { now, type RoomsStore, type StoredRoomIssueThread } from "./RoomsStore.ts";

const runtimeModes = {
  approval_required: "approval-required",
  auto_accept_edits: "auto-accept-edits",
  auto: "auto",
} as const;

const isRoomError = Schema.is(RoomError);
const isBaseRefError = Schema.is(ThreadLaunchBaseRefError);
const isBranchExistsError = Schema.is(ThreadLaunchBranchExistsError);
const isBranchConflictError = Schema.is(ThreadLaunchBranchConflictError);
const isNotRepoError = Schema.is(ThreadLaunchNotRepositoryError);
const isRepoUnusableError = Schema.is(ThreadLaunchRepositoryUnusableError);

export interface ParsedGitHubIssue {
  readonly tracker: "github";
  readonly host: "github.com";
  readonly scope: string;
  readonly key: string;
  readonly displayKey: string;
  readonly canonicalUrl: string;
}

function parseGitHubIssueUrl(raw: string): ParsedGitHubIssue | null {
  let url: URL;
  try {
    url = new URL(raw.trim());
  } catch {
    return null;
  }
  if (url.protocol !== "https:" || url.hostname.toLowerCase() !== "github.com") return null;
  const match = /^\/([A-Za-z0-9_.-]+)\/([A-Za-z0-9_.-]+)\/issues\/([1-9][0-9]*)\/?$/.exec(
    url.pathname,
  );
  if (!match) return null;
  const owner = match[1]!;
  const repo = match[2]!;
  const issueNumber = match[3]!;
  const scope = `${owner}/${repo}`;
  return {
    tracker: "github",
    host: "github.com",
    scope,
    key: issueNumber,
    displayKey: `#${issueNumber}`,
    canonicalUrl: `https://github.com/${scope}/issues/${issueNumber}`,
  };
}

function deterministicLaunchIds(roomId: string, memberId: string, clientRequestId: string) {
  const digest = NodeCrypto.createHash("sha256")
    .update(JSON.stringify(["room:issue-thread", roomId, memberId, clientRequestId]))
    .digest("hex");
  return {
    commandId: CommandId.make(`room:issue-thread:${digest}`),
    threadId: ThreadId.make(`room:issue-thread:${digest}`),
    messageId: MessageId.make(`room:issue-thread:${digest}:msg`),
  };
}

function mapThreadStatus(
  shell: OrchestrationV2ThreadShell | null,
  fallback: string,
): RoomIssueThreadStatus {
  if (!shell) {
    if (
      fallback === "starting" ||
      fallback === "preparing" ||
      fallback === "running" ||
      fallback === "waiting" ||
      fallback === "idle" ||
      fallback === "completed" ||
      fallback === "failed"
    ) {
      return fallback;
    }
    return "starting";
  }
  if (shell.pendingRuntimeRequest !== null || shell.status === "waiting") return "waiting";
  switch (shell.status) {
    case "preparing":
    case "queued":
    case "starting":
      return "preparing";
    case "running":
      return "running";
    case "completed":
      return "completed";
    case "failed":
    case "interrupted":
    case "cancelled":
    case "rolled_back":
      return "failed";
    default:
      return "idle";
  }
}

export function extractThreadPr(shell: OrchestrationV2ThreadShell | null) {
  if (!shell) return { prUrl: null, prNumber: null, prState: null };
  const primary = shell.pullRequests?.find((entry) => entry.source !== "stack-dismissed");
  const fallback = shell.linkedPullRequest ?? shell.branchPullRequest ?? null;
  return {
    prUrl: primary?.url ?? fallback?.url ?? null,
    prNumber: primary?.number ?? fallback?.number ?? null,
    prState: primary?.snapshot?.state ?? null,
  };
}

function serializeIssueThread(
  row: StoredRoomIssueThread,
  shell: OrchestrationV2ThreadShell | null,
  viewer: RoomMember,
  resumed?: boolean,
): RoomIssueThread {
  const canInspectPrivate = viewer.id === row.createdByMemberId && viewer.role === "owner";
  const pr = extractThreadPr(shell);
  return {
    id: row.id,
    roomId: row.roomId,
    channelId: row.channelId,
    projectId: row.projectId,
    targetHost: row.targetHost,
    issueUrl: row.issueUrl,
    issueScope: row.issueScope,
    issueKey: row.issueKey,
    issueDisplayKey: `#${row.issueKey}`,
    issueTitle: row.issueTitle,
    status: mapThreadStatus(shell, row.status),
    roomMessageId: row.roomMessageId,
    threadId: canInspectPrivate ? row.threadId : null,
    environmentId: null,
    branch: shell?.branch ?? row.branch,
    worktreePath: canInspectPrivate ? (shell?.worktreePath ?? row.worktreePath) : null,
    prUrl: pr.prUrl ?? row.prUrl,
    prNumber: pr.prNumber ?? row.prNumber,
    prState: pr.prState ?? row.prState,
    ...(resumed === undefined ? {} : { resumed }),
    createdAt: row.createdAt,
    updatedAt: row.updatedAt,
  };
}

export const makeRoomsIssueThreads = Effect.fn("makeRoomsIssueThreads")(function* (
  store: RoomsStore,
  publish: (event: RoomStreamEvent) => Effect.Effect<void>,
  providers: Effect.Effect<ReadonlyArray<{ readonly id: string }>>,
  scope: Scope.Scope,
) {
  const orchestrator = yield* OrchestratorV2;
  const threadLaunch = yield* Effect.serviceOption(ThreadLaunchService);
  const threadIssues = yield* Effect.serviceOption(ThreadIssueService);
  const projectService = yield* Effect.serviceOption(ProjectService);
  const gitDriver = yield* Effect.serviceOption(GitVcsDriver);
  const launchLock = yield* KeyedLock.make<string>();
  const { sql } = store;

  const syncRowFromShell = Effect.fn("RoomsIssueThreads.syncRowFromShell")(function* (
    row: StoredRoomIssueThread,
  ) {
    const shell = yield* orchestrator
      .getThreadShell(ThreadId.make(row.threadId))
      .pipe(Effect.orElseSucceed(() => null));
    if (!shell) return { row, shell: null };
    const nextBranch = shell.branch ?? row.branch;
    const nextWorktree = shell.worktreePath ?? row.worktreePath;
    const pr = extractThreadPr(shell);
    const nextPrUrl = pr.prUrl ?? row.prUrl;
    const nextPrNumber = pr.prNumber ?? row.prNumber;
    const nextPrState = pr.prState ?? row.prState;
    const nextStatus = mapThreadStatus(shell, row.status);
    if (
      nextBranch !== row.branch ||
      nextWorktree !== row.worktreePath ||
      nextPrUrl !== row.prUrl ||
      nextPrNumber !== row.prNumber ||
      nextPrState !== row.prState ||
      nextStatus !== row.status
    ) {
      const updatedAt = now();
      yield* sql`UPDATE room_issue_threads
        SET branch = ${nextBranch}, worktree_path = ${nextWorktree},
            pr_url = ${nextPrUrl}, pr_number = ${nextPrNumber}, pr_state = ${nextPrState},
            status = ${nextStatus}, updated_at = ${updatedAt}
        WHERE id = ${row.id}`.pipe(Effect.ignore);
      return {
        row: {
          ...row,
          branch: nextBranch,
          worktreePath: nextWorktree,
          prUrl: nextPrUrl,
          prNumber: nextPrNumber,
          prState: nextPrState,
          status: nextStatus,
          updatedAt,
        },
        shell,
      };
    }
    return { row, shell };
  });

  const resolveBaseRef = Effect.fn("RoomsIssueThreads.resolveBaseRef")(function* (
    workspaceRoot: string,
    explicitBaseRef: string | undefined,
  ) {
    const trimmed = explicitBaseRef?.trim();
    if (trimmed) return trimmed;
    if (Option.isSome(gitDriver)) {
      const head = yield* gitDriver.value
        .execute({
          operation: "rooms.issueThread.baseRef",
          cwd: workspaceRoot,
          args: ["symbolic-ref", "--quiet", "--short", "HEAD"],
          allowNonZeroExit: true,
          timeoutMs: 5_000,
        })
        .pipe(Effect.orElseSucceed(() => null));
      const branch = head?.exitCode === 0 ? head.stdout.trim() : "";
      if (branch.length > 0) return branch;
    }
    return "HEAD";
  });

  const start = Effect.fn("RoomsIssueThreads.start")(function* (
    room: Room,
    member: RoomMember,
    input: RoomIssueThreadCreate,
  ) {
    if (member.role !== "owner") {
      return yield* new RoomError({
        status: 403,
        message: "Only the room host can start project worktree threads.",
      });
    }
    if (!room.projectId) {
      return yield* new RoomError({
        status: 400,
        message: "Link this room to a project before starting an issue worktree.",
      });
    }
    if (input.projectId !== undefined && input.projectId !== room.projectId) {
      return yield* new RoomError({
        status: 403,
        message: "Selected project is not authorized for this room.",
      });
    }
    const [channel] = yield* store.channel(room.id, input.channelId);
    if (!channel) {
      return yield* new RoomError({ status: 404, message: "Channel is unavailable." });
    }
    const parsed = parseGitHubIssueUrl(input.issueUrl);
    if (!parsed) {
      return yield* new RoomError({
        status: 400,
        message: "Enter a valid GitHub issue URL (https://github.com/owner/repo/issues/123).",
      });
    }

    const projectId = ProjectId.make(room.projectId);
    const issueTitle = input.issueTitle?.trim() || `${parsed.scope} ${parsed.displayKey}`;
    const lockKey = `${room.id}:${member.id}:${input.clientRequestId}`;

    // Run inside server scope under the keyed lock so a client disconnect before HTTP
    // confirmation finishes the single launch cleanly instead of leaving duplicate work.
    const work = launchLock.withLock(
      lockKey,
      Effect.gen(function* () {
        const [existing] = yield* store.issueThreadByRequest(
          room.id,
          member.id,
          input.clientRequestId,
        );
        if (existing) {
          if (
            existing.issueUrl !== parsed.canonicalUrl ||
            existing.channelId !== channel.id ||
            existing.projectId !== room.projectId
          ) {
            return yield* new RoomError({
              status: 409,
              message: "Request ID already used for another issue thread.",
            });
          }
          const synced = yield* syncRowFromShell(existing);
          if (synced.shell !== null && synced.row.roomMessageId !== null) {
            return {
              issueThread: serializeIssueThread(synced.row, synced.shell, member, true),
              created: false,
            };
          }
        }

        if (Option.isNone(threadLaunch) || Option.isNone(projectService)) {
          return yield* new RoomError({
            status: 503,
            message: "Thread and worktree launch service is unavailable.",
          });
        }

        const availableProviders = yield* providers;
        if (!availableProviders.some((entry) => entry.id === input.providerInstanceId)) {
          return yield* new RoomError({
            status: 400,
            message: "Choose a signed-in local provider.",
          });
        }

        const projectOpt = yield* projectService.value
          .getById(projectId)
          .pipe(
            Effect.mapError(
              () => new RoomError({ status: 500, message: "Could not load project." }),
            ),
          );
        if (Option.isNone(projectOpt)) {
          return yield* new RoomError({ status: 404, message: "Room project was not found." });
        }
        const project = projectOpt.value;
        const baseRef = yield* resolveBaseRef(project.workspaceRoot, input.baseRef);
        const requestedBranch = input.branch?.trim() || undefined;
        const workspaceStrategy = {
          type: "worktree" as const,
          baseRef,
          ...(requestedBranch ? { branch: requestedBranch } : {}),
        };

        const ids = deterministicLaunchIds(room.id, member.id, input.clientRequestId);
        const existingShell = yield* orchestrator
          .getThreadShell(ids.threadId)
          .pipe(Effect.orElseSucceed(() => null));

        if (!existing && !existingShell) {
          yield* threadLaunch.value.checkWorktreeBase({ projectId, workspaceStrategy }).pipe(
            Effect.mapError((error) => {
              if (
                isBaseRefError(error) ||
                isBranchExistsError(error) ||
                isBranchConflictError(error) ||
                isNotRepoError(error) ||
                isRepoUnusableError(error)
              ) {
                return new RoomError({ status: 400, message: error.message });
              }
              return new RoomError({
                status: 400,
                message: "Could not validate worktree base branch.",
              });
            }),
          );
        }

        const rowId = existing?.id ?? NodeCrypto.randomUUID();
        const createdAt = existing?.createdAt ?? now();
        if (!existing) {
          yield* sql`INSERT INTO room_issue_threads (
            id, room_id, channel_id, created_by_member_id, client_request_id,
            project_id, target_host, issue_tracker, issue_host, issue_scope, issue_key,
            issue_url, issue_title, thread_id, command_id, status, created_at, updated_at
          ) VALUES (
            ${rowId}, ${room.id}, ${channel.id}, ${member.id}, ${input.clientRequestId},
            ${room.projectId}, 'local', ${parsed.tracker}, ${parsed.host}, ${parsed.scope}, ${parsed.key},
            ${parsed.canonicalUrl}, ${issueTitle}, ${ids.threadId}, ${ids.commandId}, 'starting', ${createdAt}, ${createdAt}
          )
          ON CONFLICT(room_id, created_by_member_id, client_request_id) DO NOTHING`;
        }

        const mode = runtimeModes[input.runtimeMode ?? "approval_required"];
        const trimmedPrompt = input.prompt?.trim();
        const launchResult = yield* threadLaunch.value
          .launch({
            commandId: ids.commandId,
            threadId: ids.threadId,
            projectId,
            title: `${parsed.displayKey} ${issueTitle}`.slice(0, 120),
            titleRenamed: true,
            modelSelection: {
              instanceId: ProviderInstanceId.make(input.providerInstanceId),
              model: input.model,
            },
            runtimeMode: mode,
            interactionMode: "default",
            workspaceStrategy,
            ...(trimmedPrompt
              ? {
                  initialMessage: {
                    messageId: ids.messageId,
                    text: `Issue: ${parsed.canonicalUrl}\nRoom: ${room.name} (#${channel.slug})\n\n${trimmedPrompt}`,
                    attachments: [],
                  },
                }
              : {}),
            createdBy: "user",
            creationSource: "web",
          })
          .pipe(
            Effect.provideService(DispatchModeLimit, {
              runtimeMode: mode,
              interactionMode: "default",
            }),
            // A launch that produced no thread must not leave a row that Work shows as
            // "Preparing" forever. If the thread state cannot be read, keep the row.
            Effect.tapError(() =>
              orchestrator.getThreadShell(ids.threadId).pipe(
                Effect.flatMap((shell) =>
                  shell === null
                    ? sql`DELETE FROM room_issue_threads
                        WHERE id = ${rowId} AND room_message_id IS NULL`
                    : Effect.void,
                ),
                Effect.ignore,
              ),
            ),
            Effect.mapError((error) => {
              if (isRoomError(error)) return error;
              return new RoomError({
                status: 500,
                message:
                  error._tag === "ThreadManagementProviderInstanceDisabledError"
                    ? error.message
                    : "Could not start the issue worktree thread.",
              });
            }),
          );

        if (Option.isSome(threadIssues)) {
          yield* threadIssues.value
            .link({
              threadId: launchResult.threadId,
              ref: {
                projectId,
                tracker: IssueTrackerKind.make(parsed.tracker),
                host: parsed.host,
                scope: parsed.scope,
                key: parsed.key,
              },
              url: parsed.canonicalUrl,
              displayKey: parsed.displayKey,
              title: issueTitle,
              source: "manual",
            })
            .pipe(Effect.ignore);
        }

        const announcement = yield* store.append(
          {
            roomId: room.id,
            channelId: channel.id,
            replyToMessageId: null,
            authorKind: "system",
            authorId: member.id,
            authorNameSnapshot: member.displayName,
            bodyMarkdown: `Started worktree thread for ${parsed.scope}${parsed.displayKey}: ${issueTitle}\n${parsed.canonicalUrl}`,
            linkedEnvironmentId: null,
            linkedThreadId: launchResult.threadId,
            linkedRunId: null,
          },
          `issue-thread:${rowId}`,
        );
        if (announcement.created) {
          yield* publish({ type: "message", message: announcement.message });
        }

        const latestShell = yield* orchestrator
          .getThreadShell(launchResult.threadId)
          .pipe(Effect.orElseSucceed(() => null));
        const branch = latestShell?.branch ?? launchResult.projection.thread.branch ?? null;
        const worktreePath =
          latestShell?.worktreePath ?? launchResult.projection.thread.worktreePath ?? null;
        const pr = extractThreadPr(latestShell);
        const status = mapThreadStatus(latestShell, "preparing");
        const updatedAt = now();

        yield* sql`UPDATE room_issue_threads
          SET branch = ${branch}, worktree_path = ${worktreePath},
              pr_url = ${pr.prUrl}, pr_number = ${pr.prNumber}, pr_state = ${pr.prState},
              room_message_id = ${announcement.message.id}, status = ${status}, updated_at = ${updatedAt}
          WHERE id = ${rowId}`;
        yield* publish({ type: "room.changed", roomId: room.id });

        const [saved] = yield* store.issueThreadByRequest(
          room.id,
          member.id,
          input.clientRequestId,
        );
        return {
          issueThread: serializeIssueThread(
            saved!,
            latestShell,
            member,
            launchResult.resumed || Boolean(existing),
          ),
          created: !existing && !launchResult.resumed,
        };
      }),
    );

    const fiber = yield* Effect.forkIn(work, scope);
    return yield* Fiber.join(fiber);
  });

  const list = Effect.fn("RoomsIssueThreads.list")(function* (roomId: string, viewer: RoomMember) {
    const rows = yield* store.issueThreads(roomId);
    return yield* Effect.forEach(rows, (row) =>
      syncRowFromShell(row).pipe(
        Effect.map(({ row: updated, shell }) => serializeIssueThread(updated, shell, viewer)),
      ),
    );
  });

  return { start, list, syncRowFromShell };
});
export type RoomsIssueThreads = Effect.Success<ReturnType<typeof makeRoomsIssueThreads>>;
