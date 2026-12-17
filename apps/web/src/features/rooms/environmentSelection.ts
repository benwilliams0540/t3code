import { EnvironmentId } from "@t3tools/contracts";
import * as Option from "effect/Option";
import * as Schema from "effect/Schema";

export const ROOMS_ENVIRONMENT_STORAGE_KEY = "t3code:rooms-environment-id";

const decodeEnvironmentId = Schema.decodeUnknownOption(EnvironmentId);

export interface RoomsEnvironmentCandidate {
  readonly environmentId: EnvironmentId;
  readonly connected: boolean;
}

export function readSavedRoomsEnvironmentId(): EnvironmentId | null {
  try {
    if (typeof window === "undefined") return null;
    const raw = window.localStorage.getItem(ROOMS_ENVIRONMENT_STORAGE_KEY);
    return Option.getOrNull(decodeEnvironmentId(raw));
  } catch {
    return null;
  }
}

export function writeSavedRoomsEnvironmentId(environmentId: EnvironmentId): void {
  try {
    if (typeof window === "undefined") return;
    window.localStorage.setItem(ROOMS_ENVIRONMENT_STORAGE_KEY, environmentId);
  } catch {
    // Ignore storage errors in restricted contexts.
  }
}

export function selectRoomsEnvironmentId(input: {
  readonly requestedEnvironmentId?: EnvironmentId | null | undefined;
  readonly savedEnvironmentId?: EnvironmentId | null | undefined;
  readonly primaryEnvironmentId?: EnvironmentId | null | undefined;
  readonly environments: ReadonlyArray<RoomsEnvironmentCandidate>;
}): EnvironmentId | null {
  const { requestedEnvironmentId, savedEnvironmentId, primaryEnvironmentId, environments } = input;
  const has = (id: EnvironmentId | null | undefined): id is EnvironmentId =>
    Boolean(id && environments.some((entry) => entry.environmentId === id));

  if (requestedEnvironmentId) {
    if (environments.length === 0 || has(requestedEnvironmentId)) {
      return requestedEnvironmentId;
    }
  }

  if (has(savedEnvironmentId)) {
    return savedEnvironmentId;
  }

  if (has(primaryEnvironmentId)) {
    const primary = environments.find((entry) => entry.environmentId === primaryEnvironmentId);
    if (primary?.connected) {
      return primaryEnvironmentId;
    }
    const firstConnected = environments.find((entry) => entry.connected);
    return firstConnected?.environmentId ?? primaryEnvironmentId;
  }

  const firstConnected = environments.find((entry) => entry.connected);
  return (
    firstConnected?.environmentId ?? environments[0]?.environmentId ?? primaryEnvironmentId ?? null
  );
}
