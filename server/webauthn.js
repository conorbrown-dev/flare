// Passkeys (WebAuthn): open a password room with Face ID, Touch ID, a fingerprint or a
// screen lock instead of typing the password. Built on Node's own crypto, so nothing
// extra to install.
//
// How it works:
//   - Someone already in a password room adds a passkey. Their phone or computer makes a
//     key pair after Face ID (or similar); the private key never leaves the device (or
//     their password manager's sync, such as iCloud Keychain or Google Password Manager).
//     The server keeps only the public key.
//   - To open the room later, the server sends a random challenge, the device signs it
//     after Face ID, and the server checks the signature with the saved public key.
//
// Checks follow the WebAuthn Level 3 spec (sections 7.1 and 7.2): challenge, origin,
// relying party (the site's own host name), user presence and user verification, and
// the signature. Attestation (proof of which device made the key) isn't asked for.
import crypto from "node:crypto";

export const PASSKEY_LIMITS = {
  challengeMs: 5 * 60_000, // a challenge must be used within 5 minutes
  maxChallenges: 5_000, // outstanding challenges kept in memory
  maxPerRoom: 50, // passkeys per room
  maxCredentialIdBytes: 1023,
};

// COSE algorithm numbers this server accepts: ES256, EdDSA, RS256.
export const ALGORITHMS = [-7, -8, -257];

const b64url = (buf) => Buffer.from(buf).toString("base64url");
const fromB64url = (s) => {
  if (typeof s !== "string" || !/^[A-Za-z0-9_-]*={0,2}$/.test(s)) throw new Error("bad base64url");
  return Buffer.from(s, "base64url");
};
const sha256 = (data) => crypto.createHash("sha256").update(data).digest();

// ---------- CBOR (RFC 8949): just enough to read WebAuthn data ----------

/** Decodes one CBOR item at `offset`. Returns { value, end }. Maps become Map objects. */
export function decodeCbor(buf, offset = 0, depth = 0) {
  if (depth > 16) throw new Error("CBOR nested too deeply");
  const need = (n) => { if (offset + n > buf.length) throw new Error("CBOR ended early"); };
  need(1);
  const first = buf[offset++];
  const major = first >> 5;
  const info = first & 31;
  let arg;
  if (info < 24) arg = info;
  else if (info === 24) { need(1); arg = buf[offset]; offset += 1; }
  else if (info === 25) { need(2); arg = buf.readUInt16BE(offset); offset += 2; }
  else if (info === 26) { need(4); arg = buf.readUInt32BE(offset); offset += 4; }
  else if (info === 27) {
    need(8);
    const big = buf.readBigUInt64BE(offset);
    if (big > BigInt(Number.MAX_SAFE_INTEGER)) throw new Error("CBOR number too big");
    arg = Number(big);
    offset += 8;
  } else throw new Error("CBOR item not supported");

  switch (major) {
    case 0: return { value: arg, end: offset };
    case 1: return { value: -1 - arg, end: offset };
    case 2: need(arg); return { value: buf.subarray(offset, offset + arg), end: offset + arg };
    case 3: need(arg); return { value: buf.subarray(offset, offset + arg).toString("utf8"), end: offset + arg };
    case 4: {
      if (arg > 1000) throw new Error("CBOR array too long");
      const out = [];
      for (let i = 0; i < arg; i++) { const r = decodeCbor(buf, offset, depth + 1); out.push(r.value); offset = r.end; }
      return { value: out, end: offset };
    }
    case 5: {
      if (arg > 1000) throw new Error("CBOR map too long");
      const out = new Map();
      for (let i = 0; i < arg; i++) {
        const k = decodeCbor(buf, offset, depth + 1);
        const v = decodeCbor(buf, k.end, depth + 1);
        out.set(k.value, v.value);
        offset = v.end;
      }
      return { value: out, end: offset };
    }
    case 7:
      if (arg === 20) return { value: false, end: offset };
      if (arg === 21) return { value: true, end: offset };
      if (arg === 22) return { value: null, end: offset };
      throw new Error("CBOR simple value not supported");
    default:
      throw new Error("CBOR item not supported"); // tags (6) aren't used by WebAuthn
  }
}

// ---------- Authenticator data (WebAuthn §6.1) ----------

const FLAG_UP = 0x01; // user present (touched or looked at the device)
const FLAG_UV = 0x04; // user verified (Face ID, fingerprint, PIN...)
const FLAG_AT = 0x40; // includes a new credential

export function parseAuthData(buf) {
  if (buf.length < 37) throw new Error("authenticator data too short");
  const out = {
    rpIdHash: buf.subarray(0, 32),
    flags: buf[32],
    signCount: buf.readUInt32BE(33),
  };
  if (out.flags & FLAG_AT) {
    if (buf.length < 55) throw new Error("authenticator data too short");
    const idLen = buf.readUInt16BE(53);
    if (idLen > PASSKEY_LIMITS.maxCredentialIdBytes || 55 + idLen > buf.length) throw new Error("bad credential id");
    out.credentialId = buf.subarray(55, 55 + idLen);
    const key = decodeCbor(buf, 55 + idLen);
    out.publicKey = key.value;
  }
  return out;
}

/** A COSE public key (RFC 9053) as { jwk, alg }, for one of the accepted algorithms. */
export function coseToJwk(cose) {
  if (!(cose instanceof Map)) throw new Error("bad public key");
  const kty = cose.get(1);
  const alg = cose.get(3);
  if (kty === 2 && alg === -7 && cose.get(-1) === 1) {
    const x = cose.get(-2), y = cose.get(-3);
    if (!Buffer.isBuffer(x) || !Buffer.isBuffer(y) || x.length !== 32 || y.length !== 32) throw new Error("bad P-256 key");
    return { alg, jwk: { kty: "EC", crv: "P-256", x: b64url(x), y: b64url(y) } };
  }
  if (kty === 1 && alg === -8 && cose.get(-1) === 6) {
    const x = cose.get(-2);
    if (!Buffer.isBuffer(x) || x.length !== 32) throw new Error("bad Ed25519 key");
    return { alg, jwk: { kty: "OKP", crv: "Ed25519", x: b64url(x) } };
  }
  if (kty === 3 && alg === -257) {
    const n = cose.get(-1), e = cose.get(-2);
    if (!Buffer.isBuffer(n) || !Buffer.isBuffer(e) || n.length < 256) throw new Error("bad RSA key");
    return { alg, jwk: { kty: "RSA", n: b64url(n), e: b64url(e) } };
  }
  throw new Error("This kind of passkey isn't supported.");
}

function verifySignature(alg, jwk, data, signature) {
  const key = crypto.createPublicKey({ key: jwk, format: "jwk" });
  if (alg === -7) return crypto.verify("sha256", data, { key, dsaEncoding: "der" }, signature);
  if (alg === -8) return crypto.verify(null, data, key, signature);
  if (alg === -257) return crypto.verify("sha256", data, key, signature);
  return false;
}

// ---------- Challenges ----------

/** One-time challenges, kept in memory for a few minutes. */
export function createChallenges({ now = () => Date.now() } = {}) {
  const pending = new Map(); // challenge (base64url) -> { purpose, room, device, expires }
  return {
    issue(purpose, room, device) {
      if (pending.size >= PASSKEY_LIMITS.maxChallenges) this.sweep();
      if (pending.size >= PASSKEY_LIMITS.maxChallenges) pending.delete(pending.keys().next().value);
      const challenge = crypto.randomBytes(32).toString("base64url");
      pending.set(challenge, { purpose, room, device, expires: now() + PASSKEY_LIMITS.challengeMs });
      return challenge;
    },
    /** Uses up a challenge. True only if it was issued for this purpose, room and device. */
    take(challenge, purpose, room, device) {
      const c = pending.get(challenge);
      if (!c) return false;
      pending.delete(challenge);
      return c.purpose === purpose && c.room === room && c.device === device && c.expires > now();
    },
    sweep() {
      for (const [k, c] of pending) if (c.expires <= now()) pending.delete(k);
    },
    get size() { return pending.size; },
  };
}

// ---------- Checking what the browser sent ----------

/** The page's origin is ok if it's this site: https, or http on localhost for development. */
function originOk(origin, rpId) {
  try {
    const u = new URL(origin);
    return u.hostname === rpId && (u.protocol === "https:" || (u.protocol === "http:" && (rpId === "localhost" || rpId === "127.0.0.1")));
  } catch { return false; }
}

function readClientData(b64, type, rpId) {
  const raw = fromB64url(b64);
  if (raw.length > 4096) throw new Error("client data too long");
  const data = JSON.parse(raw.toString("utf8"));
  if (data.type !== type) throw new Error("wrong kind of passkey request");
  if (!originOk(data.origin, rpId)) throw new Error("passkey made for another site");
  if (data.crossOrigin === true) throw new Error("passkey request from inside another site");
  return { raw, data };
}

/**
 * Checks a new passkey (navigator.credentials.create). `takeChallenge(c)` must use up the
 * challenge and say whether it was valid. Returns { id, publicKey (JWK), alg, signCount }.
 */
export function verifyRegistration(body, { rpId, takeChallenge }) {
  const response = body?.response;
  if (body?.type !== "public-key" || !response || typeof response !== "object") throw new Error("bad passkey");
  const { data } = readClientData(response.clientDataJSON, "webauthn.create", rpId);
  if (!takeChallenge(data.challenge)) throw new Error("This request expired. Try again.");
  const attestation = decodeCbor(fromB64url(response.attestationObject)).value;
  if (!(attestation instanceof Map) || !Buffer.isBuffer(attestation.get("authData"))) throw new Error("bad passkey");
  const auth = parseAuthData(attestation.get("authData"));
  if (!auth.rpIdHash.equals(sha256(rpId))) throw new Error("passkey made for another site");
  if (!(auth.flags & FLAG_UP)) throw new Error("The device didn't confirm you were there.");
  if (!(auth.flags & FLAG_UV)) throw new Error("The device didn't check your face, fingerprint or screen lock.");
  if (!auth.credentialId || !auth.publicKey) throw new Error("bad passkey");
  const id = b64url(auth.credentialId);
  if (typeof body.id === "string" && body.id !== id) throw new Error("bad passkey");
  const { jwk, alg } = coseToJwk(auth.publicKey);
  crypto.createPublicKey({ key: jwk, format: "jwk" }); // throws if the key isn't a real one
  return { id, publicKey: jwk, alg, signCount: auth.signCount };
}

/**
 * Checks a passkey sign-in (navigator.credentials.get) against the saved passkey.
 * Returns the new signature counter.
 */
export function verifyAssertion(body, passkey, { rpId, takeChallenge }) {
  const response = body?.response;
  if (body?.type !== "public-key" || !response || typeof response !== "object") throw new Error("bad passkey");
  const { raw: clientDataRaw, data } = readClientData(response.clientDataJSON, "webauthn.get", rpId);
  if (!takeChallenge(data.challenge)) throw new Error("This request expired. Try again.");
  const authData = fromB64url(response.authenticatorData);
  const auth = parseAuthData(authData);
  if (!auth.rpIdHash.equals(sha256(rpId))) throw new Error("passkey made for another site");
  if (!(auth.flags & FLAG_UP)) throw new Error("The device didn't confirm you were there.");
  if (!(auth.flags & FLAG_UV)) throw new Error("The device didn't check your face, fingerprint or screen lock.");
  const signature = fromB64url(response.signature);
  const signed = Buffer.concat([authData, sha256(clientDataRaw)]);
  if (!verifySignature(passkey.alg, passkey.publicKey, signed, signature)) throw new Error("That passkey didn't match.");
  // Synced passkeys (iCloud Keychain, Google Password Manager) always report 0. A counter
  // that goes backwards on a device that counts suggests a copied key.
  if (passkey.signCount > 0 && auth.signCount > 0 && auth.signCount <= passkey.signCount) throw new Error("That passkey looks copied. Add it again.");
  return auth.signCount;
}
