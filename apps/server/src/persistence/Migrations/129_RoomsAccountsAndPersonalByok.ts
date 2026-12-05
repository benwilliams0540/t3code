import * as Effect from "effect/Effect";
import * as SqlClient from "effect/sql/SqlClient";

export default Effect.gen(function* () {
  const sql = yield* SqlClient.SqlClient;
  yield* sql`ALTER TABLE rooms RENAME COLUMN allow_member_files TO previous_member_files`;
  yield* sql`ALTER TABLE rooms ADD COLUMN allow_member_files INTEGER NOT NULL DEFAULT 1`;
  yield* sql`UPDATE rooms SET allow_member_files = previous_member_files`;
  yield* sql`ALTER TABLE rooms DROP COLUMN previous_member_files`;
  yield* sql`CREATE TABLE room_users (id TEXT PRIMARY KEY, host_subject TEXT UNIQUE, display_name TEXT NOT NULL, created_at TEXT NOT NULL)`;
  yield* sql`INSERT INTO room_users(id,host_subject,display_name,created_at) SELECT lower(hex(randomblob(16))),owner_subject,'Host',MIN(created_at) FROM rooms GROUP BY owner_subject`;
  yield* sql`UPDATE room_members SET user_id=(SELECT u.id FROM rooms r JOIN room_users u ON u.host_subject=r.owner_subject WHERE r.id=room_members.room_id) WHERE role='owner'`;
  yield* sql`CREATE TABLE room_user_identities (provider TEXT NOT NULL, provider_subject TEXT NOT NULL, user_id TEXT NOT NULL REFERENCES room_users(id), email TEXT, display_name TEXT, avatar_url TEXT, PRIMARY KEY(provider, provider_subject))`;
  yield* sql`CREATE TABLE room_user_sessions (token_hash TEXT PRIMARY KEY, user_id TEXT NOT NULL REFERENCES room_users(id), expires_at TEXT NOT NULL, revoked_at TEXT)`;
  yield* sql`CREATE UNIQUE INDEX room_active_membership ON room_members(room_id,user_id) WHERE revoked_at IS NULL AND user_id IS NOT NULL`;
  yield* sql`ALTER TABLE room_agents ADD COLUMN owner_user_id TEXT REFERENCES room_users(id) CHECK(owner_user_id IS NULL OR source_kind = 'byok_openai')`;
  yield* sql`ALTER TABLE room_invites ADD COLUMN label TEXT`;
});
