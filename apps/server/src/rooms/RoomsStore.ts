// @effect-diagnostics nodeBuiltinImport:off - Row ids come from node:crypto.
import * as NodeCrypto from "node:crypto";
import type {
  Room,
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

// @effect-diagnostics-next-line globalDate:off - Synchronous timestamp helper used inside SQL templates across Rooms.
export const now = () => new Date().toISOString();
export const makeRoomsStore = Effect.gen(function* () {
  const sql = yield* SqlClient.SqlClient;
  yield* ensureRoomsSchema;
  const roomFields = sql.literal(
    "id, slug, name, description, project_id AS projectId, allow_member_files AS allowMemberFiles, visibility, created_at AS createdAt, archived_at AS archivedAt",
  );
  const memberFields = sql.literal(
    "id, room_id AS roomId,user_id AS userId, display_name AS displayName, role, joined_at AS joinedAt, revoked_at AS revokedAt",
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
    "id, room_id AS roomId,owner_user_id AS ownerUserId, handle, display_name AS displayName, model, source_kind AS sourceKind, environment_id AS environmentId, remote_project_id AS remoteProjectId, provider_instance_id AS providerInstanceId, runtime_mode_ceiling AS runtimeModeCeiling, allow_member_invoke AS allowMemberInvoke",
  );
  type AgentRow = Omit<RoomAgent, "allowMemberInvoke"> & { allowMemberInvoke: number };
  const agentFromRow = <A extends AgentRow>({ allowMemberInvoke, ...fields }: A) => ({
    ...fields,
    allowMemberInvoke: allowMemberInvoke === 1,
  });

  type RoomRow = Omit<Room, "allowMemberFiles"> & { allowMemberFiles: number };
  const roomFromRow = <A extends RoomRow>({ allowMemberFiles, ...fields }: A) => ({
    ...fields,
    allowMemberFiles: allowMemberFiles === 1,
  });

  return {
    sql,
    room: (id: string) =>
      sql<RoomRow & { ownerSubject: string }>`
      SELECT ${roomFields}, owner_subject AS ownerSubject FROM rooms WHERE id = ${id} AND archived_at IS NULL`.pipe(
        Effect.map((rows) => rows.map(roomFromRow)),
      ),
    listRooms: (subject: string) =>
      sql<RoomRow>`
      SELECT ${roomFields} FROM rooms WHERE owner_subject = ${subject} AND archived_at IS NULL ORDER BY created_at`.pipe(
        Effect.map((rows) => rows.map(roomFromRow)),
      ),
    listMemberships: (userId: string) =>
      sql<RoomRow>`SELECT ${roomFields} FROM rooms WHERE archived_at IS NULL AND id IN (SELECT room_id FROM room_members WHERE user_id=${userId} AND revoked_at IS NULL) ORDER BY name`.pipe(
        Effect.map((rows) => rows.map(roomFromRow)),
      ),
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
    agents: (roomId: string, includeDisabled = false, userId: string | null = null) =>
      sql<AgentRow>`
      SELECT ${agentFields}, disabled_at AS disabledAt FROM room_agents WHERE room_id = ${roomId} AND (owner_user_id IS NULL OR owner_user_id=${userId}) AND (${includeDisabled ? 1 : 0} = 1 OR owner_user_id=${userId} OR disabled_at IS NULL) ORDER BY handle`.pipe(
        Effect.map((rows) => rows.map(agentFromRow)),
      ),
    dispatchAgents: (roomId: string, userId: string | null = null) =>
      sql<
        AgentRow & {
          secretReference: string | null;
          baseURL: string | null;
          systemPrompt: string | null;
        }
      >`
      SELECT ${agentFields}, secret_reference AS secretReference, base_url AS baseURL, system_prompt AS systemPrompt
      FROM room_agents WHERE room_id = ${roomId} AND (owner_user_id IS NULL OR owner_user_id=${userId}) AND disabled_at IS NULL`.pipe(
        Effect.map((rows) => rows.map(agentFromRow)),
      ),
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
  };
});
export type RoomsStore = Effect.Success<typeof makeRoomsStore>;
