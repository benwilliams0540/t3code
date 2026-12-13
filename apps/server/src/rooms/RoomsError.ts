import * as Schema from "effect/Schema";

export class RoomError extends Schema.TaggedError<RoomError>()("RoomError", {
  status: Schema.Number,
  message: Schema.String,
}) {}
