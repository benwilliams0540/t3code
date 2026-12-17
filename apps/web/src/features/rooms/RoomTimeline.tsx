import { useAtomValue } from "@effect/atom-react";
import { SecureRandom } from "effect/crypto";
import { Link } from "@tanstack/react-router";
import type {
  EnvironmentId,
  RoomAgent,
  RoomChannel,
  RoomMember,
  RoomMessage,
} from "@t3tools/contracts";
import { useGT } from "gt-react";
import { Bot, GitBranch, Hash, Send } from "lucide-react";
import { type CSSProperties, type FormEvent, useEffect, useRef, useState } from "react";

import { primaryEnvironmentIdAtom } from "../../state/primaryEnvironment";
import type { RoomClient } from "./api";
import { mentionKey } from "./mentionKey";
import type { People } from "./Rooms";
import styles from "./rooms.module.css";

type Draft = { agentId: string; replyToMessageId: string; body: string };
const errorText = (error: unknown) => (error instanceof Error ? error.message : String(error));
const isPersonalByok = (agent?: RoomAgent) =>
  Boolean(agent?.ownerMemberId && agent.sourceKind === "byok_openai");
const timeLabel = (iso: string) =>
  new Date(iso).toLocaleTimeString([], { hour: "numeric", minute: "2-digit" });
/** A stable colour per person, so people are told apart from each other and from agents. */
const personHue = (id: string) => {
  let hash = 0;
  for (const char of id) hash = (hash * 31 + char.charCodeAt(0)) % 360;
  return { "--rooms-hue": String(hash) } as CSSProperties;
};
const linkLine = /^https:\/\/\S+$/;

export function RoomTimeline({
  channel,
  client,
  people,
  agents,
  member,
  refresh,
  owner,
  environmentId: hostEnvironmentId,
  focusMessageId,
  onConnectionChange,
}: {
  channel: RoomChannel;
  client: RoomClient;
  people: People;
  agents: RoomAgent[];
  member: RoomMember;
  refresh: () => Promise<void>;
  owner: boolean;
  environmentId?: EnvironmentId | null | undefined;
  focusMessageId?: string | undefined;
  onConnectionChange?: ((connected: boolean) => void) | undefined;
}) {
  const gt = useGT();
  const primaryEnvironmentId = useAtomValue(primaryEnvironmentIdAtom);
  const environmentId = hostEnvironmentId ?? primaryEnvironmentId;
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
        if (message.authorKind === "agent") {
          setDrafts((current) => {
            const next = { ...current };
            delete next[`${message.authorId}:${message.replyToMessageId}`];
            return next;
          });
        }
      };
      try {
        await refresh();
        if (controller.signal.aborted) return;
        setConnected(true);
        onConnectionChange?.(true);
        await client.stream(`${path}/stream?after=${cursor}`, controller.signal, (event) => {
          if (event.type === "message") receive(event.message);
          else if (event.type === "room.changed") {
            void refresh().catch((cause) => setError(errorText(cause)));
          } else {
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
        onConnectionChange?.(false);
        setDrafts({});
        retry = setTimeout(() => void connect(), 1800);
      }
    };
    void connect();
    return () => {
      controller.abort();
      clearTimeout(retry);
    };
  }, [client, path, refresh, onConnectionChange]);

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

  const hasFocusedMessage = Boolean(
    focusMessageId && messages.some((entry) => entry.id === focusMessageId),
  );
  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- Scroll a message selected from Work into view.
  useEffect(() => {
    if (!focusMessageId || !hasFocusedMessage || !scroll.current) return;
    const target = scroll.current.querySelector(
      `[data-message-id="${CSS.escape(focusMessageId)}"]`,
    );
    if (target instanceof HTMLElement) {
      follow.current = false;
      target.scrollIntoView({ behavior: "smooth", block: "center" });
    }
  }, [focusMessageId, hasFocusedMessage]);

  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- Follow incoming content in the timeline DOM.
  useEffect(() => {
    if ((messages.length || Object.keys(drafts).length) && follow.current && scroll.current) {
      scroll.current.scrollTop = scroll.current.scrollHeight;
    }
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
            badge: `${isPersonalByok(agent) ? gt`Personal BYOK` : agent.sourceKind === "byok_openai" ? gt`OpenAI API` : (agent.environmentId ?? agent.displayName)} · ${agent.model}`,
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
  const visibleMessages = messages.filter(
    (message) =>
      !message.linkedThreadId ||
      message.linkedRunId ||
      !completed.has(`${message.authorId}:${message.replyToMessageId}`),
  );

  return (
    <>
      <div
        className={styles["rooms-timeline"]}
        ref={scroll}
        onScroll={(event) => {
          const el = event.currentTarget;
          follow.current = el.scrollHeight - el.scrollTop - el.clientHeight < 80;
        }}
      >
        <div className={styles["rooms-messages"]}>
          <div className={styles["rooms-channel-start"]}>
            <span>
              <Hash size={24} />
            </span>
            <h2>#{channel.name}</h2>
            <p>{gt`This is the start of #${channel.name}.`}</p>
          </div>
          {visibleMessages.map((message) => {
            const isAgent = message.authorKind === "agent";
            const isSystem = message.authorKind === "system";
            const isRunning = Boolean(isAgent && message.linkedThreadId && !message.linkedRunId);
            const authorAgent = isAgent
              ? agents.find((agent) => agent.id === message.authorId)
              : undefined;
            const isPersonal = isAgent && isPersonalByok(authorAgent);
            const threadLink = owner &&
              environmentId &&
              message.linkedThreadId &&
              (isSystem || authorAgent?.ownerMemberId === member.id) && (
                <Link
                  to="/$environmentId/$threadId"
                  params={{
                    environmentId: message.linkedEnvironmentId ?? environmentId,
                    threadId: message.linkedThreadId,
                  }}
                >
                  {gt`Open Live Thread ↗`}
                </Link>
              );
            // Work events are markers in the conversation, not something a person or agent said.
            if (isSystem) {
              return (
                <div
                  className={styles["rooms-event"]}
                  key={message.id}
                  data-message-id={message.id}
                  data-focused={focusMessageId === message.id ? "true" : undefined}
                >
                  <GitBranch size={15} />
                  <div className={styles["rooms-message-content"]}>
                    {message.bodyMarkdown.split("\n").map((line, index) =>
                      linkLine.test(line) ? (
                        // oxlint-disable-next-line react/no-array-index-key -- Lines of one stored message never reorder.
                        <a key={index} href={line} target="_blank" rel="noreferrer">
                          {line}
                        </a>
                      ) : (
                        // oxlint-disable-next-line react/no-array-index-key -- Lines of one stored message never reorder.
                        <p key={index}>{line}</p>
                      ),
                    )}
                    <small>
                      {message.authorNameSnapshot} ·{" "}
                      <time dateTime={message.createdAt}>{timeLabel(message.createdAt)}</time>
                    </small>
                    {threadLink}
                  </div>
                </div>
              );
            }
            return (
              <article
                className={`${styles["rooms-message"]} ${isAgent ? styles["rooms-agent-card"] : ""}`}
                key={message.id}
                data-message-id={message.id}
                data-focused={focusMessageId === message.id ? "true" : undefined}
              >
                <span
                  className={`${styles["rooms-avatar"]} ${isAgent ? styles["rooms-agent-avatar"] : styles["rooms-person-avatar"]}`}
                  style={isAgent ? undefined : personHue(message.authorId)}
                >
                  {isAgent ? <Bot size={17} /> : message.authorNameSnapshot.slice(0, 1)}
                </span>
                <div className={styles["rooms-message-content"]}>
                  <div className={styles["rooms-message-meta"]}>
                    <strong>{message.authorNameSnapshot}</strong>
                    {isAgent && (
                      <span className={styles["rooms-badge"]}>
                        {isRunning ? gt`In progress` : isPersonal ? gt`Personal BYOK` : gt`Agent`}
                      </span>
                    )}
                    <time dateTime={message.createdAt}>{timeLabel(message.createdAt)}</time>
                  </div>
                  <div className={styles["rooms-body"]}>
                    {message.bodyMarkdown.replace(/@\[([^\]]+)\]/g, "@$1")}
                  </div>
                  {threadLink}
                </div>
              </article>
            );
          })}
          {Object.entries(drafts).map(([key, draft]) => (
            <article
              className={`${styles["rooms-message"]} ${styles["rooms-agent-card"]}`}
              key={key}
            >
              <span className={`${styles["rooms-avatar"]} ${styles["rooms-agent-avatar"]}`}>
                <Bot size={17} />
              </span>
              <div className={styles["rooms-message-content"]}>
                <div className={styles["rooms-message-meta"]}>
                  <strong>
                    {agents.find((agent) => agent.id === draft.agentId)?.displayName ?? gt`Agent`}
                  </strong>
                  <span className={styles["rooms-badge"]}>{gt`Responding`}</span>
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
        {!connected && <small>{gt`Connecting to room…`}</small>}
        {member.role === "viewer" ? (
          <small>{gt`You have view access to this room.`}</small>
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
                  else if (action.choose !== undefined && options[action.choose]) {
                    choose(options[action.choose]!);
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
