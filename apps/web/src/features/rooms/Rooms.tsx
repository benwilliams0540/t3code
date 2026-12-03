import { useAtomValue } from "@effect/atom-react";
import { SecureRandom } from "effect/crypto";
import { Link } from "@tanstack/react-router";
import type {
  Room,
  RoomAgent,
  RoomChannel,
  RoomInvite,
  RoomMember,
  RoomMessage,
} from "@t3tools/contracts";
import { ArrowLeft, Hash, MessagesSquare, Plus, Send, Bot, UserPlus } from "lucide-react";
import { type FormEvent, useCallback, useEffect, useRef, useState } from "react";

import { primaryEnvironmentIdAtom } from "../../state/primaryEnvironment";
import { useProjects } from "../../state/entities";
import { roomClient, type RoomClient } from "./api";
import { RoomInviteDialog } from "./RoomInviteDialog";
import "./rooms.css";

const ownerClient = roomClient(true);
const guestClient = roomClient(false);
type Details = {
  room: Room;
  member: RoomMember;
  channels: RoomChannel[];
  agents: RoomAgent[];
  unread: string[];
};
export type People = { members: RoomMember[]; invites: RoomInvite[] };
const errorText = (error: unknown) => (error instanceof Error ? error.message : String(error));
const slug = (value: string) =>
  value
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, "-")
    .replace(/^-|-$/g, "")
    .slice(0, 64);

export function OwnerRooms({
  roomId,
  select,
}: {
  roomId: string | undefined;
  select: (id?: string) => void;
}) {
  const projects = useProjects();
  const environmentId = useAtomValue(primaryEnvironmentIdAtom);
  const [rooms, setRooms] = useState<Room[]>([]);
  const [error, setError] = useState("");
  useEffect(() => {
    let active = true;
    void ownerClient
      .json<Room[]>("")
      .then((result) => {
        if (active) setRooms(result);
      })
      .catch((cause) => {
        if (active) setError(errorText(cause));
      });
    return () => {
      active = false;
    };
  }, []);
  if (roomId)
    return <RoomView key={roomId} id={roomId} client={ownerClient} back={() => select()} />;
  return (
    <section className="rooms rooms-directory">
      <MessagesSquare size={28} />
      <h1>Rooms</h1>
      {error && <p role="alert">{error}</p>}
      <form
        onSubmit={(event) => {
          event.preventDefault();
          const fields = new FormData(event.currentTarget);
          const name = String(fields.get("name")).trim();
          const projectId = String(fields.get("projectId") ?? "");
          void ownerClient
            .json<Room>("", "POST", { name, slug: slug(name), ...(projectId && { projectId }) })
            .then((room) => {
              setRooms((current) => [...current, room]);
              select(room.id);
            })
            .catch((cause) => setError(errorText(cause)));
        }}
      >
        <label>
          Room name
          <input name="name" placeholder="ThreadSpace HQ" required maxLength={256} />
        </label>
        <label>
          Project
          <select name="projectId">
            <option value="">Chat only</option>
            {projects
              .filter((project) => project.environmentId === environmentId)
              .map((project) => (
                <option key={project.id} value={project.id}>
                  {project.title}
                </option>
              ))}
          </select>
        </label>
        <button className="rooms-primary">
          <Plus size={16} /> Create room
        </button>
      </form>
      {rooms.map((room) => (
        <button key={room.id} onClick={() => select(room.id)}>
          <MessagesSquare size={16} />
          {room.name}
        </button>
      ))}
    </section>
  );
}

export function GuestRoom({ roomId }: { roomId: string }) {
  const [invite, setInvite] = useState(() =>
    new URLSearchParams(location.hash.slice(1)).get("invite"),
  );
  const [error, setError] = useState("");
  const [busy, setBusy] = useState(false);
  if (!invite)
    return (
      <div className="rooms-standalone">
        <RoomView id={roomId} client={guestClient} />
      </div>
    );
  return (
    <main className="rooms rooms-claim">
      <form
        onSubmit={(event) => {
          event.preventDefault();
          setBusy(true);
          const displayName = String(new FormData(event.currentTarget).get("displayName")).trim();
          void guestClient
            .json<{ roomId: string }>("/redeem", "POST", { token: invite, displayName })
            .then((result) => {
              if (result.roomId !== roomId) {
                location.replace(`/room/${encodeURIComponent(result.roomId)}`);
                return;
              }
              history.replaceState(history.state, "", location.pathname);
              setInvite(null);
            })
            .catch((cause) => setError(errorText(cause)))
            .finally(() => setBusy(false));
        }}
      >
        <MessagesSquare size={30} />
        <h1>Join a room</h1>
        <label>
          Display name
          <input name="displayName" required maxLength={256} autoFocus />
        </label>
        <button className="rooms-primary" disabled={busy}>
          Join room
        </button>
        {error && <p role="alert">{error}</p>}
      </form>
    </main>
  );
}

type Draft = { agentId: string; replyToMessageId: string; body: string };
function RoomView({ id, client, back }: { id: string; client: RoomClient; back?: () => void }) {
  const [details, setDetails] = useState<Details>();
  const [people, setPeople] = useState<People>();
  const [selected, setSelected] = useState<string>();
  const [error, setError] = useState("");
  const [inviteOpen, setInviteOpen] = useState(false);
  const [creating, setCreating] = useState(false);
  const base = `/${encodeURIComponent(id)}`;
  const refresh = useCallback(async () => {
    const [next, roster] = await Promise.all([
      client.json<Details>(base),
      client.json<People>(base + "/people"),
    ]);
    setDetails(next);
    setPeople(roster);
  }, [base, client]);
  useEffect(() => {
    void refresh().catch((cause) => setError(errorText(cause)));
  }, [refresh]);
  if (!details || !people)
    return <main className="rooms rooms-directory">{error || "Loading room…"}</main>;
  const { room, member, channels, agents, unread } = details;
  const channel = channels.find((entry) => entry.id === selected) ?? channels[0];
  const canManage = member.role === "owner" || member.role === "admin";
  return (
    <main className="rooms rooms-workspace">
      <aside className="rooms-rail">
        <div className="rooms-brand">
          <MessagesSquare size={19} />
          <span>{room.name}</span>
        </div>
        {back && (
          <button className="rooms-quiet" onClick={back}>
            <ArrowLeft size={15} /> All rooms
          </button>
        )}
        <div className="rooms-rail-label">
          Channels{" "}
          {canManage && (
            <button aria-label="Create channel" onClick={() => setCreating(!creating)}>
              <Plus size={16} />
            </button>
          )}
        </div>
        {creating && (
          <form
            className="rooms-channel-form"
            onSubmit={(event) => {
              event.preventDefault();
              const name = String(new FormData(event.currentTarget).get("name")).trim();
              void client
                .json<RoomChannel>(base + "/channels", "POST", { name, slug: slug(name) })
                .then(async (created) => {
                  await refresh();
                  setSelected(created.id);
                  setCreating(false);
                })
                .catch((cause) => setError(errorText(cause)));
            }}
          >
            <input
              aria-label="Channel name"
              name="name"
              required
              placeholder="Channel name"
              autoFocus
            />
            <button>Add</button>
          </form>
        )}
        {channels.map((entry) => (
          <button
            key={entry.id}
            aria-current={entry.id === channel?.id ? "page" : undefined}
            className="rooms-channel"
            onClick={() => setSelected(entry.id)}
          >
            <Hash size={16} />
            {entry.name}
            {entry.id !== channel?.id && unread.includes(entry.id) && (
              <span className="rooms-unread" aria-label="Unread" />
            )}
          </button>
        ))}
        <div className="rooms-identity">
          <span className="rooms-avatar">{member.displayName.slice(0, 1)}</span>
          <div>
            {member.displayName}
            <small>{member.role}</small>
          </div>
        </div>
      </aside>
      <section className="rooms-main">
        <header className="rooms-header">
          <Hash size={21} />
          <div>
            <h1>{channel?.name ?? room.name}</h1>
            {channel?.topic && <p>{channel.topic}</p>}
          </div>
          <span className="rooms-member-count">{people.members.length} people</span>
          {canManage && (
            <button onClick={() => setInviteOpen(true)}>
              <UserPlus size={16} /> Invite
            </button>
          )}
        </header>
        {error && (
          <p className="rooms-error" role="alert">
            {error}
          </p>
        )}
        {channel && (
          <Timeline
            key={channel.id}
            channel={channel}
            client={client}
            people={people}
            agents={agents}
            member={member}
            refresh={refresh}
            owner={Boolean(back)}
          />
        )}
      </section>
      {inviteOpen && (
        <RoomInviteDialog
          client={client}
          base={base}
          room={room}
          role={member.role}
          people={people}
          agents={agents}
          refresh={refresh}
          close={() => setInviteOpen(false)}
        />
      )}
    </main>
  );
}

function Timeline({
  channel,
  client,
  people,
  agents,
  member,
  refresh,
  owner,
}: {
  channel: RoomChannel;
  client: RoomClient;
  people: People;
  agents: RoomAgent[];
  member: RoomMember;
  refresh: () => Promise<void>;
  owner: boolean;
}) {
  const environmentId = useAtomValue(primaryEnvironmentIdAtom);
  const [messages, setMessages] = useState<RoomMessage[]>([]);
  const [drafts, setDrafts] = useState<Record<string, Draft>>({});
  const [error, setError] = useState("");
  const [connected, setConnected] = useState(false);
  const [text, setText] = useState("");
  const [caret, setCaret] = useState(0);
  const [dismissed, setDismissed] = useState(false);
  const [active, setActive] = useState(0);
  const [sending, setSending] = useState(false);
  const [requestId, setRequestId] = useState<string>();
  const input = useRef<HTMLTextAreaElement>(null);
  const scroll = useRef<HTMLDivElement>(null);
  const follow = useRef(true);
  const path = `/${channel.roomId}/channels/${channel.id}`;
  useEffect(() => {
    const controller = new AbortController();
    let cursor = 0;
    let retry: ReturnType<typeof setTimeout>;
    const connect = async () => {
      const receive = (message: RoomMessage) => {
        if (message.seq <= cursor) return;
        cursor = message.seq;
        setMessages((rows) => [...rows, message]);
        if (message.authorKind === "agent")
          setDrafts((current) => {
            const next = { ...current };
            delete next[`${message.authorId}:${message.replyToMessageId}`];
            return next;
          });
      };
      try {
        await refresh();
        if (controller.signal.aborted) return;
        setConnected(true);
        await client.stream(`${path}/stream?after=${cursor}`, controller.signal, (event) => {
          if (event.type === "message") receive(event.message);
          else if (event.type === "room.changed")
            void refresh().catch((cause) => setError(errorText(cause)));
          else {
            const key = `${event.agentId}:${event.replyToMessageId}`;
            setDrafts((current) => ({
              ...current,
              [key]: { ...event, body: (current[key]?.body ?? "") + event.delta },
            }));
          }
        });
      } catch (cause) {
        if (!controller.signal.aborted) setError(errorText(cause));
      }
      if (!controller.signal.aborted) {
        setConnected(false);
        setDrafts({});
        retry = setTimeout(() => void connect(), 1800);
      }
    };
    void connect();
    return () => {
      controller.abort();
      clearTimeout(retry);
    };
  }, [client, path, refresh]);

  const lastSeq = messages.at(-1)?.seq;
  useEffect(() => {
    if (!lastSeq) return;
    const markRead = () => {
      if (document.visibilityState === "visible") {
        void client.json(path + "/read", "POST", { lastReadSeq: lastSeq }).catch(() => undefined);
      }
    };
    markRead();
    document.addEventListener("visibilitychange", markRead);
    return () => document.removeEventListener("visibilitychange", markRead);
  }, [client, path, lastSeq]);

  useEffect(() => {
    if (follow.current && scroll.current) scroll.current.scrollTop = scroll.current.scrollHeight;
  }, [messages, drafts]);

  const mention = dismissed ? null : /(?:^|\s)@([\w-]*)$/.exec(text.slice(0, caret));
  const options = mention
    ? [
        ...people.members.map((person) => ({
          key: person.id,
          name: person.displayName,
          insert: `@[${person.displayName.replaceAll("]", "")}]`,
          badge: "Person",
          icon: false,
        })),
        ...agents
          .filter((agent) => !agent.disabledAt)
          .map((agent) => ({
            key: agent.id,
            name: `@${agent.handle}`,
            insert: `@${agent.handle}`,
            badge: `${agent.sourceKind === "byok_openai" ? "OpenAI API" : agent.displayName} · ${agent.model}`,
            icon: true,
          })),
      ].filter((entry) =>
        entry.name
          .replace(/^@/, "")
          .toLowerCase()
          .startsWith((mention[1] ?? "").toLowerCase()),
      )
    : [];
  const choose = (entry: (typeof options)[number]) => {
    const start = caret - (mention?.[1]?.length ?? 0) - 1;
    const insertion = entry.insert + " ";
    setText(text.slice(0, start) + insertion + text.slice(caret));
    setRequestId(undefined);
    setDismissed(true);
    requestAnimationFrame(() => {
      input.current?.focus();
      input.current?.setSelectionRange(start + insertion.length, start + insertion.length);
    });
  };
  const send = (event: FormEvent) => {
    event.preventDefault();
    if (sending || !text.trim()) return;
    const id = requestId ?? SecureRandom.uuidV4Unsafe();
    setRequestId(id);
    setSending(true);
    setError("");
    void client
      .json(path + "/messages", "POST", { bodyMarkdown: text.trim(), clientRequestId: id })
      .then(() => {
        setText("");
        setCaret(0);
        setRequestId(undefined);
        follow.current = true;
      })
      .catch((cause) => setError(errorText(cause)))
      .finally(() => setSending(false));
  };
  const completed = new Set(
    messages
      .filter((message) => message.linkedRunId)
      .map((message) => `${message.authorId}:${message.replyToMessageId}`),
  );
  return (
    <>
      <div
        className="rooms-timeline"
        ref={scroll}
        onScroll={(event) => {
          const element = event.currentTarget;
          follow.current = element.scrollHeight - element.scrollTop - element.clientHeight < 80;
        }}
      >
        <div className="rooms-messages">
          <div className="rooms-channel-start">
            <span>
              <Hash size={24} />
            </span>
            <h2>#{channel.name}</h2>
            <p>This is the start of #{channel.name}.</p>
          </div>
          {messages
            .filter(
              (message) =>
                !message.linkedThreadId ||
                message.linkedRunId ||
                !completed.has(`${message.authorId}:${message.replyToMessageId}`),
            )
            .map((message) => {
              const isAgent = message.authorKind === "agent";
              const isRunning = Boolean(message.linkedThreadId && !message.linkedRunId);
              return (
                <article
                  className={`rooms-message ${isAgent ? "rooms-agent-card" : ""}`}
                  key={message.id}
                >
                  <span className={`rooms-avatar ${isAgent ? "rooms-agent-avatar" : ""}`}>
                    {isAgent ? <Bot size={17} /> : message.authorNameSnapshot.slice(0, 1)}
                  </span>
                  <div className="rooms-message-content">
                    <div className="rooms-message-meta">
                      <strong>{message.authorNameSnapshot}</strong>
                      {isAgent && (
                        <span className="rooms-badge">{isRunning ? "In progress" : "Agent"}</span>
                      )}
                      <time dateTime={message.createdAt}>
                        {new Date(message.createdAt).toLocaleTimeString([], {
                          hour: "numeric",
                          minute: "2-digit",
                        })}
                      </time>
                    </div>
                    <div className="rooms-body">
                      {message.bodyMarkdown.replace(/@\[([^\]]+)\]/g, "@$1")}
                    </div>
                    {owner && environmentId && message.linkedThreadId && (
                      <Link
                        to="/$environmentId/$threadId"
                        params={{ environmentId, threadId: message.linkedThreadId }}
                      >
                        Open Live Thread ↗
                      </Link>
                    )}
                  </div>
                </article>
              );
            })}
          {Object.entries(drafts).map(([key, draft]) => (
            <article className="rooms-message rooms-agent-card" key={key}>
              <span className="rooms-avatar rooms-agent-avatar">
                <Bot size={17} />
              </span>
              <div className="rooms-message-content">
                <div className="rooms-message-meta">
                  <strong>
                    {agents.find((agent) => agent.id === draft.agentId)?.displayName ?? "Agent"}
                  </strong>
                  <span className="rooms-badge">Responding</span>
                </div>
                <div className="rooms-body">{draft.body}</div>
              </div>
            </article>
          ))}
        </div>
      </div>
      <footer className="rooms-footer">
        {error && (
          <p className="rooms-error" role="alert">
            {error}
          </p>
        )}
        {!connected && <small>Connecting to room…</small>}
        {member.role === "viewer" ? (
          <small>You have view access to this room.</small>
        ) : (
          <form className="rooms-composer" onSubmit={send}>
            {options.length > 0 && (
              <div
                className="rooms-mentions"
                id="room-mentions"
                role="listbox"
                aria-label="Mention suggestions"
              >
                {options.map((entry, index) => (
                  <button
                    key={entry.key}
                    type="button"
                    role="option"
                    id={`room-mention-${index}`}
                    aria-selected={index === active}
                    onMouseDown={(event) => event.preventDefault()}
                    onClick={() => choose(entry)}
                  >
                    <span className={`rooms-avatar ${entry.icon ? "rooms-agent-avatar" : ""}`}>
                      {entry.icon ? <Bot size={15} /> : entry.name.slice(0, 1)}
                    </span>
                    <span>
                      {entry.name}
                      <small>{entry.badge}</small>
                    </span>
                  </button>
                ))}
              </div>
            )}
            <textarea
              ref={input}
              aria-label={`Message #${channel.name}`}
              aria-autocomplete="list"
              aria-controls={options.length ? "room-mentions" : undefined}
              aria-activedescendant={options.length ? `room-mention-${active}` : undefined}
              rows={2}
              maxLength={16000}
              readOnly={sending}
              placeholder={`Message #${channel.name}`}
              value={text}
              onSelect={(event) => setCaret(event.currentTarget.selectionStart)}
              onChange={(event) => {
                setText(event.target.value);
                setCaret(event.target.selectionStart);
                setActive(0);
                setDismissed(false);
                setRequestId(undefined);
              }}
              onKeyDown={(event) => {
                if (event.nativeEvent.isComposing) return;
                if (options.length && ["ArrowDown", "ArrowUp"].includes(event.key)) {
                  event.preventDefault();
                  setActive(
                    (index) =>
                      (index + (event.key === "ArrowDown" ? 1 : options.length - 1)) %
                      options.length,
                  );
                } else if (options.length && event.key === "Escape") setDismissed(true);
                else if (event.key === "Enter" && !event.shiftKey) {
                  event.preventDefault();
                  const entry = options[active];
                  if (entry) choose(entry);
                  else event.currentTarget.form?.requestSubmit();
                }
              }}
            />
            <button
              className="rooms-primary"
              aria-label="Send message"
              disabled={sending || !text.trim()}
            >
              <Send size={17} />
            </button>
          </form>
        )}
      </footer>
    </>
  );
}
