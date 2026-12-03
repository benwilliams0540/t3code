import { ROOM_API_PREFIX, type RoomStreamEvent } from "@t3tools/contracts";
import { readDesktopPrimaryBearerToken } from "../../environments/primary/desktopAuth";
import { resolvePrimaryEnvironmentHttpUrl } from "../../environments/primary/target";

export function roomClient(owner: boolean) {
  const address = (path: string) => {
    if (!owner) return ROOM_API_PREFIX + path;
    const [pathname = "", query] = path.split("?", 2);
    return resolvePrimaryEnvironmentHttpUrl(
      ROOM_API_PREFIX + pathname,
      query ? Object.fromEntries(new URLSearchParams(query)) : undefined,
    );
  };

  async function request(path: string, init: RequestInit = {}) {
    const token = owner ? await readDesktopPrimaryBearerToken() : undefined;
    const headers = new Headers(init.headers);
    if (init.body) headers.set("Content-Type", "application/json");
    if (token) headers.set("Authorization", `Bearer ${token}`);
    const response = await fetch(address(path), { ...init, headers });
    if (!response.ok) {
      const payload = await response.json().catch(() => null);
      throw new Error(payload?.message ?? `Room request failed (${response.status}).`);
    }
    return response;
  }

  return {
    address,
    async json<T>(path: string, method = "GET", body?: unknown): Promise<T> {
      const response = await request(path, {
        method,
        ...(body === undefined ? {} : { body: JSON.stringify(body) }),
      });
      return response.status === 204 ? (undefined as T) : response.json();
    },
    async stream(path: string, signal: AbortSignal, onEvent: (event: RoomStreamEvent) => void) {
      const response = await request(path, { signal });
      const reader = response.body?.pipeThrough(new TextDecoderStream()).getReader();
      if (!reader) return;
      let pending = "";
      try {
        while (true) {
          const { done, value } = await reader.read();
          if (done) return;
          pending += value;
          let boundary = pending.indexOf("\n\n");
          while (boundary >= 0) {
            const frame = pending.slice(0, boundary);
            pending = pending.slice(boundary + 2);
            if (frame.startsWith("data: ")) onEvent(JSON.parse(frame.slice(6)));
            boundary = pending.indexOf("\n\n");
          }
        }
      } finally {
        await reader.cancel().catch(() => undefined);
      }
    },
  };
}

export type RoomClient = ReturnType<typeof roomClient>;
