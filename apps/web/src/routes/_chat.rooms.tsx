import { createFileRoute } from "@tanstack/react-router";
import { OwnerRooms } from "../features/rooms/Rooms";

export const Route = createFileRoute("/_chat/rooms")({
  validateSearch: (search: Record<string, unknown>) => ({
    room: typeof search.room === "string" ? search.room : undefined,
  }),
  component: RoomsRoute,
});

function RoomsRoute() {
  const { room } = Route.useSearch();
  const navigate = Route.useNavigate();
  return <OwnerRooms roomId={room} select={(id) => void navigate({ search: { room: id } })} />;
}
