import { T, useGT } from "gt-react";
import styles from "./rooms.module.css";
import type { Room, RoomAgent, RoomMember, RoomPeerProvider } from "@t3tools/contracts";
import { Copy, KeyRound, Bot, Users, X } from "lucide-react";
import { useRoomQuery } from "./useRoomQuery";
import { type FormEvent, useEffect, useRef, useState } from "react";
import type { RoomClient } from "./api";
import type { People } from "./Rooms";

type Provider = { id: string; displayName: string; models: Array<{ slug: string; name?: string }> };
type Props = {
  client: RoomClient;
  base: string;
  room: Room;
  role: RoomMember["role"];
  people: People;
  agents: RoomAgent[];
  refresh: () => Promise<void>;
  close: () => void;
};

export function RoomInviteDialog({
  client,
  base,
  room,
  role,
  people,
  agents,
  refresh,
  close,
}: Props) {
  const gt = useGT();
  const dialog = useRef<HTMLDialogElement>(null);
  const [tab, setTab] = useState<"people" | "agents">("people");
  const [link, setLink] = useState("");
  const [revealed, setRevealed] = useState(false);
  const [openedAt] = useState(Date.now);
  const [copied, setCopied] = useState(false);
  const [error, setError] = useState("");
  const [busy, setBusy] = useState(false);
  const [providers, setProviders] = useState<Provider[]>();
  const [providerId, setProviderId] = useState("");
  const [preset, setPreset] = useState("openai");
  const owner = role === "owner";
  const peers = useRoomQuery<Array<typeof RoomPeerProvider.Type>>(
    client,
    owner && tab === "agents" ? base + "/peer-providers" : null,
  );
  const [peerId, setPeerId] = useState("");
  const [peerProviderId, setPeerProviderId] = useState("");
  const peer =
    peers.data?.find((entry) => entry.environmentId === peerId) ??
    peers.data?.find((entry) => entry.status === "reachable");
  const peerProvider =
    peer?.providers.find((entry) => entry.id === peerProviderId) ?? peer?.providers[0];
  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- Open the native modal when mounted.
  useEffect(() => {
    dialog.current?.showModal();
  }, []);
  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- Load the external provider registry while its tab is open.
  useEffect(() => {
    if (tab !== "agents" || !owner) return;
    let active = true;
    void client
      .json<Provider[]>(base + "/providers")
      .then((items) => {
        if (active) setProviders(items);
      })
      .catch((cause) => {
        if (active) setError(cause.message);
      });
    return () => {
      active = false;
    };
  }, [base, client, owner, tab]);
  const selected = providers?.find((provider) => provider.id === providerId) ?? providers?.[0];
  const pending = people.invites.filter(
    (invite) =>
      !invite.revokedAt &&
      (!invite.expiresAt || Date.parse(invite.expiresAt) > openedAt) &&
      (invite.maxUses === null || invite.useCount < invite.maxUses),
  );
  const mutate = async (action: () => Promise<unknown>) => {
    setBusy(true);
    setError("");
    try {
      await action();
      await refresh();
    } catch (cause) {
      setError(cause instanceof Error ? cause.message : String(cause));
    } finally {
      setBusy(false);
    }
  };
  const invite = (event: FormEvent<HTMLFormElement>) => {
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
      const address = new URL(
        created.path,
        created.origin ?? new URL(client.address("/"), location.origin),
      );
      setLink(address.href);
      setRevealed(false);
      setCopied(false);
    });
  };
  const addAgent = (event: FormEvent<HTMLFormElement>, local: boolean) => {
    event.preventDefault();
    const form = event.currentTarget;
    const fields = new FormData(form);
    const handle = String(fields.get("handle")).trim().toLowerCase();
    void mutate(async () => {
      await client.json(base + "/agents", "POST", {
        handle,
        displayName: local ? (selected?.displayName ?? selected?.id) : handle,
        model: String(fields.get("model")).trim(),
        ...(local
          ? {
              sourceKind: "local_provider",
              providerInstanceId: selected?.id,
              runtimeModeCeiling: fields.get("ceiling"),
              allowMemberInvoke: fields.has("allowMemberInvoke"),
            }
          : {
              sourceKind: "byok_openai",
              apiKey: fields.get("apiKey"),
              personal: fields.has("personal"),
              allowMemberInvoke: fields.has("allowMemberInvoke"),
              ...(preset === "custom" ? { baseURL: fields.get("baseURL") } : { preset }),
              systemPrompt: fields.get("systemPrompt"),
            }),
      });
      form.reset();
      if (!local) setPreset("openai");
    });
  };

  return (
    <dialog
      className={styles["rooms"] + " " + styles["rooms-dialog"]}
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
              <T>Invite to</T> {room.name}
            </h2>
            <p>
              <T>Manage who can join this room.</T>
            </p>
          </div>
          <button aria-label={gt`Close invite`} onClick={close}>
            <X size={19} />
          </button>
        </header>
        <div className={styles["rooms-tabs"]} aria-label={gt`Invite options`}>
          <button
            aria-pressed={tab === "people"}
            onClick={() => {
              setTab("people");
              setError("");
            }}
          >
            <Users size={16} /> <T>People</T>
          </button>
          <button
            aria-pressed={tab === "agents"}
            onClick={() => {
              setTab("agents");
              setError("");
            }}
          >
            <Bot size={16} /> <T>Agents</T>
          </button>
        </div>
        {error && (
          <p className={styles["rooms-error"]} role="alert">
            {error}
          </p>
        )}
        {tab === "people" ? (
          <>
            {owner && room.projectId && (
              <label className={styles["rooms-checkbox"]}>
                <input
                  type="checkbox"
                  checked={room.allowMemberFiles}
                  disabled={busy}
                  onChange={(event) => {
                    const allowMemberFiles = event.target.checked;
                    void mutate(() => client.json(base, "PATCH", { allowMemberFiles }));
                  }}
                />
                <T>Allow members to view files &amp; diffs</T>
              </label>
            )}
            <form className={styles["rooms-invite-form"]} onSubmit={invite}>
              <h3>
                <T>Share an invite link</T>
              </h3>
              <div className={styles["rooms-fields"]}>
                <label>
                  <T>Role</T>
                  <select name="role">
                    <option value="member">
                      <T>Member</T>
                    </option>
                    <option value="viewer">
                      <T>Viewer</T>
                    </option>
                    {owner && (
                      <option value="admin">
                        <T>Admin</T>
                      </option>
                    )}
                  </select>
                </label>
                <label>
                  <T>Invite note (optional)</T>
                  <input name="label" maxLength={160} />
                </label>
                <label>
                  <T>Uses</T>
                  <select name="uses">
                    <option value="single">
                      <T>Single use</T>
                    </option>
                    <option value="multi">
                      <T>Multiple uses</T>
                    </option>
                  </select>
                </label>
                <label>
                  <T>Expires</T>
                  <select name="expiry">
                    <option value="1">
                      <T>24 hours</T>
                    </option>
                    <option value="7">
                      <T>7 days</T>
                    </option>
                    <option value="0">
                      <T>Never</T>
                    </option>
                  </select>
                </label>
              </div>
              <button className={styles["rooms-primary"]} disabled={busy}>
                <T>Generate invite link</T>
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
              <T>Active members</T> <small>{people.members.length}</small>
            </h3>
            <div className={styles["rooms-list"]}>
              {people.members.map((member) => (
                <div key={member.id}>
                  <span className={styles["rooms-avatar"]}>{member.displayName.slice(0, 1)}</span>
                  <strong>{member.displayName}</strong>
                  {member.role !== "owner" && (owner || member.role !== "admin") ? (
                    <select
                      aria-label={gt`Role for ${member.displayName}`}
                      disabled={busy}
                      value={member.role}
                      onChange={(event) => {
                        const role = event.currentTarget.value;
                        void mutate(() =>
                          client.json(base + "/members/" + member.id, "PATCH", { role }),
                        );
                      }}
                    >
                      {owner && (
                        <option value="admin">
                          <T>Admin</T>
                        </option>
                      )}
                      <option value="member">
                        <T>Member</T>
                      </option>
                      <option value="viewer">
                        <T>Viewer</T>
                      </option>
                    </select>
                  ) : (
                    <span className={styles["rooms-badge"]}>{member.role}</span>
                  )}
                  {member.role !== "owner" && (owner || member.role !== "admin") && (
                    <button
                      disabled={busy}
                      onClick={() =>
                        void mutate(() => client.json(base + "/members/" + member.id, "DELETE"))
                      }
                    >
                      <T>Revoke</T>
                    </button>
                  )}
                </div>
              ))}
            </div>
            <h3>
              <T>Pending invites</T> <small>{pending.length}</small>
            </h3>
            <div className={styles["rooms-list"]}>
              {pending.length === 0 && (
                <p>
                  <T>No pending invites.</T>
                </p>
              )}
              {pending.map((entry) => (
                <div key={entry.id}>
                  <strong>
                    {entry.role} <T>invite</T> {entry.label}
                  </strong>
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
                      <T>Revoke</T>
                    </button>
                  )}
                </div>
              ))}
            </div>
          </>
        ) : (
          <>
            <div className={styles["rooms-agent-forms"]}>
              {owner && (
                <>
                  <form
                    onSubmit={(event) => {
                      event.preventDefault();
                      const form = event.currentTarget;
                      const fields = new FormData(form);
                      if (!peer || !peerProvider) return;
                      void mutate(async () => {
                        await client.json(base + "/agents", "POST", {
                          sourceKind: "peer_provider",
                          environmentId: peer.environmentId,
                          remoteProjectId: fields.get("project"),
                          providerInstanceId: peerProvider.id,
                          displayName: peerProvider.displayName,
                          model: fields.get("model"),
                          handle: fields.get("handle"),
                          runtimeModeCeiling: fields.get("ceiling"),
                          allowMemberInvoke: fields.has("allowMemberInvoke"),
                        });
                        form.reset();
                      });
                    }}
                  >
                    <h3>
                      <Bot size={16} /> <T>Linked Machine (Peer)</T>
                    </h3>
                    <label>
                      <T>Machine</T>
                      <select
                        value={peer?.environmentId ?? ""}
                        onChange={(event) => {
                          setPeerId(event.target.value);
                          setPeerProviderId("");
                        }}
                      >
                        {!peer && (
                          <option value="">
                            <T>No reachable linked machine</T>
                          </option>
                        )}
                        {peers.data?.map((entry) => (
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
                    {peers.error && <p role="alert">{peers.error.message}</p>}
                    <label>
                      <T>Remote project</T>
                      <select key={peer?.environmentId} name="project" required>
                        {peer?.projects.map((project) => (
                          <option key={project.id} value={project.id}>
                            {project.title}
                          </option>
                        ))}
                      </select>
                    </label>
                    <label>
                      <T>Provider</T>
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
                      <T>Model</T>
                      <select
                        key={peer?.environmentId + ":" + peerProvider?.id}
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
                    <label>
                      <T>@handle</T>
                      <input
                        name="handle"
                        placeholder="remote-codex"
                        pattern="[a-z0-9][a-z0-9\-]{0,63}"
                        required
                      />
                    </label>
                    <label>
                      <T>Runtime ceiling</T>
                      <select name="ceiling">
                        <option value="approval_required">
                          <T>Approval required</T>
                        </option>
                        <option value="auto_accept_edits">
                          <T>Auto-accept edits</T>
                        </option>
                        <option value="auto">
                          <T>Auto</T>
                        </option>
                      </select>
                    </label>
                    <label className={styles["rooms-checkbox"]}>
                      <input type="checkbox" name="allowMemberInvoke" />{" "}
                      <T>Allow member mentions</T>
                    </label>
                    <button
                      className={styles["rooms-primary"]}
                      disabled={busy || !peer?.projects.length || !peerProvider?.models.length}
                    >
                      <T>Add linked agent</T>
                    </button>
                  </form>
                  <form onSubmit={(event) => addAgent(event, true)}>
                    <h3>
                      <Bot size={16} /> <T>Local T3 Providers</T>
                    </h3>
                    <label>
                      <T>Provider</T>
                      <select
                        value={selected?.id ?? ""}
                        onChange={(event) => setProviderId(event.target.value)}
                      >
                        {!selected && (
                          <option value="">
                            {providers ? gt`No signed-in providers` : gt`Loading providers…`}
                          </option>
                        )}
                        {providers?.map((provider) => (
                          <option key={provider.id} value={provider.id}>
                            {provider.displayName ?? provider.id}
                          </option>
                        ))}
                      </select>
                    </label>
                    <label>
                      <T>Model</T>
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
                    <label>
                      <T>@handle</T>
                      <input
                        name="handle"
                        placeholder={gt`codex`}
                        pattern="[a-z0-9][a-z0-9\-]{0,63}"
                        required
                      />
                    </label>
                    <label>
                      <T>Runtime ceiling</T>
                      <select name="ceiling">
                        <option value="approval_required">
                          <T>Approval required</T>
                        </option>
                        <option value="auto_accept_edits">
                          <T>Auto-accept edits</T>
                        </option>
                        <option value="auto">
                          <T>Auto</T>
                        </option>
                      </select>
                    </label>
                    <label className={styles["rooms-checkbox"]}>
                      <input type="checkbox" name="allowMemberInvoke" />{" "}
                      <T>Allow member mentions</T>
                    </label>
                    {!room.projectId && (
                      <p>
                        <T>This room needs a project to add T3 providers.</T>
                      </p>
                    )}
                    <button
                      className={styles["rooms-primary"]}
                      disabled={busy || !selected || !room.projectId}
                    >
                      <T>Add T3 provider</T>
                    </button>
                  </form>
                </>
              )}
              <form onSubmit={(event) => addAgent(event, false)}>
                <h3>
                  <KeyRound size={16} /> <T>Bring an API Key</T>{" "}
                  <small>
                    <T>OpenAI SDK</T>
                  </small>
                </h3>
                <label>
                  <T>Preset</T>
                  <select value={preset} onChange={(event) => setPreset(event.target.value)}>
                    <option value="openai">
                      <T>OpenAI</T>
                    </option>
                    <option value="openrouter">
                      <T>OpenRouter</T>
                    </option>
                    <option value="custom">
                      <T>Custom URL</T>
                    </option>
                  </select>
                </label>
                {preset === "custom" && (
                  <label>
                    <T>Base URL</T>
                    <input
                      name="baseURL"
                      type="url"
                      placeholder={gt`https://api.example.com/v1`}
                      required
                    />
                  </label>
                )}
                <label>
                  <T>API key</T>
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
                  <T>Model</T>
                  <input name="model" placeholder={gt`gpt-5`} required />
                </label>
                <label>
                  <T>@handle</T>
                  <input
                    name="handle"
                    placeholder={gt`research`}
                    pattern="[a-z0-9][a-z0-9\-]{0,63}"
                    required
                  />
                </label>
                <label>
                  <T>Persona prompt</T>{" "}
                  <small>
                    <T>Optional</T>
                  </small>
                  <textarea
                    name="systemPrompt"
                    rows={2}
                    placeholder={gt`How should this agent help?`}
                  />
                </label>
                <label className={styles["rooms-checkbox"]}>
                  <input type="checkbox" name="allowMemberInvoke" defaultChecked />{" "}
                  <T>Allow member mentions</T>
                </label>
                <label className={styles["rooms-checkbox"]}>
                  <input type="checkbox" name="personal" />
                  <T>Personal BYOK</T>
                </label>
                <button className={styles["rooms-primary"]} disabled={busy}>
                  <T>Add API agent</T>
                </button>
              </form>
            </div>
            <h3>
              <T>Room agents</T> <small>{agents.length}</small>
            </h3>
            <div className={styles["rooms-list"]}>
              {agents.length === 0 && (
                <p>
                  <T>No agents in this room.</T>
                </p>
              )}
              {agents.map((agent) => (
                <div key={agent.id}>
                  <span className={styles["rooms-avatar"] + " " + styles["rooms-agent-avatar"]}>
                    <Bot size={16} />
                  </span>
                  <strong>@{agent.handle}</strong>
                  <span>
                    {agent.model}
                    {agent.environmentId && (
                      <span className={styles["rooms-badge"]}>
                        {peers.data?.find((entry) => entry.environmentId === agent.environmentId)
                          ?.label ?? agent.environmentId}
                      </span>
                    )}
                  </span>
                  <span className={styles["rooms-badge"]}>
                    {agent.disabledAt ? gt`Disabled` : gt`Enabled`}
                  </span>
                  {agent.ownerUserId && (
                    <span className={styles["rooms-badge"]}>
                      <T>Personal BYOK</T>
                    </span>
                  )}
                  {owner && (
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
