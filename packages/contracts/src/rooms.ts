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
  allowMemberFiles: S.Boolean,
  visibility: S.Literals(["invite_only", "link"]),
  createdAt: text,
  archivedAt: S.NullOr(text),
});
export const RoomSettingsUpdate = S.Struct({ allowMemberFiles: S.Boolean });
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
  userId: S.optional(S.NullOr(text)),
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
  allowMemberInvoke: S.optional(S.Boolean),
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
  ownerUserId: S.optional(S.NullOr(text)),
  id: text,
  roomId: text,
  handle: slug,
  displayName: text,
  model: text,
  sourceKind: RoomAgentSource,
  providerInstanceId: S.NullOr(text),
  environmentId: S.NullOr(text),
  remoteProjectId: S.NullOr(text),
  runtimeModeCeiling: RoomRuntimeMode,
  allowMemberInvoke: S.Boolean,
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
export const RoomFileRoot = S.Struct({ key: text, name: S.String });
export const RoomFileList = S.Struct({
  entries: S.Array(
    S.Struct({
      name: S.String,
      path: S.String,
      kind: S.Literals(["directory", "file"]),
    }),
  ),
  nextCursor: S.NullOr(seq),
});
export const RoomFileRead = S.Struct({ text: S.String, truncated: S.Boolean });
export const RoomFileGit = S.Struct({
  entries: S.Array(S.Struct({ path: S.String, status: S.String })),
  staged: S.String,
  unstaged: S.String,
  truncated: S.Boolean,
});
