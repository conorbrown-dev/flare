// The list of rooms this device has been in, newest first, so the opening screen can
// offer them without anyone remembering addresses. Pure functions over plain data;
// storage.ts keeps the list in localStorage.

export type RecentRoom = { room: string; at: number };

/** How many rooms the opening screen remembers. */
export const MAX_RECENT_ROOMS = 12;

/** A valid room name: letters, numbers, - and _, up to 40. */
export const ROOM_RE = /^[a-z0-9][a-z0-9_-]{0,39}$/;

/** Turns what someone typed ("Friday Game Night") into a room name ("friday-game-night"). */
export const roomSlug = (s: string) =>
  s.trim().toLowerCase().replace(/\s+/g, "-").replace(/[^a-z0-9_-]/g, "").replace(/^[-_]+/, "").slice(0, 40);

/**
 * The rooms to offer in the room switcher: the room on screen first, then the others
 * newest first. The room on screen is added if this device hasn't noted it yet.
 */
export function switcherRooms(list: RecentRoom[], current: string, now: number): RecentRoom[] {
  const here = list.find((r) => r.room === current) ?? { room: current, at: now };
  const others = list.filter((r) => r.room !== current);
  return ROOM_RE.test(current) ? [here, ...others] : others;
}

/** Reads the stored list, dropping anything malformed, duplicated or beyond the limit. */
export function parseRecentRooms(raw: string | null): RecentRoom[] {
  if (!raw) return [];
  let data: unknown;
  try { data = JSON.parse(raw); } catch { return []; }
  if (!Array.isArray(data)) return [];
  const seen = new Set<string>();
  const out: RecentRoom[] = [];
  for (const item of data) {
    const room = (item as RecentRoom | null)?.room;
    const at = (item as RecentRoom | null)?.at;
    if (typeof room !== "string" || !ROOM_RE.test(room) || seen.has(room)) continue;
    if (typeof at !== "number" || !Number.isFinite(at)) continue;
    seen.add(room);
    out.push({ room, at });
  }
  return sortRecent(out).slice(0, MAX_RECENT_ROOMS);
}

/** Puts the room at the top of the list (or moves it there), keeping the list short. */
export function addRecentRoom(list: RecentRoom[], room: string, at: number): RecentRoom[] {
  if (!ROOM_RE.test(room)) return list;
  return [{ room, at }, ...list.filter((r) => r.room !== room)].slice(0, MAX_RECENT_ROOMS);
}

/** Takes rooms off the list. */
export function removeRecentRooms(list: RecentRoom[], rooms: string[]): RecentRoom[] {
  if (!rooms.length) return list;
  const gone = new Set(rooms);
  return list.filter((r) => !gone.has(r.room));
}

/**
 * Where opening Flare's front page should go. Opening the app (the home-screen icon opens "/")
 * goes back to the room this device had open last, so it doesn't look like a sign-out.
 * "/?home" always shows the opening screen, and so does "/" after Leave room (no last room).
 */
export function launchRoom(pathname: string, search: string, lastRoom: string | null): string | null {
  if (pathname !== "/" && pathname !== "") return null;
  if (new URLSearchParams(search).has("home")) return null;
  return lastRoom && ROOM_RE.test(lastRoom) ? lastRoom : null;
}

function sortRecent(list: RecentRoom[]) {
  return [...list].sort((a, b) => b.at - a.at);
}

/** "just now", "5 min ago", "3 h ago", "yesterday", "4 days ago", or a date. */
export function lastVisited(at: number, now: number): string {
  const s = Math.max(0, Math.round((now - at) / 1000));
  if (s < 60) return "just now";
  const m = Math.round(s / 60);
  if (m < 60) return `${m} min ago`;
  const h = Math.round(m / 60);
  if (h < 24) return `${h} h ago`;
  const d = Math.round(h / 24);
  if (d === 1) return "yesterday";
  if (d < 7) return `${d} days ago`;
  return new Date(at).toLocaleDateString(undefined, { month: "short", day: "numeric" });
}
