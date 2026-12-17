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
      visibility TEXT NOT NULL DEFAULT 'invite_only',
      created_at TEXT NOT NULL,
      archived_at TEXT
    )`;
  yield* sql`CREATE TABLE IF NOT EXISTS room_members (
      id TEXT PRIMARY KEY,
      room_id TEXT NOT NULL REFERENCES rooms(id),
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
      owner_member_id TEXT REFERENCES room_members(id),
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

  if (!(yield* hasColumn(sql, "room_agents", "remote_project_id"))) {
    yield* sql`ALTER TABLE room_agents ADD COLUMN remote_project_id TEXT`;
  }
  if (!(yield* hasColumn(sql, "room_agents", "owner_member_id"))) {
    yield* sql`ALTER TABLE room_agents ADD COLUMN owner_member_id TEXT REFERENCES room_members(id)`;
  }
  if (!(yield* hasColumn(sql, "room_invites", "label"))) {
    yield* sql`ALTER TABLE room_invites ADD COLUMN label TEXT`;
  }

  yield* sql`CREATE INDEX IF NOT EXISTS room_messages_channel_seq ON room_messages(room_id, channel_id, seq)`;
});

const migrateRoomAgentsOwnerMemberId = Effect.fn("RoomsSchema.migrateRoomAgentsOwnerMemberId")(
  function* (sql: SqlClient.SqlClient, appliedAt: string) {
    const hasOwnerMemberId = yield* hasColumn(sql, "room_agents", "owner_member_id");
    const hasAllowMemberInvoke = yield* hasColumn(sql, "room_agents", "allow_member_invoke");
    const hasOwnerUserId = yield* hasColumn(sql, "room_agents", "owner_user_id");
    const [tableDef] = yield* sql<{ readonly sql: string | null }>`
      SELECT sql FROM sqlite_master WHERE type = 'table' AND name = 'room_agents'
    `;
    const hasLegacySourceCheck = tableDef?.sql?.includes("source_kind = 'byok_openai'") ?? false;

    if (hasOwnerMemberId && !hasAllowMemberInvoke && !hasOwnerUserId && !hasLegacySourceCheck) {
      yield* sql`INSERT OR IGNORE INTO rooms_schema_migrations (id, name, applied_at)
        VALUES (3, 'RoomAgentsOwnerMemberId', ${appliedAt})`;
      return;
    }

    const [fkRow] = yield* sql<{ readonly foreign_keys: number }>`PRAGMA foreign_keys`;
    const restoreForeignKeys = (fkRow?.foreign_keys ?? 0) === 1;
    if (restoreForeignKeys) {
      yield* sql`PRAGMA foreign_keys = OFF`;
    }

    const ownerMemberExpr = hasOwnerMemberId
      ? "owner_member_id"
      : hasOwnerUserId
        ? `CASE
            WHEN source_kind != 'byok_openai' THEN (
              SELECT m.id FROM room_members m
              WHERE m.room_id = room_agents.room_id AND m.role = 'owner'
              LIMIT 1
            )
            WHEN owner_user_id IS NOT NULL THEN added_by
            ELSE NULL
          END`
        : `CASE
            WHEN source_kind != 'byok_openai' THEN (
              SELECT m.id FROM room_members m
              WHERE m.room_id = room_agents.room_id AND m.role = 'owner'
              LIMIT 1
            )
            ELSE NULL
          END`;

    yield* sql
      .withTransaction(
        Effect.gen(function* () {
          yield* sql`CREATE TABLE room_agents_new (
            id TEXT PRIMARY KEY,
            room_id TEXT NOT NULL REFERENCES rooms(id),
            owner_member_id TEXT REFERENCES room_members(id),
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
            added_by TEXT NOT NULL,
            disabled_at TEXT,
            UNIQUE (room_id, handle)
          )`;
          yield* sql`INSERT INTO room_agents_new (
            id, room_id, owner_member_id, handle, display_name, accent_color, source_kind,
            environment_id, remote_project_id, provider_instance_id, model, system_prompt,
            secret_reference, base_url, runtime_mode_ceiling, added_by, disabled_at
          )
          SELECT
            id, room_id, ${sql.literal(ownerMemberExpr)}, handle, display_name, accent_color, source_kind,
            environment_id, remote_project_id, provider_instance_id, model, system_prompt,
            secret_reference, base_url, runtime_mode_ceiling, added_by, disabled_at
          FROM room_agents`;
          yield* sql`DROP TABLE room_agents`;
          yield* sql`ALTER TABLE room_agents_new RENAME TO room_agents`;
          yield* sql`INSERT OR IGNORE INTO rooms_schema_migrations (id, name, applied_at)
            VALUES (3, 'RoomAgentsOwnerMemberId', ${appliedAt})`;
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

const applyRoomsWorkOsAccountsMigration = Effect.fn(
  "RoomsSchema.applyRoomsWorkOsAccountsMigration",
)(function* (sql: SqlClient.SqlClient, relocateFrom5: boolean) {
  const appliedAt = DateTime.formatIso(yield* DateTime.now);
  yield* sql.withTransaction(
    Effect.gen(function* () {
      yield* sql`CREATE TABLE IF NOT EXISTS room_users (
        id TEXT PRIMARY KEY,
        workos_user_id TEXT NOT NULL UNIQUE,
        email TEXT NOT NULL,
        display_name TEXT NOT NULL,
        avatar_url TEXT,
        created_at TEXT NOT NULL,
        updated_at TEXT NOT NULL
      )`;
      yield* sql`CREATE TABLE IF NOT EXISTS room_user_sessions (
        id TEXT PRIMARY KEY,
        user_id TEXT NOT NULL REFERENCES room_users(id),
        token_hash TEXT NOT NULL UNIQUE,
        workos_session_id TEXT NOT NULL,
        checked_at TEXT NOT NULL,
        created_at TEXT NOT NULL,
        expires_at TEXT NOT NULL,
        revoked_at TEXT
      )`;
      // Earlier local previews of migration 5 had unbound sessions. They require a fresh login.
      if (!(yield* hasColumn(sql, "room_user_sessions", "workos_session_id"))) {
        yield* sql`ALTER TABLE room_user_sessions ADD COLUMN workos_session_id TEXT`;
      }
      if (!(yield* hasColumn(sql, "room_user_sessions", "checked_at"))) {
        yield* sql`ALTER TABLE room_user_sessions ADD COLUMN checked_at TEXT`;
      }
      if (!(yield* hasColumn(sql, "room_members", "user_id"))) {
        yield* sql`ALTER TABLE room_members ADD COLUMN user_id TEXT REFERENCES room_users(id)`;
      }
      yield* sql`CREATE UNIQUE INDEX IF NOT EXISTS room_members_room_user_active
        ON room_members(room_id, user_id)
        WHERE user_id IS NOT NULL AND revoked_at IS NULL`;
      if (relocateFrom5) {
        yield* sql`DELETE FROM rooms_schema_migrations
          WHERE id = 5 AND name = 'RoomsWorkOsAccounts'`;
      }
      yield* sql`INSERT OR IGNORE INTO rooms_schema_migrations (id, name, applied_at)
        VALUES (6, 'RoomsWorkOsAccounts', ${appliedAt})`;
    }),
  );
});

export const ensureRoomsSchema = Effect.gen(function* () {
  const sql = yield* SqlClient.SqlClient;
  yield* sql`CREATE TABLE IF NOT EXISTS rooms_schema_migrations (
    id INTEGER PRIMARY KEY,
    name TEXT NOT NULL,
    applied_at TEXT NOT NULL
  )`;

  const existing = yield* sql<{
    readonly id: number;
    readonly name: string;
  }>`SELECT id, name FROM rooms_schema_migrations`;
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

  if (!applied.has(3)) {
    const appliedAt = DateTime.formatIso(yield* DateTime.now);
    yield* migrateRoomAgentsOwnerMemberId(sql, appliedAt);
  }

  if (!applied.has(4)) {
    const appliedAt = DateTime.formatIso(yield* DateTime.now);
    yield* sql.withTransaction(
      Effect.gen(function* () {
        yield* sql`CREATE TABLE IF NOT EXISTS room_issue_threads (
          id TEXT PRIMARY KEY,
          room_id TEXT NOT NULL REFERENCES rooms(id),
          channel_id TEXT NOT NULL REFERENCES room_channels(id),
          created_by_member_id TEXT NOT NULL REFERENCES room_members(id),
          client_request_id TEXT NOT NULL,
          project_id TEXT NOT NULL,
          target_host TEXT NOT NULL DEFAULT 'local',
          issue_tracker TEXT NOT NULL,
          issue_host TEXT NOT NULL,
          issue_scope TEXT NOT NULL,
          issue_key TEXT NOT NULL,
          issue_url TEXT NOT NULL,
          issue_title TEXT NOT NULL,
          thread_id TEXT NOT NULL,
          command_id TEXT NOT NULL,
          branch TEXT,
          worktree_path TEXT,
          pr_url TEXT,
          pr_number INTEGER,
          pr_state TEXT,
          room_message_id TEXT,
          status TEXT NOT NULL DEFAULT 'starting',
          created_at TEXT NOT NULL,
          updated_at TEXT NOT NULL,
          UNIQUE (room_id, created_by_member_id, client_request_id)
        )`;
        yield* sql`CREATE INDEX IF NOT EXISTS room_issue_threads_room_created
          ON room_issue_threads(room_id, created_at DESC)`;
        yield* sql`INSERT OR IGNORE INTO rooms_schema_migrations (id, name, applied_at)
          VALUES (4, 'RoomIssueThreads', ${appliedAt})`;
      }),
    );
  }

  // MON-28 owns 5 (RoomMemberPeerLinks). Only the unpublished AuthKit preview used that number for
  // accounts; relocate it to 6 before id 5 runs so both migrations execute on the first startup.
  if (existing.some((entry) => entry.id === 5 && entry.name === "RoomsWorkOsAccounts")) {
    yield* applyRoomsWorkOsAccountsMigration(sql, true);
    applied.delete(5);
    applied.add(6);
  }

  // Migration 5 (MON-28 RoomMemberPeerLinks) runs here once merged.

  if (!applied.has(6)) {
    yield* applyRoomsWorkOsAccountsMigration(sql, false);
  }
});
