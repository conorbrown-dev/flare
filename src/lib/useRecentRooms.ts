import { useCallback, useEffect, useState } from "react";
import type { RecentRoom } from "./recentRooms";
import { forgetRooms, recentRooms } from "./storage";

/** open: you can go straight in. locked: it will ask for the password. unknown: couldn't check. */
export type RoomStatus = "open" | "locked" | "unknown";

type RoomInfo = { exists: boolean; hasPassword: boolean; unlocked?: boolean };

/**
 * This device's recent rooms, with each one's status from the server. Rooms that were
 * deleted (or expired) are dropped from the list, since opening them would only start
 * a new, empty room. `refresh` reads the list and asks the server again.
 */
export function useRecentRooms() {
  const [rooms, setRooms] = useState<RecentRoom[]>(recentRooms);
  const [status, setStatus] = useState<Record<string, RoomStatus>>({});

  const refresh = useCallback(() => {
    let live = true;
    const list = recentRooms();
    setRooms(list);
    Promise.all(list.map(async ({ room }) => {
      try {
        const r = await fetch(`/api/rooms/${encodeURIComponent(room)}`);
        if (!r.ok) return [room, "unknown"] as const;
        const info: RoomInfo = await r.json();
        // unlocked: this device signed in to the password room in the last 30 days.
        return [room, !info.exists ? "gone" : info.hasPassword && !info.unlocked ? "locked" : "open"] as const;
      } catch {
        return [room, "unknown"] as const;
      }
    })).then((results) => {
      if (!live) return;
      const gone = results.filter(([, st]) => st === "gone").map(([room]) => room);
      if (gone.length) {
        forgetRooms(gone);
        setRooms((l) => l.filter((r) => !gone.includes(r.room)));
      }
      setStatus(Object.fromEntries(results.filter(([, st]) => st !== "gone")) as Record<string, RoomStatus>);
    });
    return () => { live = false; };
  }, []);

  useEffect(() => refresh(), [refresh]);

  const remove = useCallback((room: string) => {
    forgetRooms([room]);
    setRooms((l) => l.filter((r) => r.room !== room));
  }, []);

  return { rooms, status, refresh, remove };
}
