import * as Schema from "effect/Schema";
import { expect, it } from "vite-plus/test";
import { RoomAgentCreate, RoomInviteCreate, RoomMessageCreate, RoomStreamEvent } from "./rooms.ts";

const isRoomInviteCreate = Schema.is(RoomInviteCreate);
const isRoomAgentCreate = Schema.is(RoomAgentCreate);
const isRoomMessageCreate = Schema.is(RoomMessageCreate);
it("validates invite roles, agent sources, messages and stream events", () => {
  expect(isRoomInviteCreate({ role: "owner" })).toBe(false);
  expect(isRoomInviteCreate({ role: "viewer", maxUses: 0 })).toBe(false);
  expect(isRoomAgentCreate({ sourceKind: "peer_provider" })).toBe(false);
  expect(isRoomMessageCreate({ clientRequestId: "one", bodyMarkdown: "  " })).toBe(false);
  const event = {
    type: "agent.delta",
    channelId: "general",
    agentId: "bot",
    replyToMessageId: "message",
    delta: "hey",
  } as const;
  const wire = Schema.fromJsonString(RoomStreamEvent);
  expect(Schema.decodeUnknownSync(wire)(Schema.encodeSync(wire)(event))).toEqual(event);
});
