import { useState, type FormEvent } from "react";
import { lastVisited, ROOM_RE, roomSlug, switcherRooms } from "../lib/recentRooms";
import { savedTheme } from "../lib/storage";
import { normalizeHex, themeFor } from "../lib/theme";
import { useRecentRooms, type RoomStatus } from "../lib/useRecentRooms";
import { Sheet } from "./Sheet";

// The rooms you're in, from inside a room: a sheet from the room name in the header
// (phones and small windows), and a list down the left side on wide screens.
// Switching is a normal page load of /<room>, so each room opens with its own theme
// color, and a password room this device signed in to in the last 30 days opens
// without asking again.

/** Opens another room. No "joined" note: you're coming back to a room you're already in. */
export function goToRoom(room: string) {
  location.assign(`/${room}`);
}

/** The room's theme color on this device, for the little square beside its name. */
const swatch = (room: string) => themeFor(normalizeHex(savedTheme(room))).primary;

function RoomList({ current, rooms, status, onPick }: {
  current: string;
  rooms: ReturnType<typeof switcherRooms>;
  status: Record<string, RoomStatus>;
  onPick: (room: string) => void;
}) {
  const now = Date.now();
  return (
    <ul className="flex flex-col gap-1 m-0 p-0 list-none">
      {rooms.map(({ room, at }) => {
        const here = room === current;
        const locked = status[room] === "locked";
        return (
          <li key={room}>
            <button
              className={`w-full text-left flex items-center gap-2.5 px-2.5 py-2 border bg-transparent text-inherit cursor-pointer min-h-11 ${here ? "border-primary bg-panel-2" : "border-transparent hover:border-line"}`}
              aria-current={here ? "page" : undefined}
              aria-label={`#${room}${here ? ", you're here" : locked ? ", asks for the password" : ""}`}
              onClick={() => onPick(room)}
            >
              <span className="w-2.5 h-2.5 flex-none" style={{ background: swatch(room) }} aria-hidden="true" />
              <span className="flex-1 min-w-0">
                <span className="block truncate">#{room}</span>
                <span className="block text-[12px] text-dim truncate">
                  {here ? "You're here" : `${lastVisited(at, now)}${locked ? " · asks for the password" : ""}`}
                </span>
              </span>
            </button>
          </li>
        );
      })}
    </ul>
  );
}

/** A box to open any room by name, for rooms that aren't in the list yet. */
function GoToRoom({ current }: { current: string }) {
  const [name, setName] = useState("");
  const room = roomSlug(name);
  const ok = ROOM_RE.test(room) && room !== current;
  const go = (e: FormEvent) => { e.preventDefault(); if (ok) goToRoom(room); };
  return (
    <form onSubmit={go} className="flex items-center gap-2">
      <div className="flex-1 min-w-0 flex items-center input !p-0 focus-within:outline-2 focus-within:outline-focus">
        <span className="pl-2.5 text-primary">/</span>
        <input
          className="flex-1 min-w-0 bg-transparent outline-none px-1.5 py-2 text-base"
          value={name}
          onChange={(e) => setName(e.target.value)}
          placeholder="another-room"
          autoCapitalize="none"
          autoCorrect="off"
          spellCheck={false}
          aria-label="Go to another room by name"
        />
      </div>
      <button className="btn primary !py-2" disabled={!ok}>Go</button>
    </form>
  );
}

/** The sheet that opens from the room name in the header. */
export function RoomSwitcherSheet({ current, onClose }: { current: string; onClose: () => void }) {
  const { rooms, status } = useRecentRooms();
  const list = switcherRooms(rooms, current, Date.now());
  return (
    <Sheet title="Your rooms" onClose={onClose}>
      <RoomList current={current} rooms={list} status={status} onPick={(room) => (room === current ? onClose() : goToRoom(room))} />
      <div className="border-t border-line mt-3 pt-3">
        <GoToRoom current={current} />
      </div>
    </Sheet>
  );
}

/** The list down the left side, on screens wide enough to have room beside the chat. */
export function RoomSidebar({ current }: { current: string }) {
  const { rooms, status } = useRecentRooms();
  const list = switcherRooms(rooms, current, Date.now());
  return (
    <aside
      className="hidden xl:flex fixed inset-y-0 left-0 w-60 flex-col gap-3 p-3 pt-[max(0.75rem,env(safe-area-inset-top))] border-r border-line/70 bg-panel/85 z-10"
      aria-label="Your rooms"
    >
      <h2 className="text-[12px] tracking-[0.12em] uppercase text-dim m-0 font-normal px-1">Your rooms</h2>
      <nav className="flex-1 min-h-0 overflow-y-auto overscroll-contain">
        <RoomList current={current} rooms={list} status={status} onPick={(room) => room !== current && goToRoom(room)} />
      </nav>
      <GoToRoom current={current} />
    </aside>
  );
}
