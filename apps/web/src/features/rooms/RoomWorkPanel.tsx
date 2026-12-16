import { useAtomValue } from "@effect/atom-react";
import { Link } from "@tanstack/react-router";
import type { EnvironmentId, RoomWorkItem, RoomWorkSnapshot } from "@t3tools/contracts";
import { useGT } from "gt-react";
import { AlertTriangle, ExternalLink, GitBranch, RefreshCw, X } from "lucide-react";
import { useState } from "react";

import { primaryEnvironmentIdAtom } from "../../state/primaryEnvironment";
import type { DerivedWorkViewState } from "./workState";
import styles from "./rooms.module.css";

export function RoomWorkPanel({
  snapshot,
  viewState,
  owner,
  environmentId: hostEnvironmentId,
  hasPeerAgents,
  retrying,
  onRetry,
  onJumpToMessage,
  onClose,
}: {
  snapshot: RoomWorkSnapshot | null;
  viewState: DerivedWorkViewState;
  owner: boolean;
  environmentId?: EnvironmentId | null | undefined;
  /** The viewer runs agents on a linked machine, whose pending approvals this room cannot read. */
  hasPeerAgents: boolean;
  retrying: boolean;
  onRetry: () => void;
  onJumpToMessage: (channelId: string, messageId: string) => void;
  onClose: () => void;
}) {
  const gt = useGT();
  const primaryEnvironmentId = useAtomValue(primaryEnvironmentIdAtom);
  const environmentId = hostEnvironmentId ?? primaryEnvironmentId;
  const [tab, setTab] = useState<"all" | "needs_you">(() =>
    viewState.needsYouStatus === "action_needed" ||
    viewState.needsYouStatus === "stale" ||
    viewState.needsYouStatus === "unavailable"
      ? "needs_you"
      : "all",
  );

  const statusLabel = (status: RoomWorkItem["status"]) => {
    switch (status) {
      case "preparing":
        return gt`Preparing`;
      case "queued":
        return gt`Queued`;
      case "running":
        return gt`Running`;
      case "waiting":
        return gt`Waiting`;
      case "completed":
        return gt`Completed`;
      case "failed":
        return gt`Failed`;
      case "unavailable":
        return gt`Unavailable`;
    }
  };

  const freshnessLabel =
    viewState.freshness === "live"
      ? gt`Live`
      : viewState.freshness === "stale"
        ? gt`Stale`
        : viewState.freshness === "unavailable"
          ? gt`Unavailable`
          : gt`Loading…`;

  const updatedLabel = snapshot
    ? new Date(snapshot.checkedAt).toLocaleTimeString([], {
        hour: "numeric",
        minute: "2-digit",
      })
    : null;

  return (
    <section className={styles["rooms-work-panel"]} aria-label={gt`Room work`}>
      <header className={styles["rooms-work-header"]}>
        <div>
          <h3>{gt`Work`}</h3>
          <small>
            {freshnessLabel}
            {updatedLabel ? ` · ${gt`Updated ${updatedLabel}`}` : ""}
          </small>
        </div>
        <div className={styles["rooms-actions"]}>
          <button type="button" onClick={onRetry} disabled={retrying} aria-label={gt`Refresh work`}>
            <RefreshCw size={14} /> {retrying ? gt`Refreshing…` : gt`Retry`}
          </button>
          <button type="button" onClick={onClose} aria-label={gt`Close work panel`}>
            <X size={15} />
          </button>
        </div>
      </header>

      <div className={styles["rooms-tabs"]} role="tablist" aria-label={gt`Work filter`}>
        <button
          type="button"
          role="tab"
          aria-selected={tab === "all"}
          aria-pressed={tab === "all"}
          onClick={() => setTab("all")}
        >
          {gt`All`} ({snapshot?.items.length ?? 0})
        </button>
        <button
          type="button"
          role="tab"
          aria-selected={tab === "needs_you"}
          aria-pressed={tab === "needs_you"}
          onClick={() => setTab("needs_you")}
        >
          {gt`Needs You`}
          {viewState.needsYouStatus === "action_needed"
            ? ` (${viewState.needsYouCount})`
            : viewState.needsYouStatus === "stale" || viewState.needsYouStatus === "unavailable"
              ? " (!)"
              : ""}
        </button>
      </div>

      {tab === "needs_you" ? (
        <div className={styles["rooms-work-body"]}>
          {(viewState.needsYouStatus === "unavailable" || viewState.needsYouStatus === "stale") && (
            <div className={styles["rooms-warning"]} role="status">
              <AlertTriangle size={16} />
              <div>
                <strong>
                  {viewState.needsYouStatus === "unavailable"
                    ? gt`Status unavailable`
                    : gt`Offline or stale`}
                </strong>
                <p>{viewState.reason ?? gt`Pending items cannot be confirmed while offline.`}</p>
              </div>
            </div>
          )}

          {viewState.needsYouStatus === "loading" && <p>{gt`Checking pending items…`}</p>}

          {viewState.needsYouStatus === "clear" && (
            <p>
              {hasPeerAgents
                ? gt`Nothing needs you on this machine. Approvals on a linked machine show there, not here.`
                : gt`Nothing needs you.`}
            </p>
          )}

          {snapshot && snapshot.needsYou.items.length > 0 && (
            <div className={styles["rooms-list"]}>
              {snapshot.needsYou.items.map((item) => (
                <div
                  key={item.id}
                  className={`${styles["rooms-work-row"]} ${styles["rooms-needs-row"]}`}
                >
                  <div className={styles["rooms-work-row-main"]}>
                    <div className={styles["rooms-message-meta"]}>
                      <strong>{item.summary}</strong>
                      <span className={styles["rooms-badge"]}>#{item.channelName}</span>
                    </div>
                    <small>{item.title}</small>
                  </div>
                  <div className={styles["rooms-actions"]}>
                    {item.messageId && (
                      <button
                        type="button"
                        onClick={() => onJumpToMessage(item.channelId, item.messageId!)}
                      >
                        {gt`Message`}
                      </button>
                    )}
                    {owner && environmentId && (
                      <Link
                        className={styles["rooms-link-button"]}
                        to="/$environmentId/$threadId"
                        params={{
                          environmentId: item.environmentId ?? environmentId,
                          threadId: item.threadId,
                        }}
                      >
                        {gt`Open thread`} <ExternalLink size={13} />
                      </Link>
                    )}
                  </div>
                </div>
              ))}
            </div>
          )}
        </div>
      ) : (
        <div className={styles["rooms-work-body"]}>
          {(viewState.freshness === "stale" || viewState.freshness === "unavailable") && (
            <div className={styles["rooms-warning"]} role="status">
              <AlertTriangle size={16} />
              <div>
                <strong>
                  {viewState.freshness === "unavailable"
                    ? gt`Status unavailable`
                    : gt`Showing last known state`}
                </strong>
                <p>{viewState.reason ?? gt`Connection interrupted.`}</p>
              </div>
            </div>
          )}

          {!snapshot || snapshot.items.length === 0 ? (
            <p>{viewState.freshness === "loading" ? gt`Loading work…` : gt`No room work yet.`}</p>
          ) : (
            <div className={styles["rooms-list"]}>
              {snapshot.items.map((item) => (
                <div key={item.id} className={styles["rooms-work-row"]}>
                  <div className={styles["rooms-work-row-main"]}>
                    <div className={styles["rooms-message-meta"]}>
                      <strong>{item.title}</strong>
                      <span className={styles["rooms-badge"]} data-status={item.status}>
                        {statusLabel(item.status)}
                      </span>
                      {item.issueDisplayKey && item.issueUrl && (
                        <a
                          href={item.issueUrl}
                          target="_blank"
                          rel="noreferrer"
                          className={styles["rooms-inline-link"]}
                        >
                          {item.issueDisplayKey}
                        </a>
                      )}
                      {item.prUrl && item.prNumber && (
                        <a
                          href={item.prUrl}
                          target="_blank"
                          rel="noreferrer"
                          className={styles["rooms-inline-link"]}
                        >
                          {gt`PR #${item.prNumber}`}
                        </a>
                      )}
                    </div>
                    <small>
                      #{item.channelName}
                      {item.agentHandle ? ` · @${item.agentHandle}` : ""}
                      {item.branch ? (
                        <>
                          {" · "}
                          <GitBranch size={11} className={styles["rooms-inline-icon"]} />{" "}
                          {item.branch}
                        </>
                      ) : null}
                      {item.status === "waiting"
                        ? ` · ${item.canOpenThread ? gt`Waiting on you` : gt`Waiting on host`}`
                        : ""}
                    </small>
                  </div>
                  <div className={styles["rooms-actions"]}>
                    {item.messageId && (
                      <button
                        type="button"
                        onClick={() => onJumpToMessage(item.channelId, item.messageId!)}
                      >
                        {gt`Message`}
                      </button>
                    )}
                    {owner && item.canOpenThread && item.threadId && environmentId && (
                      <Link
                        className={styles["rooms-link-button"]}
                        to="/$environmentId/$threadId"
                        params={{
                          environmentId: item.environmentId ?? environmentId,
                          threadId: item.threadId,
                        }}
                      >
                        {gt`Open thread`} <ExternalLink size={13} />
                      </Link>
                    )}
                  </div>
                </div>
              ))}
            </div>
          )}
        </div>
      )}
    </section>
  );
}
