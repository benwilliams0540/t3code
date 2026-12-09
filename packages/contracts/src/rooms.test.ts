import * as Schema from "effect/Schema";
import { expect, it } from "vite-plus/test";
import {
  RoomAgent,
  RoomAgentCreate,
  RoomInviteCreate,
  RoomMessageCreate,
  RoomStreamEvent,
} from "./rooms.ts";

const isRoomInviteCreate = Schema.is(RoomInviteCreate);
const isRoomAgentCreate = Schema.is(RoomAgentCreate);
const isRoomAgent = Schema.is(RoomAgent);
const isRoomMessageCreate = Schema.is(RoomMessageCreate);
const streamEventJson = Schema.fromJsonString(RoomStreamEvent);
const encodeStreamEvent = Schema.encodeSync(streamEventJson);
const decodeStreamEvent = Schema.decodeSync(streamEventJson);

it("validates invite roles, agent sources, ownership, messages and stream events", () => {
  expect(isRoomInviteCreate({ role: "owner" })).toBe(false);
  expect(isRoomInviteCreate({ role: "viewer", maxUses: 0 })).toBe(false);
  expect(isRoomAgentCreate({ sourceKind: "peer_provider" })).toBe(false);
  expect(
    isRoomAgent({
      id: "agent-1",
      roomId: "room-1",
      ownerMemberId: null,
      handle: "shared-bot",
      displayName: "Shared Bot",
      model: "gpt-4o",
      sourceKind: "byok_openai",
      providerInstanceId: null,
      environmentId: null,
      remoteProjectId: null,
      runtimeModeCeiling: "read_only",
    }),
  ).toBe(true);
  expect(
    isRoomAgent({
      id: "agent-2",
      roomId: "room-1",
      ownerMemberId: "member-1",
      handle: "my-local",
      displayName: "My Local",
      model: "codex",
      sourceKind: "local_provider",
      providerInstanceId: "inst-1",
      environmentId: null,
      remoteProjectId: null,
      runtimeModeCeiling: "approval_required",
    }),
  ).toBe(true);
  expect(isRoomMessageCreate({ clientRequestId: "one", bodyMarkdown: "  " })).toBe(false);
  const event = {
    type: "agent.delta",
    channelId: "general",
    agentId: "bot",
    replyToMessageId: "message",
    delta: "hey",
  } as const;
  expect(decodeStreamEvent(encodeStreamEvent(event))).toEqual(event);
});
