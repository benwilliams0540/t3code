import { EnvironmentId } from "@t3tools/contracts";
import { createFileRoute } from "@tanstack/react-router";
import * as Option from "effect/Option";
import * as Schema from "effect/Schema";
import { OwnerRooms } from "../features/rooms/Rooms";

const decodeEnvironmentId = Schema.decodeUnknownOption(EnvironmentId);

export const Route = createFileRoute("/_chat/rooms")({
  validateSearch: (
    search: Record<string, unknown>,
  ): {
    room: string | undefined;
    environmentId?: EnvironmentId | undefined;
  } => {
    const environmentId = Option.getOrUndefined(decodeEnvironmentId(search.environmentId));
    return {
      room: typeof search.room === "string" ? search.room : undefined,
      ...(environmentId ? { environmentId } : {}),
    };
  },
  component: RoomsRoute,
});

function RoomsRoute() {
  const { room, environmentId } = Route.useSearch();
  const navigate = Route.useNavigate();
  return (
    <OwnerRooms
      roomId={room}
      environmentId={environmentId}
      select={(id, nextEnvironmentId) => {
        const targetEnvironmentId = nextEnvironmentId ?? environmentId;
        void navigate({
          search: {
            room: id,
            ...(targetEnvironmentId ? { environmentId: targetEnvironmentId } : {}),
          },
        });
      }}
      selectEnvironment={(nextEnvironmentId) =>
        void navigate({
          search: {
            room: undefined,
            environmentId: nextEnvironmentId,
          },
        })
      }
    />
  );
}
