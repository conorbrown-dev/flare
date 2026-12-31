// Web Push: encryption, VAPID signing, and pushes sent by the real server to a fake push service.
import { test, before, after } from "node:test";
import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import http from "node:http";
import crypto, { randomUUID } from "node:crypto";
import os from "node:os";
import path from "node:path";
import WebSocket from "ws";
import { encryptPayload, generateVapidKeys, loadVapid, vapidAuthorization, cleanSubscription, messageNotification } from "../server/push.js";

const b64 = (s) => Buffer.from(s, "base64url");

// ---------- Unit tests ----------

test("encryption matches the example in RFC 8291", () => {
  const out = encryptPayload(
    b64("V2hlbiBJIGdyb3cgdXAsIEkgd2FudCB0byBiZSBhIHdhdGVybWVsb24"),
    { p256dh: "BCVxsr7N_eNgVRqvHtD0zTZsEc6-VV-JvLexhqUzORcxaOzi6-AYWXvTBHm4bjyPjs7Vd8pZGH6SRpkNtoIAiw4", auth: "BTBZMqHH6r4Tts7J_aSIgg" },
    { salt: b64("DGv6ra1nlYgDCS1FRnbzlw"), senderPrivateKey: b64("yfWPiYE-n46HLnH0KqZOF1fJJU3MYrct3AELtAQ-oRw") },
  );
  assert.equal(out.toString("base64url"),
    "DGv6ra1nlYgDCS1FRnbzlwAAEABBBP4z9KsN6nGRTbVYI_c7VJSPQTBtkgcy27mlmlMoZIIgDll6e3vCYLocInmYWAmS6TlzAC8wEqKK6PBru3jl7A_yl95bQpu6cVPTpK4Mqgkf1CXztLVBSt2Ks3oZwbuwXPXLWyouBWLVWGNWQexSgSxsj_Qulcy4a-fN");
});

/** A pretend browser: its push keys, and a way to read what it receives. */
function fakeDevice(endpoint) {
  const ecdh = crypto.createECDH("prime256v1");
  ecdh.generateKeys();
  const auth = crypto.randomBytes(16);
  return {
    subscription: { endpoint, keys: { p256dh: ecdh.getPublicKey().toString("base64url"), auth: auth.toString("base64url") } },
    // RFC 8291 decryption, written separately from the server's encryption.
    decrypt(body) {
      const salt = body.subarray(0, 16);
      const idLen = body[20];
      const asPublic = body.subarray(21, 21 + idLen);
      const shared = ecdh.computeSecret(asPublic);
      const prkKey = crypto.createHmac("sha256", auth).update(shared).digest();
      const ikm = crypto.createHmac("sha256", prkKey).update(Buffer.concat([Buffer.from("WebPush: info\0"), ecdh.getPublicKey(), asPublic, Buffer.from([1])])).digest();
      const prk = crypto.createHmac("sha256", salt).update(ikm).digest();
      const cek = crypto.createHmac("sha256", prk).update(Buffer.from("Content-Encoding: aes128gcm\0\x01")).digest().subarray(0, 16);
      const nonce = crypto.createHmac("sha256", prk).update(Buffer.from("Content-Encoding: nonce\0\x01")).digest().subarray(0, 12);
      const data = body.subarray(21 + idLen);
      const d = crypto.createDecipheriv("aes-128-gcm", cek, nonce);
      d.setAuthTag(data.subarray(-16));
      const plain = Buffer.concat([d.update(data.subarray(0, -16)), d.final()]);
      assert.equal(plain.at(-1), 2, "last-record delimiter");
      return JSON.parse(plain.subarray(0, -1).toString("utf8"));
    },
  };
}

test("encrypted payloads decrypt on the receiving side", () => {
  const device = fakeDevice("https://fcm.googleapis.com/fcm/send/abc");
  const sub = cleanSubscription(device.subscription);
  const body = encryptPayload(JSON.stringify({ title: "Hi ✨", body: "x".repeat(500) }), sub);
  assert.deepEqual(device.decrypt(body), { title: "Hi ✨", body: "x".repeat(500) });
});

/** Checks a VAPID Authorization header and returns its claims. */
function verifyVapid(header, publicKey) {
  const m = /^vapid t=([^,]+), k=(.+)$/.exec(header ?? "");
  assert.ok(m, `vapid header: ${header}`);
  assert.equal(m[2], publicKey);
  const [h, c, sig] = m[1].split(".");
  const pub = b64(publicKey);
  const key = crypto.createPublicKey({ format: "jwk", key: { kty: "EC", crv: "P-256", x: pub.subarray(1, 33).toString("base64url"), y: pub.subarray(33).toString("base64url") } });
  assert.ok(crypto.verify("sha256", Buffer.from(`${h}.${c}`), { key, dsaEncoding: "ieee-p1363" }, b64(sig)), "signature verifies");
  assert.deepEqual(JSON.parse(b64(h)), { typ: "JWT", alg: "ES256" });
  return JSON.parse(b64(c));
}

test("VAPID header is a valid ES256 token for the push service's origin", () => {
  const keys = generateVapidKeys();
  const vapid = loadVapid({ ...keys, subject: "https://flare.example" });
  const now = Date.now();
  const claims = verifyVapid(vapidAuthorization(vapid, "https://web.push.apple.com/QGuQ/abc", now), keys.publicKey);
  assert.equal(claims.aud, "https://web.push.apple.com");
  assert.equal(claims.sub, "https://flare.example");
  assert.ok(claims.exp > now / 1000 && claims.exp <= now / 1000 + 24 * 3600);
});

test("VAPID settings are checked", () => {
  const a = generateVapidKeys(), b = generateVapidKeys();
  assert.equal(loadVapid({}), null);
  assert.throws(() => loadVapid({ publicKey: a.publicKey, privateKey: b.privateKey, subject: "https://x.example" }), /doesn't match/);
  assert.throws(() => loadVapid({ ...a, subject: "nope" }), /VAPID_SUBJECT/);
  assert.throws(() => loadVapid({ publicKey: "short", privateKey: a.privateKey, subject: "https://x.example" }), /key pair/);
});

test("only real push services are accepted as endpoints", () => {
  const keys = fakeDevice("").subscription.keys;
  for (const ok of ["https://fcm.googleapis.com/fcm/send/x", "https://web.push.apple.com/abc", "https://updates.push.services.mozilla.com/wpush/v2/x", "https://wns2-par02p.notify.windows.com/w/?token=x"]) {
    assert.ok(cleanSubscription({ endpoint: ok, keys }), ok);
  }
  for (const bad of ["http://fcm.googleapis.com/x", "https://evil.example/x", "https://fcm.googleapis.com.evil.example/x", "https://user:pw@fcm.googleapis.com/x", "https://localhost/x", "not a url"]) {
    assert.equal(cleanSubscription({ endpoint: bad, keys }), null, bad);
  }
  assert.equal(cleanSubscription({ endpoint: "https://fcm.googleapis.com/x", keys: { p256dh: "AAAA", auth: keys.auth } }), null);
  assert.equal(cleanSubscription({ endpoint: "https://fcm.googleapis.com/x", keys: { p256dh: keys.p256dh, auth: "AAAA" } }), null);
  assert.equal(cleanSubscription(null), null);
  assert.ok(cleanSubscription({ endpoint: "http://127.0.0.1:1/x", keys }, ["127.0.0.1"]), "test hosts allowed when listed");
});

test("notification text for messages, images and GIFs", () => {
  assert.deepEqual(messageNotification("dev", { name: "Ana", kind: "text", text: "hello" }), { title: "Ana · #dev", body: "hello", tag: "room-dev", url: "/dev" });
  assert.deepEqual(messageNotification("dev", { name: "Ana", kind: "text", text: "hi", channel: "main" }), { title: "Ana · #dev", body: "hi", tag: "room-dev", url: "/dev" });
  assert.deepEqual(messageNotification("dev", { name: "Ana", kind: "text", text: "hi", channel: "builds" }, "Builds"), { title: "Ana · #dev › Builds", body: "hi", tag: "room-dev-builds", url: "/dev/builds" });
  assert.equal(messageNotification("dev", { name: "Ana", kind: "gif", src: "x" }).body, "sent a GIF");
  assert.equal(messageNotification("dev", { name: "Ana", kind: "image", src: "x" }).body, "📷 sent an image");
  assert.equal(messageNotification("dev", { name: "Ana", kind: "text", text: "y".repeat(1000) }).body.length, 240);
});

// ---------- The real server, pushing to a fake push service ----------

const PORT = 3996;
const BASE = `http://localhost:${PORT}`;
const VAPID = generateVapidKeys();
const AGENT_ROOM = `pushbot-${randomUUID().slice(0, 8)}`;
const AGENT_TOKEN = crypto.randomBytes(32).toString("hex");
let proc;
let pushService;
let pushBase;
const received = []; // { path, headers, body }
const pushWaiters = [];
const statusFor = new Map(); // path -> status the fake service answers with

before(async () => {
  pushService = http.createServer((req, res) => {
    const chunks = [];
    req.on("data", (c) => chunks.push(c));
    req.on("end", () => {
      const entry = { path: req.url, headers: req.headers, body: Buffer.concat(chunks) };
      received.push(entry);
      for (const w of [...pushWaiters]) if (w.match(entry)) { pushWaiters.splice(pushWaiters.indexOf(w), 1); w.resolve(entry); }
      res.writeHead(statusFor.get(req.url) ?? 201);
      res.end();
    });
  });
  await new Promise((r) => pushService.listen(0, "127.0.0.1", r));
  pushBase = `http://127.0.0.1:${pushService.address().port}`;

  proc = spawn(process.execPath, ["--disable-warning=ExperimentalWarning", "server/index.js"], {
    env: {
      ...process.env, PORT: String(PORT), GIPHY_API_KEY: "", TRANSLATOR: "mock",
      DATABASE_FILE: path.join(os.tmpdir(), `flare-push-${randomUUID()}.db`),
      VAPID_PUBLIC_KEY: VAPID.publicKey, VAPID_PRIVATE_KEY: VAPID.privateKey, VAPID_SUBJECT: "https://flare.example",
      PUSH_TEST_HOSTS: "127.0.0.1", NOTIFY_TOKENS: `${AGENT_ROOM}=${AGENT_TOKEN}`, PUSH_LOOKING_FRESH_MS: "1500",
    },
    stdio: "pipe",
  });
  await new Promise((resolve, reject) => {
    proc.stdout.on("data", (d) => d.toString().includes("Flare server") && resolve());
    proc.on("exit", (c) => reject(new Error(`server exited ${c}`)));
  });
});
after(() => { proc.kill(); pushService.close(); });

/** Waits for the fake push service to get a push at `path`; rejects after `ms`. */
function nextPush(path, ms = 2000) {
  const i = received.findIndex((e) => e.path === path);
  if (i >= 0) return Promise.resolve(received.splice(i, 1)[0]);
  return new Promise((resolve, reject) => {
    const w = { match: (e) => e.path === path, resolve: (e) => { received.splice(received.indexOf(e), 1); resolve(e); } };
    pushWaiters.push(w);
    setTimeout(() => { const j = pushWaiters.indexOf(w); if (j >= 0) { pushWaiters.splice(j, 1); reject(new Error(`no push to ${path}`)); } }, ms);
  });
}
const noPush = async (path, ms = 400) => {
  await assert.rejects(nextPush(path, ms), /no push/);
};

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
  await new Promise((r) => ws.on("open", r));
  return {
    ws,
    send: (m) => ws.send(JSON.stringify(m)),
    next(...types) {
      const match = (m) => types.includes(m.type);
      const i = queue.findIndex(match);
      if (i >= 0) return Promise.resolve(queue.splice(i, 1)[0]);
      return new Promise((resolve, reject) => {
        const waiter = { match, resolve };
        waiters.push(waiter);
        setTimeout(() => { const j = waiters.indexOf(waiter); if (j >= 0) { waiters.splice(j, 1); reject(new Error(`timed out waiting for ${types}`)); } }, 2000);
      });
    },
    async join(room, name, announce) {
      this.send({ type: "join", room, name, clientId, announce });
      return this.next("joined", "error");
    },
    close: () => new Promise((r) => { ws.on("close", r); ws.close(); }),
  };
}

test("/api/config gives the browser the server's push key", async () => {
  const c = await (await fetch(`${BASE}/api/config`)).json();
  assert.equal(c.pushKey, VAPID.publicKey);
});

test("a new message is pushed to other people's devices, encrypted and signed", async () => {
  const room = `push-${randomUUID().slice(0, 8)}`;
  const ana = await client(), ben = await client();
  await ana.join(room, "Ana");
  await ben.join(room, "Ben");
  const anaPhone = fakeDevice(`${pushBase}/ana-${room}`);
  const benPhone = fakeDevice(`${pushBase}/ben-${room}`);
  ana.send({ type: "push_subscribe", subscription: anaPhone.subscription, looking: false });
  assert.equal((await ana.next("push_subscribed", "error")).type, "push_subscribed");
  ben.send({ type: "push_subscribe", subscription: benPhone.subscription, looking: false });
  assert.equal((await ben.next("push_subscribed", "error")).type, "push_subscribed");

  ana.send({ type: "send", tempId: "t1", kind: "text", text: "dinner at 7?" });
  const push = await nextPush(`/ben-${room}`);
  assert.equal(push.headers["content-encoding"], "aes128gcm");
  assert.equal(push.headers.ttl, "86400");
  const claims = verifyVapid(push.headers.authorization, VAPID.publicKey);
  assert.equal(claims.aud, pushBase);
  assert.equal(claims.sub, "https://flare.example");
  assert.deepEqual(benPhone.decrypt(push.body), { title: `Ana · #${room}`, body: "dinner at 7?", tag: `room-${room}`, url: `/${room}` });
  await noPush(`/ana-${room}`); // not to the sender's own phone

  // Ben is looking at the chat: no push. Not looking any more: pushes again.
  ben.send({ type: "looking", looking: true });
  ana.send({ type: "send", tempId: "t2", kind: "text", text: "you there?" });
  await ben.next("message");
  await noPush(`/ben-${room}`);
  ben.send({ type: "looking", looking: false });
  ana.send({ type: "send", tempId: "t3", kind: "gif", src: "https://media.giphy.com/media/abc/giphy.gif" });
  assert.equal(benPhone.decrypt((await nextPush(`/ben-${room}`)).body).body, "sent a GIF");

  // Ben's phone closes Flare entirely: still pushed.
  await ben.close();
  ana.send({ type: "send", tempId: "t4", kind: "text", text: "phone locked?" });
  assert.equal(benPhone.decrypt((await nextPush(`/ben-${room}`)).body).body, "phone locked?");
  await ana.close();
});

test("a phone that froze while looking (no word since) gets pushes again before its socket closes", async () => {
  const room = `push-${randomUUID().slice(0, 8)}`;
  const ana = await client(), ben = await client();
  await ana.join(room, "Ana");
  await ben.join(room, "Ben");
  const benPhone = fakeDevice(`${pushBase}/ben-${room}`);
  ben.send({ type: "push_subscribe", subscription: benPhone.subscription, looking: true });
  await ben.next("push_subscribed");

  // Ben's page just spoke and is on screen: no push.
  ana.send({ type: "send", tempId: "f1", kind: "text", text: "still there?" });
  await ben.next("message");
  await noPush(`/ben-${room}`);

  // Ben's phone locks before the page can say "not looking": the socket stays open but
  // the page goes silent (no pings). Once its last word is too old, pushes resume.
  await new Promise((r) => setTimeout(r, 1700));
  ana.send({ type: "send", tempId: "f2", kind: "text", text: "phone locked?" });
  assert.equal(benPhone.decrypt((await nextPush(`/ben-${room}`)).body).body, "phone locked?");

  // A ping from the page counts as being heard from again.
  ben.send({ type: "ping" });
  await ben.next("pong");
  ana.send({ type: "send", tempId: "f3", kind: "text", text: "back?" });
  await ben.next("message");
  await noPush(`/ben-${room}`);
  await ana.close(); await ben.close();
});

test("people joining and leaving never push, by button or by dropped connection", async () => {
  const room = `push-${randomUUID().slice(0, 8)}`;
  const ana = await client();
  await ana.join(room, "Ana");
  const anaPhone = fakeDevice(`${pushBase}/ana-${room}`);
  ana.send({ type: "push_subscribe", subscription: anaPhone.subscription, looking: false });
  assert.equal((await ana.next("push_subscribed", "error")).type, "push_subscribed");

  const ben = await client();
  await ben.join(room, "Ben", true); // pressed the join button
  assert.equal((await ana.next("presence")).event, "join");
  ben.send({ type: "leave" }); // pressed the leave button
  await ben.next("left");
  assert.equal((await ana.next("presence")).event, "leave");
  await ben.close();
  const cat = await client();
  await cat.join(room, "Cat"); // reconnect: quiet
  await ana.next("members");
  await cat.close(); // dropped: quiet
  await ana.next("members");
  await noPush(`/ana-${room}`);
  await ana.close();
});

test("turning push off stops it, and only for your own device", async () => {
  const room = `push-${randomUUID().slice(0, 8)}`;
  const ana = await client(), ben = await client();
  await ana.join(room, "Ana");
  await ben.join(room, "Ben");
  const benPhone = fakeDevice(`${pushBase}/ben-${room}`);
  ben.send({ type: "push_subscribe", subscription: benPhone.subscription });
  await ben.next("push_subscribed");

  // Ana can't turn off Ben's device.
  ana.send({ type: "push_unsubscribe", endpoint: benPhone.subscription.endpoint });
  await ana.next("push_unsubscribed");
  ana.send({ type: "send", tempId: "t1", kind: "text", text: "one" });
  await nextPush(`/ben-${room}`);

  ben.send({ type: "push_unsubscribe", endpoint: benPhone.subscription.endpoint });
  await ben.next("push_unsubscribed");
  ana.send({ type: "send", tempId: "t2", kind: "text", text: "two" });
  await ben.next("message");
  await ben.next("message");
  await noPush(`/ben-${room}`);
  await ana.close(); await ben.close();
});

test("subscriptions the push service says are gone (410) are forgotten", async () => {
  const room = `push-${randomUUID().slice(0, 8)}`;
  const ana = await client(), ben = await client();
  await ana.join(room, "Ana");
  await ben.join(room, "Ben");
  const benPhone = fakeDevice(`${pushBase}/gone-${room}`);
  ben.send({ type: "push_subscribe", subscription: benPhone.subscription });
  await ben.next("push_subscribed");
  await ben.close();
  statusFor.set(`/gone-${room}`, 410);
  ana.send({ type: "send", tempId: "t1", kind: "text", text: "one" });
  await nextPush(`/gone-${room}`);
  await new Promise((r) => setTimeout(r, 100));
  ana.send({ type: "send", tempId: "t2", kind: "text", text: "two" });
  await noPush(`/gone-${room}`);
  await ana.close();
});

test("bad subscriptions are refused", async () => {
  const room = `push-${randomUUID().slice(0, 8)}`;
  const ana = await client();
  await ana.join(room, "Ana");
  ana.send({ type: "push_subscribe", subscription: { endpoint: "https://evil.example/x", keys: fakeDevice("").subscription.keys } });
  const err = await ana.next("push_subscribed", "error");
  assert.equal(err.type, "error");
  assert.equal(err.request, "push_subscribe");
  await ana.close();
});

test("posts from the agent endpoint are pushed too", async () => {
  const owner = await client();
  await owner.join(AGENT_ROOM, "Conor");
  const phone = fakeDevice(`${pushBase}/agent-${AGENT_ROOM}`);
  owner.send({ type: "push_subscribe", subscription: phone.subscription, looking: false });
  await owner.next("push_subscribed");
  await owner.close();
  const res = await fetch(`${BASE}/api/rooms/${AGENT_ROOM}/messages`, {
    method: "POST",
    headers: { authorization: `Bearer ${AGENT_TOKEN}`, "content-type": "application/json" },
    body: JSON.stringify({ name: "Claude", title: "Ready for review", text: "The PR is ready." }),
  });
  assert.equal(res.status, 201);
  const payload = phone.decrypt((await nextPush(`/agent-${AGENT_ROOM}`)).body);
  assert.equal(payload.title, `Claude · #${AGENT_ROOM}`);
  assert.match(payload.body, /Ready for review/);
});

test("a test push reaches only the device that asked, after the delay", async () => {
  const room = `push-${randomUUID().slice(0, 8)}`;
  const ana = await client();
  await ana.join(room, "Ana");
  ana.send({ type: "push_test", delayMs: 0 });
  assert.equal((await ana.next("error")).request, "push_test"); // not subscribed yet
  const phone = fakeDevice(`${pushBase}/test-${room}`);
  ana.send({ type: "push_subscribe", subscription: phone.subscription, looking: true });
  await ana.next("push_subscribed");
  ana.send({ type: "push_test", delayMs: 200 });
  await noPush(`/test-${room}`, 100);
  const payload = phone.decrypt((await nextPush(`/test-${room}`)).body);
  assert.equal(payload.title, "Flare test");
  assert.equal((await ana.next("push_test_result")).result, "sent");
  ana.send({ type: "push_test", delayMs: 0 });
  assert.equal((await ana.next("error")).code, "rate_limited");
  await ana.close();
});

test("subscriptions are saved with the room and go when it's deleted", async () => {
  const { Db } = await import("../server/db.js");
  const { RoomStore } = await import("../server/rooms.js");
  const file = path.join(os.tmpdir(), `flare-pushdb-${randomUUID()}.db`);
  let db = new Db(file);
  let store = new RoomStore(db);
  const conn = {};
  const { room, member } = store.join(conn, { room: "family", name: "Conor", clientId: "c".repeat(64) });
  const sub = cleanSubscription(fakeDevice("https://web.push.apple.com/abc").subscription);
  store.addPushSub(room, member, sub);
  db.close();
  db = new Db(file);
  store = new RoomStore(db);
  const again = store.get("family");
  assert.equal(again.pushSubs.size, 1);
  assert.equal(again.pushSubs.get(sub.endpoint).authorId, member.authorId);
  assert.equal(again.pushSubs.get(sub.endpoint).p256dh, sub.p256dh);
  // Each person keeps at most 10 devices per room.
  for (let i = 0; i < 12; i++) store.addPushSub(again, member, { ...sub, endpoint: `https://web.push.apple.com/d${i}` });
  assert.equal(again.pushSubs.size, 10);
  assert.ok(!again.pushSubs.has(sub.endpoint), "oldest dropped");
  store.deleteRoom(again, member);
  assert.equal(db.db.prepare("SELECT COUNT(*) AS n FROM push_subs").get().n, 0);
  db.close();
});
