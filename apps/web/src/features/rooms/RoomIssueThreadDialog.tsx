import { SecureRandom } from "effect/crypto";
import type { Room, RoomChannel, RoomIssueThread } from "@t3tools/contracts";
import { useGT } from "gt-react";
import { GitBranch, X } from "lucide-react";
import { type FormEvent, useEffect, useRef, useState } from "react";

import type { RoomClient } from "./api";
import { useRoomQuery } from "./useRoomQuery";
import { parseGitHubIssueInput } from "./workState";
import styles from "./rooms.module.css";

type LocalProvider = {
  id: string;
  displayName: string;
  models: Array<{ slug: string; name?: string }>;
};

const errorText = (error: unknown) => (error instanceof Error ? error.message : String(error));

export function RoomIssueThreadDialog({
  client,
  base,
  room,
  channel,
  projectTitle,
  targetHostLabel,
  onStarted,
  close,
}: {
  client: RoomClient;
  base: string;
  room: Room;
  channel: RoomChannel;
  projectTitle: string;
  targetHostLabel?: string | undefined;
  onStarted: (thread: RoomIssueThread) => Promise<void>;
  close: () => void;
}) {
  const gt = useGT();
  const dialog = useRef<HTMLDialogElement>(null);
  const { data: providers } = useRoomQuery<LocalProvider[]>(client, `${base}/providers`);
  const [issueUrl, setIssueUrl] = useState("");
  const [issueTitle, setIssueTitle] = useState("");
  const [baseRef, setBaseRef] = useState("");
  const [providerId, setProviderId] = useState("");
  const [model, setModel] = useState("");
  const [runtimeMode, setRuntimeMode] = useState<
    "approval_required" | "auto_accept_edits" | "auto"
  >("approval_required");
  const [prompt, setPrompt] = useState("");
  const [requestId, setRequestId] = useState<string>();
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState("");

  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- Open the native dialog when mounted.
  useEffect(() => {
    const el = dialog.current;
    if (el && !el.open) el.showModal();
  }, []);

  const selectedProvider = providers?.find((entry) => entry.id === providerId) ?? providers?.[0];
  const resolvedProviderId = selectedProvider?.id ?? "";
  const resolvedModel = selectedProvider?.models.some((entry) => entry.slug === model)
    ? model
    : (selectedProvider?.models[0]?.slug ?? model);
  const parsedIssue = parseGitHubIssueInput(issueUrl);

  const resetIdempotency = () => {
    setRequestId(undefined);
    setError("");
  };

  const submit = (event: FormEvent) => {
    event.preventDefault();
    if (busy) return;
    if (!parsedIssue) {
      setError(gt`Enter a valid GitHub issue URL (https://github.com/owner/repo/issues/123).`);
      return;
    }
    if (!resolvedProviderId || !resolvedModel.trim()) {
      setError(gt`Choose a signed-in local provider and model.`);
      return;
    }
    // Keep the same clientRequestId across retries so a dropped connection never starts work twice.
    const idempotencyKey = requestId ?? SecureRandom.uuidV4Unsafe();
    setRequestId(idempotencyKey);
    setBusy(true);
    setError("");
    void client
      .json<RoomIssueThread>(`${base}/issue-threads`, "POST", {
        clientRequestId: idempotencyKey,
        channelId: channel.id,
        projectId: room.projectId ?? undefined,
        issueUrl: parsedIssue.canonicalUrl,
        ...(issueTitle.trim() ? { issueTitle: issueTitle.trim() } : {}),
        ...(baseRef.trim() ? { baseRef: baseRef.trim() } : {}),
        providerInstanceId: resolvedProviderId,
        model: resolvedModel.trim(),
        runtimeMode,
        ...(prompt.trim() ? { prompt: prompt.trim() } : {}),
      })
      .then(async (started) => {
        setRequestId(undefined);
        await onStarted(started);
        close();
      })
      .catch((cause) => setError(errorText(cause)))
      .finally(() => setBusy(false));
  };

  return (
    <dialog
      ref={dialog}
      className={styles["rooms-dialog"]}
      onCancel={(event) => {
        event.preventDefault();
        close();
      }}
      onClick={(event) => {
        if (event.target === dialog.current) close();
      }}
    >
      <div className={styles["rooms-dialog-content"]}>
        <header>
          <div>
            <h2>{gt`Start issue worktree`}</h2>
            <p>{gt`Create a linked T3 thread and isolated Git worktree in #${channel.name}.`}</p>
          </div>
          <button type="button" onClick={close} aria-label={gt`Close`}>
            <X size={16} />
          </button>
        </header>

        <div className={styles["rooms-summary-grid"]}>
          <div>
            <small>{gt`Project`}</small>
            <strong>{projectTitle}</strong>
          </div>
          <div>
            <small>{gt`Target host`}</small>
            <strong>{targetHostLabel ?? gt`Local T3`}</strong>
          </div>
          <div>
            <small>{gt`Issue`}</small>
            <strong>
              {parsedIssue ? `${parsedIssue.scope}${parsedIssue.displayKey}` : gt`Enter issue URL`}
            </strong>
          </div>
        </div>

        <form className={styles["rooms-form"]} onSubmit={submit}>
          <label>
            {gt`GitHub issue URL`}
            <input
              name="issueUrl"
              type="url"
              required
              placeholder="https://github.com/owner/repo/issues/123"
              value={issueUrl}
              onChange={(event) => {
                setIssueUrl(event.target.value);
                resetIdempotency();
              }}
              autoFocus
            />
          </label>
          <div className={styles["rooms-fields"]}>
            <label>
              {gt`Issue title (optional)`}
              <input
                name="issueTitle"
                maxLength={256}
                placeholder={gt`Short title`}
                value={issueTitle}
                onChange={(event) => {
                  setIssueTitle(event.target.value);
                  resetIdempotency();
                }}
              />
            </label>
            <label>
              {gt`Base branch (optional)`}
              <input
                name="baseRef"
                maxLength={256}
                placeholder={gt`Current branch`}
                value={baseRef}
                onChange={(event) => {
                  setBaseRef(event.target.value);
                  resetIdempotency();
                }}
              />
            </label>
          </div>
          <div className={styles["rooms-fields"]}>
            <label>
              {gt`Provider`}
              <select
                value={resolvedProviderId}
                onChange={(event) => {
                  setProviderId(event.target.value);
                  resetIdempotency();
                }}
                disabled={!providers?.length}
              >
                {!providers?.length && <option value="">{gt`No signed-in provider`}</option>}
                {providers?.map((provider) => (
                  <option key={provider.id} value={provider.id}>
                    {provider.displayName}
                  </option>
                ))}
              </select>
            </label>
            <label>
              {gt`Model`}
              {selectedProvider?.models.length ? (
                <select
                  value={resolvedModel}
                  onChange={(event) => {
                    setModel(event.target.value);
                    resetIdempotency();
                  }}
                >
                  {selectedProvider.models.map((entry) => (
                    <option key={entry.slug} value={entry.slug}>
                      {entry.name ?? entry.slug}
                    </option>
                  ))}
                </select>
              ) : (
                <input
                  value={model}
                  placeholder={gt`Model id`}
                  onChange={(event) => {
                    setModel(event.target.value);
                    resetIdempotency();
                  }}
                  required
                />
              )}
            </label>
            <label>
              {gt`Runtime mode`}
              <select
                value={runtimeMode}
                onChange={(event) => {
                  setRuntimeMode(
                    event.target.value as "approval_required" | "auto_accept_edits" | "auto",
                  );
                  resetIdempotency();
                }}
              >
                <option value="approval_required">{gt`Approval required`}</option>
                <option value="auto_accept_edits">{gt`Auto-accept edits`}</option>
                <option value="auto">{gt`Auto`}</option>
              </select>
            </label>
          </div>
          <label>
            {gt`Initial prompt (optional)`}
            <textarea
              rows={2}
              maxLength={8000}
              placeholder={gt`Leave blank to prepare the worktree first`}
              value={prompt}
              onChange={(event) => {
                setPrompt(event.target.value);
                resetIdempotency();
              }}
            />
          </label>
          {error && (
            <p className={styles["rooms-error"]} role="alert">
              {error}
            </p>
          )}
          <div className={styles["rooms-actions"]}>
            <button
              type="submit"
              className={styles["rooms-primary"]}
              disabled={busy || !parsedIssue || !resolvedProviderId}
            >
              <GitBranch size={15} />
              {busy ? gt`Starting…` : requestId ? gt`Retry start` : gt`Start worktree`}
            </button>
          </div>
        </form>
      </div>
    </dialog>
  );
}
