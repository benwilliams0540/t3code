import { useEffect, useState } from "react";
import type { RoomClient } from "./api";

type Result<A> = { key: string; data?: A; error?: Error };

export function useRoomQuery<A>(client: RoomClient, path: string | null) {
  const [result, setResult] = useState<Result<A>>();
  const [revision, setRevision] = useState(0);
  const key = JSON.stringify([path, revision]);
  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- Fetch fresh room data for the active path.
  useEffect(() => {
    if (path === null) return;
    let active = true;
    void client.json<A>(path).then(
      (data) => {
        if (active) setResult({ key, data });
      },
      (error: unknown) => {
        if (active)
          setResult({ key, error: error instanceof Error ? error : new Error(String(error)) });
      },
    );
    return () => {
      active = false;
    };
  }, [client, path, key]);
  return {
    data: result?.key === key ? result.data : undefined,
    error: result?.key === key ? result.error : undefined,
    refetch: () => setRevision((current) => current + 1),
  };
}
