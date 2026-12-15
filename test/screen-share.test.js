// Run with `npm test`. Screen sharing: the signalling rules, and a real server relaying between three people.
import { test, before, after } from "node:test";
import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { randomUUID } from "node:crypto";
import WebSocket from "ws";
import os from "node:os";
import path from "node:path";
import { cleanRtc, rtcAllowed, rtcBucket, createIceProvider, DEFAULT_ICE_SERVERS, SHARE_LIMITS } from "../server/screenShare.js";

test("cleanRtc keeps only the fields each kind needs", () => {
  assert.deepEqual(cleanRtc({ kind: "watch", sid: "abcd1234", extra: 1 }), { kind: "watch", sid: "abcd1234" });
  assert.deepEqual(cleanRtc({ kind: "offer", sid: "abcd1234", sdp: "v=0" }), { kind: "offer", sid: "abcd1234", sdp: "v=0" });
  assert.deepEqual(
    cleanRtc({ kind: "ice", sid: "abcd1234", candidate: { candidate: "candidate:1", sdpMid: "0", sdpMLineIndex: 0, junk: true } }),
    { kind: "ice", sid: "abcd1234", candidate: { candidate: "candidate:1", sdpMid: "0", sdpMLineIndex: 0 } },
  );
  assert.equal(cleanRtc({ kind: "offer", sid: "abcd1234", sdp: "x".repeat(SHARE_LIMITS.rtcBytes + 1) }), null);
  assert.equal(cleanRtc({ kind: "offer", sid: "abcd1234" }), null);
  assert.equal(cleanRtc({ kind: "watch", sid: "bad sid!" }), null);
  assert.equal(cleanRtc({ kind: "nope", sid: "abcd1234" }), null);
  assert.equal(cleanRtc({ kind: "ice", sid: "abcd1234", candidate: { candidate: "c", sdpMLineIndex: -1 } }), null);
  assert.equal(cleanRtc(null), null);
  assert.equal(cleanRtc([]), null);
});

test("rtcAllowed only lets viewers and sharers talk in the right direction", () => {
  const room = { shares: new Map([["sharer", {}]]) };
  assert.equal(rtcAllowed(room, "viewer", "sharer", "watch"), true);
  assert.equal(rtcAllowed(room, "viewer", "sharer", "answer"), true);
  assert.equal(rtcAllowed(room, "sharer", "viewer", "offer"), true);
  assert.equal(rtcAllowed(room, "sharer", "viewer", "full"), true);
  assert.equal(rtcAllowed(room, "viewer", "sharer", "offer"), false, "a viewer can't send offers");
  assert.equal(rtcAllowed(room, "viewer", "other", "watch"), false, "nobody to watch if they aren't sharing");
  assert.equal(rtcAllowed(room, "sharer", "sharer", "offer"), false);
});

test("rtcBucket allows a burst, then a steady rate", () => {
  let t = 0;
  const take = rtcBucket(t);
  let ok = 0;
  for (let i = 0; i < SHARE_LIMITS.rtcBurst + 20; i++) if (take(t)) ok++;
  assert.equal(ok, SHARE_LIMITS.rtcBurst);
  t += 1000;
  ok = 0;
  for (let i = 0; i < 100; i++) if (take(t)) ok++;
  assert.equal(ok, SHARE_LIMITS.rtcPerSecond);
});

test("ICE servers: STUN only without a TURN key; TURN credentials when Cloudflare answers; STUN if it fails", async () => {
  const none = createIceProvider({});
  assert.equal(none.turn, false);
  assert.deepEqual(none.current(), DEFAULT_ICE_SERVERS);

  let asked;
  const good = createIceProvider({
    turnKeyId: "key1", turnToken: "secret",
    fetchImpl: async (url, opts) => {
      asked = { url, opts };
      return { ok: true, json: async () => ({ iceServers: [{ urls: ["stun:stun.cloudflare.com:3478", "turn:turn.cloudflare.com:3478?transport=udp"], username: "u", credential: "c" }] }) };
    },
  });
  await good.refresh();
  assert.equal(asked.url, "https://rtc.live.cloudflare.com/v1/turn/keys/key1/credentials/generate-ice-servers");
  assert.equal(asked.opts.headers.authorization, "Bearer secret");
  assert.equal(good.current()[0].username, "u");

  const errors = console.error;
  console.error = () => {};
  try {
    const bad = createIceProvider({ turnKeyId: "key1", turnToken: "secret", fetchImpl: async () => ({ ok: false, status: 401 }) });
    await bad.refresh();
    assert.deepEqual(bad.current(), DEFAULT_ICE_SERVERS);
  } finally {
    console.error = errors;
  }
});

// ---- A real server ----

const PORT = 3998;
let proc;

before(async () => {
  proc = spawn(process.execPath, ["server/index.js"], { env: { ...process.env, PORT: String(PORT), GIPHY_API_KEY: "", TRANSLATOR: "mock", TURN_KEY_ID: "", TURN_KEY_API_TOKEN: "", DATABASE_FILE: path.join(os.tmpdir(), `flare-share-test-${randomUUID()}.db`) }, stdio: "pipe" });
  await new Promise((resolve, reject) => {
    proc.stdout.on("data", (d) => d.toString().includes("Flare server") && resolve());
    proc.on("exit", (c) => reject(new Error(`server exited ${c}`)));
  });
});
after(() => proc.kill());

async function client() {
  const clientId = randomUUID();
  const ws = new WebSocket(`ws://localhost:${PORT}/ws`);
  const queue = [];
  const waiters = [];
  ws.on("message", (raw) => {
    const msg = JSON.parse(raw);
    const i = waiters.findIndex((w) => w.match(msg));
    if (i >= 0) waiters.splice(i, 1)[0].resolve(msg);
    else queue.push(msg);
  });
  await new Promise((r) => ws.on("open", r));
  return {
    send: (m) => ws.send(JSON.stringify(m)),
    next(match, label = "message") {
      const i = queue.findIndex(match);
      if (i >= 0) return Promise.resolve(queue.splice(i, 1)[0]);
      return new Promise((resolve, reject) => {
        const waiter = { match, resolve };
        waiters.push(waiter);
        setTimeout(() => {
          const j = waiters.indexOf(waiter);
          if (j >= 0) { waiters.splice(j, 1); reject(new Error(`timed out waiting for ${label}`)); }
        }, 2000);
      });
    },
    nothing(match, ms = 300) {
      return new Promise((resolve, reject) => setTimeout(() => (queue.some(match) ? reject(new Error("unexpected message")) : resolve()), ms));
    },
    async join(room, name, password) {
      this.send({ type: "join", room, name, password, clientId });
      return this.next((m) => m.type === "joined" || m.type === "error", "joined");
    },
    close: () => new Promise((r) => { ws.on("close", r); ws.close(); }),
  };
}

const type = (t) => (m) => m.type === t;

test("sharing: everyone sees who shares, signalling reaches only the two people involved", async () => {
  const room = `share-${randomUUID().slice(0, 8)}`;
  const ann = await client(), ben = await client(), cal = await client();
  const ja = await ann.join(room, "Ann", "pw1");
  assert.ok(ja.connId);
  assert.deepEqual(ja.shares, []);
  assert.ok(Array.isArray(ja.iceServers) && ja.iceServers.length);
  const jb = await ben.join(room, "Ben", "pw1");
  const jc = await cal.join(room, "Cal", "pw1");

  ann.send({ type: "share_start" });
  for (const c of [ann, ben, cal]) {
    const s = await c.next((m) => m.type === "shares" && m.event?.kind === "start", "share start");
    assert.equal(s.shares.length, 1);
    assert.equal(s.shares[0].connId, ja.connId);
    assert.equal(s.shares[0].name, "Ann");
  }

  // Ben asks to watch; only Ann hears it, and it says it came from Ben.
  ben.send({ type: "rtc", to: ja.connId, data: { kind: "watch", sid: "sess1234" } });
  const w = await ann.next(type("rtc"), "watch");
  assert.deepEqual(w, { type: "rtc", from: jb.connId, data: { kind: "watch", sid: "sess1234" } });
  await cal.nothing(type("rtc"));

  // Ann answers with an offer; extra fields are dropped.
  ann.send({ type: "rtc", to: jb.connId, data: { kind: "offer", sid: "sess1234", sdp: "v=0", sneaky: "x" } });
  const o = await ben.next(type("rtc"), "offer");
  assert.deepEqual(o.data, { kind: "offer", sid: "sess1234", sdp: "v=0" });

  // Ben can't ask Cal to share (Cal isn't sharing): he gets a bye back instead.
  ben.send({ type: "rtc", to: jc.connId, data: { kind: "watch", sid: "sess9999" } });
  const bounced = await ben.next(type("rtc"), "bounce");
  assert.equal(bounced.data.kind, "bye");

  // Ben leaves the room: Ann (the sharer) is told so she can drop his connection.
  await ben.close();
  const gone = await ann.next(type("peer_left"), "peer_left");
  assert.equal(gone.connId, jb.connId);

  ann.send({ type: "share_stop" });
  const stop = await cal.next((m) => m.type === "shares" && m.event?.kind === "stop", "share stop");
  assert.deepEqual(stop.shares, []);
  await ann.close(); await cal.close();
});

test("sharing: a closed tab ends its share, and someone outside the room can't reach a sharer", async () => {
  const room = `share-${randomUUID().slice(0, 8)}`;
  const other = `share-${randomUUID().slice(0, 8)}`;
  const ann = await client(), ben = await client(), eve = await client();
  const ja = await ann.join(room, "Ann", "secret");
  await ben.join(room, "Ben", "secret");
  const wrong = await eve.join(room, "Eve", "guess");
  assert.equal(wrong.type, "error", "wrong password can't get in to watch");
  await eve.join(other, "Eve");

  ann.send({ type: "share_start" });
  await ben.next((m) => m.type === "shares" && m.event?.kind === "start", "share start");

  eve.send({ type: "rtc", to: ja.connId, data: { kind: "watch", sid: "evil1234" } });
  const bounced = await eve.next(type("rtc"), "bounce");
  assert.equal(bounced.data.kind, "bye");
  await ann.nothing(type("rtc"));

  await ann.close();
  const ended = await ben.next((m) => m.type === "shares" && m.shares.length === 0, "share ended");
  assert.ok(["drop", "stop"].includes(ended.event.kind));
  await ben.close(); await eve.close();
});

test("sharing: at most three shares at once in a room", async () => {
  const room = `share-${randomUUID().slice(0, 8)}`;
  const people = await Promise.all([1, 2, 3, 4].map(() => client()));
  for (const [i, p] of people.entries()) await p.join(room, `P${i}`);
  for (const p of people.slice(0, 3)) {
    p.send({ type: "share_start" });
    await p.next((m) => m.type === "shares" && m.event?.kind === "start", "start");
  }
  people[3].send({ type: "share_start" });
  const err = await people[3].next(type("error"), "limit error");
  assert.equal(err.request, "share_start");
  for (const p of people) await p.close();
});
