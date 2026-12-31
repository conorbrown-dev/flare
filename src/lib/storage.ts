// Small wrappers so private browsing or blocked storage never breaks the app.
import { addRecentRoom, parseRecentRooms, removeRecentRooms, type RecentRoom } from "./recentRooms";

function get(store: Storage | undefined, key: string) {
  try { return store?.getItem(key) ?? null; } catch { return null; }
}
function set(store: Storage | undefined, key: string, value: string | null) {
  try {
    if (value === null) store?.removeItem(key);
    else store?.setItem(key, value);
  } catch { /* ignore */ }
}
const local = typeof localStorage === "undefined" ? undefined : localStorage;
const session = typeof sessionStorage === "undefined" ? undefined : sessionStorage;

let memoryId: string | null = null;

/** Random hex ID. Works over plain http too (crypto.randomUUID needs https). */
export function uid(bytes = 16): string {
  const a = new Uint8Array(bytes);
  crypto.getRandomValues(a);
  return Array.from(a, (b) => b.toString(16).padStart(2, "0")).join("");
}

/**
 * A secret random ID for this browser. The server only ever shows others a hash
 * of it, and uses it to know which messages are yours and whether you started a room.
 */
export function clientId(): string {
  let id = get(local, "chat.clientId") ?? memoryId;
  if (!id) {
    id = uid(32);
    memoryId = id;
    set(local, "chat.clientId", id);
  }
  return id;
}

export const savedName = () => get(local, "chat.name") ?? "";
export const saveName = (name: string) => set(local, "chat.name", name);

// Room passwords are kept only for this tab session, so a reload or a dropped
// connection can rejoin without asking again.
export const savedPassword = (room: string) => get(session, `chat.pw.${room}`);
export const savePassword = (room: string, pw: string | null) => set(session, `chat.pw.${room}`, pw);

export const notificationsWanted = () => get(local, "chat.notify") === "1";
export const setNotificationsWanted = (on: boolean) => set(local, "chat.notify", on ? "1" : "0");

// Lock-screen (Web Push) notifications come with the Notifications setting in every room,
// unless they were switched off for that room ("0").
export const pushWanted = (room: string) => get(local, `chat.push.${room}`) !== "0";
export const setPushWanted = (room: string, on: boolean) => set(local, `chat.push.${room}`, on ? "1" : "0");

// Language settings: what you write and read in, and what to send your messages as.
export const savedPrimaryLanguage = () => get(local, "chat.lang");
export const savePrimaryLanguage = (code: string) => set(local, "chat.lang", code);
export const savedTranslateTo = () => get(local, "chat.translateTo") || null;
export const saveTranslateTo = (code: string | null) => set(local, "chat.translateTo", code);

// Rooms this device has been in, for the opening screen's list.
export const recentRooms = (): RecentRoom[] => parseRecentRooms(get(local, "chat.recentRooms"));
export const rememberRoom = (room: string) =>
  set(local, "chat.recentRooms", JSON.stringify(addRecentRoom(recentRooms(), room, Date.now())));
export const forgetRooms = (rooms: string[]) => {
  set(local, "chat.recentRooms", JSON.stringify(removeRecentRooms(recentRooms(), rooms)));
  if (rooms.includes(lastRoom() ?? "")) saveLastRoom(null);
};

// The room this device had open last. Opening the app ("/") goes straight back to it;
// Leave room clears it, so the opening screen shows instead.
export const lastRoom = () => get(local, "chat.lastRoom");
export const saveLastRoom = (room: string | null) => set(local, "chat.lastRoom", room);

// A recent room's Join button counts as pressing "Join room": the room shows "X joined".
// The press is noted for the page load that opens the room, then used up.
export const markJoinPress = (room: string) => set(session, `chat.joinPress.${room}`, "1");
export const takeJoinPress = (room: string) => {
  const pressed = get(session, `chat.joinPress.${room}`) === "1";
  set(session, `chat.joinPress.${room}`, null);
  return pressed;
};

// The new-message sound is on unless someone turns it off.
export const soundWanted = () => get(local, "chat.sound") !== "0";
export const setSoundWanted = (on: boolean) => set(local, "chat.sound", on ? "1" : "0");

// Blur images, GIFs and link previews until tapped. Off unless someone turns it on.
export const blurMediaWanted = () => get(local, "chat.blurMedia") === "1";
export const setBlurMediaWanted = (on: boolean) => set(local, "chat.blurMedia", on ? "1" : "0");

// Orbits (topic channels): the newest message seen in each, per room, for the unread dots.
export function seenOrbits(room: string): Record<string, number> {
  try {
    const v = JSON.parse(get(local, `chat.seen.${room}`) ?? "{}");
    return v && typeof v === "object" ? v : {};
  } catch { return {}; }
}
export const saveSeenOrbits = (room: string, seen: Record<string, number>) => set(local, `chat.seen.${room}`, JSON.stringify(seen));

// The app's theme color (the accent that's orange by default), per room on this device.
// Each room keeps its own, so two tabs open on different rooms don't change each other.
export const themeKey = (room: string) => `chat.theme.${room}`;
export const savedTheme = (room: string) => (room ? get(local, themeKey(room)) : null);
export const saveTheme = (room: string, hex: string | null) => { if (room) set(local, themeKey(room), hex); };
// The first version kept one theme for every room; it's dropped so each room starts orange.
export const forgetOldTheme = () => set(local, "chat.theme", null);
