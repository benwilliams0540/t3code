import type { RoomWorkSnapshot } from "@t3tools/contracts";
import { expect, it } from "vite-plus/test";
import { deriveWorkViewState, parseGitHubIssueInput } from "./workState";

const liveEmptySnapshot: RoomWorkSnapshot = {
  checkedAt: "2026-12-13T10:00:00.000Z",
  items: [],
  needsYou: {
    availability: "live",
    unavailableReason: null,
    items: [],
  },
};

const liveActionSnapshot: RoomWorkSnapshot = {
  checkedAt: "2026-12-13T10:00:00.000Z",
  items: [
    {
      id: "issue:1",
      kind: "issue_thread",
      channelId: "ch-1",
      channelName: "general",
      messageId: "msg-1",
      title: "Fix disconnect",
      agentHandle: null,
      agentDisplayName: null,
      status: "waiting",
      sharedWaitingSummary: "Waiting on host",
      issueUrl: "https://github.com/benwilliams0540/t3code/issues/67",
      issueDisplayKey: "#67",
      branch: "issue-67",
      prUrl: null,
      prNumber: null,
      prState: null,
      canOpenThread: true,
      threadId: "thread-1",
      environmentId: null,
      worktreePath: "/tmp/wt-1",
      updatedAt: "2026-12-13T10:00:00.000Z",
    },
  ],
  needsYou: {
    availability: "live",
    unavailableReason: null,
    items: [
      {
        id: "issue:1:req-1",
        kind: "approval",
        summary: "Command approval needed",
        title: "benwilliams0540/t3code#67 · Fix disconnect",
        channelId: "ch-1",
        channelName: "general",
        messageId: "msg-1",
        threadId: "thread-1",
        environmentId: null,
        issueUrl: "https://github.com/benwilliams0540/t3code/issues/67",
        createdAt: "2026-12-13T10:00:00.000Z",
      },
    ],
  },
};

it("never reports Needs You as all clear while offline, disconnected, errored, or host-unavailable", () => {
  // Online + connected + live + 0 items -> clear
  expect(
    deriveWorkViewState({
      browserOnline: true,
      streamConnected: true,
      loading: false,
      fetchError: null,
      snapshot: liveEmptySnapshot,
    }),
  ).toMatchObject({ freshness: "live", needsYouStatus: "clear", needsYouCount: 0 });

  // Offline with empty cached snapshot -> stale, NEVER clear
  expect(
    deriveWorkViewState({
      browserOnline: false,
      streamConnected: true,
      loading: false,
      fetchError: null,
      snapshot: liveEmptySnapshot,
    }),
  ).toMatchObject({ freshness: "stale", needsYouStatus: "stale" });

  // Offline with no snapshot -> unavailable, NEVER clear
  expect(
    deriveWorkViewState({
      browserOnline: false,
      streamConnected: false,
      loading: false,
      fetchError: null,
      snapshot: null,
    }),
  ).toMatchObject({ freshness: "unavailable", needsYouStatus: "unavailable" });

  // Stream disconnected with empty cached snapshot -> stale, NEVER clear
  expect(
    deriveWorkViewState({
      browserOnline: true,
      streamConnected: false,
      loading: false,
      fetchError: null,
      snapshot: liveEmptySnapshot,
    }),
  ).toMatchObject({ freshness: "stale", needsYouStatus: "stale" });

  // Refresh failure with empty cached snapshot -> stale, NEVER clear
  expect(
    deriveWorkViewState({
      browserOnline: true,
      streamConnected: true,
      loading: false,
      fetchError: "Network error",
      snapshot: liveEmptySnapshot,
    }),
  ).toMatchObject({ freshness: "stale", needsYouStatus: "stale", reason: "Network error" });

  // Server reports unavailable (e.g. offline linked peer) -> unavailable, NEVER clear
  expect(
    deriveWorkViewState({
      browserOnline: true,
      streamConnected: true,
      loading: false,
      fetchError: null,
      snapshot: {
        ...liveEmptySnapshot,
        needsYou: {
          availability: "unavailable",
          unavailableReason: "A linked machine is offline; pending items cannot be confirmed.",
          items: [],
        },
      },
    }),
  ).toMatchObject({
    freshness: "unavailable",
    needsYouStatus: "unavailable",
    reason: "A linked machine is offline; pending items cannot be confirmed.",
  });

  // Online + live + pending approval -> action_needed
  expect(
    deriveWorkViewState({
      browserOnline: true,
      streamConnected: true,
      loading: false,
      fetchError: null,
      snapshot: liveActionSnapshot,
    }),
  ).toMatchObject({
    freshness: "live",
    needsYouStatus: "action_needed",
    activeCount: 1,
    needsYouCount: 1,
  });
});

it("parses valid GitHub issue URLs and rejects invalid ones", () => {
  expect(parseGitHubIssueInput("https://github.com/benwilliams0540/t3code/issues/67")).toEqual({
    scope: "benwilliams0540/t3code",
    number: "67",
    displayKey: "#67",
    canonicalUrl: "https://github.com/benwilliams0540/t3code/issues/67",
  });
  expect(parseGitHubIssueInput("https://github.com/benwilliams0540/t3code/pull/67")).toBeNull();
  expect(parseGitHubIssueInput("not a url")).toBeNull();
});
