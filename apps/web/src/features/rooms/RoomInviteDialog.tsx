import type { Room, RoomAgent, RoomMember } from "@t3tools/contracts";
import { Copy, KeyRound, Bot, Users, X } from "lucide-react";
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
  const dialog = useRef<HTMLDialogElement>(null);
  const [tab, setTab] = useState<"people" | "agents">("people");
  const [link, setLink] = useState("");
  const [copied, setCopied] = useState(false);
  const [error, setError] = useState("");
  const [busy, setBusy] = useState(false);
  const [providers, setProviders] = useState<Provider[]>();
  const [providerId, setProviderId] = useState("");
  const [preset, setPreset] = useState("openai");
  const owner = role === "owner";
  useEffect(() => {
    dialog.current?.showModal();
  }, []);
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
      (!invite.expiresAt || Date.parse(invite.expiresAt) > Date.now()) &&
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
          ...(data.get("uses") === "single" && { maxUses: 1 }),
          ...(days && { expiresAt: new Date(Date.now() + days * 86400000).toISOString() }),
        },
      );
      const address = new URL(
        created.path,
        created.origin ?? new URL(client.address("/"), location.origin),
      );
      setLink(address.href);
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
              allowMemberInvoke: true,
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
      className="rooms rooms-dialog"
      ref={dialog}
      aria-labelledby="rooms-invite-title"
      onClose={close}
      onClick={(event) => {
        if (event.target === dialog.current) close();
      }}
    >
      <div className="rooms-dialog-content">
        <header>
          <div>
            <h2 id="rooms-invite-title">Invite to {room.name}</h2>
            <p>Manage who can join this room.</p>
          </div>
          <button aria-label="Close invite" onClick={close}>
            <X size={19} />
          </button>
        </header>
        <div className="rooms-tabs" aria-label="Invite options">
          <button
            aria-pressed={tab === "people"}
            onClick={() => {
              setTab("people");
              setError("");
            }}
          >
            <Users size={16} /> People
          </button>
          <button
            aria-pressed={tab === "agents"}
            onClick={() => {
              setTab("agents");
              setError("");
            }}
          >
            <Bot size={16} /> Agents
          </button>
        </div>
        {error && (
          <p className="rooms-error" role="alert">
            {error}
          </p>
        )}
        {tab === "people" ? (
          <>
            <form className="rooms-invite-form" onSubmit={invite}>
              <h3>Share an invite link</h3>
              <div className="rooms-fields">
                <label>
                  Role
                  <select name="role">
                    <option value="member">Member</option>
                    <option value="viewer">Viewer</option>
                    {owner && <option value="admin">Admin</option>}
                  </select>
                </label>
                <label>
                  Uses
                  <select name="uses">
                    <option value="single">Single use</option>
                    <option value="multi">Multiple uses</option>
                  </select>
                </label>
                <label>
                  Expires
                  <select name="expiry">
                    <option value="1">24 hours</option>
                    <option value="7">7 days</option>
                    <option value="0">Never</option>
                  </select>
                </label>
              </div>
              <button className="rooms-primary" disabled={busy}>
                Generate invite link
              </button>
            </form>
            {link && (
              <div className="rooms-copy">
                <input
                  aria-label="Invite link"
                  value={link}
                  readOnly
                  onFocus={(event) => event.currentTarget.select()}
                />
                <button
                  onClick={() =>
                    void navigator.clipboard
                      .writeText(link)
                      .then(() => setCopied(true))
                      .catch(() => setError("Clipboard unavailable. Select the link to copy it."))
                  }
                >
                  <Copy size={15} /> {copied ? "Copied" : "Copy link"}
                </button>
              </div>
            )}
            <h3>
              Active members <small>{people.members.length}</small>
            </h3>
            <div className="rooms-list">
              {people.members.map((member) => (
                <div key={member.id}>
                  <span className="rooms-avatar">{member.displayName.slice(0, 1)}</span>
                  <strong>{member.displayName}</strong>
                  <span className="rooms-badge">{member.role}</span>
                  {member.role !== "owner" && (owner || member.role !== "admin") && (
                    <button
                      disabled={busy}
                      onClick={() =>
                        void mutate(() => client.json(base + "/members/" + member.id, "DELETE"))
                      }
                    >
                      Revoke
                    </button>
                  )}
                </div>
              ))}
            </div>
            <h3>
              Pending invites <small>{pending.length}</small>
            </h3>
            <div className="rooms-list">
              {pending.length === 0 && <p>No pending invites.</p>}
              {pending.map((entry) => (
                <div key={entry.id}>
                  <strong>{entry.role} invite</strong>
                  <span>
                    {entry.maxUses ? `${entry.useCount}/${entry.maxUses} used` : "Multiple uses"}
                  </span>
                  <span>
                    {entry.expiresAt
                      ? new Date(entry.expiresAt).toLocaleDateString()
                      : "Never expires"}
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
                      Revoke
                    </button>
                  )}
                </div>
              ))}
            </div>
          </>
        ) : (
          <>
            {owner && (
              <div className="rooms-agent-forms">
                <form onSubmit={(event) => addAgent(event, true)}>
                  <h3>
                    <Bot size={16} /> Already-authed T3 Providers
                  </h3>
                  <label>
                    Provider
                    <select
                      value={selected?.id ?? ""}
                      onChange={(event) => setProviderId(event.target.value)}
                    >
                      {!selected && (
                        <option value="">
                          {providers ? "No signed-in providers" : "Loading providers…"}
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
                    Model
                    <input
                      key={selected?.id}
                      name="model"
                      list="room-provider-models"
                      defaultValue={selected?.models[0]?.slug ?? ""}
                      placeholder="Select or enter a model"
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
                    @handle
                    <input
                      name="handle"
                      placeholder="codex"
                      pattern="[a-z0-9][a-z0-9\-]{0,63}"
                      required
                    />
                  </label>
                  <label>
                    Runtime ceiling
                    <select name="ceiling">
                      <option value="approval_required">Approval required</option>
                      <option value="auto_accept_edits">Auto-accept edits</option>
                      <option value="auto">Auto</option>
                    </select>
                  </label>
                  <label className="rooms-checkbox">
                    <input type="checkbox" name="allowMemberInvoke" /> Allow member mentions
                  </label>
                  {!room.projectId && <p>This room needs a project to add T3 providers.</p>}
                  <button className="rooms-primary" disabled={busy || !selected || !room.projectId}>
                    Add T3 provider
                  </button>
                </form>
                <form onSubmit={(event) => addAgent(event, false)}>
                  <h3>
                    <KeyRound size={16} /> Bring an API Key <small>OpenAI SDK</small>
                  </h3>
                  <label>
                    Preset
                    <select value={preset} onChange={(event) => setPreset(event.target.value)}>
                      <option value="openai">OpenAI</option>
                      <option value="openrouter">OpenRouter</option>
                      <option value="custom">Custom URL</option>
                    </select>
                  </label>
                  {preset === "custom" && (
                    <label>
                      Base URL
                      <input
                        name="baseURL"
                        type="url"
                        placeholder="https://api.example.com/v1"
                        required
                      />
                    </label>
                  )}
                  <label>
                    API key
                    <input
                      name="apiKey"
                      type="password"
                      placeholder="Paste your API key"
                      autoComplete="new-password"
                      maxLength={4096}
                      required
                    />
                  </label>
                  <label>
                    Model
                    <input name="model" placeholder="gpt-5" required />
                  </label>
                  <label>
                    @handle
                    <input
                      name="handle"
                      placeholder="research"
                      pattern="[a-z0-9][a-z0-9\-]{0,63}"
                      required
                    />
                  </label>
                  <label>
                    Persona prompt <small>Optional</small>
                    <textarea
                      name="systemPrompt"
                      rows={2}
                      placeholder="How should this agent help?"
                    />
                  </label>
                  <button className="rooms-primary" disabled={busy}>
                    Add API agent
                  </button>
                </form>
              </div>
            )}
            <h3>
              Room agents <small>{agents.length}</small>
            </h3>
            <div className="rooms-list">
              {agents.length === 0 && <p>No agents in this room.</p>}
              {agents.map((agent) => (
                <div key={agent.id}>
                  <span className="rooms-avatar rooms-agent-avatar">
                    <Bot size={16} />
                  </span>
                  <strong>@{agent.handle}</strong>
                  <span>{agent.model}</span>
                  <span className="rooms-badge">{agent.disabledAt ? "Disabled" : "Enabled"}</span>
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
                      {agent.disabledAt ? "Enable" : "Disable"}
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
