import * as S from "effect/Schema";

const text = S.String.check(S.isMinLength(1), S.isMaxLength(256));
const slug = S.String.check(S.isPattern(/^[a-z0-9][a-z0-9-]{0,63}$/));
const seq = S.Int.check(S.isGreaterThanOrEqualTo(0));
export const RoomInviteRole = S.Literals(["admin", "member", "viewer"]);
export const RoomRole = S.Literals(["owner", "admin", "member", "viewer"]);
export const RoomAgentSource = S.Literals(["local_provider", "peer_provider", "byok_openai"]);
export const RoomRuntimeMode = S.Literals([
  "read_only",
  "approval_required",
  "auto_accept_edits",
  "auto",
]);
export const RoomCreate = S.Struct({
  slug,
  name: text,
  description: S.optional(S.String),
  projectId: S.optional(text),
});
export const Room = S.Struct({
  id: text,
  slug,
  name: text,
  description: S.String,
  projectId: S.NullOr(text),
  visibility: S.Literals(["invite_only", "link"]),
  createdAt: text,
  archivedAt: S.NullOr(text),
});
export const RoomChannelCreate = S.Struct({
  slug,
  name: text,
  topic: S.optional(S.String),
  defaultAgentId: S.optional(text),
});
export const RoomChannel = S.Struct({
  id: text,
  roomId: text,
  slug,
  name: text,
  topic: S.String,
  defaultAgentId: S.NullOr(text),
  position: seq,
  createdAt: text,
  archivedAt: S.NullOr(text),
});
export const RoomMember = S.Struct({
  id: text,
  roomId: text,
  displayName: text,
  role: RoomRole,
  joinedAt: text,
  revokedAt: S.NullOr(text),
});
export const RoomInviteCreate = S.Struct({
  label: S.optional(S.String.check(S.isMaxLength(160))),
  role: RoomInviteRole,
  maxUses: S.optional(S.Int.check(S.isGreaterThan(0))),
  expiresAt: S.optional(S.String),
});
export const RoomInvite = S.Struct({
  label: S.NullOr(S.String),
  id: text,
  roomId: text,
  role: RoomInviteRole,
  maxUses: S.NullOr(seq),
  useCount: seq,
  expiresAt: S.NullOr(text),
  revokedAt: S.NullOr(text),
});
export const RoomRedeem = S.Struct({
  token: S.String.check(S.isMaxLength(512)),
  displayName: text,
});
export const RoomRoleUpdate = S.Struct({ role: RoomInviteRole });
const agentFields = {
  handle: slug,
  displayName: text,
  model: text,
  runtimeModeCeiling: S.optional(RoomRuntimeMode),
  systemPrompt: S.optional(S.String),
};
export const RoomAgentCreate = S.Union([
  S.Struct({ ...agentFields, sourceKind: S.Literal("local_provider"), providerInstanceId: text }),
  S.Struct({
    ...agentFields,
    sourceKind: S.Literal("peer_provider"),
    environmentId: text,
    remoteProjectId: text,
    providerInstanceId: text,
  }),
  S.Struct({
    ...agentFields,
    sourceKind: S.Literal("byok_openai"),
    personal: S.optional(S.Boolean),
    apiKey: S.String.check(S.isMinLength(1), S.isMaxLength(4096)),
    preset: S.optional(S.Literals(["openai", "openrouter"])),
    baseURL: S.optional(S.String),
  }),
]);
export const RoomAgent = S.Struct({
  id: text,
  roomId: text,
  ownerMemberId: S.NullOr(text),
  handle: slug,
  displayName: text,
  model: text,
  sourceKind: RoomAgentSource,
  providerInstanceId: S.NullOr(text),
  environmentId: S.NullOr(text),
  remoteProjectId: S.NullOr(text),
  runtimeModeCeiling: RoomRuntimeMode,
  disabledAt: S.optional(S.NullOr(text)),
});
export const RoomMessageCreate = S.Struct({
  bodyMarkdown: S.String.check(S.isMinLength(1), S.isMaxLength(16000), S.isPattern(/\S/)),
  clientRequestId: text,
  replyToMessageId: S.optional(text),
});
export const RoomMessage = S.Struct({
  id: text,
  roomId: text,
  channelId: text,
  seq,
  replyToMessageId: S.NullOr(text),
  authorKind: S.Literals(["human", "agent", "system"]),
  authorId: text,
  authorNameSnapshot: text,
  bodyMarkdown: S.String,
  linkedEnvironmentId: S.NullOr(text),
  linkedThreadId: S.NullOr(text),
  linkedRunId: S.NullOr(text),
  createdAt: text,
});
export const RoomReadUpdate = S.Struct({ lastReadSeq: seq });
export const RoomReadCursor = S.Struct({
  roomId: text,
  channelId: text,
  memberId: text,
  lastReadSeq: seq,
  updatedAt: text,
});
export const RoomStreamEvent = S.Union([
  S.Struct({ type: S.Literal("room.changed"), roomId: text }),
  S.Struct({ type: S.Literal("message"), message: RoomMessage }),
  S.Struct({
    type: S.Literal("agent.delta"),
    channelId: text,
    agentId: text,
    replyToMessageId: text,
    delta: S.String,
  }),
]);
export const ROOM_API_PREFIX = "/api/rooms";
export const roomSessionCookieName = (roomId: string) => `room_session_${roomId}`;
export type Room = typeof Room.Type;
export type RoomAgent = typeof RoomAgent.Type;
export type RoomChannel = typeof RoomChannel.Type;
export type RoomMember = typeof RoomMember.Type;
export type RoomInvite = typeof RoomInvite.Type;
export type RoomMessage = typeof RoomMessage.Type;
export type RoomReadCursor = typeof RoomReadCursor.Type;
export type RoomStreamEvent = typeof RoomStreamEvent.Type;

export const RoomPeerProvider = S.Struct({
  environmentId: text,
  label: S.String,
  status: S.Literals(["reachable", "unreachable", "expired"]),
  projects: S.Array(S.Struct({ id: text, title: S.String })),
  providers: S.Array(
    S.Struct({
      id: text,
      displayName: S.String,
      models: S.Array(S.Struct({ id: text, label: S.String })),
    }),
  ),
});

export const RoomMemberPeerAccess = S.Literals(["approval-required", "auto-accept-edits", "auto"]);
export type RoomMemberPeerAccess = typeof RoomMemberPeerAccess.Type;

export const RoomMemberPeerLinkCreate = S.Struct({
  url: S.String.check(S.isMinLength(1), S.isMaxLength(2048)),
  pairingCode: S.String.check(S.isMinLength(1), S.isMaxLength(512)),
  access: S.optional(RoomMemberPeerAccess),
});
export type RoomMemberPeerLinkCreate = typeof RoomMemberPeerLinkCreate.Type;

export const RoomMemberPeerLink = S.Struct({
  id: text,
  roomId: text,
  memberId: text,
  environmentId: text,
  label: S.String,
  url: S.String,
  access: RoomMemberPeerAccess,
  linkedAt: text,
  expiresAt: text,
  lastReachedAt: S.NullOr(text),
  lastError: S.NullOr(S.String),
  status: S.Literals(["reachable", "unreachable", "expired"]),
  projects: S.Array(S.Struct({ id: text, title: S.String })),
  providers: S.Array(
    S.Struct({
      id: text,
      displayName: S.String,
      models: S.Array(S.Struct({ id: text, label: S.String })),
    }),
  ),
});
export type RoomMemberPeerLink = typeof RoomMemberPeerLink.Type;

export const RoomIssueThreadRuntimeMode = S.Literals([
  "approval_required",
  "auto_accept_edits",
  "auto",
]);
export const RoomIssueThreadCreate = S.Struct({
  clientRequestId: text,
  channelId: text,
  issueUrl: S.String.check(S.isMinLength(1), S.isMaxLength(2048)),
  issueTitle: S.optional(S.String.check(S.isMaxLength(256))),
  projectId: S.optional(text),
  baseRef: S.optional(text),
  branch: S.optional(text),
  providerInstanceId: text,
  model: text,
  runtimeMode: S.optional(RoomIssueThreadRuntimeMode),
  prompt: S.optional(S.String.check(S.isMaxLength(8000))),
});
export const RoomIssueThreadStatus = S.Literals([
  "starting",
  "preparing",
  "running",
  "waiting",
  "idle",
  "completed",
  "failed",
]);
export const RoomIssueThread = S.Struct({
  id: text,
  roomId: text,
  channelId: text,
  projectId: text,
  targetHost: S.Literals(["local"]),
  issueUrl: S.String,
  issueScope: text,
  issueKey: text,
  issueDisplayKey: text,
  issueTitle: text,
  status: RoomIssueThreadStatus,
  roomMessageId: S.NullOr(text),
  threadId: S.NullOr(text),
  environmentId: S.NullOr(text),
  branch: S.NullOr(text),
  worktreePath: S.NullOr(S.String),
  prUrl: S.NullOr(S.String),
  prNumber: S.NullOr(seq),
  prState: S.NullOr(text),
  resumed: S.optional(S.Boolean),
  createdAt: text,
  updatedAt: text,
});

export const RoomWorkStatus = S.Literals([
  "preparing",
  "queued",
  "running",
  "waiting",
  "completed",
  "failed",
  "unavailable",
]);
export const RoomWorkItem = S.Struct({
  id: text,
  kind: S.Literals(["issue_thread", "agent_turn"]),
  channelId: text,
  channelName: text,
  messageId: S.NullOr(text),
  title: text,
  agentHandle: S.NullOr(slug),
  agentDisplayName: S.NullOr(text),
  status: RoomWorkStatus,
  sharedWaitingSummary: S.NullOr(text),
  issueUrl: S.NullOr(S.String),
  issueDisplayKey: S.NullOr(text),
  branch: S.NullOr(text),
  prUrl: S.NullOr(S.String),
  prNumber: S.NullOr(seq),
  prState: S.NullOr(text),
  canOpenThread: S.Boolean,
  threadId: S.NullOr(text),
  environmentId: S.NullOr(text),
  worktreePath: S.NullOr(S.String),
  updatedAt: text,
});
export const RoomNeedsYouAvailability = S.Literals(["live", "stale", "unavailable"]);
export const RoomNeedsYouItem = S.Struct({
  id: text,
  kind: S.Literals(["approval", "input", "plan", "blocked"]),
  summary: text,
  title: text,
  channelId: text,
  channelName: text,
  messageId: S.NullOr(text),
  threadId: text,
  environmentId: S.NullOr(text),
  issueUrl: S.NullOr(S.String),
  createdAt: text,
});
export const RoomWorkSnapshot = S.Struct({
  checkedAt: text,
  items: S.Array(RoomWorkItem),
  needsYou: S.Struct({
    availability: RoomNeedsYouAvailability,
    unavailableReason: S.NullOr(text),
    items: S.Array(RoomNeedsYouItem),
  }),
});

export type RoomIssueThreadCreate = typeof RoomIssueThreadCreate.Type;
export type RoomIssueThreadStatus = typeof RoomIssueThreadStatus.Type;
export type RoomIssueThread = typeof RoomIssueThread.Type;
export type RoomWorkStatus = typeof RoomWorkStatus.Type;
export type RoomWorkItem = typeof RoomWorkItem.Type;
export type RoomNeedsYouAvailability = typeof RoomNeedsYouAvailability.Type;
export type RoomNeedsYouItem = typeof RoomNeedsYouItem.Type;
export type RoomWorkSnapshot = typeof RoomWorkSnapshot.Type;
