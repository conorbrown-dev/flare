// Orbits: topic channels inside a room. Starts the real server and talks to it over WebSockets.
import { test, before, after } from "node:test";
import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { randomUUID } from "node:crypto";
import os from "node:os";
import path from "node:path";
import WebSocket from "ws";

const PORT = 3995;
const BASE = `http://localhost:${PORT}`;
const DB_FILE = path.join(os.tmpdir(), `flare-orbits-${randomUUID()}.db`);
let proc;

function startServer() {
  proc = spawn(process.execPath, ["--disable-warning=ExperimentalWarning", "server/index.js"], {
    env: { ...process.env, PORT: String(PORT), GIPHY_API_KEY: "", TRANSLATOR: "mock", DATABASE_FILE: DB_FILE, LINK_PREVIEWS: "off" },
    stdio: "pipe",
  });
  return new Promise((resolve, reject) => {
    proc.stdout.on("data", (d) => d.toString().includes("Flare server") && resolve());
    proc.on("exit", (c) => reject(new Error(`server exited ${c}`)));
  });
}
const stopServer = () => new Promise((r) => { if (proc.exitCode !== null) return r(); proc.on("exit", r); proc.kill("SIGTERM"); });
before(startServer);
after(stopServer);

/** Joins a room (optionally straight into an orbit) and queues every later server message. */
function join(room, name, { channel, clientId = randomUUID() } = {}) {
  return new Promise((resolve, reject) => {
    const ws = new WebSocket(`ws://localhost:${PORT}/ws`);
    const inbox = [];
    const c = {
      ws, inbox, clientId,
      send: (m) => ws.send(JSON.stringify(m)),
      async next(type, pred = () => true) {
        for (let i = 0; i < 100; i++) {
          const at = inbox.findIndex((m) => m.type === type && pred(m));
          if (at >= 0) return inbox.splice(at, 1)[0];
          await new Promise((r) => setTimeout(r, 20));
        }
        throw new Error(`timed out waiting for ${type}`);
      },
      async none(type, ms = 300) {
        await new Promise((r) => setTimeout(r, ms));
        assert.ok(!inbox.some((m) => m.type === type), `didn't expect ${type}`);
      },
      close: () => new Promise((r) => { ws.on("close", r); ws.close(); }),
    };
    ws.on("open", () => c.send({ type: "join", room, name, clientId, channel, announce: true }));
    ws.on("message", (raw) => {
      const msg = JSON.parse(raw);
      if (msg.type === "joined" && !c.joined) { c.joined = msg; resolve(c); }
      else if (msg.type === "error" && !c.joined) reject(new Error(msg.message));
      else inbox.push(msg);
    });
    ws.on("error", reject);
  });
}
const room = () => `orb-${randomUUID().slice(0, 8)}`;

test("every room starts with a main orbit, and messages go there by default", async () => {
  const name = room();
  const a = await join(name, "Ann");
  assert.equal(a.joined.channel, "main");
  assert.deepEqual(a.joined.channels.map((c) => [c.id, c.name]), [["main", "main"]]);
  a.send({ type: "send", kind: "text", text: "hello", tempId: "t1" });
  const got = await a.next("message");
  assert.equal(got.message.channel, "main");
  await a.close();
});

test("any member starts an orbit; messages stay in their orbit, others get an activity note", async () => {
  const name = room();
  const a = await join(name, "Ann");
  const b = await join(name, "Ben");
  b.send({ type: "create_orbit", name: "Game Night!" });
  const made = await a.next("orbits");
  assert.equal(made.event.kind, "create");
  assert.equal(made.event.id, "game-night");
  assert.equal(made.event.by, "Ben");
  assert.deepEqual(made.channels.map((c) => c.id), ["main", "game-night"]);
  await b.next("orbits");

  // Ben moves into the new orbit and posts there.
  b.send({ type: "view", channel: "game-night" });
  const view = await b.next("orbit_messages");
  assert.equal(view.channel, "game-night");
  assert.deepEqual(view.messages, []);
  const members = await a.next("members");
  assert.equal(members.members.find((m) => m.name === "Ben").channel, "game-night");

  b.send({ type: "send", kind: "text", text: "Friday?", tempId: "g1" });
  const mine = await b.next("message");
  assert.equal(mine.message.channel, "game-night");
  // Ann is still in main: she gets a short note, not the message.
  const note = await a.next("orbit_activity");
  assert.equal(note.channel, "game-night");
  assert.equal(note.message.text, "Friday?");
  assert.equal(note.message.name, "Ben");
  assert.ok(!a.inbox.some((m) => m.type === "message"), "main viewers don't get the full message");

  // Posting in main doesn't reach Ben in full either.
  a.send({ type: "send", kind: "text", text: "in main", tempId: "m1" });
  assert.equal((await a.next("message")).message.channel, "main");
  assert.equal((await b.next("orbit_activity")).channel, "main");

  // Switching shows only that orbit's history; the counts on the list move on.
  a.send({ type: "view", channel: "game-night" });
  const seen = await a.next("orbit_messages");
  assert.deepEqual(seen.messages.map((m) => m.text), ["Friday?"]);
  const c = await join(name, "Cat");
  assert.deepEqual(c.joined.messages.map((m) => m.text), ["in main"]);
  const orbits = Object.fromEntries(c.joined.channels.map((o) => [o.id, o.lastSeq]));
  assert.ok(orbits["game-night"] > 0 && orbits.main > orbits["game-night"]);

  // Joining straight into an orbit (the /room/orbit link).
  const d = await join(name, "Dan", { channel: "game-night" });
  assert.equal(d.joined.channel, "game-night");
  assert.deepEqual(d.joined.messages.map((m) => m.text), ["Friday?"]);
  const e = await join(name, "Eve", { channel: "no-such-orbit" });
  assert.equal(e.joined.channel, "main", "a gone orbit opens main");
  await Promise.all([a, b, c, d, e].map((x) => x.close()));
});

test("names, duplicates and the limit", async () => {
  const name = room();
  const a = await join(name, "Ann");
  a.send({ type: "create_orbit", name: "   " });
  assert.equal((await a.next("error")).code, "invalid");
  a.send({ type: "create_orbit", name: "!!!" });
  assert.equal((await a.next("error")).code, "invalid");
  a.send({ type: "create_orbit", name: "x".repeat(33) });
  assert.equal((await a.next("error")).code, "invalid");
  a.send({ type: "create_orbit", name: "Main" });
  assert.ok(await a.next("error"), "main is taken");
  a.send({ type: "create_orbit", name: "Music" });
  await a.next("orbits");
  a.send({ type: "create_orbit", name: "music" });
  assert.ok(await a.next("error"), "same address twice");
  a.send({ type: "send", kind: "text", text: "x", tempId: "bad", channel: "nowhere" });
  assert.equal((await a.next("error")).code, "not_found");
  a.send({ type: "view", channel: "nowhere" });
  assert.equal((await a.next("error")).code, "not_found");
  await a.close();
});

test("whoever started an orbit or the owner can rename or delete it; main can only be renamed by the owner", async () => {
  const name = room();
  const owner = await join(name, "Olive");
  const ben = await join(name, "Ben");
  const cat = await join(name, "Cat");
  ben.send({ type: "create_orbit", name: "Recipes" });
  await owner.next("orbits"); await ben.next("orbits"); await cat.next("orbits");

  cat.send({ type: "rename_orbit", id: "recipes", name: "Food" });
  assert.equal((await cat.next("error")).code, "forbidden");
  cat.send({ type: "delete_orbit", id: "recipes" });
  assert.equal((await cat.next("error")).code, "forbidden");
  ben.send({ type: "rename_orbit", id: "main", name: "lobby" });
  assert.equal((await ben.next("error")).code, "forbidden");

  ben.send({ type: "rename_orbit", id: "recipes", name: "Food & drink" });
  const renamed = await cat.next("orbits");
  assert.equal(renamed.event.kind, "rename");
  assert.equal(renamed.event.old, "Recipes");
  assert.equal(renamed.channels.find((c) => c.id === "recipes").name, "Food & drink", "the address stays the same");

  owner.send({ type: "rename_orbit", id: "main", name: "lobby" });
  assert.equal((await cat.next("orbits")).channels[0].name, "lobby");
  owner.send({ type: "delete_orbit", id: "main" });
  assert.equal((await owner.next("error")).code, "forbidden");

  // Cat is looking at the orbit when the owner deletes it: she's moved back to main.
  cat.send({ type: "view", channel: "recipes" });
  await cat.next("orbit_messages");
  cat.send({ type: "send", kind: "text", text: "soup", tempId: "s1" });
  await cat.next("message");
  owner.send({ type: "delete_orbit", id: "recipes" });
  const gone = await cat.next("orbits", (m) => m.event.kind === "delete");
  assert.deepEqual(gone.channels.map((c) => c.id), ["main"]);
  const back = await cat.next("orbit_messages");
  assert.equal(back.channel, "main");
  assert.ok(!back.messages.some((m) => m.text === "soup"));
  await Promise.all([owner, ben, cat].map((x) => x.close()));
});

test("the agent token posts into main, or into an orbit named in the body", async () => {
  const name = room();
  const owner = await join(name, "Olive");
  owner.send({ type: "create_agent_token" });
  const { token } = await owner.next("agent_token");
  owner.send({ type: "create_orbit", name: "Builds" });
  await owner.next("orbits");
  const post = (body) => fetch(`${BASE}/api/rooms/${name}/messages`, {
    method: "POST", headers: { "content-type": "application/json", authorization: `Bearer ${token}` }, body: JSON.stringify(body),
  });
  assert.equal((await post({ text: "to main" })).status, 201);
  assert.equal((await owner.next("message")).message.channel, "main");
  assert.equal((await post({ text: "green", orbit: "builds" })).status, 201);
  const note = await owner.next("orbit_activity");
  assert.equal(note.channel, "builds");
  assert.equal(note.message.bot, true);
  assert.equal((await post({ text: "x", orbit: "nowhere" })).status, 404);
  assert.equal((await post({ text: "x", orbit: "bad name" })).status, 400);
  await owner.close();
});

test("orbits and their messages survive a restart", async () => {
  const name = room();
  const a = await join(name, "Ann");
  a.send({ type: "create_orbit", name: "Plans" });
  await a.next("orbits");
  a.send({ type: "view", channel: "plans" });
  await a.next("orbit_messages");
  a.send({ type: "send", kind: "text", text: "saved", tempId: "p1" });
  await a.next("message");
  await a.close();
  await stopServer();
  await startServer();
  const b = await join(name, "Ann", { channel: "plans" });
  assert.equal(b.joined.channel, "plans");
  assert.deepEqual(b.joined.channels.map((c) => [c.id, c.name]), [["main", "main"], ["plans", "Plans"]]);
  assert.deepEqual(b.joined.messages.map((m) => m.text), ["saved"]);
  await b.close();
});
