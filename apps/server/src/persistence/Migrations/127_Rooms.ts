import * as Effect from "effect/Effect";
import * as SqlClient from "effect/sql/SqlClient";

export default Effect.gen(function* () {
  const sql = yield* SqlClient.SqlClient;
  yield* sql`CREATE TABLE rooms (
    id TEXT PRIMARY KEY, slug TEXT NOT NULL UNIQUE, name TEXT NOT NULL,
    description TEXT NOT NULL, owner_subject TEXT NOT NULL, project_id TEXT,
    visibility TEXT NOT NULL DEFAULT 'invite_only', created_at TEXT NOT NULL, archived_at TEXT
  )`;
  yield* sql`CREATE TABLE room_members (
    id TEXT PRIMARY KEY, room_id TEXT NOT NULL REFERENCES rooms(id), user_id TEXT,
    display_name TEXT NOT NULL, avatar_color TEXT, role TEXT NOT NULL,
    session_token_hash TEXT UNIQUE, invited_by TEXT, joined_at TEXT NOT NULL, revoked_at TEXT
  )`;
  yield* sql`CREATE TABLE room_invites (
    id TEXT PRIMARY KEY, room_id TEXT NOT NULL REFERENCES rooms(id), token_hash TEXT NOT NULL UNIQUE,
    role TEXT NOT NULL, max_uses INTEGER, use_count INTEGER NOT NULL DEFAULT 0,
    expires_at TEXT, created_by TEXT NOT NULL, revoked_at TEXT
  )`;
  yield* sql`CREATE TABLE room_agents (
    id TEXT PRIMARY KEY, room_id TEXT NOT NULL REFERENCES rooms(id), handle TEXT NOT NULL,
    display_name TEXT NOT NULL, accent_color TEXT, source_kind TEXT NOT NULL, environment_id TEXT,
    provider_instance_id TEXT, model TEXT NOT NULL, system_prompt TEXT, secret_reference TEXT,
    base_url TEXT, runtime_mode_ceiling TEXT NOT NULL, allow_member_invoke INTEGER NOT NULL,
    added_by TEXT NOT NULL, disabled_at TEXT, UNIQUE(room_id, handle)
  )`;
  yield* sql`CREATE TABLE room_channels (
    id TEXT PRIMARY KEY, room_id TEXT NOT NULL REFERENCES rooms(id), slug TEXT NOT NULL, name TEXT NOT NULL,
    topic TEXT NOT NULL, default_agent_id TEXT REFERENCES room_agents(id), position INTEGER NOT NULL,
    created_at TEXT NOT NULL, archived_at TEXT, UNIQUE(room_id, slug)
  )`;
  yield* sql`CREATE TABLE room_messages (
    id TEXT PRIMARY KEY, room_id TEXT NOT NULL REFERENCES rooms(id),
    channel_id TEXT NOT NULL REFERENCES room_channels(id), seq INTEGER NOT NULL,
    reply_to_message_id TEXT REFERENCES room_messages(id),
    author_kind TEXT NOT NULL, author_id TEXT NOT NULL, author_name_snapshot TEXT NOT NULL,
    body_markdown TEXT NOT NULL, attachments_json TEXT NOT NULL DEFAULT '[]',
    linked_environment_id TEXT, linked_thread_id TEXT, linked_run_id TEXT,
    client_request_id TEXT NOT NULL, created_at TEXT NOT NULL,
    UNIQUE(room_id, seq), UNIQUE(room_id, author_kind, author_id, client_request_id)
  )`;
  yield* sql`CREATE INDEX room_messages_channel_seq ON room_messages(room_id, channel_id, seq)`;
  yield* sql`CREATE TABLE room_read_cursors (
    room_id TEXT NOT NULL REFERENCES rooms(id), channel_id TEXT NOT NULL REFERENCES room_channels(id),
    member_id TEXT NOT NULL REFERENCES room_members(id), last_read_seq INTEGER NOT NULL,
    updated_at TEXT NOT NULL, PRIMARY KEY(room_id, channel_id, member_id)
  )`;
});
