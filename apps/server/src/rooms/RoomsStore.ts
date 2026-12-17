// @effect-diagnostics nodeBuiltinImport:off - Row ids come from node:crypto.
import * as NodeCrypto from "node:crypto";
import type {
  Room,
  RoomAccount,
  RoomAgent,
  RoomChannel,
  RoomInvite,
  RoomMember,
  RoomMessage,
  RoomReadCursor,
} from "@t3tools/contracts";
import * as Effect from "effect/Effect";
import * as SqlClient from "effect/sql/SqlClient";
import { ensureRoomsSchema } from "./RoomsSchema.ts";

export interface StoredRoomIssueThread {
  readonly id: string;
  readonly roomId: string;
  readonly channelId: string;
  readonly createdByMemberId: string;
  readonly clientRequestId: string;
  readonly projectId: string;
  readonly targetHost: "local";
  readonly issueTracker: string;
  readonly issueHost: string;
  readonly issueScope: string;
  readonly issueKey: string;
  readonly issueUrl: string;
  readonly issueTitle: string;
  readonly threadId: string;
  readonly commandId: string;
  readonly branch: string | null;
  readonly worktreePath: string | null;
  readonly prUrl: string | null;
  readonly prNumber: number | null;
  readonly prState: string | null;
  readonly roomMessageId: string | null;
  readonly status: string;
  readonly createdAt: string;
  readonly updatedAt: string;
}

export interface StoredLinkedAgentTurn {
  readonly messageId: string;
  readonly channelId: string;
  readonly channelName: string;
  readonly agentId: string;
  readonly agentHandle: string | null;
  readonly agentDisplayName: string;
  readonly agentOwnerMemberId: string | null;
  readonly linkedEnvironmentId: string | null;
  readonly linkedThreadId: string;
  readonly linkedRunId: string | null;
  readonly bodyMarkdown: string;
  readonly createdAt: string;
}

// @effect-diagnostics-next-line globalDate:off - Synchronous timestamp helper used inside SQL templates across Rooms.
export const now = () => new Date().toISOString();
export const makeRoomsStore = Effect.gen(function* () {
  const sql = yield* SqlClient.SqlClient;
  yield* ensureRoomsSchema;
  const roomFields = sql.literal(
    "id, slug, name, description, project_id AS projectId, visibility, created_at AS createdAt, archived_at AS archivedAt",
  );
  const memberFields = sql.literal(
    "id, room_id AS roomId, display_name AS displayName, role, joined_at AS joinedAt, revoked_at AS revokedAt",
  );
  const inviteFields = sql.literal(
    "id, room_id AS roomId, role, label, max_uses AS maxUses, use_count AS useCount, expires_at AS expiresAt, revoked_at AS revokedAt",
  );
  const channelFields = sql.literal(
    "id, room_id AS roomId, slug, name, topic, default_agent_id AS defaultAgentId, position, created_at AS createdAt, archived_at AS archivedAt",
  );
  const messageFields = sql.literal(
    "id, room_id AS roomId, channel_id AS channelId, seq, reply_to_message_id AS replyToMessageId, author_kind AS authorKind, author_id AS authorId, author_name_snapshot AS authorNameSnapshot, body_markdown AS bodyMarkdown, linked_environment_id AS linkedEnvironmentId, linked_thread_id AS linkedThreadId, linked_run_id AS linkedRunId, created_at AS createdAt",
  );
  const agentFields = sql.literal(
    "id, room_id AS roomId, owner_member_id AS ownerMemberId, handle, display_name AS displayName, model, source_kind AS sourceKind, environment_id AS environmentId, remote_project_id AS remoteProjectId, provider_instance_id AS providerInstanceId, runtime_mode_ceiling AS runtimeModeCeiling",
  );
  const issueThreadFields = sql.literal(
    "id, room_id AS roomId, channel_id AS channelId, created_by_member_id AS createdByMemberId, client_request_id AS clientRequestId, project_id AS projectId, target_host AS targetHost, issue_tracker AS issueTracker, issue_host AS issueHost, issue_scope AS issueScope, issue_key AS issueKey, issue_url AS issueUrl, issue_title AS issueTitle, thread_id AS threadId, command_id AS commandId, branch, worktree_path AS worktreePath, pr_url AS prUrl, pr_number AS prNumber, pr_state AS prState, room_message_id AS roomMessageId, status, created_at AS createdAt, updated_at AS updatedAt",
  );

  return {
    sql,
    room: (id: string) =>
      sql<Room & { ownerSubject: string }>`
      SELECT ${roomFields}, owner_subject AS ownerSubject FROM rooms WHERE id = ${id} AND archived_at IS NULL`,
    listRooms: (subject: string) =>
      sql<Room>`
      SELECT ${roomFields} FROM rooms WHERE owner_subject = ${subject} AND archived_at IS NULL ORDER BY created_at`,
    members: (roomId: string) => sql<RoomMember>`
      SELECT ${memberFields} FROM room_members WHERE room_id = ${roomId} AND revoked_at IS NULL ORDER BY joined_at`,
    memberSession: (roomId: string, hash: string) => sql<RoomMember>`
      SELECT ${memberFields} FROM room_members
      WHERE room_id = ${roomId} AND session_token_hash = ${hash} AND revoked_at IS NULL`,
    invites: (roomId: string) => sql<RoomInvite>`
      SELECT ${inviteFields} FROM room_invites WHERE room_id = ${roomId} AND revoked_at IS NULL ORDER BY rowid DESC`,
    channels: (roomId: string) => sql<RoomChannel>`
      SELECT ${channelFields} FROM room_channels WHERE room_id = ${roomId} AND archived_at IS NULL ORDER BY position`,
    channel: (roomId: string, id: string) => sql<RoomChannel>`
      SELECT ${channelFields} FROM room_channels WHERE room_id = ${roomId} AND id = ${id} AND archived_at IS NULL`,
    agents: (roomId: string, includeDisabled = false, memberId: string | null = null) =>
      sql<RoomAgent>`
      SELECT ${agentFields}, disabled_at AS disabledAt
      FROM room_agents
      WHERE room_id = ${roomId}
        AND (owner_member_id IS NULL OR owner_member_id = ${memberId})
        AND (${includeDisabled ? 1 : 0} = 1 OR owner_member_id = ${memberId} OR disabled_at IS NULL)
      ORDER BY handle`,
    dispatchAgents: (roomId: string, memberId: string) =>
      sql<
        RoomAgent & {
          secretReference: string | null;
          baseURL: string | null;
          systemPrompt: string | null;
        }
      >`
      SELECT ${agentFields}, secret_reference AS secretReference, base_url AS baseURL, system_prompt AS systemPrompt
      FROM room_agents
      WHERE room_id = ${roomId}
        AND (owner_member_id IS NULL OR owner_member_id = ${memberId})
        AND disabled_at IS NULL`,
    messages: (roomId: string, channelId: string, after: number) => sql<RoomMessage>`
      SELECT ${messageFields} FROM room_messages
      WHERE room_id = ${roomId} AND channel_id = ${channelId} AND seq > ${after} ORDER BY seq LIMIT 200`,
    context: (roomId: string, channelId: string, through: number) => sql<RoomMessage>`
      SELECT ${messageFields} FROM room_messages
      WHERE room_id = ${roomId} AND channel_id = ${channelId} AND seq <= ${through} ORDER BY seq DESC LIMIT 30`,
    /**
     * The 30 messages before `before`, newest first, without turn placeholders. With `threadOf`,
     * only those after the last mention that agent's thread ran, and none of its own.
     */
    earlier: (roomId: string, channelId: string, before: number, threadOf: string | null) =>
      sql<RoomMessage>`
      SELECT ${messageFields} FROM room_messages
      WHERE room_id = ${roomId} AND channel_id = ${channelId} AND seq < ${before}
        AND NOT (author_kind = 'agent' AND linked_thread_id IS NOT NULL AND linked_run_id IS NULL)
        AND (${threadOf} IS NULL OR (NOT (author_kind = 'agent' AND author_id = ${threadOf})
          AND seq > COALESCE((SELECT MAX(asked.seq) FROM room_messages reply
            JOIN room_messages asked ON asked.id = reply.reply_to_message_id
            WHERE reply.room_id = ${roomId} AND reply.channel_id = ${channelId}
              AND reply.author_kind = 'agent' AND reply.author_id = ${threadOf}
              AND reply.linked_run_id IS NOT NULL), 0)))
      ORDER BY seq DESC LIMIT 30`,
    append: (message: Omit<RoomMessage, "id" | "seq" | "createdAt">, requestId: string) =>
      sql.withTransaction(
        Effect.gen(function* () {
          const [created] = yield* sql<RoomMessage>`
          INSERT INTO room_messages (id, room_id, channel_id, seq, reply_to_message_id, author_kind,
            author_id, author_name_snapshot, body_markdown, linked_environment_id, linked_thread_id, linked_run_id, client_request_id, created_at)
          SELECT ${NodeCrypto.randomUUID()}, ${message.roomId}, ${message.channelId}, COALESCE(MAX(seq), 0) + 1,
            ${message.replyToMessageId}, ${message.authorKind}, ${message.authorId}, ${message.authorNameSnapshot},
            ${message.bodyMarkdown}, ${message.linkedEnvironmentId}, ${message.linkedThreadId}, ${message.linkedRunId}, ${requestId}, ${now()}
          FROM room_messages WHERE room_id = ${message.roomId}
          ON CONFLICT(room_id, author_kind, author_id, client_request_id) DO NOTHING
          RETURNING ${messageFields}`;
          if (created) return { message: created, created: true };
          const [existing] = yield* sql<RoomMessage>`
          SELECT ${messageFields} FROM room_messages WHERE room_id = ${message.roomId}
            AND author_kind = ${message.authorKind} AND author_id = ${message.authorId}
            AND client_request_id = ${requestId}`;
          return { message: existing!, created: false };
        }),
      ),
    readCursor: (roomId: string, channelId: string, memberId: string) => sql<RoomReadCursor>`
      SELECT room_id AS roomId, channel_id AS channelId, member_id AS memberId,
        last_read_seq AS lastReadSeq, updated_at AS updatedAt FROM room_read_cursors
      WHERE room_id = ${roomId} AND channel_id = ${channelId} AND member_id = ${memberId}`,
    cursor: (
      roomId: string,
      channelId: string,
      memberId: string,
      lastReadSeq: number,
    ) => sql<RoomReadCursor>`
      INSERT INTO room_read_cursors (room_id, channel_id, member_id, last_read_seq, updated_at)
      VALUES (${roomId}, ${channelId}, ${memberId}, MIN(${lastReadSeq}, COALESCE(
        (SELECT MAX(seq) FROM room_messages WHERE room_id = ${roomId} AND channel_id = ${channelId}), 0)), ${now()})
      ON CONFLICT(room_id, channel_id, member_id) DO UPDATE SET
        last_read_seq = MAX(last_read_seq, excluded.last_read_seq), updated_at = excluded.updated_at
      RETURNING room_id AS roomId, channel_id AS channelId, member_id AS memberId,
        last_read_seq AS lastReadSeq, updated_at AS updatedAt`,
    issueThreadByRequest: (roomId: string, memberId: string, clientRequestId: string) =>
      sql<StoredRoomIssueThread>`
      SELECT ${issueThreadFields} FROM room_issue_threads
      WHERE room_id = ${roomId}
        AND created_by_member_id = ${memberId}
        AND client_request_id = ${clientRequestId}`,
    issueThreads: (roomId: string) => sql<StoredRoomIssueThread>`
      SELECT ${issueThreadFields} FROM room_issue_threads
      WHERE room_id = ${roomId}
      ORDER BY created_at DESC LIMIT 50`,
    linkedAgentTurns: (roomId: string) => sql<StoredLinkedAgentTurn>`
      SELECT m.id AS messageId, m.channel_id AS channelId, c.name AS channelName,
        m.author_id AS agentId, a.handle AS agentHandle,
        COALESCE(a.display_name, m.author_name_snapshot) AS agentDisplayName,
        a.owner_member_id AS agentOwnerMemberId,
        m.linked_environment_id AS linkedEnvironmentId,
        m.linked_thread_id AS linkedThreadId,
        m.linked_run_id AS linkedRunId,
        m.body_markdown AS bodyMarkdown,
        m.created_at AS createdAt
      FROM room_messages m
      JOIN room_channels c ON c.id = m.channel_id
      LEFT JOIN room_agents a ON a.id = m.author_id
      WHERE m.room_id = ${roomId}
        AND m.author_kind = 'agent'
        AND m.linked_thread_id IS NOT NULL
      ORDER BY m.seq DESC LIMIT 50`,
    upsertWorkOsUser: (input: {
      workosUserId: string;
      email: string;
      displayName: string;
      avatarUrl: string | null;
    }) =>
      sql<RoomAccount>`
      INSERT INTO room_users (id, workos_user_id, email, display_name, avatar_url, created_at, updated_at)
      VALUES (${NodeCrypto.randomUUID()}, ${input.workosUserId}, ${input.email},
        ${input.displayName}, ${input.avatarUrl}, ${now()}, ${now()})
      ON CONFLICT(workos_user_id) DO UPDATE SET
        email = excluded.email,
        display_name = excluded.display_name,
        avatar_url = excluded.avatar_url,
        updated_at = excluded.updated_at
      RETURNING id, email, display_name AS displayName, avatar_url AS avatarUrl`,
    createUserSession: (userId: string, tokenHash: string, sid: string, expiresAt: string) =>
      sql`INSERT INTO room_user_sessions (id, user_id, token_hash, workos_session_id, created_at, checked_at, expires_at)
      VALUES (${NodeCrypto.randomUUID()}, ${userId}, ${tokenHash}, ${sid}, ${now()}, ${now()}, ${expiresAt})`,
    userSession: (tokenHash: string) =>
      sql<RoomAccount & { sid: string; workosUserId: string; checkedAt: string }>`
      SELECT u.id, u.email, u.display_name AS displayName, u.avatar_url AS avatarUrl,
        s.workos_session_id AS sid, u.workos_user_id AS workosUserId, s.checked_at AS checkedAt
      FROM room_user_sessions s
      JOIN room_users u ON u.id = s.user_id
      WHERE s.token_hash = ${tokenHash}
        AND s.workos_session_id IS NOT NULL AND s.checked_at IS NOT NULL
        AND s.expires_at > ${now()}
        AND s.revoked_at IS NULL`,
    confirmUserSession: (tokenHash: string, expiresAt: string) =>
      sql`UPDATE room_user_sessions SET checked_at = ${now()}, expires_at = MIN(expires_at, ${expiresAt})
        WHERE token_hash = ${tokenHash} AND revoked_at IS NULL AND expires_at > ${now()} AND ${expiresAt} > ${now()} RETURNING id`,
    revokeUserSession: (tokenHash: string) =>
      sql<{
        sid: string | null;
      }>`UPDATE room_user_sessions SET revoked_at = ${now()} WHERE token_hash = ${tokenHash} AND revoked_at IS NULL RETURNING workos_session_id AS sid`,
    memberByUser: (roomId: string, userId: string) =>
      sql<RoomMember>`
      SELECT ${memberFields} FROM room_members
      WHERE room_id = ${roomId} AND user_id = ${userId} AND revoked_at IS NULL`,
    listUserRooms: (userId: string) =>
      sql<Room>`
      SELECT ${roomFields} FROM rooms
      WHERE id IN (
        SELECT room_id FROM room_members
        WHERE user_id = ${userId} AND revoked_at IS NULL
      )
        AND archived_at IS NULL
      ORDER BY created_at, rowid`,
  };
});
export type RoomsStore = Effect.Success<typeof makeRoomsStore>;
