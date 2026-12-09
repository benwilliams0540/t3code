import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as SqlClient from "effect/sql/SqlClient";

const hasColumn = (sql: SqlClient.SqlClient, table: string, column: string) =>
  sql<{ readonly name: string }>`PRAGMA table_info(${sql.literal(table)})`.pipe(
    Effect.map((rows) => rows.some((row) => row.name === column)),
  );

const applyBaseSchema = Effect.fn("RoomsSchema.applyBaseSchema")(function* (
  sql: SqlClient.SqlClient,
) {
  yield* sql`CREATE TABLE IF NOT EXISTS rooms (
      id TEXT PRIMARY KEY,
      slug TEXT NOT NULL UNIQUE,
      name TEXT NOT NULL,
      description TEXT NOT NULL,
      owner_subject TEXT NOT NULL,
      project_id TEXT,
      allow_member_files INTEGER NOT NULL DEFAULT 1,
      visibility TEXT NOT NULL DEFAULT 'invite_only',
      created_at TEXT NOT NULL,
      archived_at TEXT
    )`;
  yield* sql`CREATE TABLE IF NOT EXISTS room_users (
      id TEXT PRIMARY KEY,
      host_subject TEXT UNIQUE,
      display_name TEXT NOT NULL,
      created_at TEXT NOT NULL
    )`;
  yield* sql`CREATE TABLE IF NOT EXISTS room_user_identities (
      provider TEXT NOT NULL,
      provider_subject TEXT NOT NULL,
      user_id TEXT NOT NULL REFERENCES room_users(id),
      email TEXT,
      display_name TEXT,
      avatar_url TEXT,
      PRIMARY KEY (provider, provider_subject)
    )`;
  yield* sql`CREATE TABLE IF NOT EXISTS room_user_sessions (
      token_hash TEXT PRIMARY KEY,
      user_id TEXT NOT NULL REFERENCES room_users(id),
      expires_at TEXT NOT NULL,
      revoked_at TEXT
    )`;
  yield* sql`CREATE TABLE IF NOT EXISTS room_members (
      id TEXT PRIMARY KEY,
      room_id TEXT NOT NULL REFERENCES rooms(id),
      user_id TEXT,
      display_name TEXT NOT NULL,
      avatar_color TEXT,
      role TEXT NOT NULL,
      session_token_hash TEXT UNIQUE,
      invited_by TEXT,
      joined_at TEXT NOT NULL,
      revoked_at TEXT
    )`;
  yield* sql`CREATE TABLE IF NOT EXISTS room_invites (
      id TEXT PRIMARY KEY,
      room_id TEXT NOT NULL REFERENCES rooms(id),
      token_hash TEXT NOT NULL UNIQUE,
      role TEXT NOT NULL,
      label TEXT,
      max_uses INTEGER,
      use_count INTEGER NOT NULL DEFAULT 0,
      expires_at TEXT,
      created_by TEXT NOT NULL,
      revoked_at TEXT
    )`;
  yield* sql`CREATE TABLE IF NOT EXISTS room_agents (
      id TEXT PRIMARY KEY,
      room_id TEXT NOT NULL REFERENCES rooms(id),
      owner_user_id TEXT REFERENCES room_users(id),
      handle TEXT NOT NULL,
      display_name TEXT NOT NULL,
      accent_color TEXT,
      source_kind TEXT NOT NULL,
      environment_id TEXT,
      remote_project_id TEXT,
      provider_instance_id TEXT,
      model TEXT NOT NULL,
      system_prompt TEXT,
      secret_reference TEXT,
      base_url TEXT,
      runtime_mode_ceiling TEXT NOT NULL,
      allow_member_invoke INTEGER NOT NULL,
      added_by TEXT NOT NULL,
      disabled_at TEXT,
      UNIQUE (room_id, handle)
    )`;
  yield* sql`CREATE TABLE IF NOT EXISTS room_channels (
      id TEXT PRIMARY KEY,
      room_id TEXT NOT NULL REFERENCES rooms(id),
      slug TEXT NOT NULL,
      name TEXT NOT NULL,
      topic TEXT NOT NULL,
      default_agent_id TEXT REFERENCES room_agents(id),
      position INTEGER NOT NULL,
      created_at TEXT NOT NULL,
      archived_at TEXT,
      UNIQUE (room_id, slug)
    )`;
  yield* sql`CREATE TABLE IF NOT EXISTS room_messages (
      id TEXT PRIMARY KEY,
      room_id TEXT NOT NULL REFERENCES rooms(id),
      channel_id TEXT NOT NULL REFERENCES room_channels(id),
      seq INTEGER NOT NULL,
      reply_to_message_id TEXT REFERENCES room_messages(id),
      author_kind TEXT NOT NULL,
      author_id TEXT NOT NULL,
      author_name_snapshot TEXT NOT NULL,
      body_markdown TEXT NOT NULL,
      attachments_json TEXT NOT NULL DEFAULT '[]',
      linked_environment_id TEXT,
      linked_thread_id TEXT,
      linked_run_id TEXT,
      client_request_id TEXT NOT NULL,
      created_at TEXT NOT NULL,
      UNIQUE (room_id, seq),
      UNIQUE (room_id, author_kind, author_id, client_request_id)
    )`;
  yield* sql`CREATE TABLE IF NOT EXISTS room_read_cursors (
      room_id TEXT NOT NULL REFERENCES rooms(id),
      channel_id TEXT NOT NULL REFERENCES room_channels(id),
      member_id TEXT NOT NULL REFERENCES room_members(id),
      last_read_seq INTEGER NOT NULL,
      updated_at TEXT NOT NULL,
      PRIMARY KEY (room_id, channel_id, member_id)
    )`;
  yield* sql`CREATE TABLE IF NOT EXISTS room_peer_thread_bindings (
      room_id TEXT NOT NULL REFERENCES rooms(id),
      channel_id TEXT NOT NULL REFERENCES room_channels(id),
      agent_id TEXT NOT NULL REFERENCES room_agents(id),
      environment_id TEXT NOT NULL,
      remote_thread_id TEXT NOT NULL,
      created_at TEXT NOT NULL,
      updated_at TEXT NOT NULL,
      PRIMARY KEY (room_id, channel_id, agent_id)
    )`;

  if (!(yield* hasColumn(sql, "rooms", "allow_member_files"))) {
    yield* sql`ALTER TABLE rooms ADD COLUMN allow_member_files INTEGER NOT NULL DEFAULT 1`;
  }
  if (!(yield* hasColumn(sql, "room_agents", "remote_project_id"))) {
    yield* sql`ALTER TABLE room_agents ADD COLUMN remote_project_id TEXT`;
  }
  if (!(yield* hasColumn(sql, "room_agents", "owner_user_id"))) {
    yield* sql`ALTER TABLE room_agents ADD COLUMN owner_user_id TEXT REFERENCES room_users(id)`;
  }
  if (!(yield* hasColumn(sql, "room_invites", "label"))) {
    yield* sql`ALTER TABLE room_invites ADD COLUMN label TEXT`;
  }

  yield* sql`CREATE INDEX IF NOT EXISTS room_messages_channel_seq ON room_messages(room_id, channel_id, seq)`;
  yield* sql`CREATE UNIQUE INDEX IF NOT EXISTS room_active_membership ON room_members(room_id, user_id) WHERE revoked_at IS NULL AND user_id IS NOT NULL`;

  yield* sql`INSERT OR IGNORE INTO room_users (id, host_subject, display_name, created_at)
      SELECT lower(hex(randomblob(16))), owner_subject, 'Host', MIN(created_at)
      FROM rooms
      GROUP BY owner_subject`;
  yield* sql`UPDATE room_members
      SET user_id = (
        SELECT u.id
        FROM rooms r
        JOIN room_users u ON u.host_subject = r.owner_subject
        WHERE r.id = room_members.room_id
      )
      WHERE role = 'owner' AND user_id IS NULL`;
});

const dropLegacyRoomAgentsSourceCheck = Effect.fn("RoomsSchema.dropLegacyRoomAgentsSourceCheck")(
  function* (sql: SqlClient.SqlClient, appliedAt: string) {
    const [tableDef] = yield* sql<{ readonly sql: string | null }>`
      SELECT sql FROM sqlite_master WHERE type = 'table' AND name = 'room_agents'
    `;
    const needsRebuild = tableDef?.sql?.includes("source_kind = 'byok_openai'") ?? false;
    if (!needsRebuild) {
      yield* sql`INSERT OR IGNORE INTO rooms_schema_migrations (id, name, applied_at)
        VALUES (2, 'RoomAgentsDropOwnerSourceCheck', ${appliedAt})`;
      return;
    }

    const [fkRow] = yield* sql<{ readonly foreign_keys: number }>`PRAGMA foreign_keys`;
    const restoreForeignKeys = (fkRow?.foreign_keys ?? 0) === 1;
    if (restoreForeignKeys) {
      yield* sql`PRAGMA foreign_keys = OFF`;
    }

    yield* sql
      .withTransaction(
        Effect.gen(function* () {
          yield* sql`CREATE TABLE room_agents_new (
            id TEXT PRIMARY KEY,
            room_id TEXT NOT NULL REFERENCES rooms(id),
            owner_user_id TEXT REFERENCES room_users(id),
            handle TEXT NOT NULL,
            display_name TEXT NOT NULL,
            accent_color TEXT,
            source_kind TEXT NOT NULL,
            environment_id TEXT,
            remote_project_id TEXT,
            provider_instance_id TEXT,
            model TEXT NOT NULL,
            system_prompt TEXT,
            secret_reference TEXT,
            base_url TEXT,
            runtime_mode_ceiling TEXT NOT NULL,
            allow_member_invoke INTEGER NOT NULL,
            added_by TEXT NOT NULL,
            disabled_at TEXT,
            UNIQUE (room_id, handle)
          )`;
          yield* sql`INSERT INTO room_agents_new (
            id, room_id, owner_user_id, handle, display_name, accent_color, source_kind,
            environment_id, remote_project_id, provider_instance_id, model, system_prompt,
            secret_reference, base_url, runtime_mode_ceiling, allow_member_invoke, added_by, disabled_at
          )
          SELECT
            id, room_id, owner_user_id, handle, display_name, accent_color, source_kind,
            environment_id, remote_project_id, provider_instance_id, model, system_prompt,
            secret_reference, base_url, runtime_mode_ceiling, allow_member_invoke, added_by, disabled_at
          FROM room_agents`;
          yield* sql`DROP TABLE room_agents`;
          yield* sql`ALTER TABLE room_agents_new RENAME TO room_agents`;
          yield* sql`INSERT OR IGNORE INTO rooms_schema_migrations (id, name, applied_at)
            VALUES (2, 'RoomAgentsDropOwnerSourceCheck', ${appliedAt})`;
        }),
      )
      .pipe(
        Effect.ensuring(
          restoreForeignKeys
            ? sql`PRAGMA foreign_keys = ON`.pipe(Effect.asVoid, Effect.orDie)
            : Effect.void,
        ),
      );
  },
);

export const ensureRoomsSchema = Effect.gen(function* () {
  const sql = yield* SqlClient.SqlClient;
  yield* sql`CREATE TABLE IF NOT EXISTS rooms_schema_migrations (
    id INTEGER PRIMARY KEY,
    name TEXT NOT NULL,
    applied_at TEXT NOT NULL
  )`;

  const existing = yield* sql<{ readonly id: number }>`SELECT id FROM rooms_schema_migrations`;
  const applied = new Set(existing.map((row) => row.id));

  if (!applied.has(1)) {
    const appliedAt = DateTime.formatIso(yield* DateTime.now);
    yield* sql.withTransaction(
      Effect.gen(function* () {
        yield* applyBaseSchema(sql);
        yield* sql`INSERT OR IGNORE INTO rooms_schema_migrations (id, name, applied_at)
          VALUES (1, 'RoomsBaseSchema', ${appliedAt})`;
      }),
    );
  }

  if (!applied.has(2)) {
    const appliedAt = DateTime.formatIso(yield* DateTime.now);
    yield* dropLegacyRoomAgentsSourceCheck(sql, appliedAt);
  }
});
