import { useRoomQuery } from "./useRoomQuery";
import { mentionKey } from "./mentionKey";
import { T, useGT } from "gt-react";
import styles from "./rooms.module.css";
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
import { type FormEvent, useEffect, useRef, useState } from "react";

import { primaryEnvironmentIdAtom } from "../../state/primaryEnvironment";
import { useProjects } from "../../state/entities";
import { roomClient, type RoomClient } from "./api";
import { RoomFilesPanel } from "./RoomFilesPanel";
import { RoomInviteDialog } from "./RoomInviteDialog";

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
  const gt = useGT();
  const projects = useProjects();
  const environmentId = useAtomValue(primaryEnvironmentIdAtom);
  const [rooms, setRooms] = useState<Room[]>([]);
  const [error, setError] = useState("");
  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- Load the room directory while mounted.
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
    <section className={styles["rooms"] + " " + styles["rooms-directory"]}>
      <MessagesSquare size={28} />
      <h1>
        <T>Rooms</T>
      </h1>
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
          <T>Room name</T>
          <input name="name" placeholder={gt`ThreadSpace HQ`} required maxLength={256} />
        </label>
        <label>
          <T>Project</T>
          <select name="projectId">
            <option value="">
              <T>Chat only</T>
            </option>
            {projects
              .filter((project) => project.environmentId === environmentId)
              .map((project) => (
                <option key={project.id} value={project.id}>
                  {project.title}
                </option>
              ))}
          </select>
        </label>
        <button className={styles["rooms-primary"]}>
          <Plus size={16} /> <T>Create room</T>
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
  const gt = useGT();
  const [invite, setInvite] = useState(() =>
    new URLSearchParams(location.hash.slice(1)).get("invite"),
  );
  const [error, setError] = useState("");
  const [busy, setBusy] = useState(false);
  const [login, setLogin] = useState(false);
  const auth = useRoomQuery<{ providers: string[]; local: boolean }>(
    guestClient,
    invite || login ? "/auth/providers" : null,
  );
  if (!invite && !login)
    return (
      <div className={styles["rooms-standalone"]}>
        <RoomView id={roomId} client={guestClient} onLogin={() => setLogin(true)} />
      </div>
    );
  return (
    <main className={styles["rooms"] + " " + styles["rooms-claim"]}>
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
            .catch((cause) =>
              setError(
                errorText(cause) === "Invite is unavailable."
                  ? gt`This invite has expired, was revoked, or has been used. Ask for a new link.`
                  : errorText(cause),
              ),
            )
            .finally(() => setBusy(false));
        }}
      >
        <MessagesSquare size={30} />
        <h1>{invite ? <T>Join a room</T> : <T>Sign in to your rooms</T>}</h1>
        {auth.data?.providers.map((provider) => (
          <button
            key={provider}
            type="button"
            disabled={busy}
            onClick={() => {
              setBusy(true);
              void guestClient
                .json<{ url: string }>("/auth/" + provider + "/start", "POST", { invite })
                .then((result) => location.assign(result.url))
                .catch((cause) => {
                  setError(errorText(cause));
                  setBusy(false);
                });
            }}
          >
            {provider === "github" ? gt`Continue with GitHub` : gt`Continue with Google`}
          </button>
        ))}
        {auth.error && <p role="alert">{auth.error.message}</p>}
        {invite && auth.data?.local && (
          <>
            {" "}
            <label>
              <T>Display name</T>
              <input name="displayName" required maxLength={256} autoFocus />
            </label>
            <button className={styles["rooms-primary"]} disabled={busy}>
              <T>Join room</T>
            </button>
          </>
        )}
        {error && <p role="alert">{error}</p>}
      </form>
    </main>
  );
}

type Draft = { agentId: string; replyToMessageId: string; body: string };
function RoomView({
  id,
  client,
  back,
  onLogin,
}: {
  id: string;
  client: RoomClient;
  back?: () => void;
  onLogin?: () => void;
}) {
  const gt = useGT();
  const [details, setDetails] = useState<Details>();
  const [people, setPeople] = useState<People>();
  const [selected, setSelected] = useState<string>();
  const [error, setError] = useState("");
  const [filesOpen, setFilesOpen] = useState(false);
  const [inviteOpen, setInviteOpen] = useState(false);
  const [railOpen, setRailOpen] = useState(false);
  const [adding, setAdding] = useState(false);
  const [channelError, setChannelError] = useState("");
  const [creating, setCreating] = useState(false);
  const base = `/${encodeURIComponent(id)}`;
  const refresh = async () => {
    const [next, roster] = await Promise.all([
      client.json<Details>(base),
      client.json<People>(base + "/people"),
    ]);
    setDetails(next);
    setPeople(roster);
  };
  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- Load the current room and roster.
  useEffect(() => {
    void Promise.resolve()
      .then(refresh)
      .catch((cause) => setError(errorText(cause)));
  }, [refresh]);
  const account = useRoomQuery<{ provider: string; displayName: string }[]>(
    client,
    client === guestClient && details?.member.userId ? "/auth/account" : null,
  );
  const memberships = useRoomQuery<Room[]>(client, account.data ? "" : null);
  if (!details || !people)
    return (
      <main className={styles["rooms"] + " " + styles["rooms-directory"]}>
        {error || gt`Loading room…`}
        {error && onLogin && (
          <button onClick={onLogin}>
            <T>Sign in</T>
          </button>
        )}
      </main>
    );
  const { room, member, channels, agents, unread } = details;
  const activeAgents = agents.filter((agent) => !agent.disabledAt);
  const channel = channels.find((entry) => entry.id === selected) ?? channels[0];
  const canManage = member.role === "owner" || member.role === "admin";
  return (
    <main className={styles["rooms"] + " " + styles["rooms-workspace"]}>
      <aside id="room-channels" data-open={railOpen} className={styles["rooms-rail"]}>
        <div className={styles["rooms-brand"]}>
          <MessagesSquare size={19} />
          <span>{room.name}</span>
        </div>
        {memberships.data && (
          <details className={styles["rooms-switcher"]}>
            <summary>
              <T>All rooms</T>
            </summary>
            {memberships.data.map((entry) => (
              <a
                key={entry.id}
                aria-current={entry.id === id ? "page" : undefined}
                href={"/room/" + encodeURIComponent(entry.id)}
              >
                {entry.name}
              </a>
            ))}
          </details>
        )}
        {back && (
          <button className={styles["rooms-quiet"]} onClick={back}>
            <ArrowLeft size={15} /> <T>All rooms</T>
          </button>
        )}
        <div className={styles["rooms-rail-label"]}>
          <T>Channels</T>{" "}
          {canManage && (
            <button aria-label={gt`Create channel`} onClick={() => setCreating(!creating)}>
              <Plus size={16} />
            </button>
          )}
        </div>
        {creating && (
          <form
            className={styles["rooms-channel-form"]}
            onSubmit={(event) => {
              event.preventDefault();
              const name = String(new FormData(event.currentTarget).get("name")).trim();
              if (!name) {
                setChannelError(gt`Enter a channel name.`);
                return;
              }
              setAdding(true);
              setChannelError("");
              void client
                .json<RoomChannel>(base + "/channels", "POST", { name, slug: slug(name) })
                .then(async (created) => {
                  await refresh();
                  setSelected(created.id);
                  setRailOpen(false);
                  setCreating(false);
                })
                .catch((cause) => setChannelError(errorText(cause)))
                .finally(() => setAdding(false));
            }}
          >
            <input
              aria-label={gt`Channel name`}
              name="name"
              required
              placeholder={gt`Channel name`}
              autoFocus
            />
            <button disabled={adding}>{adding ? gt`Creating…` : gt`Create channel`}</button>
            {channelError && <p role="alert">{channelError}</p>}
          </form>
        )}
        {channels.map((entry) => (
          <button
            key={entry.id}
            aria-current={entry.id === channel?.id ? "page" : undefined}
            className={styles["rooms-channel"]}
            onClick={() => {
              setSelected(entry.id);
              setRailOpen(false);
            }}
          >
            <Hash size={16} />
            {entry.name}
            {entry.id !== channel?.id && unread.includes(entry.id) && (
              <span className={styles["rooms-unread"]} aria-label={gt`Unread`} />
            )}
          </button>
        ))}
        {account.data ? (
          <details className={styles["rooms-account"]}>
            <summary>
              {member.displayName} · <T>Account</T>
            </summary>
            {account.data.map((identity) => (
              <p key={identity.provider}>
                {identity.provider === "github" ? gt`GitHub` : gt`Google`} · {identity.displayName}
              </p>
            ))}
            {member.role !== "viewer" && (
              <details>
                <summary>
                  <T>My personal AI key (BYOK)</T>
                </summary>
                <form
                  onSubmit={(event) => {
                    event.preventDefault();
                    const form = event.currentTarget;
                    const data = new FormData(form);
                    void client
                      .json(base + "/agents", "POST", {
                        sourceKind: "byok_openai",
                        personal: true,
                        handle: data.get("handle"),
                        displayName: data.get("handle"),
                        model: data.get("model"),
                        apiKey: data.get("apiKey"),
                      })
                      .then(() => {
                        form.reset();
                        return refresh();
                      })
                      .catch((cause) => setError(errorText(cause)));
                  }}
                >
                  <label>
                    <T>Handle</T>
                    <input required name="handle" pattern="[a-z0-9][a-z0-9-]{0,63}" />
                  </label>
                  <label>
                    <T>Model</T>
                    <input required name="model" />
                  </label>
                  <label>
                    <T>OpenAI API key</T>
                    <input required type="password" autoComplete="off" name="apiKey" />
                  </label>
                  <button>
                    <T>Add personal agent</T>
                  </button>
                </form>
                {agents
                  .filter((agent) => agent.ownerUserId === member.userId)
                  .map((agent) => (
                    <div key={agent.id}>
                      <button
                        onClick={() =>
                          void client
                            .json(base + "/agents/" + agent.id, "PATCH", {
                              enabled: !!agent.disabledAt,
                            })
                            .then(refresh)
                            .catch((cause) => setError(errorText(cause)))
                        }
                      >
                        {agent.disabledAt
                          ? gt`Enable @${agent.handle}`
                          : gt`Disable @${agent.handle}`}
                      </button>
                      <button
                        onClick={() =>
                          void client
                            .json(base + "/agents/" + agent.id, "DELETE")
                            .then(refresh)
                            .catch((cause) => setError(errorText(cause)))
                        }
                      >
                        {gt`Remove @${agent.handle}`}
                      </button>
                    </div>
                  ))}
              </details>
            )}
            <button
              onClick={() =>
                void client
                  .json("/auth/logout", "POST")
                  .then(() => location.reload())
                  .catch((cause) => setError(errorText(cause)))
              }
            >
              <T>Sign out</T>
            </button>
          </details>
        ) : (
          <div className={styles["rooms-identity"]}>
            <span className={styles["rooms-avatar"]}>{member.displayName.slice(0, 1)}</span>
            <div>
              {member.displayName}
              <small>{member.role}</small>
            </div>
          </div>
        )}
      </aside>
      <section className={styles["rooms-main"]}>
        <header className={styles["rooms-header"]}>
          <button
            className={styles["rail-toggle"]}
            aria-controls="room-channels"
            aria-expanded={railOpen}
            onClick={() => setRailOpen(!railOpen)}
          >
            <T>Channels</T>
          </button>
          <Hash size={21} />
          <div>
            <h1>{channel?.name ?? room.name}</h1>
            {channel?.topic && <p>{channel.topic}</p>}
          </div>
          <details className={styles["rooms-roster"]}>
            <summary>
              {people.members.length} <T>people</T> · {activeAgents.length} <T>agents</T>
            </summary>
            <ul>
              {people.members.map((person) => (
                <li key={person.id}>
                  {person.displayName} <small>{person.role}</small>
                </li>
              ))}
              {activeAgents.map((agent) => (
                <li key={agent.id}>
                  @{agent.handle}{" "}
                  <small>
                    {agent.ownerUserId
                      ? gt`Personal BYOK`
                      : agent.sourceKind === "byok_openai"
                        ? gt`OpenAI API`
                        : agent.sourceKind === "local_provider"
                          ? gt`Local T3`
                          : (agent.environmentId ?? gt`Linked machine`)}{" "}
                    · {agent.model}
                  </small>
                </li>
              ))}
            </ul>
          </details>
          {canManage && (
            <button onClick={() => setInviteOpen(true)}>
              <UserPlus size={16} /> <T>Invite</T>
            </button>
          )}
        </header>
        {error && (
          <p className={styles["rooms-error"]} role="alert">
            {error}
          </p>
        )}
        {room.projectId && (member.role === "owner" || room.allowMemberFiles) && (
          <div className={styles["rooms-tabs"]} aria-label={gt`Room view`}>
            <button aria-pressed={!filesOpen} onClick={() => setFilesOpen(false)}>
              <T>Chat</T>
            </button>
            <button aria-pressed={filesOpen} onClick={() => setFilesOpen(true)}>
              <T>Files &amp; Changes</T>
            </button>
          </div>
        )}
        {filesOpen && room.projectId && (member.role === "owner" || room.allowMemberFiles) && (
          <RoomFilesPanel client={client} base={base} />
        )}
        {channel && (
          <div
            className={styles["rooms-timeline-slot"]}
            hidden={Boolean(
              filesOpen && room.projectId && (member.role === "owner" || room.allowMemberFiles),
            )}
          >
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
          </div>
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
  const gt = useGT();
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
  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- Keep the channel event stream connected until unmount.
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
  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- Mark visible messages read on document visibility changes.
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

  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- Follow incoming content in the timeline DOM.
  useEffect(() => {
    if ((messages.length || Object.keys(drafts).length) && follow.current && scroll.current)
      scroll.current.scrollTop = scroll.current.scrollHeight;
  }, [messages, drafts]);

  const mention = dismissed ? null : /(?:^|\s)@([\w-]*)$/.exec(text.slice(0, caret));
  const options = mention
    ? [
        ...people.members.map((person) => ({
          key: person.id,
          name: person.displayName,
          insert: `@[${person.displayName.replaceAll("]", "")}]`,
          badge: gt`Person`,
          icon: false,
        })),
        ...agents
          .filter((agent) => !agent.disabledAt)
          .map((agent) => ({
            key: agent.id,
            name: `@${agent.handle}`,
            insert: `@${agent.handle}`,
            badge: `${agent.ownerUserId ? gt`Personal BYOK` : agent.sourceKind === "byok_openai" ? gt`OpenAI API` : (agent.environmentId ?? agent.displayName)} · ${agent.model}`,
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
        className={styles["rooms-timeline"]}
        ref={scroll}
        onScroll={(event) => {
          const element = event.currentTarget;
          follow.current = element.scrollHeight - element.scrollTop - element.clientHeight < 80;
        }}
      >
        <div className={styles["rooms-messages"]}>
          <div className={styles["rooms-channel-start"]}>
            <span>
              <Hash size={24} />
            </span>
            <h2>#{channel.name}</h2>
            <p>
              <T>This is the start of #</T>
              {channel.name}.
            </p>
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
              const isPersonalAgent = Boolean(
                isAgent && agents.find((agent) => agent.id === message.authorId)?.ownerUserId,
              );
              return (
                <article
                  className={`${styles["rooms-message"]} ${isAgent ? styles["rooms-agent-card"] : ""}`}
                  key={message.id}
                >
                  <span
                    className={`${styles["rooms-avatar"]} ${isAgent ? styles["rooms-agent-avatar"] : ""}`}
                  >
                    {isAgent ? <Bot size={17} /> : message.authorNameSnapshot.slice(0, 1)}
                  </span>
                  <div className={styles["rooms-message-content"]}>
                    <div className={styles["rooms-message-meta"]}>
                      <strong>{message.authorNameSnapshot}</strong>
                      {isAgent && (
                        <span className={styles["rooms-badge"]}>
                          {isRunning
                            ? gt`In progress`
                            : isPersonalAgent
                              ? gt`Personal BYOK`
                              : gt`Agent`}
                        </span>
                      )}
                      <time dateTime={message.createdAt}>
                        {new Date(message.createdAt).toLocaleTimeString([], {
                          hour: "numeric",
                          minute: "2-digit",
                        })}
                      </time>
                    </div>
                    <div className={styles["rooms-body"]}>
                      {message.bodyMarkdown.replace(/@\[([^\]]+)\]/g, "@$1")}
                    </div>
                    {owner && environmentId && message.linkedThreadId && (
                      <Link
                        to="/$environmentId/$threadId"
                        params={{
                          environmentId: message.linkedEnvironmentId ?? environmentId,
                          threadId: message.linkedThreadId,
                        }}
                      >
                        <T>Open Live Thread ↗</T>
                      </Link>
                    )}
                  </div>
                </article>
              );
            })}
          {Object.entries(drafts).map(([key, draft]) => (
            <article
              className={styles["rooms-message"] + " " + styles["rooms-agent-card"]}
              key={key}
            >
              <span className={styles["rooms-avatar"] + " " + styles["rooms-agent-avatar"]}>
                <Bot size={17} />
              </span>
              <div className={styles["rooms-message-content"]}>
                <div className={styles["rooms-message-meta"]}>
                  <strong>
                    {agents.find((agent) => agent.id === draft.agentId)?.displayName ?? gt`Agent`}
                  </strong>
                  <span className={styles["rooms-badge"]}>
                    <T>Responding</T>
                  </span>
                </div>
                <div className={styles["rooms-body"]}>{draft.body}</div>
              </div>
            </article>
          ))}
        </div>
      </div>
      <footer className={styles["rooms-footer"]}>
        {error && (
          <p className={styles["rooms-error"]} role="alert">
            {error}
          </p>
        )}
        {!connected && (
          <small>
            <T>Connecting to room…</T>
          </small>
        )}
        {member.role === "viewer" ? (
          <small>
            <T>You have view access to this room.</T>
          </small>
        ) : (
          <form className={styles["rooms-composer"]} onSubmit={send}>
            {options.length > 0 && (
              <div
                className={styles["rooms-mentions"]}
                id="room-mentions"
                role="listbox"
                aria-label={gt`Mention suggestions`}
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
                    <span
                      className={`${styles["rooms-avatar"]} ${entry.icon ? styles["rooms-agent-avatar"] : ""}`}
                    >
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
              aria-label={gt`Message #${channel.name}`}
              aria-autocomplete="list"
              aria-controls={options.length ? "room-mentions" : undefined}
              aria-activedescendant={options.length ? `room-mention-${active}` : undefined}
              rows={2}
              maxLength={16000}
              readOnly={sending}
              placeholder={gt`Message #${channel.name}`}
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
                const action = mentionKey(event.key, event.shiftKey, active, options.length);
                if (action) {
                  event.preventDefault();
                  if (action.move !== undefined) setActive(action.move);
                  else if (action.dismiss) setDismissed(true);
                  else if (action.choose !== undefined) {
                    const entry = options[action.choose];
                    if (entry) choose(entry);
                  }
                } else if (event.key === "Enter" && !event.shiftKey) {
                  event.preventDefault();
                  event.currentTarget.form?.requestSubmit();
                }
              }}
            />
            <button
              className={styles["rooms-primary"]}
              aria-label={gt`Send message`}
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
