import type {
  EnvironmentId,
  Room,
  RoomAgent,
  RoomAuthLogoutResult,
  RoomAuthSession,
  RoomAuthStartResult,
  RoomChannel,
  RoomInvite,
  RoomMember,
  RoomWorkSnapshot,
} from "@t3tools/contracts";
import * as Option from "effect/Option";
import { useGT } from "gt-react";
import {
  Activity,
  ArrowLeft,
  Bot,
  GitBranch,
  Hash,
  LogIn,
  LogOut,
  MessagesSquare,
  Plus,
  UserPlus,
} from "lucide-react";
import { createContext, useContext, useEffect, useState } from "react";

import { useProjects } from "../../state/entities";
import { useEnvironments, usePrimaryEnvironmentId } from "../../state/environments";
import { usePreparedConnection } from "../../state/session";
import { isRoomsUnsupportedError, roomClient, type RoomClient } from "./api";
import {
  readSavedRoomsEnvironmentId,
  selectRoomsEnvironmentId,
  writeSavedRoomsEnvironmentId,
} from "./environmentSelection";
import { RoomInviteDialog } from "./RoomInviteDialog";
import { RoomIssueThreadDialog } from "./RoomIssueThreadDialog";
import { RoomTimeline } from "./RoomTimeline";
import { RoomWorkPanel } from "./RoomWorkPanel";
import { deriveWorkViewState } from "./workState";
import styles from "./rooms.module.css";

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

export const otherSessionRooms = (rooms: ReadonlyArray<Room>, currentRoomId: string) =>
  rooms.filter((entry) => entry.id !== currentRoomId);

export const signedOutSession = (current: RoomAuthSession | null): RoomAuthSession => ({
  workosEnabled: current?.workosEnabled ?? true,
  user: null,
  rooms: [],
});

export async function runGuestLogout(options: {
  request: (
    path: string,
    method: string,
    body: { roomId: string },
  ) => Promise<RoomAuthLogoutResult>;
  roomId: string;
  onClear: () => void;
  onNavigate: (url: string) => void;
}): Promise<void> {
  const result = await options.request("/auth/logout", "POST", {
    roomId: options.roomId,
  });
  options.onClear();
  if (result?.logoutUrl) {
    options.onNavigate(result.logoutUrl);
  }
}

export function GuestRecoveryCard({
  error,
  otherRooms,
  onLogout,
  loggingOut,
  logoutError,
}: {
  error: string;
  otherRooms: ReadonlyArray<Room>;
  onLogout?: (() => void) | undefined;
  loggingOut?: boolean | undefined;
  logoutError?: string | undefined;
}) {
  const gt = useGT();
  return (
    <main className={`${styles["rooms"]} ${styles["rooms-claim"]}`}>
      <div className={styles["rooms-workos-card"]}>
        <MessagesSquare size={30} />
        <p role="alert">{error}</p>
        {otherRooms.length > 0 && (
          <nav className={styles["rooms-recovery-list"]} aria-label={gt`Rooms`}>
            {otherRooms.map((entry) => (
              <a
                key={entry.id}
                href={`/room/${encodeURIComponent(entry.id)}`}
                className={styles["rooms-recovery-link"]}
              >
                <MessagesSquare size={16} />
                {entry.name}
              </a>
            ))}
          </nav>
        )}
        {onLogout && (
          <button
            type="button"
            className={styles["rooms-quiet"]}
            disabled={loggingOut}
            onClick={onLogout}
          >
            <LogOut size={16} /> {gt`Sign out`}
          </button>
        )}
        {logoutError && <p role="alert">{logoutError}</p>}
      </div>
    </main>
  );
}
const slug = (value: string) =>
  value
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, "-")
    .replace(/^-|-$/g, "")
    .slice(0, 64);

type DirectoryState = {
  environmentId: EnvironmentId | null;
  rooms: Room[];
  error: string;
  unsupported: boolean;
};

export function OwnerRooms({
  roomId,
  environmentId,
  select,
  selectEnvironment,
}: {
  roomId: string | undefined;
  environmentId?: EnvironmentId | undefined;
  select: (id?: string, environmentId?: EnvironmentId) => void;
  selectEnvironment?: (environmentId: EnvironmentId) => void;
}) {
  const gt = useGT();
  const projects = useProjects();
  const { isReady, environments } = useEnvironments();
  const primaryEnvironmentId = usePrimaryEnvironmentId();
  const [savedEnvironmentId, setSavedEnvironmentId] = useState<EnvironmentId | null>(
    readSavedRoomsEnvironmentId,
  );
  const activeEnvironmentId = selectRoomsEnvironmentId({
    requestedEnvironmentId: environmentId,
    savedEnvironmentId,
    primaryEnvironmentId,
    environments: environments.map((entry) => ({
      environmentId: entry.environmentId,
      connected: entry.connection.phase === "connected",
    })),
  });
  const selectedEnvironment =
    environments.find((entry) => entry.environmentId === activeEnvironmentId) ?? null;
  const preparedConnection = usePreparedConnection(activeEnvironmentId);
  const isConnected =
    Option.isSome(preparedConnection) ||
    (environments.length === 0 && isReady && activeEnvironmentId === primaryEnvironmentId);
  const ownerClient = roomClient(
    activeEnvironmentId ? { mode: "owner", environmentId: activeEnvironmentId } : true,
  );
  const [directory, setDirectory] = useState<DirectoryState>({
    environmentId: activeEnvironmentId,
    rooms: [],
    error: "",
    unsupported: false,
  });
  const currentDirectory =
    directory.environmentId === activeEnvironmentId
      ? directory
      : { environmentId: activeEnvironmentId, rooms: [], error: "", unsupported: false };

  const switchEnvironment = (nextEnvironmentId: EnvironmentId) => {
    writeSavedRoomsEnvironmentId(nextEnvironmentId);
    setSavedEnvironmentId(nextEnvironmentId);
    selectEnvironment?.(nextEnvironmentId);
  };

  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- Load the room directory while mounted.
  useEffect(() => {
    if (roomId || !isConnected) return;
    let active = true;
    void ownerClient
      .json<Room[]>("")
      .then((result) => {
        if (active) {
          setDirectory({
            environmentId: activeEnvironmentId,
            rooms: result,
            error: "",
            unsupported: false,
          });
        }
      })
      .catch((cause) => {
        if (!active) return;
        if (isRoomsUnsupportedError(cause)) {
          setDirectory({
            environmentId: activeEnvironmentId,
            rooms: [],
            error: "",
            unsupported: true,
          });
          return;
        }
        setDirectory({
          environmentId: activeEnvironmentId,
          rooms: [],
          error: errorText(cause),
          unsupported: false,
        });
      });
    return () => {
      active = false;
    };
  }, [activeEnvironmentId, isConnected, ownerClient, roomId]);

  const connectionWaiting =
    !isReady ||
    selectedEnvironment?.connection.phase === "connecting" ||
    selectedEnvironment?.connection.phase === "reconnecting";

  if (roomId) {
    if (!isConnected) {
      return (
        <section className={`${styles["rooms"]} ${styles["rooms-directory"]}`}>
          <p>
            {connectionWaiting
              ? gt`Connecting…`
              : gt`${selectedEnvironment?.label ?? gt`Environment`} is not connected.`}
          </p>
          <button
            className={styles["rooms-quiet"]}
            onClick={() => select(undefined, activeEnvironmentId ?? undefined)}
          >
            <ArrowLeft size={15} /> {gt`All rooms`}
          </button>
        </section>
      );
    }
    return (
      <RoomView
        key={`${activeEnvironmentId ?? "primary"}:${roomId}`}
        id={roomId}
        client={ownerClient}
        environmentId={activeEnvironmentId}
        environmentLabel={selectedEnvironment?.label}
        back={() => select(undefined, activeEnvironmentId ?? undefined)}
      />
    );
  }

  const labelCounts = new Map<string, number>();
  for (const entry of environments) {
    labelCounts.set(entry.label, (labelCounts.get(entry.label) ?? 0) + 1);
  }
  const otherConnectedEnvironments = environments.filter(
    (entry) =>
      entry.environmentId !== activeEnvironmentId && entry.connection.phase === "connected",
  );
  const environmentProjects = projects.filter(
    (project) => project.environmentId === activeEnvironmentId,
  );

  return (
    <section className={`${styles["rooms"]} ${styles["rooms-directory"]}`}>
      <MessagesSquare size={28} />
      <h1>{gt`Rooms`}</h1>
      {environments.length > 1 && (
        <label className={styles["rooms-env-picker"]}>
          {gt`Environment`}
          <select
            aria-label={gt`Environment`}
            value={activeEnvironmentId ?? ""}
            onChange={(event) => {
              const nextId = event.currentTarget.value as EnvironmentId;
              if (nextId) switchEnvironment(nextId);
            }}
          >
            {environments.map((entry) => {
              const duplicate = (labelCounts.get(entry.label) ?? 0) > 1;
              const hostSuffix = duplicate && entry.displayUrl ? ` · ${entry.displayUrl}` : "";
              const statusSuffix =
                entry.connection.phase === "connected" ? "" : ` (${entry.connection.phase})`;
              return (
                <option key={entry.environmentId} value={entry.environmentId}>
                  {`${entry.label}${hostSuffix}${statusSuffix}`}
                </option>
              );
            })}
          </select>
        </label>
      )}
      {!isConnected ? (
        <p>
          {connectionWaiting
            ? gt`Connecting…`
            : gt`${selectedEnvironment?.label ?? gt`Environment`} is not connected.`}
        </p>
      ) : currentDirectory.unsupported ? (
        <>
          <p>
            {gt`Rooms is not supported on ${selectedEnvironment?.label ?? gt`this environment`}.`}
          </p>
          {otherConnectedEnvironments.length > 0 && (
            <div className={styles["rooms-env-switches"]}>
              {otherConnectedEnvironments.map((entry) => (
                <button
                  key={entry.environmentId}
                  type="button"
                  onClick={() => switchEnvironment(entry.environmentId)}
                >
                  {gt`Use ${entry.label}`}
                </button>
              ))}
            </div>
          )}
        </>
      ) : (
        <>
          {currentDirectory.error && <p role="alert">{currentDirectory.error}</p>}
          <form
            key={activeEnvironmentId ?? "primary"}
            onSubmit={(event) => {
              event.preventDefault();
              const fields = new FormData(event.currentTarget);
              const name = String(fields.get("name")).trim();
              const projectId = String(fields.get("projectId") ?? "");
              void ownerClient
                .json<Room>("", "POST", {
                  name,
                  slug: slug(name),
                  ...(projectId && { projectId }),
                })
                .then((room) => {
                  setDirectory((current) => ({
                    environmentId: activeEnvironmentId,
                    rooms:
                      current.environmentId === activeEnvironmentId
                        ? [...current.rooms, room]
                        : [room],
                    error: "",
                    unsupported: false,
                  }));
                  select(room.id, activeEnvironmentId ?? undefined);
                })
                .catch((cause) =>
                  setDirectory((current) => ({
                    environmentId: activeEnvironmentId,
                    rooms: current.environmentId === activeEnvironmentId ? current.rooms : [],
                    error: isRoomsUnsupportedError(cause) ? "" : errorText(cause),
                    unsupported: isRoomsUnsupportedError(cause),
                  })),
                );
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
                {environmentProjects.map((project) => (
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
          {currentDirectory.rooms.map((room) => (
            <button key={room.id} onClick={() => select(room.id, activeEnvironmentId ?? undefined)}>
              <MessagesSquare size={16} />
              {room.name}
            </button>
          ))}
        </>
      )}
    </section>
  );
}

const GuestAccount = createContext<{
  authSession: RoomAuthSession;
  loggingOut: boolean;
  logoutError: string;
  onLogout: () => void;
} | null>(null);

export function GuestRoom({ roomId }: { roomId: string }) {
  const gt = useGT();
  const [invite, setInvite] = useState(() =>
    new URLSearchParams(location.hash.slice(1)).get("invite"),
  );
  const [error, setError] = useState("");
  const [logoutError, setLogoutError] = useState("");
  const [busy, setBusy] = useState(false);
  const [session, setSession] = useState<RoomAuthSession | null>(null);
  const [sessionError, setSessionError] = useState("");
  const [authError] = useState(() =>
    new URLSearchParams(location.search).get("authError")
      ? gt`Sign-in failed. Open the invite link and try again.`
      : "",
  );

  const refreshSession = () => {
    void guestClient
      .json<RoomAuthSession>("/auth/session")
      .then((next) => {
        setSessionError("");
        setSession(next);
      })
      .catch((cause) => setSessionError(errorText(cause)));
  };

  const handleLogout = () => {
    setBusy(true);
    setLogoutError("");
    void runGuestLogout({
      request: (path, method, body) => guestClient.json<RoomAuthLogoutResult>(path, method, body),
      roomId,
      onClear: () => {
        setSession((current) => signedOutSession(current));
        setError("");
        setLogoutError("");
        setSessionError("");
      },
      onNavigate: (url) => location.assign(url),
    })
      .catch((cause) => setLogoutError(errorText(cause)))
      .finally(() => setBusy(false));
  };

  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- Load auth session on mount.
  useEffect(() => {
    if (authError) {
      history.replaceState(history.state, "", location.pathname + location.hash);
    }
    refreshSession();
  }, [authError, refreshSession]);

  if (!session) {
    return (
      <div className={styles["rooms-standalone"]}>
        <main className={styles["rooms-directory"]}>{sessionError || gt`Loading…`}</main>
      </div>
    );
  }

  if (!session.workosEnabled) {
    if (!invite) {
      return (
        <div className={styles["rooms-standalone"]}>
          <RoomView key={roomId} id={roomId} client={guestClient} />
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

  if (!session.user) {
    return (
      <main className={`${styles["rooms"]} ${styles["rooms-claim"]}`}>
        <div className={styles["rooms-workos-card"]}>
          <MessagesSquare size={30} />
          <h1>{invite ? gt`Join a room` : gt`Sign in`}</h1>
          <p>{gt`Sign in with GitHub, Google, email, or passkey`}</p>
          <button
            type="button"
            className={styles["rooms-primary"]}
            disabled={busy}
            onClick={() => {
              setBusy(true);
              setError("");
              void guestClient
                .json<RoomAuthStartResult>("/auth/start", "POST", {
                  roomId,
                  ...(invite ? { inviteToken: invite } : {}),
                })
                .then((result) => location.assign(result.authorizeUrl))
                .catch((cause) => setError(errorText(cause)))
                .finally(() => setBusy(false));
            }}
          >
            <LogIn size={16} /> {gt`Continue with WorkOS`}
          </button>
          {authError && <p role="alert">{authError}</p>}
          {error && <p role="alert">{error}</p>}
        </div>
      </main>
    );
  }

  const otherRooms = otherSessionRooms(session.rooms, roomId);

  if (invite) {
    return (
      <main className={`${styles["rooms"]} ${styles["rooms-claim"]}`}>
        <div className={styles["rooms-workos-card"]}>
          <MessagesSquare size={30} />
          <h1>{gt`Join a room`}</h1>
          <p>
            {gt`Join as`} <strong>{session.user.displayName}</strong>
            <br />
            <small>{session.user.email}</small>
          </p>
          <button
            type="button"
            className={styles["rooms-primary"]}
            disabled={busy}
            onClick={() => {
              setBusy(true);
              setError("");
              void guestClient
                .json<{ roomId: string }>("/redeem", "POST", { token: invite })
                .then((result) => {
                  if (result.roomId !== roomId) {
                    location.replace(`/room/${encodeURIComponent(result.roomId)}`);
                    return;
                  }
                  history.replaceState(history.state, "", location.pathname);
                  refreshSession();
                  setInvite(null);
                })
                .catch((cause) => setError(errorText(cause)))
                .finally(() => setBusy(false));
            }}
          >
            {gt`Join room`}
          </button>
          {error && <p role="alert">{error}</p>}
          {otherRooms.length > 0 && (
            <nav className={styles["rooms-recovery-list"]} aria-label={gt`Rooms`}>
              {otherRooms.map((entry) => (
                <a
                  key={entry.id}
                  href={`/room/${encodeURIComponent(entry.id)}`}
                  className={styles["rooms-recovery-link"]}
                >
                  <MessagesSquare size={16} />
                  {entry.name}
                </a>
              ))}
            </nav>
          )}
          <button
            type="button"
            className={styles["rooms-quiet"]}
            disabled={busy}
            onClick={() => void handleLogout()}
          >
            <LogOut size={16} /> {gt`Sign out`}
          </button>
          {logoutError && <p role="alert">{logoutError}</p>}
        </div>
      </main>
    );
  }

  return (
    <div className={styles["rooms-standalone"]}>
      <GuestAccount
        value={{ authSession: session, loggingOut: busy, logoutError, onLogout: handleLogout }}
      >
        <RoomView key={roomId} id={roomId} client={guestClient} />
      </GuestAccount>
    </div>
  );
}

function RoomView({
  id,
  client,
  environmentId,
  environmentLabel,
  back,
}: {
  id: string;
  client: RoomClient;
  environmentId?: EnvironmentId | null | undefined;
  environmentLabel?: string | undefined;
  back?: () => void;
}) {
  const gt = useGT();
  const projects = useProjects();
  const guest = useContext(GuestAccount);
  const { authSession, loggingOut, logoutError, onLogout } = guest ?? {};
  const [details, setDetails] = useState<Details>();
  const [people, setPeople] = useState<People>();
  const [selected, setSelected] = useState<string>();
  const [focusMessageId, setFocusMessageId] = useState<string>();
  const [error, setError] = useState("");
  const [unsupported, setUnsupported] = useState(false);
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
    ]).catch((cause: unknown) => {
      if (authSession && errorText(cause) === "Room access denied.") {
        setError(errorText(cause));
        setDetails(undefined);
        setPeople(undefined);
        setStreamConnected(false);
      }
      throw cause;
    });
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
      .catch((cause) => {
        if (isRoomsUnsupportedError(cause)) {
          setUnsupported(true);
          setError("");
          return;
        }
        setError(errorText(cause));
      });
  }, [refresh]);

  if (error && authSession?.user) {
    return (
      <GuestRecoveryCard
        error={error}
        otherRooms={otherSessionRooms(authSession.rooms, id)}
        onLogout={onLogout}
        loggingOut={loggingOut}
        logoutError={logoutError}
      />
    );
  }

  if (!details || !people) {
    const statusText = unsupported
      ? gt`Rooms is not supported on ${environmentLabel ?? gt`this environment`}.`
      : error || gt`Loading room…`;
    return (
      <main className={`${styles["rooms"]} ${styles["rooms-directory"]}`}>
        <p>{statusText}</p>
        {(unsupported || error) && back && (
          <button className={styles["rooms-quiet"]} onClick={back}>
            <ArrowLeft size={15} /> {gt`All rooms`}
          </button>
        )}
      </main>
    );
  }

  const { room, member, channels, agents, unread } = details;
  const activeAgents = agents.filter((agent) => !agent.disabledAt);
  const channel = channels.find((entry) => entry.id === selected) ?? channels[0];
  const canManage = member.role === "owner" || member.role === "admin";
  const isOwner = Boolean(back) && member.role === "owner";
  const linkedProject = room.projectId
    ? projects.find(
        (entry) =>
          entry.id === room.projectId && (!environmentId || entry.environmentId === environmentId),
      )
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
          ? (environmentLabel ?? gt`Local T3`)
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
        {authSession && otherSessionRooms(authSession.rooms, id).length > 0 && (
          <>
            <div className={styles["rooms-rail-label"]}>{gt`Rooms`}</div>
            {authSession.rooms.map((entry) => (
              <a
                key={entry.id}
                href={`/room/${encodeURIComponent(entry.id)}`}
                aria-current={entry.id === id ? "page" : undefined}
                className={styles["rooms-channel"]}
              >
                <MessagesSquare size={16} />
                {entry.name}
              </a>
            ))}
          </>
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
          {authSession?.user ? (
            <>
              <span className={styles["rooms-avatar"]}>
                {authSession.user.displayName.slice(0, 1)}
              </span>
              <div style={{ flex: 1 }}>
                {authSession.user.displayName}
                <small className={styles["rooms-identity-email"]}>{authSession.user.email}</small>
              </div>
              {onLogout && (
                <button
                  type="button"
                  aria-label={gt`Sign out`}
                  disabled={loggingOut}
                  onClick={onLogout}
                  style={{ padding: 4 }}
                >
                  <LogOut size={15} />
                </button>
              )}
            </>
          ) : (
            <>
              <span className={styles["rooms-avatar"]}>{member.displayName.slice(0, 1)}</span>
              <div>
                {member.displayName}
                <small>{member.role}</small>
              </div>
            </>
          )}
        </div>
        {logoutError && (
          <p className={styles["rooms-error"]} role="alert">
            {logoutError}
          </p>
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
            environmentId={environmentId}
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
            environmentId={environmentId}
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
          targetHostLabel={environmentLabel}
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
