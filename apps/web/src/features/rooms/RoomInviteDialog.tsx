import type {
  Room,
  RoomAgent,
  RoomMember,
  RoomMemberPeerLink,
  RoomPeerProvider,
} from "@t3tools/contracts";
import { useGT } from "gt-react";
import { Bot, Copy, KeyRound, Link2, Users, X } from "lucide-react";
import { type FormEvent, useEffect, useRef, useState } from "react";

import { resolveRoomInviteUrl, type RoomClient } from "./api";
import type { People } from "./Rooms";
import styles from "./rooms.module.css";
import { useRoomQuery } from "./useRoomQuery";

type Provider = { id: string; displayName: string; models: Array<{ slug: string; name?: string }> };
type AgentSource = "local_provider" | "peer_provider" | "byok_openai";

type Props = {
  client: RoomClient;
  base: string;
  room: Room;
  member: RoomMember;
  people: People;
  agents: RoomAgent[];
  initialTab?: "people" | "agents";
  refresh: () => Promise<void>;
  close: () => void;
};

export function RoomInviteDialog({
  client,
  base,
  room,
  member,
  people,
  agents,
  initialTab,
  refresh,
  close,
}: Props) {
  const gt = useGT();
  const dialog = useRef<HTMLDialogElement>(null);
  const owner = member.role === "owner";
  const canManage = owner || member.role === "admin";
  const [tab, setTab] = useState<"people" | "agents">(
    canManage ? (initialTab ?? "people") : "agents",
  );
  const [source, setSource] = useState<AgentSource>(
    owner && room.projectId ? "local_provider" : "peer_provider",
  );
  const [link, setLink] = useState("");
  const [revealed, setRevealed] = useState(false);
  const [openedAt] = useState(Date.now);
  const [copied, setCopied] = useState(false);
  const [error, setError] = useState("");
  const [busy, setBusy] = useState(false);
  const [providerId, setProviderId] = useState("");
  const [peerId, setPeerId] = useState("");
  const [peerProviderId, setPeerProviderId] = useState("");
  const [preset, setPreset] = useState("openai");

  const providers = useRoomQuery<Provider[]>(
    client,
    owner && tab === "agents" ? base + "/providers" : null,
  );
  const peers = useRoomQuery<Array<typeof RoomPeerProvider.Type>>(
    client,
    owner && tab === "agents" ? base + "/peer-providers" : null,
  );
  const memberPeers = useRoomQuery<Array<RoomMemberPeerLink>>(
    client,
    !owner && tab === "agents" ? base + "/member-peer-links" : null,
  );
  const peerList = owner ? peers.data : memberPeers.data;
  const peerError = owner ? peers.error : memberPeers.error;
  const selected = providers.data?.find((entry) => entry.id === providerId) ?? providers.data?.[0];
  const peer =
    peerList?.find((entry) => entry.environmentId === peerId) ??
    peerList?.find((entry) => entry.status === "reachable");
  const selectedMemberPeer = !owner
    ? memberPeers.data?.find((entry) => entry.environmentId === peer?.environmentId)
    : undefined;
  const peerProvider =
    peer?.providers.find((entry) => entry.id === peerProviderId) ?? peer?.providers[0];

  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- Open the native modal when mounted.
  useEffect(() => {
    dialog.current?.showModal();
  }, []);

  const pending = people.invites.filter(
    (entry) =>
      !entry.revokedAt &&
      (!entry.expiresAt || Date.parse(entry.expiresAt) > openedAt) &&
      (entry.maxUses === null || entry.useCount < entry.maxUses),
  );

  const mutate = async (action: () => Promise<unknown>) => {
    setBusy(true);
    setError("");
    try {
      await action();
      await refresh();
    } catch (cause) {
      setError(cause instanceof Error ? cause.message : String(cause));
    }
    setBusy(false);
  };

  const createInvite = (event: FormEvent<HTMLFormElement>) => {
    event.preventDefault();
    const data = new FormData(event.currentTarget);
    const days = Number(data.get("expiry"));
    void mutate(async () => {
      const created = await client.json<{ path: string; origin: string | null }>(
        base + "/invites",
        "POST",
        {
          role: data.get("role"),
          label: String(data.get("label") ?? ""),
          ...(data.get("uses") === "single" && { maxUses: 1 }),
          ...(days && { expiresAt: new Date(Date.now() + days * 86400000).toISOString() }),
        },
      );
      const href = resolveRoomInviteUrl(
        created.path,
        created.origin,
        client.address("/"),
        location.origin,
      );
      setLink(href);
      setRevealed(false);
      setCopied(false);
    });
  };

  const activeSource: AgentSource = owner
    ? source
    : source === "local_provider"
      ? "peer_provider"
      : source;
  const connectMemberPeer = (event: FormEvent<HTMLFormElement>) => {
    event.preventDefault();
    const form = event.currentTarget;
    const fields = new FormData(form);
    const url = String(fields.get("url") ?? "").trim();
    const pairingCode = String(fields.get("pairingCode") ?? "").trim();
    const access = String(fields.get("access") ?? "approval-required");
    if (!url || !pairingCode) return;
    void mutate(async () => {
      const created = await client.json<RoomMemberPeerLink>(base + "/member-peer-links", "POST", {
        url,
        pairingCode,
        access,
      });
      form.reset();
      setPeerId(created.environmentId);
      setPeerProviderId("");
      memberPeers.refetch();
    });
  };
  const addAgent = (event: FormEvent<HTMLFormElement>) => {
    event.preventDefault();
    const form = event.currentTarget;
    const fields = new FormData(form);
    const handle = String(fields.get("handle") ?? "")
      .trim()
      .toLowerCase();
    const model = String(fields.get("model") ?? "").trim();
    if (activeSource === "local_provider" && !selected) return;
    if (activeSource === "peer_provider" && (!peer || !peerProvider)) return;
    const systemPrompt = String(fields.get("systemPrompt") ?? "").trim();
    const payload =
      activeSource === "local_provider"
        ? {
            sourceKind: "local_provider",
            handle,
            displayName: selected?.displayName ?? selected?.id ?? handle,
            model,
            providerInstanceId: selected?.id,
            runtimeModeCeiling: fields.get("ceiling"),
          }
        : activeSource === "peer_provider"
          ? {
              sourceKind: "peer_provider",
              handle,
              displayName: owner
                ? (peerProvider?.displayName ?? handle)
                : `${member.displayName} · ${peerProvider?.displayName ?? handle}`,
              model,
              environmentId: peer?.environmentId,
              remoteProjectId: fields.get("project"),
              providerInstanceId: peerProvider?.id,
              runtimeModeCeiling: fields.get("ceiling"),
            }
          : {
              sourceKind: "byok_openai",
              handle,
              displayName: handle,
              model,
              apiKey: fields.get("apiKey"),
              personal: canManage ? fields.has("personal") : true,
              ...(preset === "custom" ? { baseURL: fields.get("baseURL") } : { preset }),
              ...(systemPrompt && { systemPrompt }),
            };
    void mutate(async () => {
      await client.json(base + "/agents", "POST", payload);
      form.reset();
      if (activeSource === "byok_openai") setPreset("openai");
    });
  };

  const canSubmitAgent =
    !busy &&
    (activeSource === "local_provider"
      ? Boolean(selected && room.projectId)
      : activeSource === "peer_provider"
        ? Boolean(peer?.projects.length && peerProvider?.models.length)
        : true);
  const canEditAgent = (agent: RoomAgent) =>
    agent.ownerMemberId === member.id || (owner && !agent.ownerMemberId);
  const roleOptions = [
    ...(owner ? [["admin", gt`Admin`] as const] : []),
    ["member", gt`Member`] as const,
    ["viewer", gt`Viewer`] as const,
  ];
  const handlePlaceholder =
    activeSource === "peer_provider"
      ? "remote-codex"
      : activeSource === "local_provider"
        ? gt`codex`
        : gt`research`;

  return (
    <dialog
      className={`${styles["rooms"]} ${styles["rooms-dialog"]}`}
      ref={dialog}
      aria-labelledby="rooms-invite-title"
      onClose={close}
      onClick={(event) => {
        if (event.target === dialog.current) close();
      }}
    >
      <div className={styles["rooms-dialog-content"]}>
        <header>
          <div>
            <h2 id="rooms-invite-title">
              {canManage ? gt`Invite to ${room.name}` : gt`Agents in ${room.name}`}
            </h2>
            <p>
              {canManage
                ? gt`Manage people and agents in this room.`
                : gt`Add and manage your personal AI agents.`}
            </p>
          </div>
          <button aria-label={gt`Close dialog`} onClick={close}>
            <X size={19} />
          </button>
        </header>
        {canManage && (
          <div className={styles["rooms-tabs"]} aria-label={gt`Invite options`}>
            <button
              aria-pressed={tab === "people"}
              onClick={() => {
                setTab("people");
                setError("");
              }}
            >
              <Users size={16} /> {gt`People`}
            </button>
            <button
              aria-pressed={tab === "agents"}
              onClick={() => {
                setTab("agents");
                setError("");
              }}
            >
              <Bot size={16} /> {gt`Agents`}
            </button>
          </div>
        )}
        {error && (
          <p className={styles["rooms-error"]} role="alert">
            {error}
          </p>
        )}
        {tab === "people" && canManage ? (
          <>
            <form className={styles["rooms-form"]} onSubmit={createInvite}>
              <h3>{gt`Share an invite link`}</h3>
              <div className={styles["rooms-fields"]}>
                <label>
                  {gt`Role`}
                  <select name="role" defaultValue="member">
                    {roleOptions.map(([value, label]) => (
                      <option key={value} value={value}>
                        {label}
                      </option>
                    ))}
                  </select>
                </label>
                <label>
                  {gt`Invite note (optional)`}
                  <input name="label" maxLength={160} />
                </label>
                <label>
                  {gt`Uses`}
                  <select name="uses">
                    <option value="single">{gt`Single use`}</option>
                    <option value="multi">{gt`Multiple uses`}</option>
                  </select>
                </label>
                <label>
                  {gt`Expires`}
                  <select name="expiry">
                    <option value="1">{gt`24 hours`}</option>
                    <option value="7">{gt`7 days`}</option>
                    <option value="0">{gt`Never`}</option>
                  </select>
                </label>
              </div>
              <button className={styles["rooms-primary"]} disabled={busy}>
                {gt`Generate invite link`}
              </button>
            </form>
            {link && (
              <div className={styles["rooms-copy"]}>
                <input
                  aria-label={gt`Invite link`}
                  type={revealed ? "text" : "password"}
                  value={link}
                  readOnly
                  onFocus={(event) => event.currentTarget.select()}
                />
                <button onClick={() => setRevealed(!revealed)}>
                  {revealed ? gt`Hide` : gt`Reveal`}
                </button>
                <button
                  aria-live="polite"
                  onClick={() =>
                    void Promise.resolve()
                      .then(() => navigator.clipboard.writeText(link))
                      .then(() => setCopied(true))
                      .catch(() => setError(gt`Clipboard unavailable. Select the link to copy it.`))
                  }
                >
                  <Copy size={15} /> {copied ? gt`Copied!` : gt`Copy link`}
                </button>
              </div>
            )}
            <h3>
              {gt`Active members`} <small>{people.members.length}</small>
            </h3>
            <div className={styles["rooms-list"]}>
              {people.members.map((entry) => (
                <div key={entry.id}>
                  <span className={styles["rooms-avatar"]}>{entry.displayName.slice(0, 1)}</span>
                  <strong>{entry.displayName}</strong>
                  {entry.role !== "owner" && (owner || entry.role !== "admin") ? (
                    <span className={styles["rooms-actions"]}>
                      <select
                        aria-label={gt`Role for ${entry.displayName}`}
                        disabled={busy}
                        value={entry.role}
                        onChange={(event) => {
                          const role = event.currentTarget.value;
                          void mutate(() =>
                            client.json(base + "/members/" + entry.id, "PATCH", { role }),
                          );
                        }}
                      >
                        {roleOptions.map(([value, label]) => (
                          <option key={value} value={value}>
                            {label}
                          </option>
                        ))}
                      </select>
                      <button
                        disabled={busy}
                        onClick={() =>
                          void mutate(() => client.json(base + "/members/" + entry.id, "DELETE"))
                        }
                      >
                        {gt`Revoke`}
                      </button>
                    </span>
                  ) : (
                    <span className={styles["rooms-badge"]}>{entry.role}</span>
                  )}
                </div>
              ))}
            </div>
            <h3>
              {gt`Pending invites`} <small>{pending.length}</small>
            </h3>
            <div className={styles["rooms-list"]}>
              {pending.length === 0 && <p>{gt`No pending invites.`}</p>}
              {pending.map((entry) => (
                <div key={entry.id}>
                  <strong>{gt`${entry.role} invite ${entry.label ?? ""}`}</strong>
                  <span>
                    {entry.maxUses ? `${entry.useCount}/${entry.maxUses} used` : gt`Multiple uses`}
                  </span>
                  <span>
                    {entry.expiresAt
                      ? gt`Expires ${new Date(entry.expiresAt).toLocaleString()}`
                      : gt`Never expires`}
                  </span>
                  {(owner || entry.role !== "admin") && (
                    <button
                      disabled={busy}
                      onClick={() =>
                        void mutate(async () => {
                          await client.json(base + "/invites/" + entry.id, "DELETE");
                          setLink("");
                        })
                      }
                    >
                      {gt`Revoke`}
                    </button>
                  )}
                </div>
              ))}
            </div>
          </>
        ) : (
          <>
            {!owner && (
              <>
                <form className={styles["rooms-form"]} onSubmit={connectMemberPeer}>
                  <h3>
                    <Link2 size={16} /> {gt`Connect machine`}
                  </h3>
                  <div className={styles["rooms-fields"]}>
                    <label>
                      {gt`Server URL`}
                      <input
                        name="url"
                        type="url"
                        placeholder="https://mac.example.ts.net"
                        spellCheck={false}
                        required
                      />
                    </label>
                    <label>
                      {gt`Pairing code`}
                      <input
                        name="pairingCode"
                        type="password"
                        autoComplete="one-time-code"
                        spellCheck={false}
                        required
                      />
                    </label>
                    <label>
                      {gt`Access`}
                      <select name="access" defaultValue="approval-required">
                        <option value="approval-required">{gt`Approval required`}</option>
                        <option value="auto-accept-edits">{gt`Auto-accept edits`}</option>
                        <option value="auto">{gt`Auto`}</option>
                      </select>
                    </label>
                  </div>
                  <button className={styles["rooms-primary"]} disabled={busy}>
                    {gt`Connect`}
                  </button>
                </form>
                {memberPeers.data && memberPeers.data.length > 0 && (
                  <>
                    <h3>
                      {gt`Linked machines`} <small>{memberPeers.data.length}</small>
                    </h3>
                    <div className={styles["rooms-list"]}>
                      {memberPeers.data.map((entry) => (
                        <div key={entry.id}>
                          <strong>{entry.label}</strong>
                          <span className={styles["rooms-badge"]}>{entry.access}</span>
                          <span className={styles["rooms-badge"]}>{entry.status}</span>
                          <button
                            type="button"
                            disabled={busy}
                            onClick={() =>
                              void mutate(async () => {
                                await client.json(
                                  base + "/member-peer-links/" + entry.id,
                                  "DELETE",
                                );
                                if (peerId === entry.environmentId) {
                                  setPeerId("");
                                  setPeerProviderId("");
                                }
                                memberPeers.refetch();
                              })
                            }
                          >
                            {gt`Disconnect`}
                          </button>
                        </div>
                      ))}
                    </div>
                  </>
                )}
              </>
            )}
            <form className={styles["rooms-form"]} onSubmit={addAgent}>
              <h3>
                {activeSource === "byok_openai" ? <KeyRound size={16} /> : <Bot size={16} />}{" "}
                {gt`Add an agent`}
              </h3>
              <div className={styles["rooms-fields"]}>
                <label>
                  {gt`Source`}
                  <select
                    value={activeSource}
                    onChange={(event) => {
                      setSource(event.target.value as AgentSource);
                      setError("");
                    }}
                  >
                    {owner && <option value="local_provider">{gt`Local T3 provider`}</option>}
                    <option value="peer_provider">{gt`Linked machine`}</option>
                    <option value="byok_openai">{gt`API key (BYOK)`}</option>
                  </select>
                </label>
                <label>
                  {gt`@handle`}
                  <input
                    name="handle"
                    placeholder={handlePlaceholder}
                    pattern="[a-z0-9][a-z0-9\-]{0,63}"
                    required
                  />
                </label>
                {activeSource === "local_provider" && (
                  <>
                    <label>
                      {gt`Provider`}
                      <select
                        value={selected?.id ?? ""}
                        onChange={(event) => setProviderId(event.target.value)}
                      >
                        {!selected && (
                          <option value="">
                            {providers.data ? gt`No signed-in providers` : gt`Loading providers…`}
                          </option>
                        )}
                        {providers.data?.map((provider) => (
                          <option key={provider.id} value={provider.id}>
                            {provider.displayName ?? provider.id}
                          </option>
                        ))}
                      </select>
                    </label>
                    <label>
                      {gt`Model`}
                      <input
                        key={selected?.id}
                        name="model"
                        list="room-provider-models"
                        defaultValue={selected?.models[0]?.slug ?? ""}
                        placeholder={gt`Select or enter a model`}
                        required
                      />
                    </label>
                    <datalist id="room-provider-models">
                      {selected?.models.map((model) => (
                        <option key={model.slug} value={model.slug}>
                          {model.name}
                        </option>
                      ))}
                    </datalist>
                  </>
                )}
                {activeSource === "peer_provider" && (
                  <>
                    <label>
                      {gt`Machine`}
                      <select
                        value={peer?.environmentId ?? ""}
                        onChange={(event) => {
                          setPeerId(event.target.value);
                          setPeerProviderId("");
                        }}
                      >
                        {!peer && <option value="">{gt`No reachable linked machine`}</option>}
                        {peerList?.map((entry) => (
                          <option
                            key={entry.environmentId}
                            value={entry.environmentId}
                            disabled={entry.status !== "reachable"}
                          >
                            {entry.label}
                            {entry.status === "reachable" ? "" : ` · ${entry.status}`}
                          </option>
                        ))}
                      </select>
                    </label>
                    <label>
                      {gt`Remote project`}
                      <select key={peer?.environmentId} name="project" required>
                        {peer?.projects.map((project) => (
                          <option key={project.id} value={project.id}>
                            {project.title}
                          </option>
                        ))}
                      </select>
                    </label>
                    <label>
                      {gt`Provider`}
                      <select
                        value={peerProvider?.id ?? ""}
                        onChange={(event) => setPeerProviderId(event.target.value)}
                      >
                        {peer?.providers.map((provider) => (
                          <option key={provider.id} value={provider.id}>
                            {provider.displayName}
                          </option>
                        ))}
                      </select>
                    </label>
                    <label>
                      {gt`Model`}
                      <select
                        key={`${peer?.environmentId}:${peerProvider?.id}`}
                        name="model"
                        required
                      >
                        {peerProvider?.models.map((model) => (
                          <option key={model.id} value={model.id}>
                            {model.label}
                          </option>
                        ))}
                      </select>
                    </label>
                  </>
                )}
                {activeSource !== "byok_openai" ? (
                  <label>
                    {gt`Runtime ceiling`}
                    <select
                      key={selectedMemberPeer?.id ?? "ceiling"}
                      name="ceiling"
                      defaultValue="approval_required"
                    >
                      <option value="approval_required">{gt`Approval required`}</option>
                      <option
                        value="auto_accept_edits"
                        disabled={selectedMemberPeer?.access === "approval-required"}
                      >
                        {gt`Auto-accept edits`}
                      </option>
                      <option
                        value="auto"
                        disabled={
                          selectedMemberPeer !== undefined && selectedMemberPeer.access !== "auto"
                        }
                      >
                        {gt`Auto`}
                      </option>
                    </select>
                  </label>
                ) : (
                  <>
                    <label>
                      {gt`Preset`}
                      <select value={preset} onChange={(event) => setPreset(event.target.value)}>
                        <option value="openai">{gt`OpenAI`}</option>
                        <option value="openrouter">{gt`OpenRouter`}</option>
                        <option value="custom">{gt`Custom URL`}</option>
                      </select>
                    </label>
                    {preset === "custom" && (
                      <label>
                        {gt`Base URL`}
                        <input
                          name="baseURL"
                          type="url"
                          placeholder={gt`https://api.example.com/v1`}
                          required
                        />
                      </label>
                    )}
                    <label>
                      {gt`API key`}
                      <input
                        name="apiKey"
                        type="password"
                        placeholder={gt`Paste your API key`}
                        autoComplete="new-password"
                        maxLength={4096}
                        required
                      />
                    </label>
                    <label>
                      {gt`Model`}
                      <input name="model" placeholder={gt`gpt-5`} required />
                    </label>
                  </>
                )}
              </div>
              {activeSource === "local_provider" && providers.error && (
                <p role="alert">{providers.error.message}</p>
              )}
              {activeSource === "peer_provider" && peerError && (
                <p role="alert">{peerError.message}</p>
              )}
              {activeSource === "local_provider" && !room.projectId && (
                <p>{gt`This room needs a project to add T3 providers.`}</p>
              )}
              {activeSource === "byok_openai" && (
                <>
                  <label>
                    {gt`Persona prompt (optional)`}
                    <textarea
                      name="systemPrompt"
                      rows={2}
                      placeholder={gt`How should this agent help?`}
                    />
                  </label>
                  {canManage && (
                    <label className={styles["rooms-checkbox"]}>
                      <input type="checkbox" name="personal" />
                      {gt`Personal only`}
                    </label>
                  )}
                </>
              )}
              <button className={styles["rooms-primary"]} disabled={!canSubmitAgent}>
                {gt`Add agent`}
              </button>
            </form>
            <h3>
              {gt`Room agents`} <small>{agents.length}</small>
            </h3>
            <div className={styles["rooms-list"]}>
              {agents.length === 0 && <p>{gt`No agents in this room.`}</p>}
              {agents.map((agent) => (
                <div key={agent.id}>
                  <span className={`${styles["rooms-avatar"]} ${styles["rooms-agent-avatar"]}`}>
                    <Bot size={16} />
                  </span>
                  <strong>@{agent.handle}</strong>
                  <span>
                    {agent.model}
                    {agent.environmentId && (
                      <>
                        {" "}
                        <span className={styles["rooms-badge"]}>
                          {peerList?.find((entry) => entry.environmentId === agent.environmentId)
                            ?.label ?? agent.environmentId}
                        </span>
                      </>
                    )}
                  </span>
                  <span className={styles["rooms-badge"]}>
                    {agent.disabledAt ? gt`Disabled` : gt`Enabled`}
                  </span>
                  {agent.ownerMemberId && agent.sourceKind === "byok_openai" && (
                    <span className={styles["rooms-badge"]}>{gt`Personal BYOK`}</span>
                  )}
                  {canEditAgent(agent) && (
                    <span className={styles["rooms-actions"]}>
                      <button
                        disabled={busy}
                        onClick={() =>
                          void mutate(() =>
                            client.json(base + "/agents/" + agent.id, "PATCH", {
                              enabled: Boolean(agent.disabledAt),
                            }),
                          )
                        }
                      >
                        {agent.disabledAt ? gt`Enable` : gt`Disable`}
                      </button>
                      <button
                        disabled={busy}
                        onClick={() =>
                          void mutate(() => client.json(base + "/agents/" + agent.id, "DELETE"))
                        }
                      >
                        {gt`Remove`}
                      </button>
                    </span>
                  )}
                </div>
              ))}
            </div>
          </>
        )}
      </div>
    </dialog>
  );
}
