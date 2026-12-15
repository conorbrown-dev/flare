// Remembered sign-ins and passkeys for password rooms. Starts the real server and uses a
// fake authenticator (a P-256 key made here) in place of Face ID.
import { test, before, after } from "node:test";
import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import crypto, { randomUUID } from "node:crypto";
import WebSocket from "ws";
import os from "node:os";
import path from "node:path";
import { decodeCbor, verifyRegistration, verifyAssertion, createChallenges } from "../server/webauthn.js";

const PORT = 3993;
const BASE = `http://localhost:${PORT}`;
const ORIGIN = BASE;
let proc;

before(async () => {
  proc = spawn(process.execPath, ["server/index.js"], { env: { ...process.env, PORT: String(PORT), GIPHY_API_KEY: "", TRANSLATOR: "mock", DATABASE_FILE: path.join(os.tmpdir(), `flare-test-${randomUUID()}.db`) }, stdio: "pipe" });
  await new Promise((resolve, reject) => {
    proc.stdout.on("data", (d) => d.toString().includes("Flare server") && resolve());
    proc.on("exit", (c) => reject(new Error(`server exited ${c}`)));
  });
});
after(() => proc.kill());

const room = () => `signin-${randomUUID().slice(0, 8)}`;

/** One browser: keeps its device cookie like a phone would. */
function device() {
  let cookie = "";
  return {
    get cookie() { return cookie; },
    async lookup(name) {
      const res = await fetch(`${BASE}/api/rooms/${name}`, { headers: cookie ? { cookie } : {} });
      const set = res.headers.get("set-cookie");
      if (set) cookie = set.split(";")[0];
      return res.json();
    },
    async post(url, body, { origin = ORIGIN } = {}) {
      const res = await fetch(`${BASE}${url}`, { method: "POST", headers: { "content-type": "application/json", cookie, origin }, body: JSON.stringify(body) });
      return { status: res.status, body: await res.json() };
    },
    async join(name, { password, clientId = randomUUID(), userName = "Ann" } = {}) {
      const ws = new WebSocket(`ws://localhost:${PORT}/ws`, { headers: cookie ? { cookie } : {} });
      const queue = [];
      const waiters = [];
      ws.on("message", (raw) => {
        const m = JSON.parse(raw);
        const i = waiters.findIndex((w) => w.types.includes(m.type));
        if (i >= 0) waiters.splice(i, 1)[0].resolve(m);
        else queue.push(m);
      });
      await new Promise((r) => ws.on("open", r));
      const c = {
        ws, clientId,
        send: (m) => ws.send(JSON.stringify(m)),
        next: (...types) => {
          const i = queue.findIndex((m) => types.includes(m.type));
          if (i >= 0) return Promise.resolve(queue.splice(i, 1)[0]);
          return new Promise((resolve, reject) => {
            const w = { types, resolve };
            waiters.push(w);
            setTimeout(() => { if (waiters.includes(w)) reject(new Error(`timed out waiting for ${types}`)); }, 2000);
          });
        },
        close: () => new Promise((r) => { ws.on("close", r); ws.close(); }),
      };
      c.send({ type: "join", room: name, name: userName, password, clientId });
      c.joined = await c.next("joined", "error");
      return c;
    },
  };
}

// ---------- A fake authenticator ----------

function cbor(value) {
  const head = (major, n) => {
    if (n < 24) return Buffer.from([(major << 5) | n]);
    if (n < 256) return Buffer.from([(major << 5) | 24, n]);
    const b = Buffer.alloc(3); b[0] = (major << 5) | 25; b.writeUInt16BE(n, 1); return b;
  };
  if (typeof value === "number") return value >= 0 ? head(0, value) : head(1, -1 - value);
  if (Buffer.isBuffer(value)) return Buffer.concat([head(2, value.length), value]);
  if (typeof value === "string") { const b = Buffer.from(value); return Buffer.concat([head(3, b.length), b]); }
  if (value instanceof Map) return Buffer.concat([head(5, value.size), ...[...value].flatMap(([k, v]) => [cbor(k), cbor(v)])]);
  throw new Error("unsupported");
}

function authenticator(rpId = "localhost") {
  const { publicKey, privateKey } = crypto.generateKeyPairSync("ec", { namedCurve: "P-256" });
  const jwk = publicKey.export({ format: "jwk" });
  const credId = crypto.randomBytes(16);
  let count = 0;
  const rpHash = (id) => crypto.createHash("sha256").update(id).digest();
  const clientData = (type, challenge, origin) => Buffer.from(JSON.stringify({ type, challenge, origin, crossOrigin: false })).toString("base64url");
  const header = (flags, id) => { const b = Buffer.alloc(37); rpHash(id).copy(b); b[32] = flags; b.writeUInt32BE(count, 33); return b; };
  return {
    id: credId.toString("base64url"),
    create(challenge, { origin = ORIGIN, flags = 0x45, rp = rpId } = {}) {
      const cose = new Map([[1, 2], [3, -7], [-1, 1], [-2, Buffer.from(jwk.x, "base64url")], [-3, Buffer.from(jwk.y, "base64url")]]);
      const len = Buffer.alloc(2); len.writeUInt16BE(credId.length);
      const authData = Buffer.concat([header(flags, rp), Buffer.alloc(16), len, credId, cbor(cose)]);
      const attestationObject = cbor(new Map([["fmt", "none"], ["attStmt", new Map()], ["authData", authData]])).toString("base64url");
      return { id: this.id, rawId: this.id, type: "public-key", response: { clientDataJSON: clientData("webauthn.create", challenge, origin), attestationObject } };
    },
    get(challenge, { origin = ORIGIN, flags = 0x05, rp = rpId, key = privateKey } = {}) {
      const clientDataJSON = clientData("webauthn.get", challenge, origin);
      const authData = header(flags, rp);
      const signed = Buffer.concat([authData, crypto.createHash("sha256").update(Buffer.from(clientDataJSON, "base64url")).digest()]);
      const signature = crypto.sign("sha256", signed, key).toString("base64url");
      return { id: this.id, rawId: this.id, type: "public-key", response: { clientDataJSON, authenticatorData: authData.toString("base64url"), signature } };
    },
  };
}

// ---------- WebAuthn checks on their own ----------

test("webauthn: CBOR reads maps, numbers, text and bytes", () => {
  const m = decodeCbor(cbor(new Map([["a", 1], [-3, Buffer.from([1, 2])], [5, -100]]))).value;
  assert.equal(m.get("a"), 1);
  assert.deepEqual(m.get(-3), Buffer.from([1, 2]));
  assert.equal(m.get(5), -100);
  assert.throws(() => decodeCbor(Buffer.from([0x5f])));
});

test("webauthn: accepts a real passkey and rejects wrong site, challenge, key or missing Face ID", () => {
  const challenges = createChallenges();
  const auth = authenticator();
  const take = (purpose) => (c) => challenges.take(c, purpose, "r", "d");
  const reg = (opts) => verifyRegistration(auth.create(challenges.issue("register", "r", "d"), opts), { rpId: "localhost", takeChallenge: take("register") });
  const key = reg();
  assert.equal(key.id, auth.id);
  assert.equal(key.alg, -7);
  const passkey = { ...key };
  const assertOk = (opts) => verifyAssertion(auth.get(challenges.issue("unlock", "r", "d"), opts), passkey, { rpId: "localhost", takeChallenge: take("unlock") });
  assert.equal(assertOk(), 0);
  assert.throws(() => assertOk({ origin: "https://evil.example" }), /another site/);
  assert.throws(() => assertOk({ rp: "evil.example" }), /another site/);
  assert.throws(() => assertOk({ flags: 0x01 }), /face, fingerprint/);
  assert.throws(() => assertOk({ key: crypto.generateKeyPairSync("ec", { namedCurve: "P-256" }).privateKey }), /didn't match/);
  assert.throws(() => reg({ flags: 0x41 }), /face, fingerprint/);
  // A challenge works once, and only for what it was made for.
  const c = challenges.issue("unlock", "r", "d");
  const body = auth.get(c);
  assert.throws(() => verifyAssertion(body, passkey, { rpId: "localhost", takeChallenge: (x) => challenges.take(x, "unlock", "r", "other-device") }), /expired/);
  assert.throws(() => verifyAssertion(body, passkey, { rpId: "localhost", takeChallenge: take("unlock") }), /expired/);
  assert.throws(() => verifyAssertion(auth.get("made-up"), passkey, { rpId: "localhost", takeChallenge: take("unlock") }), /expired/);
});

// ---------- Remembered sign-ins ----------

test("a phone that got into a password room opens it again without the password", async () => {
  const name = room();
  const phone = device();
  assert.equal((await phone.lookup(name)).exists, false);
  assert.match(phone.cookie, /^flare_device=/);
  const owner = await phone.join(name, { password: "hunter2" });
  assert.equal(owner.joined.type, "joined");
  assert.equal(owner.joined.signIn.days, 30);
  await owner.close(); // the phone locks, or the app is closed

  const info = await phone.lookup(name);
  assert.equal(info.hasPassword, true);
  assert.equal(info.unlocked, true);
  const again = await phone.join(name, { clientId: owner.clientId });
  assert.equal(again.joined.type, "joined", "no password needed");
  await again.close();

  // Another phone still needs the password, and a made-up cookie doesn't help.
  const other = device();
  assert.equal((await other.lookup(name)).unlocked, false);
  const refused = await other.join(name);
  assert.equal(refused.joined.type, "error");
  assert.equal(refused.joined.code, "password_required");
  await refused.close();
});

test("Leave room signs the device out", async () => {
  const name = room();
  const phone = device();
  await phone.lookup(name);
  const c = await phone.join(name, { password: "pw" });
  c.send({ type: "leave" });
  await c.next("left");
  await c.close();
  assert.equal((await phone.lookup(name)).unlocked, false);
  const refused = await phone.join(name, { clientId: c.clientId });
  assert.equal(refused.joined.type, "error");
  await refused.close();
});

test("the owner can sign out every other saved device", async () => {
  const name = room();
  const ownerPhone = device(), guestPhone = device();
  await ownerPhone.lookup(name); await guestPhone.lookup(name);
  const owner = await ownerPhone.join(name, { password: "pw" });
  const guest = await guestPhone.join(name, { password: "pw", userName: "Ben" });
  await guest.close();
  assert.equal((await guestPhone.lookup(name)).unlocked, true);
  const notOwner = await guestPhone.join(name, { userName: "Ben", clientId: guest.clientId });
  notOwner.send({ type: "sign_out_devices" });
  assert.equal((await notOwner.next("error")).code, "forbidden");
  await notOwner.close();
  owner.send({ type: "sign_out_devices" });
  const done = await owner.next("devices_signed_out");
  assert.equal(done.devices, 1);
  assert.equal((await guestPhone.lookup(name)).unlocked, false);
  assert.equal((await ownerPhone.lookup(name)).unlocked, true, "the owner's own device stays signed in");
  await owner.close();
});

// ---------- Passkeys over HTTP ----------

test("a passkey added in the room unlocks it on a phone that was signed out", async () => {
  const name = room();
  const phone = device();
  await phone.lookup(name);
  const c = await phone.join(name, { password: "pw" });
  const auth = authenticator();

  // Only a device that's in the room can add one, and only from Flare's own pages.
  const stranger = device();
  await stranger.lookup(name);
  assert.equal((await stranger.post(`/api/rooms/${name}/passkeys/options`, { purpose: "register" })).status, 403);
  assert.equal((await phone.post(`/api/rooms/${name}/passkeys/options`, { purpose: "register" }, { origin: "https://evil.example" })).status, 403);

  const opts = await phone.post(`/api/rooms/${name}/passkeys/options`, { purpose: "register" });
  assert.equal(opts.status, 200);
  assert.equal(opts.body.rp.id, "localhost");
  assert.equal(opts.body.authenticatorSelection.userVerification, "required");
  const saved = await phone.post(`/api/rooms/${name}/passkeys`, { clientId: c.clientId, credential: auth.create(opts.body.challenge) });
  assert.equal(saved.status, 201, JSON.stringify(saved.body));
  assert.equal((await phone.lookup(name)).passkeys, true);

  // Signed out (Leave room), then back in with the passkey and no password.
  c.send({ type: "leave" });
  await c.next("left");
  await c.close();
  assert.equal((await phone.lookup(name)).unlocked, false);
  const unlockOpts = await phone.post(`/api/rooms/${name}/passkeys/options`, { purpose: "unlock" });
  assert.deepEqual(unlockOpts.body.allowCredentials.map((x) => x.id), [auth.id]);
  // A signature made for another challenge fails.
  assert.equal((await phone.post(`/api/rooms/${name}/passkeys/unlock`, { credential: auth.get("not-the-challenge") })).status, 401);
  const ok = await phone.post(`/api/rooms/${name}/passkeys/unlock`, { credential: auth.get(unlockOpts.body.challenge) });
  assert.equal(ok.status, 200, JSON.stringify(ok.body));
  const back = await phone.join(name, { clientId: c.clientId });
  assert.equal(back.joined.type, "joined");
  assert.equal(back.joined.signIn.passkeys, 1);

  // Turning it off removes it.
  back.send({ type: "passkeys_off" });
  assert.equal((await back.next("passkeys")).mine, 0);
  assert.equal((await phone.lookup(name)).passkeys, false);
  await back.close();
});
