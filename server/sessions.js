// Remembered sign-ins for password rooms, so a phone that locks or closes the app
// doesn't ask for the room password again.
//
// Each browser gets a random device key in an HttpOnly cookie (scripts on the page can't
// read it). After someone gets into a password room (with the password or a passkey),
// the server remembers "this device may open this room". Only a SHA-256 of the device key
// is saved, never the key itself.
//
// A remembered sign-in ends:
//   - after SESSION_IDLE_DAYS without opening the room on that device,
//   - when that person presses Leave room,
//   - when the room's owner signs out saved devices, or the room's password changes,
//   - when the room is deleted.
import crypto from "node:crypto";

export const SESSION_IDLE_DAYS = 30;
export const SESSION_IDLE_MS = SESSION_IDLE_DAYS * 86_400_000;
const COOKIE = "flare_device";
const COOKIE_MAX_AGE = 400 * 86_400; // the longest browsers allow; the server decides when a sign-in ends
const KEY_RE = /^[A-Za-z0-9_-]{43}$/; // 32 random bytes, base64url

export function parseCookies(header) {
  const out = {};
  for (const part of String(header ?? "").split(";")) {
    const i = part.indexOf("=");
    if (i < 0) continue;
    const k = part.slice(0, i).trim();
    if (k && !(k in out)) out[k] = part.slice(i + 1).trim();
  }
  return out;
}

/** The SHA-256 of this request's device key, or null if it has none. */
export function deviceOf(req) {
  const key = parseCookies(req.headers.cookie)[COOKIE];
  return key && KEY_RE.test(key) ? crypto.createHash("sha256").update(key).digest("hex") : null;
}

const isHttps = (req) => req.socket.encrypted || String(req.headers["x-forwarded-proto"] ?? "").split(",")[0].trim() === "https";

/** The device of this request, giving it a device key first if it has none. */
export function ensureDevice(req, res) {
  const existing = deviceOf(req);
  if (existing) return existing;
  const key = crypto.randomBytes(32).toString("base64url");
  res.setHeader("set-cookie", `${COOKIE}=${key}; Path=/; Max-Age=${COOKIE_MAX_AGE}; HttpOnly; SameSite=Lax${isHttps(req) ? "; Secure" : ""}`);
  return crypto.createHash("sha256").update(key).digest("hex");
}

/** Changes whenever the room's password changes, which ends every remembered sign-in. */
export function passwordVersion(room) {
  return room.password ? crypto.createHash("sha256").update(room.password.salt).update(room.password.hash).digest("hex").slice(0, 32) : null;
}

/** Remembered sign-ins, saved in the database. */
export function createSessions(db, { idleMs = SESSION_IDLE_MS, now = () => Date.now() } = {}) {
  return {
    idleMs,
    /** True if this device may open this password room without the password. */
    valid(room, device) {
      if (!device || !room?.hasPassword) return false;
      const s = db.getSession(room.name, device);
      return !!s && s.pwVersion === passwordVersion(room) && now() - s.lastUsed < idleMs;
    },
    /** Remembers (or refreshes) this device's sign-in to a password room. */
    remember(room, device, authorId) {
      if (!device || !room?.hasPassword) return;
      db.saveSession(room.name, device, passwordVersion(room), authorId, now());
    },
    forget(room, device) {
      if (device) db.deleteSession(room.name, device);
    },
    /** Signs out every device except `keepDevice`. Returns how many were signed out. */
    forgetOthers(room, keepDevice) {
      return db.deleteOtherSessions(room.name, keepDevice ?? "");
    },
    sweep() {
      db.sweepSessions(now() - idleMs);
    },
  };
}
