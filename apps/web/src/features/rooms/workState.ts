import type { RoomWorkSnapshot } from "@t3tools/contracts";

export interface WorkConnectionInput {
  readonly browserOnline: boolean;
  readonly streamConnected: boolean;
  readonly loading: boolean;
  readonly fetchError: string | null;
  readonly snapshot: RoomWorkSnapshot | null;
}

export type WorkFreshness = "loading" | "live" | "stale" | "unavailable";
export type NeedsYouViewStatus = "loading" | "action_needed" | "clear" | "stale" | "unavailable";

export interface DerivedWorkViewState {
  readonly freshness: WorkFreshness;
  readonly needsYouStatus: NeedsYouViewStatus;
  readonly reason: string | null;
  readonly activeCount: number;
  readonly needsYouCount: number;
}

const ACTIVE_STATUSES = new Set(["preparing", "queued", "running", "waiting"]);

export function deriveWorkViewState(input: WorkConnectionInput): DerivedWorkViewState {
  const { browserOnline, streamConnected, loading, fetchError, snapshot } = input;
  const activeCount = snapshot
    ? snapshot.items.filter((item) => ACTIVE_STATUSES.has(item.status)).length
    : 0;
  const needsYouCount = snapshot?.needsYou.items.length ?? 0;

  if (!browserOnline) {
    return {
      freshness: snapshot ? "stale" : "unavailable",
      needsYouStatus: snapshot ? "stale" : "unavailable",
      reason: "Offline. Pending items cannot be confirmed.",
      activeCount,
      needsYouCount,
    };
  }

  if (fetchError !== null) {
    return {
      freshness: snapshot ? "stale" : "unavailable",
      needsYouStatus: snapshot ? "stale" : "unavailable",
      reason: fetchError || "Could not refresh work status.",
      activeCount,
      needsYouCount,
    };
  }

  if (!streamConnected) {
    return {
      freshness: snapshot ? "stale" : "unavailable",
      needsYouStatus: snapshot ? "stale" : "unavailable",
      reason: "Disconnected from room. Status may be stale.",
      activeCount,
      needsYouCount,
    };
  }

  if (loading && !snapshot) {
    return {
      freshness: "loading",
      needsYouStatus: "loading",
      reason: null,
      activeCount: 0,
      needsYouCount: 0,
    };
  }

  if (!snapshot) {
    return {
      freshness: "unavailable",
      needsYouStatus: "unavailable",
      reason: "Work status is unavailable.",
      activeCount: 0,
      needsYouCount: 0,
    };
  }

  if (snapshot.needsYou.availability === "unavailable") {
    return {
      freshness: "unavailable",
      needsYouStatus: "unavailable",
      reason:
        snapshot.needsYou.unavailableReason ?? "Host unavailable. Status cannot be confirmed.",
      activeCount,
      needsYouCount,
    };
  }

  if (snapshot.needsYou.availability === "stale") {
    return {
      freshness: "stale",
      needsYouStatus: "stale",
      reason: snapshot.needsYou.unavailableReason ?? "Status is stale.",
      activeCount,
      needsYouCount,
    };
  }

  return {
    freshness: "live",
    needsYouStatus: needsYouCount > 0 ? "action_needed" : "clear",
    reason: null,
    activeCount,
    needsYouCount,
  };
}

export function parseGitHubIssueInput(raw: string): {
  readonly scope: string;
  readonly number: string;
  readonly displayKey: string;
  readonly canonicalUrl: string;
} | null {
  let parsed: URL;
  try {
    parsed = new URL(raw.trim());
  } catch {
    return null;
  }
  if (parsed.protocol !== "https:" || parsed.hostname.toLowerCase() !== "github.com") return null;
  const match = /^\/([A-Za-z0-9_.-]+)\/([A-Za-z0-9_.-]+)\/issues\/([1-9][0-9]*)\/?$/.exec(
    parsed.pathname,
  );
  if (!match) return null;
  const scope = `${match[1]!}/${match[2]!}`;
  const number = match[3]!;
  return {
    scope,
    number,
    displayKey: `#${number}`,
    canonicalUrl: `https://github.com/${scope}/issues/${number}`,
  };
}
