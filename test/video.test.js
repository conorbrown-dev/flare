// Video uploads: sending, playing back, limits and clean-up. Run with `npm test`.
import { test, before, after } from "node:test";
import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { randomUUID } from "node:crypto";
import fs from "node:fs";
import WebSocket from "ws";
import os from "node:os";
import path from "node:path";
import { sniffVideo } from "../server/videos.js";
import { messageNotification } from "../server/push.js";

const PORT = 3993;
const BASE = `http://localhost:${PORT}`;
const DATABASE_FILE = path.join(os.tmpdir(), `flare-video-${randomUUID()}.db`);
const VIDEO_DIR = `${DATABASE_FILE}-videos`;
let proc;

function startServer() {
  proc = spawn(process.execPath, ["server/index.js"], {
    // 1 MB per video and 2.5 MB per room keep the test files small.
    env: { ...process.env, PORT: String(PORT), GIPHY_API_KEY: "", TRANSLATOR: "mock", DATABASE_FILE, VIDEO_MAX_MB: "1", VIDEO_ROOM_MB: "2.5" },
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

async function client(clientId = randomUUID(), headers = {}) {
  const ws = new WebSocket(`ws://localhost:${PORT}/ws`, { headers });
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

const room = () => `vid-${randomUUID().slice(0, 8)}`;

/** A small fake MP4: an "ftyp" box, then filler. Enough for Flare's check of the first bytes. */
function mp4(size = 2048, brand = "isom") {
  const b = Buffer.alloc(size, 7);
  b.writeUInt32BE(24, 0);
  b.write("ftyp", 4, "latin1");
  b.write(brand, 8, "latin1");
  return b;
}
const webm = (size = 2048) => Buffer.concat([Buffer.from([0x1a, 0x45, 0xdf, 0xa3, 0x9f, 0x42, 0x86, 0x81, 0x01, 0x42, 0x82, 0x84]), Buffer.from("webm"), Buffer.alloc(size, 3)]);

function upload(roomName, clientId, body, { query = "w=1280&h=720&d=4.5", headers = {} } = {}) {
  return fetch(`${BASE}/api/rooms/${roomName}/videos?${query}`, {
    method: "POST",
    headers: { "content-type": "video/mp4", "x-flare-client": clientId, ...headers },
    body,
  });
}

/** Joins, uploads and sends a video; returns the posted message. */
async function sendVideo(c, roomName, body = mp4(), text) {
  const r = await upload(roomName, c.clientId, body);
  assert.equal(r.status, 201, await r.clone().text());
  const { id } = await r.json();
  c.send({ type: "send", kind: "video", src: id, text, tempId: randomUUID() });
  return (await c.next("message", "error")).message;
}

test("first bytes decide what's a video", () => {
  assert.deepEqual(sniffVideo(mp4()), { ext: "mp4" });
  assert.deepEqual(sniffVideo(mp4(64, "qt  ")), { ext: "mov" });
  assert.deepEqual(sniffVideo(webm()), { ext: "webm" });
  assert.equal(sniffVideo(mp4(64, "heic")), null, "an iPhone photo isn't a video");
  assert.equal(sniffVideo(mp4(64, "M4A ")), null, "nor is music");
  assert.equal(sniffVideo(Buffer.from("<html><script>alert(1)</script></html>")), null);
  assert.equal(sniffVideo(Buffer.from([0x1a, 0x45, 0xdf, 0xa3, ...Buffer.alloc(60), ...Buffer.from("matroska")])), null);
});

test("someone in the room uploads a video, sends it, and everyone can play it", async () => {
  const name = room();
  const a = await client(); const b = await client();
  await a.join(name, "Ann"); await b.join(name, "Ben");
  assert.equal((await (await fetch(`${BASE}/api/config`)).json()).videoMaxBytes, 1024 * 1024);
  const body = mp4(5000);
  const msg = await sendVideo(a, name, body, "look at this");
  assert.equal(msg.kind, "video");
  assert.equal(msg.text, "look at this");
  assert.match(msg.src, /^\/api\/videos\/[0-9a-f]{32}$/);
  assert.deepEqual(msg.media, { size: 5000, width: 1280, height: 720, duration: 4.5 });
  assert.equal((await b.next("message")).message.src, msg.src, "Ben gets it live");

  const whole = await fetch(`${BASE}${msg.src}`);
  assert.equal(whole.status, 200);
  assert.equal(whole.headers.get("content-type"), "video/mp4");
  assert.equal(whole.headers.get("accept-ranges"), "bytes");
  assert.equal(whole.headers.get("x-content-type-options"), "nosniff");
  assert.deepEqual(Buffer.from(await whole.arrayBuffer()), body);

  // Phones ask for pieces of the file to play and seek.
  const part = await fetch(`${BASE}${msg.src}`, { headers: { range: "bytes=100-199" } });
  assert.equal(part.status, 206);
  assert.equal(part.headers.get("content-range"), "bytes 100-199/5000");
  assert.deepEqual(Buffer.from(await part.arrayBuffer()), body.subarray(100, 200));
  const open = await fetch(`${BASE}${msg.src}`, { headers: { range: "bytes=4990-" } });
  assert.equal(open.status, 206);
  assert.equal((await open.arrayBuffer()).byteLength, 10);
  const tail = await fetch(`${BASE}${msg.src}`, { headers: { range: "bytes=-20" } });
  assert.equal(tail.headers.get("content-range"), "bytes 4980-4999/5000");
  assert.equal((await fetch(`${BASE}${msg.src}`, { headers: { range: "bytes=9000-" } })).status, 416);

  // A latecomer sees it in the history, and the lock-screen text says what it is.
  const c = await client();
  const joined = await c.join(name, "Cat");
  assert.equal(joined.messages.at(-1).src, msg.src);
  assert.equal(messageNotification(name, { ...msg, text: undefined }).body, "🎬 sent a video");
  assert.equal(messageNotification(name, msg).body, "🎬 look at this");
  await Promise.all([a, b, c].map((x) => x.close()));
});

test("WebM and iPhone (QuickTime) videos are accepted and served so browsers can play them", async () => {
  const name = room();
  const a = await client();
  await a.join(name, "Ann");
  const w = await sendVideo(a, name, webm());
  assert.equal((await fetch(`${BASE}${w.src}`)).headers.get("content-type"), "video/webm");
  const q = await sendVideo(a, name, mp4(3000, "qt  "));
  assert.equal((await fetch(`${BASE}${q.src}`)).headers.get("content-type"), "video/mp4");
  await a.close();
});

test("uploads are refused when they aren't videos, are too big, or come from outside the room", async () => {
  const name = room();
  const a = await client();
  await a.join(name, "Ann");
  const notVideo = await upload(name, a.clientId, Buffer.from("<html>hello</html>".repeat(10)));
  assert.equal(notVideo.status, 415);
  assert.match((await notVideo.json()).error, /isn't a video/);
  const big = await upload(name, a.clientId, mp4(1024 * 1024 + 1)).catch(() => null);
  if (big) assert.equal(big.status, 413);
  // Someone not in the room, a room that doesn't exist, and another site's page.
  assert.equal((await upload(name, randomUUID(), mp4())).status, 403);
  assert.equal((await upload("no-such-room-here", a.clientId, mp4())).status, 404);
  assert.equal((await upload(name, a.clientId, mp4(), { headers: { origin: "https://evil.example" } })).status, 403);
  // Only POST.
  assert.equal((await fetch(`${BASE}/api/rooms/${name}/videos`)).status, 405);
  // Nothing was kept from the refused uploads.
  const files = fs.readdirSync(VIDEO_DIR).filter((f) => !f.startsWith("."));
  for (const f of files) assert.match(f, /^[0-9a-f]{32}\.(mp4|mov|webm)$/);
  await a.close();
});

test("an upload can only be sent once, by its uploader, in its room", async () => {
  const name = room(); const other = room();
  const a = await client(); const b = await client(); const a2 = await client(a.clientId);
  await a.join(name, "Ann"); await b.join(name, "Ben"); await a2.join(other, "Ann");
  const { id } = await (await upload(name, a.clientId, mp4())).json();
  b.send({ type: "send", kind: "video", src: id, tempId: "t1" });
  assert.match((await b.next("error")).message, /upload has run out/, "Ben can't send Ann's upload");
  a2.send({ type: "send", kind: "video", src: id, tempId: "t2" });
  assert.match((await a2.next("error")).message, /upload has run out/, "nor can Ann in another room");
  a.send({ type: "send", kind: "video", src: id, tempId: "t3" });
  assert.equal((await a.next("message")).message.kind, "video");
  await b.next("message");
  a.send({ type: "send", kind: "video", src: id, tempId: "t4" });
  assert.match((await a.next("error")).message, /upload has run out/, "a second message can't reuse it");
  a.send({ type: "send", kind: "video", src: "/etc/passwd", tempId: "t5" });
  assert.equal((await a.next("error")).code, "not_found");
  await Promise.all([a, b, a2].map((x) => x.close()));
});

test("a password room's videos play only on devices signed in to it", async () => {
  const name = room();
  // Get a device cookie the way a browser does, then use it on the WebSocket.
  const info = await fetch(`${BASE}/api/rooms/${name}`);
  const cookie = info.headers.get("set-cookie").split(";")[0];
  const a = await client(randomUUID(), { cookie });
  await a.join(name, "Ann", { password: "hunter2" });
  const r = await upload(name, a.clientId, mp4(), { headers: { cookie } });
  assert.equal(r.status, 201);
  a.send({ type: "send", kind: "video", src: (await r.json()).id, tempId: "t1" });
  const msg = (await a.next("message")).message;
  assert.equal((await fetch(`${BASE}${msg.src}`, { headers: { cookie } })).status, 200);
  assert.equal((await fetch(`${BASE}${msg.src}`)).status, 403, "no sign-in, no video");
  // Uploading needs the signed-in device too, not just the client id.
  assert.equal((await upload(name, a.clientId, mp4())).status, 403);
  await a.close();
});

test("deleting a video's message deletes the file", async () => {
  const name = room();
  const a = await client();
  await a.join(name, "Ann");
  const msg = await sendVideo(a, name);
  const file = path.join(VIDEO_DIR, `${msg.src.split("/").pop()}.mp4`);
  assert.ok(fs.existsSync(file));
  a.send({ type: "delete", id: msg.id });
  await a.next("message_deleted");
  await new Promise((r) => setTimeout(r, 100));
  assert.equal(fs.existsSync(file), false);
  assert.equal((await fetch(`${BASE}${msg.src}`)).status, 404);
  await a.close();
});

test("a room keeps its newest videos within its limit; older ones are removed", async () => {
  const name = room();
  const a = await client();
  await a.join(name, "Ann");
  a.send({ type: "send", kind: "text", text: "hello", tempId: "hi" });
  await a.next("message");
  const sent = [];
  for (let i = 0; i < 3; i++) sent.push(await sendVideo(a, name, mp4(1000 * 1000)));
  // 3 MB is past the room's 2.5 MB, so the first video goes; the text message stays.
  await new Promise((r) => setTimeout(r, 100));
  assert.equal((await fetch(`${BASE}${sent[0].src}`)).status, 404);
  assert.equal((await fetch(`${BASE}${sent[2].src}`)).status, 200);
  const b = await client();
  const joined = await b.join(name, "Ben");
  assert.deepEqual(joined.messages.map((m) => m.kind), ["text", "video", "video"]);
  await Promise.all([a, b].map((x) => x.close()));
});

test("videos and uploads survive a restart; deleting the room removes its videos", async () => {
  const name = room();
  const clientId = randomUUID();
  let a = await client(clientId);
  await a.join(name, "Ann");
  const msg = await sendVideo(a, name, mp4(4000), "kept");
  await a.close();
  await stopServer();
  await startServer();
  a = await client(clientId);
  const joined = await a.join(name, "Ann");
  assert.deepEqual(joined.messages.at(-1).media, msg.media);
  assert.equal((await fetch(`${BASE}${msg.src}`)).status, 200);
  a.send({ type: "delete_room" });
  await a.next("room_deleted");
  await new Promise((r) => setTimeout(r, 100));
  assert.equal(fs.existsSync(path.join(VIDEO_DIR, `${msg.src.split("/").pop()}.mp4`)), false);
});
