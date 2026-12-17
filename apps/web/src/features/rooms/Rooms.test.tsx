import type { Room, RoomAuthSession } from "@t3tools/contracts";
import { renderToStaticMarkup } from "react-dom/server";
import { describe, expect, it, vi } from "vite-plus/test";

vi.mock("gt-react", async (importOriginal) => ({
  ...(await importOriginal<typeof import("gt-react")>()),
  useGT:
    () =>
    (strings: TemplateStringsArray, ...values: unknown[]) =>
      strings.reduce((acc, part, index) => acc + part + String(values[index] ?? ""), ""),
}));

import { GuestRecoveryCard, otherSessionRooms, runGuestLogout, signedOutSession } from "./Rooms";

const makeRoom = (id: string, name: string): Room => ({
  id,
  slug: id,
  name,
  description: "",
  projectId: null,
  visibility: "invite_only",
  createdAt: "2026-12-17T00:00:00.000Z",
  archivedAt: null,
});

describe("GuestRoom WorkOS recovery and logout", () => {
  it("lists remaining accessible rooms even when only one other room remains", () => {
    const room1 = makeRoom("room-1", "BaoConnect");
    const room2 = makeRoom("room-2", "ThreadSpace");

    expect(otherSessionRooms([room2], "room-1")).toEqual([room2]);
    expect(otherSessionRooms([room1, room2], "room-1")).toEqual([room2]);
    expect(otherSessionRooms([room1], "room-1")).toEqual([]);
  });

  it("clears local state before navigating to a WorkOS logoutUrl without a second fetch", async () => {
    const order: string[] = [];
    const request = vi.fn(async () => ({ logoutUrl: "https://api.workos.com/logout?session=1" }));

    await runGuestLogout({
      request,
      roomId: "room-1",
      onClear: () => order.push("clear"),
      onNavigate: (url) => order.push(`navigate:${url}`),
    });

    expect(request).toHaveBeenCalledTimes(1);
    expect(request).toHaveBeenCalledWith("/auth/logout", "POST", { roomId: "room-1" });
    expect(order).toEqual(["clear", "navigate:https://api.workos.com/logout?session=1"]);
  });

  it("returns to a signed-out session locally when logoutUrl is null without a second fetch", async () => {
    const request = vi.fn(async () => ({ logoutUrl: null }));
    const onNavigate = vi.fn();
    let session: RoomAuthSession | null = {
      workosEnabled: true,
      user: { id: "u1", email: "moe@example.com", displayName: "Moe", avatarUrl: null },
      rooms: [makeRoom("room-1", "BaoConnect")],
    };

    await runGuestLogout({
      request,
      roomId: "room-1",
      onClear: () => {
        session = signedOutSession(session);
      },
      onNavigate,
    });

    expect(request).toHaveBeenCalledTimes(1);
    expect(onNavigate).not.toHaveBeenCalled();
    expect(session).toEqual({ workosEnabled: true, user: null, rooms: [] });
  });

  it("preserves local state and surfaces rejection when POST /auth/logout fails", async () => {
    const request = vi.fn(async () => {
      throw new Error("Logout failed.");
    });
    const onClear = vi.fn();
    const onNavigate = vi.fn();

    await expect(
      runGuestLogout({
        request,
        roomId: "room-1",
        onClear,
        onNavigate,
      }),
    ).rejects.toThrow("Logout failed.");

    expect(onClear).not.toHaveBeenCalled();
    expect(onNavigate).not.toHaveBeenCalled();
  });

  it("renders recovery room link for one remaining room, Sign out, and logout error", () => {
    const html = renderToStaticMarkup(
      <GuestRecoveryCard
        error="Room access denied."
        otherRooms={[makeRoom("room-2", "ThreadSpace")]}
        onLogout={() => {}}
        logoutError="Logout failed."
      />,
    );

    expect(html).toContain('role="alert">Room access denied.</p>');
    expect(html).toContain('href="/room/room-2"');
    expect(html).toContain("ThreadSpace");
    expect(html).toContain("Sign out");
    expect(html).toContain('role="alert">Logout failed.</p>');
  });

  it("still renders Sign out when no other rooms remain", () => {
    const html = renderToStaticMarkup(
      <GuestRecoveryCard error="Room access denied." otherRooms={[]} onLogout={() => {}} />,
    );

    expect(html).toContain('role="alert">Room access denied.</p>');
    expect(html).not.toContain("<nav");
    expect(html).toContain("Sign out");
  });
});
