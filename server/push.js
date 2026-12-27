// Web Push: sends notifications to phones and browsers even when Flare isn't open
// (a locked phone, a closed tab). Built on Node's own crypto, so nothing extra to install.
//
// Two standards do the work:
//   - RFC 8291 encrypts each notification so only the receiving browser can read it.
//   - RFC 8292 (VAPID) signs each request so the push service knows it came from this server.
//
// Settings: VAPID_PUBLIC_KEY and VAPID_PRIVATE_KEY (make a pair with
// `npm run vapid-keys`), and VAPID_SUBJECT, a contact address for the push
// services (an https:// URL of this site, or a mailto: address).
import crypto from "node:crypto";
import { plainText } from "../shared/format.js";

export const PUSH_LIMITS = {
  perRoom: 200, // subscriptions kept per room
  perAuthor: 10, // devices per person per room
  endpoint: 1000, // characters
  body: 240, // characters of message text in a notification
  ttlSeconds: 24 * 3600, // how long a push service keeps trying a phone that's offline
};

// Only real push services, so the server can't be pointed at arbitrary addresses.
const PUSH_HOSTS = ["fcm.googleapis.com", "push.apple.com", "push.services.mozilla.com", "notify.windows.com"];

const b64url = (buf) => Buffer.from(buf).toString("base64url");
const fromB64url = (s) => Buffer.from(String(s), "base64url");

/** Makes a new VAPID key pair, as base64url strings. */
export function generateVapidKeys() {
  const ecdh = crypto.createECDH("prime256v1");
  ecdh.generateKeys();
  return { publicKey: b64url(ecdh.getPublicKey()), privateKey: b64url(ecdh.getPrivateKey()) };
}

/**
 * Reads the VAPID keys from settings. Returns null (push off) if they're missing,
 * and throws if they're present but don't fit together.
 */
export function loadVapid({ publicKey, privateKey, subject }) {
  if (!publicKey && !privateKey) return null;
  const pub = fromB64url(publicKey ?? "");
  const priv = fromB64url(privateKey ?? "");
  if (pub.length !== 65 || pub[0] !== 4 || priv.length !== 32) throw new Error("VAPID_PUBLIC_KEY / VAPID_PRIVATE_KEY aren't a P-256 key pair (run `npm run vapid-keys`).");
  const ecdh = crypto.createECDH("prime256v1");
  ecdh.setPrivateKey(priv);
  if (!ecdh.getPublicKey().equals(pub)) throw new Error("VAPID_PUBLIC_KEY doesn't match VAPID_PRIVATE_KEY.");
  if (!/^(https:\/\/|mailto:)/.test(subject ?? "")) throw new Error("VAPID_SUBJECT must be an https:// address or a mailto: address.");
  const key = crypto.createPrivateKey({
    format: "jwk",
    key: { kty: "EC", crv: "P-256", d: b64url(priv), x: b64url(pub.subarray(1, 33)), y: b64url(pub.subarray(33, 65)) },
  });
  return { publicKey: b64url(pub), key, subject };
}

/** The Authorization header for one push service (RFC 8292). */
export function vapidAuthorization(vapid, endpoint, now = Date.now()) {
  const header = b64url(JSON.stringify({ typ: "JWT", alg: "ES256" }));
  const claims = b64url(JSON.stringify({ aud: new URL(endpoint).origin, exp: Math.floor(now / 1000) + 12 * 3600, sub: vapid.subject }));
  const signature = crypto.sign("sha256", Buffer.from(`${header}.${claims}`), { key: vapid.key, dsaEncoding: "ieee-p1363" });
  return `vapid t=${header}.${claims}.${b64url(signature)}, k=${vapid.publicKey}`;
}

/**
 * Checks a browser's PushSubscription ({ endpoint, keys: { p256dh, auth } }).
 * Returns a clean copy, or null if anything is off. `extraHosts` lets tests use a local server.
 */
export function cleanSubscription(sub, extraHosts = []) {
  if (!sub || typeof sub !== "object") return null;
  const { endpoint, keys } = sub;
  if (typeof endpoint !== "string" || endpoint.length > PUSH_LIMITS.endpoint) return null;
  let url;
  try { url = new URL(endpoint); } catch { return null; }
  const host = url.hostname.toLowerCase();
  const isTestHost = extraHosts.includes(host);
  if (url.protocol !== "https:" && !(isTestHost && url.protocol === "http:")) return null;
  if (url.username || url.password) return null;
  if (!isTestHost && !PUSH_HOSTS.some((h) => host === h || host.endsWith(`.${h}`))) return null;
  if (!keys || typeof keys.p256dh !== "string" || typeof keys.auth !== "string") return null;
  const p256dh = fromB64url(keys.p256dh);
  const auth = fromB64url(keys.auth);
  if (p256dh.length !== 65 || p256dh[0] !== 4 || auth.length !== 16) return null;
  return { endpoint: url.href, p256dh: b64url(p256dh), auth: b64url(auth) };
}

/**
 * Encrypts a payload for one subscription (RFC 8291, "aes128gcm").
 * `salt` and `senderPrivateKey` are only passed by tests; normally they're random.
 */
export function encryptPayload(plaintext, { p256dh, auth }, { salt = crypto.randomBytes(16), senderPrivateKey } = {}) {
  const uaPublic = fromB64url(p256dh);
  const authSecret = fromB64url(auth);
  const ecdh = crypto.createECDH("prime256v1");
  if (senderPrivateKey) ecdh.setPrivateKey(senderPrivateKey);
  else ecdh.generateKeys();
  const asPublic = ecdh.getPublicKey();
  const shared = ecdh.computeSecret(uaPublic);

  const hkdf = (ikm, salt, info, length) => Buffer.from(crypto.hkdfSync("sha256", ikm, salt, info, length));
  const keyInfo = Buffer.concat([Buffer.from("WebPush: info\0"), uaPublic, asPublic]);
  const ikm = hkdf(shared, authSecret, keyInfo, 32);
  const cek = hkdf(ikm, salt, Buffer.from("Content-Encoding: aes128gcm\0"), 16);
  const nonce = hkdf(ikm, salt, Buffer.from("Content-Encoding: nonce\0"), 12);

  const cipher = crypto.createCipheriv("aes-128-gcm", cek, nonce);
  // One record: the text, then 0x02 to mark it as the last record (no padding).
  const body = Buffer.concat([cipher.update(Buffer.concat([Buffer.from(plaintext), Buffer.from([2])])), cipher.final(), cipher.getAuthTag()]);
  const header = Buffer.alloc(21);
  salt.copy(header, 0);
  header.writeUInt32BE(4096, 16); // record size
  header[20] = asPublic.length;
  return Buffer.concat([header, asPublic, body]);
}

/**
 * Sends one push. Resolves to "sent", "gone" (the subscription is dead and
 * should be forgotten), or "failed" (try again with the next message).
 */
export async function sendPush(vapid, sub, payload, { fetchImpl = fetch, timeoutMs = 10_000 } = {}) {
  const body = encryptPayload(JSON.stringify(payload), sub);
  try {
    const res = await fetchImpl(sub.endpoint, {
      method: "POST",
      headers: {
        authorization: vapidAuthorization(vapid, sub.endpoint),
        "content-encoding": "aes128gcm",
        "content-type": "application/octet-stream",
        ttl: String(PUSH_LIMITS.ttlSeconds),
        urgency: "high",
      },
      body,
      signal: AbortSignal.timeout(timeoutMs),
    });
    await res.arrayBuffer().catch(() => {});
    if (res.status === 404 || res.status === 410) return "gone";
    if (res.status >= 200 && res.status < 300) return "sent";
    console.warn(`push to ${new URL(sub.endpoint).hostname} answered ${res.status}`);
    return "failed";
  } catch (err) {
    console.warn(`push to ${new URL(sub.endpoint).hostname} failed: ${err.message}`);
    return "failed";
  }
}

/** What a phone shows for a new message. */
export function messageNotification(room, message, orbitName = null) {
  const text = message.text ? plainText(message.text) : ""; // no ** or _ marks on the lock screen
  let body = text;
  if (message.kind === "image") body = text ? `📷 ${text}` : "📷 sent an image";
  else if (message.kind === "gif") body = "sent a GIF";
  else if (message.kind === "video") body = text ? `🎬 ${text}` : "🎬 sent a video";
  if (body.length > PUSH_LIMITS.body) body = `${body.slice(0, PUSH_LIMITS.body - 1)}…`;
  // Messages in the main orbit look as they always did; others name their orbit and open it.
  const channel = message.channel && message.channel !== "main" ? message.channel : null;
  return {
    title: channel ? `${message.name} · #${room} › ${orbitName ?? channel}` : `${message.name} · #${room}`,
    body,
    tag: channel ? `room-${room}-${channel}` : `room-${room}`,
    url: channel ? `/${room}/${channel}` : `/${room}`,
  };
}
