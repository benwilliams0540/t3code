import {
  BearerConnectionTarget,
  PrimaryConnectionTarget,
  RelayConnectionTarget,
  type PreparedConnection,
} from "@t3tools/client-runtime/connection";
import { EnvironmentId, type RoomStreamEvent } from "@t3tools/contracts";
import { describe, expect, it, vi } from "vite-plus/test";

import {
  RoomsUnsupportedError,
  buildRoomUrl,
  isRoomsUnsupportedError,
  resolveRoomInviteUrl,
  roomClient,
} from "./api";

const REMOTE_ENV_ID = EnvironmentId.make("env-fcfdev");
const PRIMARY_ENV_ID = EnvironmentId.make("env-primary");
const REMOTE_BASE_URL = "https://fcfdev.tail8797e7.ts.net:8444/";

function makeBearerConnection(overrides: Partial<PreparedConnection> = {}): PreparedConnection {
  return {
    environmentId: REMOTE_ENV_ID,
    label: "fcfdev",
    httpBaseUrl: REMOTE_BASE_URL,
    socketUrl: "wss://fcfdev.tail8797e7.ts.net:8444/ws",
    httpAuthorization: { _tag: "Bearer", token: "remote-bearer-secret" },
    target: new BearerConnectionTarget({
      environmentId: REMOTE_ENV_ID,
      label: "fcfdev",
      connectionId: "conn-fcfdev",
    }),
    ...overrides,
  };
}

function makeRelayDpopConnection(): PreparedConnection {
  return {
    environmentId: REMOTE_ENV_ID,
    label: "fcfdev",
    httpBaseUrl: "https://fcfdev.t3.codes/",
    socketUrl: "wss://fcfdev.t3.codes/ws",
    httpAuthorization: {
      _tag: "Dpop",
      accessToken: "dpop-token-1",
      expiresAtEpochMs: 1_800_000_000_000,
    },
    target: new RelayConnectionTarget({
      environmentId: REMOTE_ENV_ID,
      label: "fcfdev",
    }),
  };
}

function makeCookiePrimaryConnection(): PreparedConnection {
  return {
    environmentId: PRIMARY_ENV_ID,
    label: "This Mac",
    httpBaseUrl: "http://127.0.0.1:7173/",
    socketUrl: "ws://127.0.0.1:7173/ws",
    httpAuthorization: null,
    target: new PrimaryConnectionTarget({
      environmentId: PRIMARY_ENV_ID,
      label: "This Mac",
      httpBaseUrl: "http://127.0.0.1:7173/",
      wsBaseUrl: "ws://127.0.0.1:7173/",
    }),
  };
}

describe("rooms api URL helpers", () => {
  it("builds room URLs against any remote environment base URL", () => {
    expect(buildRoomUrl(REMOTE_BASE_URL, "")).toBe(
      "https://fcfdev.tail8797e7.ts.net:8444/api/rooms",
    );
    expect(buildRoomUrl(REMOTE_BASE_URL, "/r1/channels/c1/stream?after=42")).toBe(
      "https://fcfdev.tail8797e7.ts.net:8444/api/rooms/r1/channels/c1/stream?after=42",
    );
  });

  it("resolves invite URLs using server origin or remote client origin instead of t3code://app", () => {
    // Prefer server-returned T3 Connect origin when provided.
    expect(
      resolveRoomInviteUrl(
        "/room/r1#invite=tok",
        "https://fcfdev.t3.codes",
        "https://fcfdev.tail8797e7.ts.net:8444/api/rooms/",
        "t3code://app",
      ),
    ).toBe("https://fcfdev.t3.codes/room/r1#invite=tok");

    // Otherwise use the remote environment's origin, never desktop t3code://app.
    expect(
      resolveRoomInviteUrl(
        "/room/r1#invite=tok",
        null,
        "https://fcfdev.tail8797e7.ts.net:8444/api/rooms/",
        "t3code://app",
      ),
    ).toBe("https://fcfdev.tail8797e7.ts.net:8444/room/r1#invite=tok");

    // Standalone guest mode resolves relative paths against the browser origin.
    expect(
      resolveRoomInviteUrl(
        "/room/r1#invite=tok",
        null,
        "/api/rooms/",
        "https://fcfdev.tail8797e7.ts.net:8444",
      ),
    ).toBe("https://fcfdev.tail8797e7.ts.net:8444/room/r1#invite=tok");
  });
});

describe("roomClient environment routing and auth", () => {
  it("targets a remote Bearer environment with Authorization header and omitted credentials", async () => {
    const fetchMock = vi.fn<typeof fetch>(
      async () =>
        new Response(JSON.stringify([{ id: "room-1", name: "HQ" }]), {
          status: 200,
          headers: { "content-type": "application/json" },
        }),
    );

    const client = roomClient({
      mode: "owner",
      environmentId: REMOTE_ENV_ID,
      resolveConnection: () => makeBearerConnection(),
      fetch: fetchMock,
    });

    expect(client.address("/")).toBe("https://fcfdev.tail8797e7.ts.net:8444/api/rooms/");

    const rooms = await client.json<Array<{ id: string; name: string }>>("");
    expect(rooms).toEqual([{ id: "room-1", name: "HQ" }]);

    expect(fetchMock).toHaveBeenCalledTimes(1);
    const [url, init] = fetchMock.mock.calls[0]!;
    expect(url).toBe("https://fcfdev.tail8797e7.ts.net:8444/api/rooms");
    expect(init?.credentials).toBe("omit");
    const headers = new Headers(init?.headers);
    expect(headers.get("authorization")).toBe("Bearer remote-bearer-secret");
  });

  it("authorizes DPoP remote environments and retries once on 401 with rejectedAccessToken", async () => {
    const authorizeDpop = vi.fn(async ({ rejectedAccessToken }: { rejectedAccessToken?: string }) =>
      rejectedAccessToken
        ? {
            url: "https://fcfdev.t3.codes/api/rooms",
            authorization: "DPoP fresh-token",
            dpop: "proof-2",
            accessToken: "fresh-token",
          }
        : {
            url: "https://fcfdev.t3.codes/api/rooms",
            authorization: "DPoP stale-token",
            dpop: "proof-1",
            accessToken: "stale-token",
          },
    );
    const fetchMock = vi
      .fn<typeof fetch>()
      .mockResolvedValueOnce(
        new Response(JSON.stringify({ message: "Unauthorized" }), {
          status: 401,
          headers: { "content-type": "application/json" },
        }),
      )
      .mockResolvedValueOnce(
        new Response(JSON.stringify([{ id: "room-2" }]), {
          status: 200,
          headers: { "content-type": "application/json" },
        }),
      );

    const client = roomClient({
      mode: "owner",
      environmentId: REMOTE_ENV_ID,
      resolveConnection: () => makeRelayDpopConnection(),
      authorizeDpop,
      fetch: fetchMock,
    });

    const rooms = await client.json<Array<{ id: string }>>("");
    expect(rooms).toEqual([{ id: "room-2" }]);
    expect(authorizeDpop).toHaveBeenCalledTimes(2);
    expect(authorizeDpop.mock.calls[1]?.[0]).toMatchObject({
      rejectedAccessToken: "stale-token",
    });

    const [, secondInit] = fetchMock.mock.calls[1]!;
    expect(secondInit?.credentials).toBe("omit");
    const headers = new Headers(secondInit?.headers);
    expect(headers.get("authorization")).toBe("DPoP fresh-token");
    expect(headers.get("dpop")).toBe("proof-2");
  });

  it("preserves cookie credentials for single-origin browser primary environments", async () => {
    const fetchMock = vi.fn<typeof fetch>(
      async () =>
        new Response(JSON.stringify([]), {
          status: 200,
          headers: { "content-type": "application/json" },
        }),
    );

    const client = roomClient({
      mode: "owner",
      environmentId: PRIMARY_ENV_ID,
      resolveConnection: () => makeCookiePrimaryConnection(),
      fetch: fetchMock,
    });

    await client.json("");
    const [, init] = fetchMock.mock.calls[0]!;
    expect(init?.credentials).toBe("include");
    const headers = new Headers(init?.headers);
    expect(headers.get("authorization")).toBeNull();
  });

  it("keeps guest client relative and unauthenticated", () => {
    const guest = roomClient(false);
    expect(guest.address("/redeem")).toBe("/api/rooms/redeem");
    expect(guest.address("/")).toBe("/api/rooms/");
  });

  it("streams SSE events from a remote Bearer environment", async () => {
    const payload: RoomStreamEvent = { type: "room.changed", roomId: "r1" };
    const body = new ReadableStream<Uint8Array>({
      start(controller) {
        controller.enqueue(new TextEncoder().encode(`data: ${JSON.stringify(payload)}\n\n`));
        controller.close();
      },
    });
    const fetchMock = vi.fn<typeof fetch>(
      async () =>
        new Response(body, {
          status: 200,
          headers: { "content-type": "text/event-stream" },
        }),
    );

    const client = roomClient({
      mode: "owner",
      environmentId: REMOTE_ENV_ID,
      resolveConnection: () => makeBearerConnection(),
      fetch: fetchMock,
    });

    const events: RoomStreamEvent[] = [];
    await client.stream("/r1/channels/c1/stream?after=0", new AbortController().signal, (event) => {
      events.push(event);
    });

    expect(events).toEqual([payload]);
    const [url, init] = fetchMock.mock.calls[0]!;
    expect(url).toBe(
      "https://fcfdev.tail8797e7.ts.net:8444/api/rooms/r1/channels/c1/stream?after=0",
    );
    expect(new Headers(init?.headers).get("authorization")).toBe("Bearer remote-bearer-secret");
  });
});

describe("roomClient non-Rooms server detection", () => {
  it("throws RoomsUnsupportedError on 200 HTML SPA fallback instead of JSON parse error", async () => {
    const fetchMock = vi.fn<typeof fetch>(
      async () =>
        new Response("<!doctype html><html><body>T3 Code</body></html>", {
          status: 200,
          headers: { "content-type": "text/html; charset=utf-8" },
        }),
    );

    const client = roomClient({
      mode: "owner",
      environmentId: PRIMARY_ENV_ID,
      resolveConnection: () => makeBearerConnection({ httpBaseUrl: "http://127.0.0.1:3773/" }),
      fetch: fetchMock,
    });

    const error = await client.json("").catch((cause: unknown) => cause);
    expect(error).toBeInstanceOf(RoomsUnsupportedError);
    expect(isRoomsUnsupportedError(error)).toBe(true);
  });

  it("throws RoomsUnsupportedError on plain-text 404 from a server without /api/rooms", async () => {
    const fetchMock = vi.fn<typeof fetch>(
      async () =>
        new Response("Not Found", {
          status: 404,
          headers: { "content-type": "text/plain" },
        }),
    );

    const client = roomClient({
      mode: "owner",
      environmentId: PRIMARY_ENV_ID,
      resolveConnection: () => makeBearerConnection({ httpBaseUrl: "http://127.0.0.1:3773/" }),
      fetch: fetchMock,
    });

    const error = await client.json("").catch((cause: unknown) => cause);
    expect(isRoomsUnsupportedError(error)).toBe(true);
  });

  it("preserves structured JSON 404 errors from a real Rooms server", async () => {
    const fetchMock = vi.fn<typeof fetch>(
      async () =>
        new Response(JSON.stringify({ message: "Channel is unavailable." }), {
          status: 404,
          headers: { "content-type": "application/json" },
        }),
    );

    const client = roomClient({
      mode: "owner",
      environmentId: REMOTE_ENV_ID,
      resolveConnection: () => makeBearerConnection(),
      fetch: fetchMock,
    });

    const error = await client.json("/r1/channels/missing").catch((cause: unknown) => cause);
    expect(isRoomsUnsupportedError(error)).toBe(false);
    expect(error).toBeInstanceOf(Error);
    expect((error as Error).message).toBe("Channel is unavailable.");
  });

  it("throws RoomsUnsupportedError when stream receives HTML fallback", async () => {
    const fetchMock = vi.fn<typeof fetch>(
      async () =>
        new Response("<!doctype html><html></html>", {
          status: 200,
          headers: { "content-type": "text/html" },
        }),
    );

    const client = roomClient({
      mode: "owner",
      environmentId: PRIMARY_ENV_ID,
      resolveConnection: () => makeBearerConnection({ httpBaseUrl: "http://127.0.0.1:3773/" }),
      fetch: fetchMock,
    });

    const error = await client
      .stream("/r1/channels/c1/stream?after=0", new AbortController().signal, () => undefined)
      .catch((cause: unknown) => cause);
    expect(isRoomsUnsupportedError(error)).toBe(true);
  });
});
