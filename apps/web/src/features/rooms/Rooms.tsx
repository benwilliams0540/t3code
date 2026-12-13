import { useAtomValue } from "@effect/atom-react";
import type {
  Room,
  RoomAgent,
  RoomChannel,
  RoomInvite,
  RoomMember,
  RoomWorkSnapshot,
} from "@t3tools/contracts";
import { useGT } from "gt-react";
import {
  Activity,
  ArrowLeft,
  Bot,
  GitBranch,
  Hash,
  MessagesSquare,
  Plus,
  UserPlus,
} from "lucide-react";
import { useEffect, useState } from "react";

import { useProjects } from "../../state/entities";
import { primaryEnvironmentIdAtom } from "../../state/primaryEnvironment";
import { roomClient, type RoomClient } from "./api";
import { RoomInviteDialog } from "./RoomInviteDialog";
import { RoomIssueThreadDialog } from "./RoomIssueThreadDialog";
import { RoomTimeline } from "./RoomTimeline";
import { RoomWorkPanel } from "./RoomWorkPanel";
import { deriveWorkViewState } from "./workState";
import styles from "./rooms.module.css";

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

  if (roomId) {
    return <RoomView key={roomId} id={roomId} client={ownerClient} back={() => select()} />;
  }

  return (
    <section className={`${styles["rooms"]} ${styles["rooms-directory"]}`}>
      <MessagesSquare size={28} />
      <h1>{gt`Rooms`}</h1>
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
          {gt`Room name`}
          <input name="name" placeholder={gt`ThreadSpace HQ`} required maxLength={256} />
        </label>
        <label>
          {gt`Project`}
          <select name="projectId">
            <option value="">{gt`Chat only`}</option>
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
          <Plus size={16} /> {gt`Create room`}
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

  if (!invite) {
    return (
      <div className={styles["rooms-standalone"]}>
        <RoomView id={roomId} client={guestClient} />
      </div>
    );
  }

  return (
    <main className={`${styles["rooms"]} ${styles["rooms-claim"]}`}>
      <form
        onSubmit={(event) => {
          event.preventDefault();
          setBusy(true);
          setError("");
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
        <h1>{gt`Join a room`}</h1>
        <label>
          {gt`Display name`}
          <input name="displayName" required maxLength={256} autoFocus />
        </label>
        <button className={styles["rooms-primary"]} disabled={busy}>
          {gt`Join room`}
        </button>
        {error && <p role="alert">{error}</p>}
      </form>
    </main>
  );
}

function RoomView({ id, client, back }: { id: string; client: RoomClient; back?: () => void }) {
  const gt = useGT();
  const projects = useProjects();
  const [details, setDetails] = useState<Details>();
  const [people, setPeople] = useState<People>();
  const [selected, setSelected] = useState<string>();
  const [focusMessageId, setFocusMessageId] = useState<string>();
  const [error, setError] = useState("");
  const [inviteOpen, setInviteOpen] = useState(false);
  const [issueDialogOpen, setIssueDialogOpen] = useState(false);
  const [workOpen, setWorkOpen] = useState(false);
  const [workSnapshot, setWorkSnapshot] = useState<RoomWorkSnapshot | null>(null);
  const [workLoading, setWorkLoading] = useState(true);
  const [workError, setWorkError] = useState<string | null>(null);
  const [streamConnected, setStreamConnected] = useState(false);
  const [browserOnline, setBrowserOnline] = useState(() =>
    typeof navigator === "undefined" ? true : navigator.onLine,
  );
  const [railOpen, setRailOpen] = useState(false);
  const [adding, setAdding] = useState(false);
  const [channelError, setChannelError] = useState("");
  const [creating, setCreating] = useState(false);
  const base = `/${encodeURIComponent(id)}`;

  const refreshWork = (quiet = false) => {
    if (!quiet) setWorkLoading(true);
    return client
      .json<RoomWorkSnapshot>(base + "/work")
      .then(
        (nextWork) => {
          setWorkSnapshot(nextWork);
          setWorkError(null);
        },
        (cause: unknown) => {
          setWorkError(errorText(cause));
        },
      )
      .finally(() => setWorkLoading(false));
  };

  const refresh = async () => {
    const [next, roster] = await Promise.all([
      client.json<Details>(base),
      client.json<People>(base + "/people"),
    ]);
    setDetails(next);
    setPeople(roster);
    await refreshWork();
  };

  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- Track browser online/offline transitions for honest Needs You status.
  useEffect(() => {
    const onOnline = () => {
      setBrowserOnline(true);
      void refreshWork();
    };
    const onOffline = () => setBrowserOnline(false);
    window.addEventListener("online", onOnline);
    window.addEventListener("offline", onOffline);
    return () => {
      window.removeEventListener("online", onOnline);
      window.removeEventListener("offline", onOffline);
    };
  }, [refreshWork]);

  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- Thread state changes without a room event, so poll while the room is connected and visible.
  useEffect(() => {
    if (!streamConnected) return;
    const timer = setInterval(() => {
      if (document.visibilityState === "visible") void refreshWork(true);
    }, 15_000);
    return () => clearInterval(timer);
  }, [streamConnected, refreshWork]);

  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- Load the current room and roster.
  useEffect(() => {
    void Promise.resolve()
      .then(refresh)
      .catch((cause) => setError(errorText(cause)));
  }, [refresh]);

  if (!details || !people) {
    return (
      <main className={`${styles["rooms"]} ${styles["rooms-directory"]}`}>
        {error || gt`Loading room…`}
      </main>
    );
  }

  const { room, member, channels, agents, unread } = details;
  const activeAgents = agents.filter((agent) => !agent.disabledAt);
  const channel = channels.find((entry) => entry.id === selected) ?? channels[0];
  const canManage = member.role === "owner" || member.role === "admin";
  const isOwner = Boolean(back) && member.role === "owner";
  const linkedProject = room.projectId
    ? projects.find((entry) => entry.id === room.projectId)
    : undefined;
  const projectTitle = linkedProject?.title ?? room.projectId ?? gt`No project`;
  const workViewState = deriveWorkViewState({
    browserOnline,
    streamConnected,
    loading: workLoading,
    fetchError: workError,
    snapshot: workSnapshot,
  });
  const workAlert =
    workViewState.needsYouStatus === "action_needed" ||
    workViewState.needsYouStatus === "stale" ||
    workViewState.needsYouStatus === "unavailable";
  const agentSourceLabel = (agent: RoomAgent) =>
    agent.ownerMemberId && agent.sourceKind === "byok_openai"
      ? gt`Personal BYOK`
      : agent.sourceKind === "byok_openai"
        ? gt`OpenAI API`
        : agent.sourceKind === "local_provider"
          ? gt`Local T3`
          : (agent.environmentId ?? gt`Linked machine`);

  return (
    <main className={`${styles["rooms"]} ${styles["rooms-workspace"]}`}>
      <aside id="room-channels" data-open={railOpen} className={styles["rooms-rail"]}>
        <div className={styles["rooms-brand"]}>
          <MessagesSquare size={19} />
          <span>{room.name}</span>
        </div>
        {back && (
          <button className={styles["rooms-quiet"]} onClick={back}>
            <ArrowLeft size={15} /> {gt`All rooms`}
          </button>
        )}
        <div className={styles["rooms-rail-label"]}>
          {gt`Channels`}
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
              if (!name) return setChannelError(gt`Enter a channel name.`);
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
        <div className={styles["rooms-identity"]}>
          <span className={styles["rooms-avatar"]}>{member.displayName.slice(0, 1)}</span>
          <div>
            {member.displayName}
            <small>{member.role}</small>
          </div>
        </div>
      </aside>
      <section className={styles["rooms-main"]}>
        <header className={styles["rooms-header"]}>
          <button
            className={styles["rail-toggle"]}
            aria-controls="room-channels"
            aria-expanded={railOpen}
            onClick={() => setRailOpen(!railOpen)}
          >
            {gt`Channels`}
          </button>
          <Hash size={21} />
          <div>
            <h1>{channel?.name ?? room.name}</h1>
            {channel?.topic && <p>{channel.topic}</p>}
          </div>
          <details className={styles["rooms-roster"]}>
            <summary>{gt`${people.members.length} people · ${activeAgents.length} agents`}</summary>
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
                    {agentSourceLabel(agent)} · {agent.model}
                  </small>
                </li>
              ))}
            </ul>
          </details>
          <button
            type="button"
            aria-expanded={workOpen}
            className={workAlert ? styles["rooms-work-alert"] : undefined}
            onClick={() => {
              const nextOpen = !workOpen;
              setWorkOpen(nextOpen);
              if (nextOpen) void refreshWork();
            }}
          >
            <Activity size={16} />
            {gt`Work`}
            {workViewState.activeCount > 0 && (
              <span className={styles["rooms-count"]}>{workViewState.activeCount}</span>
            )}
            {(workViewState.needsYouStatus === "stale" ||
              workViewState.needsYouStatus === "unavailable") && (
              <span className={styles["rooms-status-dot"]} aria-label={gt`Status unavailable`} />
            )}
          </button>
          {isOwner && room.projectId && channel && (
            <button type="button" onClick={() => setIssueDialogOpen(true)}>
              <GitBranch size={16} />
              {gt`Issue`}
            </button>
          )}
          {member.role !== "viewer" && (
            <button onClick={() => setInviteOpen(true)}>
              {canManage ? <UserPlus size={16} /> : <Bot size={16} />}
              {canManage ? gt`Invite` : gt`Agents`}
            </button>
          )}
        </header>
        {workOpen && (
          <RoomWorkPanel
            snapshot={workSnapshot}
            viewState={workViewState}
            owner={isOwner}
            hasPeerAgents={activeAgents.some(
              (agent) => agent.sourceKind === "peer_provider" && agent.ownerMemberId === member.id,
            )}
            retrying={workLoading}
            onRetry={() => void refreshWork()}
            onJumpToMessage={(targetChannelId, messageId) => {
              setSelected(targetChannelId);
              setFocusMessageId(messageId);
              setWorkOpen(false);
            }}
            onClose={() => setWorkOpen(false)}
          />
        )}
        {error && (
          <p className={styles["rooms-error"]} role="alert">
            {error}
          </p>
        )}
        {channel && (
          <RoomTimeline
            key={channel.id}
            channel={channel}
            client={client}
            people={people}
            agents={agents}
            member={member}
            refresh={refresh}
            owner={Boolean(back)}
            focusMessageId={focusMessageId}
            onConnectionChange={setStreamConnected}
          />
        )}
      </section>
      {issueDialogOpen && isOwner && room.projectId && channel && (
        <RoomIssueThreadDialog
          client={client}
          base={base}
          room={room}
          channel={channel}
          projectTitle={projectTitle}
          onStarted={async () => {
            await refresh();
            setWorkOpen(true);
          }}
          close={() => setIssueDialogOpen(false)}
        />
      )}
      {inviteOpen && (
        <RoomInviteDialog
          client={client}
          base={base}
          room={room}
          member={member}
          people={people}
          agents={agents}
          initialTab={canManage ? "people" : "agents"}
          refresh={refresh}
          close={() => setInviteOpen(false)}
        />
      )}
    </main>
  );
}
