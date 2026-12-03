import * as Effect from "effect/Effect";
import * as SqlClient from "effect/sql/SqlClient";

export default Effect.gen(function* () {
  const sql = yield* SqlClient.SqlClient;
  yield* sql`ALTER TABLE room_agents ADD COLUMN remote_project_id TEXT`;
  yield* sql`ALTER TABLE rooms ADD COLUMN allow_member_files INTEGER NOT NULL DEFAULT 0`;
  yield* sql`CREATE TABLE room_peer_thread_bindings (
    room_id TEXT NOT NULL REFERENCES rooms(id),
    channel_id TEXT NOT NULL REFERENCES room_channels(id),
    agent_id TEXT NOT NULL REFERENCES room_agents(id),
    environment_id TEXT NOT NULL,
    remote_thread_id TEXT NOT NULL,
    created_at TEXT NOT NULL,
    updated_at TEXT NOT NULL,
    PRIMARY KEY (room_id, channel_id, agent_id)
  )`;
});
