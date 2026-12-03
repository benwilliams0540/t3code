import { createFileRoute } from "@tanstack/react-router";
import { GuestRoom } from "../features/rooms/Rooms";

export const Route = createFileRoute("/room/$roomId")({
  component: RoomRoute,
});

function RoomRoute() {
  const { roomId } = Route.useParams();
  return <GuestRoom key={roomId} roomId={roomId} />;
}
