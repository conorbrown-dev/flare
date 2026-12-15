// Room tokens for the notification endpoint (POST /api/rooms/<room>/messages).
// A token lets a script or an AI assistant post into one room without joining it.
//
// Tokens come from the NOTIFY_TOKENS setting, a comma-separated list of
// room=token pairs. The token can be written as-is, or as sha256:<hex> so the
// setting only holds its hash:
//
//   NOTIFY_TOKENS=work-notifications=sha256:9f86d081884c7d65...
//
// Each token works only for the room it's paired with.
import crypto from "node:crypto";
import { normalizeRoomName } from "./rooms.js";

const sha256 = (s) => crypto.createHash("sha256").update(String(s)).digest();

/** Parses NOTIFY_TOKENS into Map(room -> [hash buffers]). Bad entries are skipped with a warning. */
export function parseNotifyTokens(raw) {
  const byRoom = new Map();
  for (const entry of String(raw ?? "").split(",")) {
    const trimmed = entry.trim();
    if (!trimmed) continue;
    const eq = trimmed.indexOf("=");
    const room = normalizeRoomName(eq > 0 ? trimmed.slice(0, eq) : "");
    const secret = eq > 0 ? trimmed.slice(eq + 1).trim() : "";
    if (!room || !secret) {
      console.warn("NOTIFY_TOKENS: skipped an entry that isn't room=token");
      continue;
    }
    let hash;
    if (secret.startsWith("sha256:")) {
      const hex = secret.slice("sha256:".length).toLowerCase();
      if (!/^[0-9a-f]{64}$/.test(hex)) { console.warn(`NOTIFY_TOKENS: bad sha256 hash for room ${room}`); continue; }
      hash = Buffer.from(hex, "hex");
    } else {
      if (secret.length < 24) { console.warn(`NOTIFY_TOKENS: token for room ${room} is too short (24+ characters)`); continue; }
      hash = sha256(secret);
    }
    if (!byRoom.has(room)) byRoom.set(room, []);
    byRoom.get(room).push(hash);
  }
  return byRoom;
}

/** True if `token` is one of the tokens for `room`. Compares hashes in constant time. */
export function tokenAllows(tokens, room, token) {
  if (typeof token !== "string" || !token || token.length > 512) return false;
  const given = sha256(token);
  let ok = false;
  for (const hash of tokens.get(room) ?? []) ok = crypto.timingSafeEqual(given, hash) || ok;
  return ok;
}

/** Reads the token from "Authorization: Bearer <token>". */
export function bearerToken(req) {
  const m = /^Bearer\s+(\S+)\s*$/i.exec(req.headers.authorization ?? "");
  return m ? m[1] : null;
}

export const NOTIFY_LIMITS = {
  bodyBytes: 16_384,
  title: 200,
  link: 2000,
  perMinute: 30, // posts per room token, refilled evenly
};

/** Reads a JSON request body up to `limit` bytes. Rejects with { status, error } on failure. */
export function readJson(req, limit = NOTIFY_LIMITS.bodyBytes) {
  return new Promise((resolve, reject) => {
    let size = 0;
    const chunks = [];
    let tooLarge = false;
    req.on("data", (c) => {
      if (tooLarge) return; // keep draining so the 413 reply reaches the caller
      size += c.length;
      if (size > limit) { tooLarge = true; chunks.length = 0; reject({ status: 413, error: "Body too large." }); return; }
      chunks.push(c);
    });
    req.on("end", () => {
      if (tooLarge) return;
      try { resolve(JSON.parse(Buffer.concat(chunks).toString("utf8") || "null")); }
      catch { reject({ status: 400, error: "Body must be JSON." }); }
    });
    req.on("error", () => reject({ status: 400, error: "Couldn't read the body." }));
  });
}

/**
 * Turns { text, title, link, name, orbit } into the message text, sender name and orbit.
 * Throws { status, error } when something is missing or too long.
 */
export function buildNotification(body, { maxText, maxName }) {
  if (!body || typeof body !== "object" || Array.isArray(body)) throw { status: 400, error: "Send a JSON object like {\"text\": \"...\"}." };
  const str = (v) => (typeof v === "string" ? v.trim() : v == null ? "" : null);
  const text = str(body.text), title = str(body.title), link = str(body.link), name = str(body.name);
  if (text === null || title === null || link === null || name === null) throw { status: 400, error: "text, title, link and name must be strings." };
  if (!text && !title) throw { status: 400, error: "Send some text (or a title)." };
  if (title.length > NOTIFY_LIMITS.title) throw { status: 400, error: `title is limited to ${NOTIFY_LIMITS.title} characters.` };
  if (link) {
    let url;
    try { url = new URL(link); } catch { throw { status: 400, error: "link must be a full http(s) address." }; }
    if (!/^https?:$/.test(url.protocol) || url.username || url.password || link.length > NOTIFY_LIMITS.link) throw { status: 400, error: "link must be a full http(s) address." };
  }
  const sender = (name || "Notifier").replace(/\s+/g, " ");
  if (sender.length > maxName) throw { status: 400, error: `name is limited to ${maxName} characters.` };
  const full = [title, text, link].filter(Boolean).join("\n");
  if (full.length > maxText) throw { status: 413, error: `Messages are limited to ${maxText} characters.` };
  // Which orbit to post in (its address, as in /room/<orbit>). Left out: the room's main orbit.
  const orbit = str(body.orbit ?? body.channel);
  if (orbit === null) throw { status: 400, error: "orbit must be a string." };
  if (orbit && !/^[a-z0-9][a-z0-9_-]{0,31}$/i.test(orbit)) throw { status: 400, error: "orbit must be an orbit's address, like game-night." };
  return { text: full, name: sender, channel: orbit ? orbit.toLowerCase() : "main" };
}
