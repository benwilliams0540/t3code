import { ROOM_API_PREFIX, type EnvironmentId, type RoomStreamEvent } from "@t3tools/contracts";
import { RemoteEnvironmentAuthorization } from "@t3tools/client-runtime/authorization";
import type { PreparedConnection } from "@t3tools/client-runtime/connection";
import { ManagedRelay } from "@t3tools/client-runtime/relay";
import * as Effect from "effect/Effect";
import * as Option from "effect/Option";
import * as Schema from "effect/Schema";
import type { HttpMethod } from "effect/http";
import { AtomRegistry } from "effect/reactivity";
import { msg } from "gt-react";

import { connectionAtomRuntime } from "../../connection/runtime";
import { readDesktopPrimaryBearerToken } from "../../environments/primary/desktopAuth";
import { resolvePrimaryEnvironmentHttpUrl } from "../../environments/primary/target";
import { m } from "../../i18n/messages";
import { appAtomRegistry } from "../../rpc/atomRegistry";
import { readEnvironment, readPrimaryEnvironmentId } from "../../state/environments";
import { readPreparedConnection } from "../../state/session";

export class RoomsUnsupportedError extends Schema.TaggedError<RoomsUnsupportedError>()(
  "RoomsUnsupportedError",
  {},
) {
  override get message(): string {
    return m(msg("Rooms is not supported on this environment."));
  }
}

class RoomAuthorizationUnavailableError extends Schema.TaggedError<RoomAuthorizationUnavailableError>()(
  "RoomAuthorizationUnavailableError",
  {},
) {
  override get message(): string {
    return m(msg("Environment authorization services are unavailable."));
  }
}

const isRoomsUnsupportedErrorSchema = Schema.is(RoomsUnsupportedError);

export function isRoomsUnsupportedError(error: unknown): error is RoomsUnsupportedError {
  return isRoomsUnsupportedErrorSchema(error);
}

export function buildRoomUrl(baseUrl: string, path: string): string {
  const [pathname = "", query] = path.split("?", 2);
  const url = new URL(baseUrl);
  url.pathname = ROOM_API_PREFIX + pathname;
  url.search = query ? new URLSearchParams(query).toString() : "";
  url.hash = "";
  return url.toString();
}

export function resolveRoomInviteUrl(
  path: string,
  serverOrigin: string | null,
  clientAddress: string,
  fallbackOrigin?: string,
): string {
  if (serverOrigin) {
    return new URL(path, serverOrigin).href;
  }
  const base = /^https?:\/\//i.test(clientAddress)
    ? new URL(clientAddress)
    : new URL(
        clientAddress,
        fallbackOrigin ?? (typeof location !== "undefined" ? location.origin : "http://localhost"),
      );
  return new URL(path, base.origin).href;
}

export interface RoomDpopAuthResult {
  readonly url: string;
  readonly authorization: string;
  readonly dpop: string;
  readonly accessToken: string;
}

export type RoomDpopAuthorizer = (input: {
  readonly prepared: PreparedConnection;
  readonly method: HttpMethod.HttpMethod;
  readonly path: string;
  readonly rejectedAccessToken?: string;
}) => Promise<RoomDpopAuthResult>;

export type RoomTarget =
  | { readonly mode: "guest" }
  | {
      readonly mode: "owner";
      readonly environmentId?: EnvironmentId | null;
      readonly resolveConnection?: () => PreparedConnection | null;
      readonly resolveDisplayUrl?: () => string | null;
      readonly authorizeDpop?: RoomDpopAuthorizer;
      readonly fetch?: typeof globalThis.fetch;
    };

const isHtmlContentType = (response: Response) =>
  /\btext\/html\b/i.test(response.headers.get("content-type") ?? "");

const isJsonContentType = (response: Response) =>
  /\bjson\b/i.test(response.headers.get("content-type") ?? "");

function parseRoomErrorMessage(payload: unknown): string | null {
  if (typeof payload !== "object" || payload === null || !("message" in payload)) {
    return null;
  }
  return typeof payload.message === "string" && payload.message.length > 0 ? payload.message : null;
}

async function authorizeDpopWithRuntime(input: {
  readonly prepared: PreparedConnection;
  readonly method: HttpMethod.HttpMethod;
  readonly path: string;
  readonly rejectedAccessToken?: string;
}): Promise<RoomDpopAuthResult> {
  const initialAuth = input.prepared.httpAuthorization;
  if (initialAuth?._tag !== "Dpop") {
    throw new Error("Environment does not use DPoP authorization.");
  }

  return Effect.runPromise(
    AtomRegistry.getResult(appAtomRegistry, connectionAtomRuntime).pipe(
      Effect.flatMap((context) =>
        Effect.gen(function* () {
          const signer = yield* Effect.serviceOption(ManagedRelay.ManagedRelayDpopSigner);
          const remote = yield* Effect.serviceOption(RemoteEnvironmentAuthorization);
          if (Option.isNone(signer) || Option.isNone(remote)) {
            return yield* new RoomAuthorizationUnavailableError();
          }

          let httpBaseUrl = input.prepared.httpBaseUrl;
          let authorization = initialAuth;
          if (initialAuth.directConnection !== undefined) {
            authorization = yield* remote.value.authorizeDirectDpopHttp(
              initialAuth.directConnection,
              input.rejectedAccessToken,
            );
          } else {
            const current = yield* remote.value.authorizeDpopHttp({
              expectedEnvironmentId: input.prepared.environmentId,
              ...(input.rejectedAccessToken === undefined
                ? {}
                : { rejectedAccessToken: input.rejectedAccessToken }),
            });
            if (input.prepared.target._tag === "RelayConnectionTarget") {
              httpBaseUrl = current.httpBaseUrl;
            }
            authorization = current.httpAuthorization;
          }

          const url = buildRoomUrl(httpBaseUrl, input.path);
          const proof = yield* signer.value.createProof({
            method: input.method,
            url,
            accessToken: authorization.accessToken,
          });
          return {
            url,
            authorization: `DPoP ${authorization.accessToken}`,
            dpop: proof,
            accessToken: authorization.accessToken,
          };
        }).pipe(Effect.provide(context)),
      ),
    ),
  );
}

function primaryRoomUrl(path: string): string {
  const [pathname = "", query] = path.split("?", 2);
  return resolvePrimaryEnvironmentHttpUrl(
    ROOM_API_PREFIX + pathname,
    query ? Object.fromEntries(new URLSearchParams(query)) : undefined,
  );
}

export function roomClient(target: boolean | RoomTarget) {
  const config: RoomTarget =
    typeof target === "boolean" ? (target ? { mode: "owner" } : { mode: "guest" }) : target;

  const fetchImpl =
    config.mode === "owner" && config.fetch
      ? config.fetch
      : (...args: Parameters<typeof fetch>) => globalThis.fetch(...args);

  const resolveConnection = (): PreparedConnection | null => {
    if (config.mode === "guest") return null;
    if (config.resolveConnection) return config.resolveConnection();
    const targetEnvironmentId = config.environmentId ?? readPrimaryEnvironmentId();
    return targetEnvironmentId ? readPreparedConnection(targetEnvironmentId) : null;
  };

  const isTargetingPrimary = () => {
    if (config.mode === "guest") return false;
    if (config.environmentId === undefined || config.environmentId === null) return true;
    const primaryId = readPrimaryEnvironmentId();
    return primaryId !== null && config.environmentId === primaryId;
  };

  const address = (path: string): string => {
    if (config.mode === "guest") return ROOM_API_PREFIX + path;
    const prepared = resolveConnection();
    if (prepared) {
      if (
        prepared.target._tag === "PrimaryConnectionTarget" &&
        prepared.httpAuthorization === null
      ) {
        try {
          return primaryRoomUrl(path);
        } catch {
          return buildRoomUrl(prepared.httpBaseUrl, path);
        }
      }
      return buildRoomUrl(prepared.httpBaseUrl, path);
    }

    if (config.resolveDisplayUrl) {
      const displayUrl = config.resolveDisplayUrl();
      if (displayUrl && /^https?:\/\//i.test(displayUrl)) {
        return buildRoomUrl(displayUrl, path);
      }
    }

    if (config.environmentId && !isTargetingPrimary()) {
      const displayUrl = readEnvironment(config.environmentId)?.displayUrl;
      if (displayUrl && /^https?:\/\//i.test(displayUrl)) {
        return buildRoomUrl(displayUrl, path);
      }
      throw new Error("Environment is not connected.");
    }

    return primaryRoomUrl(path);
  };

  async function sendOwnerRequest(path: string, init: RequestInit): Promise<Response> {
    if (config.mode === "guest") {
      throw new Error("Unexpected guest request.");
    }
    const method = (init.method ?? "GET").toUpperCase() as HttpMethod.HttpMethod;
    const prepared = resolveConnection();

    if (prepared) {
      const auth = prepared.httpAuthorization;
      if (auth === null) {
        const headers = new Headers(init.headers);
        if (init.body) headers.set("Content-Type", "application/json");
        return fetchImpl(address(path), { ...init, headers, credentials: "include" });
      }
      if (auth._tag === "Bearer") {
        const headers = new Headers(init.headers);
        if (init.body) headers.set("Content-Type", "application/json");
        headers.set("Authorization", `Bearer ${auth.token}`);
        return fetchImpl(buildRoomUrl(prepared.httpBaseUrl, path), {
          ...init,
          headers,
          credentials: "omit",
        });
      }

      const authorize = config.authorizeDpop ?? authorizeDpopWithRuntime;
      let rejectedAccessToken: string | undefined;
      for (let attempt = 0; attempt < 2; attempt += 1) {
        const signed = await authorize({
          prepared,
          method,
          path,
          ...(rejectedAccessToken === undefined ? {} : { rejectedAccessToken }),
        });
        const headers = new Headers(init.headers);
        if (init.body) headers.set("Content-Type", "application/json");
        headers.set("Authorization", signed.authorization);
        headers.set("DPoP", signed.dpop);
        const response = await fetchImpl(signed.url, { ...init, headers, credentials: "omit" });
        if (response.status === 401 && attempt === 0) {
          rejectedAccessToken = signed.accessToken;
          continue;
        }
        return response;
      }
    }

    if (config.environmentId && !isTargetingPrimary()) {
      throw new Error("Environment is not connected.");
    }

    const token = await readDesktopPrimaryBearerToken();
    const headers = new Headers(init.headers);
    if (init.body) headers.set("Content-Type", "application/json");
    if (token) headers.set("Authorization", `Bearer ${token}`);
    return fetchImpl(primaryRoomUrl(path), {
      ...init,
      headers,
      credentials: token ? "omit" : "include",
    });
  }

  async function request(path: string, init: RequestInit = {}) {
    let response: Response;
    if (config.mode === "guest") {
      const headers = new Headers(init.headers);
      if (init.body) headers.set("Content-Type", "application/json");
      response = await fetchImpl(address(path), { ...init, headers });
    } else {
      response = await sendOwnerRequest(path, init);
    }

    if (!response.ok) {
      if (!isHtmlContentType(response)) {
        const payload = await response.json().catch(() => null);
        const message = parseRoomErrorMessage(payload);
        if (message) {
          throw new Error(message);
        }
      }
      if (response.status === 404 || response.status === 405 || isHtmlContentType(response)) {
        throw new RoomsUnsupportedError();
      }
      throw new Error(`Room request failed (${response.status}).`);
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
      if (response.status === 204) {
        return undefined as T;
      }
      if (isHtmlContentType(response)) {
        throw new RoomsUnsupportedError();
      }
      const text = await response.text();
      try {
        return JSON.parse(text) as T;
      } catch (cause) {
        if (!isJsonContentType(response) || text.trimStart().startsWith("<")) {
          throw new RoomsUnsupportedError();
        }
        throw cause;
      }
    },
    async stream(path: string, signal: AbortSignal, onEvent: (event: RoomStreamEvent) => void) {
      const response = await request(path, { signal });
      if (isHtmlContentType(response)) {
        throw new RoomsUnsupportedError();
      }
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
