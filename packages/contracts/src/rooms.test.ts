import * as Schema from "effect/Schema";
import { expect, it } from "vite-plus/test";
import {
  RoomAgent,
  RoomAgentCreate,
  RoomInviteCreate,
  RoomIssueThreadCreate,
  RoomMemberPeerLink,
  RoomMemberPeerLinkCreate,
  RoomMessageCreate,
  RoomStreamEvent,
  RoomWorkSnapshot,
} from "./rooms.ts";

const isRoomInviteCreate = Schema.is(RoomInviteCreate);
const isRoomAgentCreate = Schema.is(RoomAgentCreate);
const isRoomAgent = Schema.is(RoomAgent);
const isRoomMessageCreate = Schema.is(RoomMessageCreate);
const isRoomIssueThreadCreate = Schema.is(RoomIssueThreadCreate);
const isRoomWorkSnapshot = Schema.is(RoomWorkSnapshot);
const isRoomMemberPeerLinkCreate = Schema.is(RoomMemberPeerLinkCreate);
const isRoomMemberPeerLink = Schema.is(RoomMemberPeerLink);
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
  expect(
    isRoomIssueThreadCreate({
      clientRequestId: "req-1",
      channelId: "chan-1",
      issueUrl: "https://github.com/benwilliams0540/t3code/issues/67",
      providerInstanceId: "codex",
      model: "gpt-5.1-codex",
    }),
  ).toBe(true);
  expect(
    isRoomIssueThreadCreate({
      clientRequestId: "req-1",
      channelId: "chan-1",
      issueUrl: "https://github.com/benwilliams0540/t3code/issues/67",
      providerInstanceId: "codex",
      model: "gpt-5.1-codex",
      runtimeMode: "full_access",
    }),
  ).toBe(false);
  expect(
    isRoomWorkSnapshot({
      checkedAt: "2026-12-13T10:00:00.000Z",
      items: [],
      needsYou: {
        availability: "unavailable",
        unavailableReason: "Host offline",
        items: [],
      },
    }),
  ).toBe(true);
  expect(
    isRoomMemberPeerLinkCreate({
      url: "https://ben-mac.example.ts.net",
      pairingCode: "one-time-code",
      access: "approval-required",
    }),
  ).toBe(true);
  expect(
    isRoomMemberPeerLinkCreate({
      url: "https://ben-mac.example.ts.net",
      pairingCode: "one-time-code",
      access: "full-access",
    }),
  ).toBe(false);
  expect(
    isRoomMemberPeerLinkCreate({
      url: "https://ben-mac.example.ts.net",
      pairingCode: "one-time-code",
      access: "read-only",
    }),
  ).toBe(false);
  expect(
    isRoomMemberPeerLink({
      id: "link-1",
      roomId: "room-1",
      memberId: "member-1",
      environmentId: "env-ben",
      label: "benjamins-macbook-pro-2",
      url: "https://ben-mac.example.ts.net",
      access: "approval-required",
      linkedAt: "2026-12-17T00:00:00.000Z",
      expiresAt: "2026-12-18T00:00:00.000Z",
      lastReachedAt: null,
      lastError: null,
      status: "reachable",
      projects: [{ id: "proj-1", title: "App" }],
      providers: [
        { id: "codex", displayName: "Codex", models: [{ id: "gpt-5.1-codex", label: "Codex" }] },
      ],
    }),
  ).toBe(true);
});
