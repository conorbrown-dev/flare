// The notification endpoint: POST /api/rooms/<room>/messages with a room token.
import { test, before, after } from "node:test";
import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { randomUUID, randomBytes, createHash } from "node:crypto";
import os from "node:os";
import path from "node:path";
import WebSocket from "ws";
import { parseNotifyTokens, tokenAllows, buildNotification } from "../server/notify.js";

const PORT = 3997;
const BASE = `http://localhost:${PORT}`;
const DB_FILE = path.join(os.tmpdir(), `flare-notify-${randomUUID()}.db`);
const ROOM = `notes-${randomUUID().slice(0, 8)}`;
const HASHED_ROOM = `hashed-${randomUUID().slice(0, 8)}`;
const MISSING_ROOM = `missing-${randomUUID().slice(0, 8)}`;
const TOKEN = randomBytes(32).toString("hex");
const HASHED_TOKEN = randomBytes(32).toString("hex");
const NOTIFY_TOKENS = [
  `${ROOM}=${TOKEN}`,
  `${HASHED_ROOM}=sha256:${createHash("sha256").update(HASHED_TOKEN).digest("hex")}`,
  `${MISSING_ROOM}=${TOKEN}`,
].join(",");

let proc;
function startServer() {
  proc = spawn(process.execPath, ["--disable-warning=ExperimentalWarning", "server/index.js"], {
    env: { ...process.env, PORT: String(PORT), GIPHY_API_KEY: "", TRANSLATOR: "mock", DATABASE_FILE: DB_FILE, NOTIFY_TOKENS },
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

/** Joins a room and collects every later server message. */
function join(room, name, password) {
  return new Promise((resolve, reject) => {
    const ws = new WebSocket(`ws://localhost:${PORT}/ws`);
    const inbox = [];
    ws.on("open", () => ws.send(JSON.stringify({ type: "join", room, name, clientId: randomUUID(), password })));
    ws.on("message", (raw) => {
      const msg = JSON.parse(raw);
      if (msg.type === "joined") resolve({ ws, joined: msg, inbox, close: () => new Promise((r) => { ws.on("close", r); ws.close(); }) });
      else inbox.push(msg);
    });
    ws.on("error", reject);
  });
}

const waitFor = async (inbox, type) => {
  for (let i = 0; i < 100; i++) {
    const found = inbox.find((m) => m.type === type);
    if (found) return found;
    await new Promise((r) => setTimeout(r, 20));
  }
  throw new Error(`no ${type}`);
};

const post = (room, body, token = TOKEN, method = "POST") => fetch(`${BASE}/api/rooms/${room}/messages`, {
  method,
  headers: { "content-type": "application/json", ...(token ? { authorization: `Bearer ${token}` } : {}) },
  body: method === "POST" ? (typeof body === "string" ? body : JSON.stringify(body)) : undefined,
});

test("a token posts into its room, live, marked as a bot", async () => {
  const conor = await join(ROOM, "Conor", "room-password");
  const res = await post(ROOM, { title: "Task ready", text: "The PR is ready to review.", link: "https://github.com/example/pr/1", name: "Claude" });
  assert.equal(res.status, 201);
  const body = await res.json();
  assert.equal(body.room, ROOM);

  const { message } = await waitFor(conor.inbox, "message");
  assert.equal(message.id, body.id);
  assert.equal(message.bot, true);
  assert.equal(message.name, "Claude");
  assert.equal(message.kind, "text");
  assert.equal(message.text, "Task ready\nThe PR is ready to review.\nhttps://github.com/example/pr/1");
  assert.ok(message.authorId.startsWith("bot-"));
  assert.notEqual(message.authorId, conor.joined.you.authorId);

  // People can react to it, but nobody can edit or delete it as theirs.
  conor.ws.send(JSON.stringify({ type: "edit", id: message.id, text: "changed" }));
  assert.equal((await waitFor(conor.inbox, "error")).code, "forbidden");
  await conor.close();
});

test("the token works even though the room has a password, and the sender defaults to Notifier", async () => {
  const res = await post(ROOM, { text: "Plain note" });
  assert.equal(res.status, 201);
  const later = await join(ROOM, "Conor", "room-password");
  const last = later.joined.messages.at(-1);
  assert.equal(last.text, "Plain note");
  assert.equal(last.name, "Notifier");
  assert.equal(last.bot, true);
  await later.close();
});

test("wrong, missing or other-room tokens are refused", async () => {
  assert.equal((await post(ROOM, { text: "x" }, "not-the-token")).status, 401);
  assert.equal((await post(ROOM, { text: "x" }, null)).status, 401);
  assert.equal((await post(ROOM, { text: "x" }, HASHED_TOKEN)).status, 401, "a token only works for its own room");
  const other = `other-${randomUUID().slice(0, 8)}`;
  assert.equal((await post(other, { text: "x" })).status, 401, "rooms with no token can't be posted to");
  assert.equal((await post(ROOM, null, TOKEN, "GET")).status, 405);
});

test("a token stored as a sha256 hash works", async () => {
  const listener = await join(HASHED_ROOM, "Conor");
  assert.equal((await post(HASHED_ROOM, { text: "hashed ok" }, HASHED_TOKEN)).status, 201);
  assert.equal((await waitFor(listener.inbox, "message")).message.text, "hashed ok");
  await listener.close();
});

test("the room has to exist first", async () => {
  const res = await post(MISSING_ROOM, { text: "hello" });
  assert.equal(res.status, 404);
  assert.match((await res.json()).error, /Open \//);
  const info = await (await fetch(`${BASE}/api/rooms/${MISSING_ROOM}`)).json();
  assert.equal(info.exists, false, "the endpoint never creates a room");
});

test("bad bodies are refused", async () => {
  assert.equal((await post(ROOM, "not json")).status, 400);
  assert.equal((await post(ROOM, {})).status, 400);
  assert.equal((await post(ROOM, { text: 5 })).status, 400);
  assert.equal((await post(ROOM, { text: "x", link: "javascript:alert(1)" })).status, 400);
  assert.equal((await post(ROOM, { text: "x", name: "n".repeat(30) })).status, 400);
  assert.equal((await post(ROOM, { text: "x".repeat(5000) })).status, 413);
  assert.equal((await post(ROOM, { text: "x".repeat(20_000) })).status, 413);
});

test("bot messages survive a restart", async () => {
  await stopServer();
  await startServer();
  const back = await join(ROOM, "Conor", "room-password");
  const bots = back.joined.messages.filter((m) => m.bot);
  assert.ok(bots.some((m) => m.text === "Plain note"));
  await back.close();
});

test("parsing NOTIFY_TOKENS", () => {
  const tokens = parseNotifyTokens(` Work-Notifications=${"a".repeat(32)} , bad, short=abc, x=sha256:zz, `);
  assert.deepEqual([...tokens.keys()], ["work-notifications"]);
  assert.equal(tokenAllows(tokens, "work-notifications", "a".repeat(32)), true);
  assert.equal(tokenAllows(tokens, "work-notifications", "b".repeat(32)), false);
  assert.equal(tokenAllows(tokens, "other", "a".repeat(32)), false);
  assert.equal(tokenAllows(new Map(), "work-notifications", ""), false);
});

test("building the message text", () => {
  const limits = { maxText: 4000, maxName: 24 };
  assert.deepEqual(buildNotification({ text: " hi " }, limits), { text: "hi", name: "Notifier" });
  assert.deepEqual(buildNotification({ title: "Done" }, limits), { text: "Done", name: "Notifier" });
  assert.throws(() => buildNotification({ link: "https://x.test" }, limits));
  assert.throws(() => buildNotification([], limits));
});
