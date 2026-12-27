// Changing your name in a room. Run with `npm test`.
import { test, before, after } from "node:test";
import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { randomUUID } from "node:crypto";
import WebSocket from "ws";
import os from "node:os";
import path from "node:path";

const PORT = 3994;
const DATABASE_FILE = path.join(os.tmpdir(), `flare-rename-${randomUUID()}.db`);
let proc;

function startServer() {
  proc = spawn(process.execPath, ["server/index.js"], { env: { ...process.env, PORT: String(PORT), GIPHY_API_KEY: "", TRANSLATOR: "mock", DATABASE_FILE }, stdio: "pipe" });
  return new Promise((resolve, reject) => {
    proc.stdout.on("data", (d) => d.toString().includes("Flare server") && resolve());
    proc.on("exit", (c) => reject(new Error(`server exited ${c}`)));
  });
}
const stopServer = () => new Promise((r) => { if (proc.exitCode !== null) return r(); proc.on("exit", r); proc.kill("SIGTERM"); });

before(startServer);
after(stopServer);

/** A test client that queues every server message so tests can await them in order. */
async function client(clientId = randomUUID()) {
  const ws = new WebSocket(`ws://localhost:${PORT}/ws`);
  const queue = [];
  const waiters = [];
  ws.on("message", (raw) => {
    const msg = JSON.parse(raw);
    const i = waiters.findIndex((w) => w.match(msg));
    if (i >= 0) waiters.splice(i, 1)[0].resolve(msg);
    else queue.push(msg);
  });
  await new Promise((r, j) => { ws.on("open", r); ws.on("error", j); });
  return {
    ws, clientId, queue,
    send: (m) => ws.send(JSON.stringify(m)),
    next(...types) {
      const match = (m) => types.includes(m.type);
      const i = queue.findIndex(match);
      if (i >= 0) return Promise.resolve(queue.splice(i, 1)[0]);
      return new Promise((resolve, reject) => {
        const waiter = { match, resolve };
        waiters.push(waiter);
        setTimeout(() => {
          const k = waiters.indexOf(waiter);
          if (k >= 0) { waiters.splice(k, 1); reject(new Error(`timed out waiting for ${types.join("|")}`)); }
        }, 2000);
      });
    },
    async join(room, name, extra = {}) {
      this.send({ type: "join", room, name, clientId, ...extra });
      return this.next("joined", "error");
    },
    close: () => new Promise((r) => { ws.on("close", r); ws.close(); }),
  };
}

const room = () => `rename-${randomUUID().slice(0, 8)}`;

test("changing your name: everyone hears, and your messages and reactions show the new name", async () => {
  const name = room();
  const a = await client();
  const ja = await a.join(name, "Ann");
  a.send({ type: "send", tempId: "t1", kind: "text", text: "hello" });
  const hello = (await a.next("message")).message;
  const b = await client();
  await b.join(name, "Ben");
  b.send({ type: "send", tempId: "t2", kind: "text", text: "hi Ann" });
  const hi = (await b.next("message")).message;
  await a.next("message");
  a.send({ type: "react", id: hi.id, emoji: "👍" });
  await a.next("message_updated");
  await b.next("message_updated");

  a.send({ type: "set_name", name: "  Annie   Lee " });
  const ra = await a.next("renamed");
  const rb = await b.next("renamed");
  assert.equal(ra.name, "Annie Lee", "spaces are squeezed");
  assert.equal(ra.old, "Ann");
  assert.equal(rb.authorId, ja.you.authorId);
  assert.equal(rb.members.find((m) => m.authorId === ja.you.authorId).name, "Annie Lee");

  // New messages use it.
  a.send({ type: "send", tempId: "t3", kind: "text", text: "new name" });
  assert.equal((await a.next("message")).message.name, "Annie Lee");

  // History shows it too (seen by someone joining later).
  const c = await client();
  const jc = await c.join(name, "Cat");
  const mine = jc.messages.filter((m) => m.authorId === ja.you.authorId);
  assert.equal(mine.length, 2);
  assert.ok(mine.every((m) => m.name === "Annie Lee"));
  assert.equal(jc.messages.find((m) => m.id === hello.id).name, "Annie Lee");
  const thumbs = jc.messages.find((m) => m.id === hi.id).reactions[0].users;
  assert.deepEqual(thumbs, [{ authorId: ja.you.authorId, name: "Annie Lee" }]);
  assert.equal(jc.messages.find((m) => m.id === hi.id).name, "Ben", "other people's messages keep their names");
  await a.close(); await b.close(); await c.close();
});

test("a name someone here has, or one on another person's messages, is taken", async () => {
  const name = room();
  const a = await client();
  await a.join(name, "Ann");
  a.send({ type: "send", tempId: "t1", kind: "text", text: "hello" });
  await a.next("message");
  const b = await client();
  await b.join(name, "Ben");

  b.send({ type: "set_name", name: "ann" });
  const here = await b.next("error");
  assert.equal(here.code, "name_taken");
  assert.equal(here.request, "set_name");
  assert.match(here.message, /Ann/);

  // Ann leaves, but her message is still in the room: Ben still can't take her name.
  await a.close();
  await b.next("members", "presence");
  b.send({ type: "set_name", name: "ANN" });
  const history = await b.next("error");
  assert.equal(history.code, "name_taken");
  assert.match(history.message, /messages/);

  // Too long, or empty.
  b.send({ type: "set_name", name: "x".repeat(25) });
  assert.equal((await b.next("error")).code, "invalid");
  b.send({ type: "set_name", name: "   " });
  assert.equal((await b.next("error")).code, "invalid");

  // Changing only the capitals of your own name is fine.
  b.send({ type: "set_name", name: "BEN" });
  const caps = await b.next("renamed");
  assert.equal(caps.name, "BEN");
  assert.equal(caps.old, "Ben");

  // The same name again changes nothing (no "is now" for the room).
  b.send({ type: "set_name", name: "BEN" });
  const same = await b.next("renamed");
  assert.equal(same.old, same.name);
  await b.close();
});

test("the room's owner keeps the room after changing name", async () => {
  const name = room();
  const a = await client();
  await a.join(name, "Ann");
  a.send({ type: "set_name", name: "Ana" });
  await a.next("renamed");
  a.send({ type: "set_background", src: null });
  assert.equal((await a.next("room_updated", "error")).type, "room_updated");
  await a.close();
  const again = await client(a.clientId);
  const j = await again.join(name, "Ana");
  assert.equal(j.you.isOwner, true);
  assert.equal(j.you.name, "Ana");
  await again.close();
});

test("coming back with a name changed elsewhere renames your older messages here", async () => {
  const name = room();
  const a = await client();
  const ja = await a.join(name, "Ann");
  a.send({ type: "send", tempId: "t1", kind: "text", text: "hello" });
  await a.next("message");
  await a.close();
  const b = await client();
  await b.join(name, "Ben");

  // Same browser (same client id), new name picked in another room.
  const a2 = await client(a.clientId);
  const j2 = await a2.join(name, "Anna");
  assert.equal(j2.messages.find((m) => m.authorId === ja.you.authorId).name, "Anna");
  const seen = await b.next("renamed");
  assert.equal(seen.old, "Ann");
  assert.equal(seen.name, "Anna");

  // Rejoining with the same name says nothing.
  await a2.close();
  await b.next("members", "presence");
  const a3 = await client(a.clientId);
  await a3.join(name, "Anna");
  await new Promise((r) => setTimeout(r, 150));
  assert.ok(!b.queue.some((m) => m.type === "renamed"));
  await a3.close(); await b.close();
});

test("a new name is saved: history keeps it after a restart", async () => {
  const name = room();
  const a = await client();
  const ja = await a.join(name, "Ann");
  a.send({ type: "send", tempId: "t1", kind: "text", text: "hello" });
  await a.next("message");
  a.send({ type: "set_name", name: "Annabel" });
  await a.next("renamed");
  await a.close();

  await stopServer();
  await startServer();

  const b = await client();
  const jb = await b.join(name, "Ben");
  assert.equal(jb.messages.find((m) => m.authorId === ja.you.authorId).name, "Annabel");
  await b.close();
});
