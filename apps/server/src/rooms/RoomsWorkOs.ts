// @effect-diagnostics nodeBuiltinImport:off globalDate:off globalFetch:off - WorkOS AuthKit REST adapter uses node:crypto, Date, and fetch directly with zero extra dependencies.
import * as NodeCrypto from "node:crypto";
import { ROOM_API_PREFIX, type RoomAccount } from "@t3tools/contracts";
import * as Option from "effect/Option";
import * as Schema from "effect/Schema";
import type { HttpServerRequest } from "effect/http/HttpServerRequest";

import { requestUrl } from "../requestUrl.ts";

export const ROOM_AUTH_STATE_COOKIE = "room_auth_state";

export const workosCookieOptions = {
  httpOnly: true,
  secure: true,
  sameSite: "lax",
  path: ROOM_API_PREFIX,
} as const;

export const clearWorkosCookieOptions = {
  ...workosCookieOptions,
  maxAge: 0,
} as const;

export interface WorkOSConfig {
  readonly clientId: string;
  readonly apiKey: string;
  readonly apiBaseUrl: string;
  readonly redirectUri: string | undefined;
}

const optionalNullableString = Schema.optional(Schema.NullOr(Schema.String));

const WorkOSAuthenticateResponse = Schema.Struct({
  access_token: Schema.String,
  user: Schema.Struct({
    id: Schema.String,
    email: Schema.String,
    first_name: optionalNullableString,
    last_name: optionalNullableString,
    profile_picture_url: optionalNullableString,
  }),
});

const decodeSessionClaims = Schema.decodeUnknownSync(
  Schema.Struct({
    sid: Schema.String.check(Schema.isNonEmpty()),
    sub: Schema.String,
  }),
);
const decodeSessions = Schema.decodeUnknownSync(
  Schema.Struct({
    data: Schema.Array(
      Schema.Struct({
        id: Schema.String,
        user_id: Schema.String,
        status: Schema.String,
        expires_at: Schema.String,
      }),
    ),
    list_metadata: Schema.Struct({ after: Schema.NullOr(Schema.String) }),
  }),
);

const PendingWorkOSStateSchema = Schema.Struct({
  state: Schema.String,
  verifier: Schema.String,
  redirectUri: Schema.String,
  roomId: Schema.optional(Schema.String),
  inviteToken: Schema.optional(Schema.String),
  expiresAt: Schema.Number,
});

const decodeAuthenticateResponse = Schema.decodeUnknownSync(WorkOSAuthenticateResponse);
const decodePendingState = Schema.decodeUnknownSync(PendingWorkOSStateSchema);

export type PendingWorkOSState = typeof PendingWorkOSStateSchema.Type;
export type WorkOSUser = (typeof WorkOSAuthenticateResponse.Type)["user"];

export const workosConfig = (): WorkOSConfig | null => {
  const clientId = (
    process.env.T3_ROOMS_WORKOS_CLIENT_ID ||
    process.env.WORKOS_CLIENT_ID ||
    ""
  ).trim();
  const apiKey = (process.env.T3_ROOMS_WORKOS_API_KEY || process.env.WORKOS_API_KEY || "").trim();
  if (!clientId || !apiKey) return null;

  const apiBaseUrl = (
    process.env.T3_ROOMS_WORKOS_API_BASE_URL ||
    process.env.WORKOS_API_BASE_URL ||
    "https://api.workos.com"
  )
    .trim()
    .replace(/\/+$/, "");

  const redirectUri =
    (process.env.T3_ROOMS_WORKOS_REDIRECT_URI || process.env.WORKOS_REDIRECT_URI || "").trim() ||
    undefined;

  return { clientId, apiKey, apiBaseUrl, redirectUri };
};

export const trustedRedirectUri = (config: WorkOSConfig, request: HttpServerRequest) => {
  const url = Option.getOrUndefined(requestUrl(request));
  if (url?.protocol !== "https:") return null;
  const expected = `${url.origin}${ROOM_API_PREFIX}/auth/callback`;
  return config.redirectUri === expected ? expected : null;
};

const apiEndpoint = (config: WorkOSConfig, path: string) => {
  const url = new URL(config.apiBaseUrl);
  if (url.protocol !== "https:" || config.apiBaseUrl !== url.origin) {
    throw new Error("WorkOS requires an HTTPS API origin.");
  }
  return url.origin + "/user_management/" + path;
};

export const logoutUrl = (config: WorkOSConfig, sid: string) => {
  try {
    return (
      apiEndpoint(config, "sessions/logout") +
      "?" +
      new URLSearchParams({ session_id: sid }).toString()
    );
  } catch {
    // An invalid provider origin must not prevent local logout.
    return null;
  }
};

// Cache only a short proof of an active provider session, never bearer or refresh tokens.
export const activeSessionExpiry = async (config: WorkOSConfig, userId: string, sid: string) => {
  const url = new URL(apiEndpoint(config, "users/" + encodeURIComponent(userId) + "/sessions"));
  const signal = AbortSignal.timeout(5000);
  for (;;) {
    const response = await fetch(url.href, {
      headers: { Authorization: "Bearer " + config.apiKey },
      redirect: "error",
      signal,
    });
    if (response.status === 404) return null;
    if (!response.ok) throw new Error("WorkOS session check unavailable.");
    const { data, list_metadata } = decodeSessions(await response.json());
    const session = data.find((entry) => entry.id === sid && entry.user_id === userId);
    if (session) {
      const expires = Date.parse(session.expires_at);
      return session.status === "active" && expires > Date.now()
        ? new Date(expires).toISOString()
        : null;
    }
    if (!list_metadata.after) return null;
    if (list_metadata.after === url.searchParams.get("after")) {
      throw new Error("WorkOS session check unavailable.");
    }
    url.searchParams.set("after", list_metadata.after);
  }
};

export const createPkcePair = () => {
  const verifier = NodeCrypto.randomBytes(32).toString("base64url");
  const state = NodeCrypto.randomBytes(32).toString("base64url");
  const codeChallenge = NodeCrypto.createHash("sha256").update(verifier).digest("base64url");
  return { verifier, state, codeChallenge };
};

export const encodePendingState = (input: Omit<PendingWorkOSState, "expiresAt">): string =>
  Buffer.from(
    JSON.stringify({
      ...input,
      expiresAt: Date.now() + 10 * 60_000,
    }),
    "utf8",
  ).toString("base64url");

export const parsePendingState = (encoded: string): PendingWorkOSState | null => {
  try {
    const parsed = decodePendingState(
      JSON.parse(Buffer.from(encoded, "base64url").toString("utf8")),
    );
    return parsed.expiresAt > Date.now() ? parsed : null;
  } catch {
    return null;
  }
};

export const sessionExpiryIso = (providerExpiry: string) =>
  new Date(
    Math.min(Date.parse(providerExpiry), Date.now() + 30 * 24 * 60 * 60 * 1000),
  ).toISOString();

export const buildAuthorizeUrl = (
  config: WorkOSConfig,
  state: string,
  codeChallenge: string,
  redirectUri: string,
): string => {
  const params = new URLSearchParams({
    provider: "authkit",
    response_type: "code",
    client_id: config.clientId,
    redirect_uri: redirectUri,
    state,
    code_challenge: codeChallenge,
    code_challenge_method: "S256",
  });
  return apiEndpoint(config, "authorize") + "?" + params.toString();
};

export const exchangeCode = async (config: WorkOSConfig, code: string, codeVerifier: string) => {
  const response = await fetch(apiEndpoint(config, "authenticate"), {
    redirect: "error",
    signal: AbortSignal.timeout(10_000),
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({
      client_id: config.clientId,
      client_secret: config.apiKey,
      grant_type: "authorization_code",
      code,
      code_verifier: codeVerifier,
    }),
  });

  if (!response.ok) {
    throw new Error(`WorkOS authentication failed (${response.status}).`);
  }

  // Only read claims from WorkOS's direct TLS response, never from a browser-supplied JWT.
  const { user, access_token } = decodeAuthenticateResponse(await response.json());
  const claims = decodeSessionClaims(
    JSON.parse(Buffer.from(access_token.split(".")[1] ?? "", "base64url").toString("utf8")),
  );
  if (claims.sub !== user.id) throw new Error("WorkOS user mismatch.");
  const expiresAt = await activeSessionExpiry(config, user.id, claims.sid);
  if (!expiresAt) throw new Error("Inactive WorkOS session.");
  return { user, sid: claims.sid, expiresAt: sessionExpiryIso(expiresAt) };
};

export const buildAccountFromWorkOS = (user: WorkOSUser): Omit<RoomAccount, "id"> => {
  const fullName = [user.first_name, user.last_name].filter(Boolean).join(" ").trim();
  const displayName = (fullName || user.email.split("@")[0] || "Member").slice(0, 256);
  return {
    email: user.email,
    displayName,
    avatarUrl: user.profile_picture_url ?? null,
  };
};
