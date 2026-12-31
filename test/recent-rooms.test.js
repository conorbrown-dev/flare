// The opening screen's list of recent rooms (src/lib/recentRooms.ts, loaded with Node's type stripping).
import { test } from "node:test";
import assert from "node:assert/strict";
import { addRecentRoom, lastVisited, launchRoom, MAX_RECENT_ROOMS, parseRecentRooms, removeRecentRooms, ROOM_RE, roomSlug, switcherRooms } from "../src/lib/recentRooms.ts";

test("joining a room puts it at the top, once", () => {
  let list = [];
  list = addRecentRoom(list, "games", 1);
  list = addRecentRoom(list, "work", 2);
  list = addRecentRoom(list, "games", 3);
  assert.deepEqual(list, [{ room: "games", at: 3 }, { room: "work", at: 2 }]);
});

test("the list keeps only the newest rooms", () => {
  let list = [];
  for (let i = 0; i < MAX_RECENT_ROOMS + 5; i++) list = addRecentRoom(list, `room-${i}`, i);
  assert.equal(list.length, MAX_RECENT_ROOMS);
  assert.equal(list[0].room, `room-${MAX_RECENT_ROOMS + 4}`);
  assert.ok(!list.some((r) => r.room === "room-0"));
});

test("invalid room names are never added", () => {
  assert.deepEqual(addRecentRoom([], "Not A Room!", 1), []);
  assert.deepEqual(addRecentRoom([], "", 1), []);
});

test("removing rooms takes only those off", () => {
  const list = [{ room: "a", at: 3 }, { room: "b", at: 2 }, { room: "c", at: 1 }];
  assert.deepEqual(removeRecentRooms(list, ["b", "zzz"]), [{ room: "a", at: 3 }, { room: "c", at: 1 }]);
  assert.equal(removeRecentRooms(list, []), list);
});

test("the stored list survives junk, duplicates and wrong order", () => {
  assert.deepEqual(parseRecentRooms(null), []);
  assert.deepEqual(parseRecentRooms("not json"), []);
  assert.deepEqual(parseRecentRooms('{"room":"a"}'), []);
  const raw = JSON.stringify([
    { room: "old", at: 1 },
    { room: "new", at: 5 },
    { room: "new", at: 2 },
    { room: "Bad Name", at: 9 },
    { room: "no-time" },
    null,
    "text",
    { room: "mid", at: 3 },
  ]);
  assert.deepEqual(parseRecentRooms(raw), [{ room: "new", at: 5 }, { room: "mid", at: 3 }, { room: "old", at: 1 }]);
});

test("the stored list is cut to the limit", () => {
  const raw = JSON.stringify(Array.from({ length: 30 }, (_, i) => ({ room: `r${i}`, at: i })));
  const list = parseRecentRooms(raw);
  assert.equal(list.length, MAX_RECENT_ROOMS);
  assert.equal(list[0].room, "r29");
});

test("last visited reads like a person would say it", () => {
  const now = Date.UTC(2026, 11, 15, 12);
  assert.equal(lastVisited(now - 10_000, now), "just now");
  assert.equal(lastVisited(now - 5 * 60_000, now), "5 min ago");
  assert.equal(lastVisited(now - 3 * 3_600_000, now), "3 h ago");
  assert.equal(lastVisited(now - 26 * 3_600_000, now), "yesterday");
  assert.equal(lastVisited(now - 4 * 86_400_000, now), "4 days ago");
  assert.equal(lastVisited(now + 60_000, now), "just now"); // a clock that's a little ahead
  assert.ok(lastVisited(now - 30 * 86_400_000, now).length > 0);
});

test("the room switcher lists the room on screen first, then the others newest first", () => {
  const list = [{ room: "work", at: 5 }, { room: "games", at: 4 }, { room: "family", at: 3 }];
  assert.deepEqual(switcherRooms(list, "games", 9).map((r) => r.room), ["games", "work", "family"]);
});

test("the room switcher includes the room on screen even before it's been noted", () => {
  const list = [{ room: "work", at: 5 }];
  assert.deepEqual(switcherRooms(list, "new-room", 9), [{ room: "new-room", at: 9 }, { room: "work", at: 5 }]);
  assert.deepEqual(switcherRooms([], "games", 1), [{ room: "games", at: 1 }]);
});

test("the room switcher ignores a room on screen that isn't a valid name", () => {
  assert.deepEqual(switcherRooms([{ room: "work", at: 5 }], "", 9), [{ room: "work", at: 5 }]);
});

test("typed room names become addresses", () => {
  assert.equal(roomSlug("  Friday Game Night "), "friday-game-night");
  assert.equal(roomSlug("--Hi!"), "hi");
  assert.ok(ROOM_RE.test(roomSlug("Work Notifications")));
});

test("opening the app goes back to the room that was open last", () => {
  assert.equal(launchRoom("/", "", "games"), "games");
  assert.equal(launchRoom("/", "?source=pwa", "games"), "games");
});

test("the room list still shows after Leave room, with ?home, or inside a room", () => {
  assert.equal(launchRoom("/", "", null), null); // Leave room clears the last room
  assert.equal(launchRoom("/", "?home", "games"), null);
  assert.equal(launchRoom("/games", "", "work"), null);
  assert.equal(launchRoom("/", "", "Not a room!"), null);
});
