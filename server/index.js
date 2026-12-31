import http from "node:http";
import crypto from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { WebSocketServer } from "ws";
import { RoomStore, ChatError, publicMessage, LIMITS, normalizeRoomName, DEFAULT_CHANNEL, authorIdFor } from "./rooms.js";
import { Db } from "./db.js";
import { createTranslator, isLanguage } from "./translate.js";
import { parseNotifyTokens, tokenAllows, bearerToken, readJson, buildNotification, NOTIFY_LIMITS } from "./notify.js";
import { loadVapid, cleanSubscription, sendPush, messageNotification } from "./push.js";
import { createLinkPreviewer, firstUrl } from "./linkPreview.js";
import { createSessions, deviceOf, ensureDevice, passwordVersion, SESSION_IDLE_DAYS } from "./sessions.js";
import { createChallenges, verifyRegistration, verifyAssertion, ALGORITHMS, PASSKEY_LIMITS } from "./webauthn.js";
import { newConnId, publicShare, cleanRtc, rtcAllowed, rtcBucket, createIceProvider, SHARE_LIMITS } from "./screenShare.js";
import { createVideoStore, UploadError, VIDEO_TYPES, VIDEO_LIMITS } from "./videos.js";

const PORT = Number(process.env.PORT ?? 3001);
const GIPHY_API_KEY = process.env.GIPHY_API_KEY ?? "";
const GIPHY_RATING = process.env.GIPHY_RATING ?? "pg-13";
// Rooms are kept forever unless ROOM_TTL_DAYS is set (then deleted after that many idle days).
const ROOM_TTL_MS = Number(process.env.ROOM_TTL_DAYS ?? 0) * 86_400_000;
// Where the database file lives. On Railway this is the mounted volume.
const DATA_DIR = process.env.DATA_DIR ?? path.resolve(path.dirname(fileURLToPath(import.meta.url)), "../data");
const DIST = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "../dist");

const DATABASE_FILE = process.env.DATABASE_FILE ?? path.join(DATA_DIR, "flare.db");
const db = new Db(DATABASE_FILE);
// Uploaded videos go in DATA_DIR/videos (on Railway: the mounted volume). A database file named
// on its own (as in tests) gets its own folder beside it, so two servers never share one.
const VIDEO_DIR = process.env.VIDEO_DIR ?? (process.env.DATABASE_FILE ? `${DATABASE_FILE}-videos` : path.join(DATA_DIR, "videos"));
const videos = createVideoStore({ db, dir: VIDEO_DIR });
videos.sweep();
const store = new RoomStore(db, { videos });
const translator = createTranslator();
// Remembered sign-ins to password rooms (server/sessions.js), and passkey challenges (server/webauthn.js).
const sessions = createSessions(db);
const challenges = createChallenges();
// Room tokens for POST /api/rooms/<room>/messages (see server/notify.js).
const notifyTokens = parseNotifyTokens(process.env.NOTIFY_TOKENS);
// Web Push (notifications on a locked phone). Off unless VAPID keys are set.
const vapid = loadVapid({
  publicKey: process.env.VAPID_PUBLIC_KEY,
  privateKey: process.env.VAPID_PRIVATE_KEY,
  subject: process.env.VAPID_SUBJECT || (process.env.RAILWAY_PUBLIC_DOMAIN ? `https://${process.env.RAILWAY_PUBLIC_DOMAIN}` : undefined),
});
// Link previews: the server fetches linked pages (see server/linkPreview.js). LINK_PREVIEWS=off turns them off.
// LINK_PREVIEW_TEST_HOSTS is for tests only: lets previews reach a local test server.
const previews = createLinkPreviewer({
  db,
  enabled: String(process.env.LINK_PREVIEWS ?? "on").toLowerCase() !== "off",
  allowHosts: String(process.env.LINK_PREVIEW_TEST_HOSTS ?? "").split(",").map((h) => h.trim().toLowerCase()).filter(Boolean),
});
// Screen sharing: STUN by default; a Cloudflare TURN key adds a relay for strict networks.
const ice = createIceProvider({ turnKeyId: process.env.TURN_KEY_ID, turnToken: process.env.TURN_KEY_API_TOKEN });
ice.refresh();
// Tests only: push "services" on these hosts are allowed (over plain http too).
const PUSH_TEST_HOSTS = String(process.env.PUSH_TEST_HOSTS ?? "").split(",").map((h) => h.trim().toLowerCase()).filter(Boolean);

// ---------- HTTP: room lookup, GIF search, built client ----------

const MIME = {
  ".html": "text/html; charset=utf-8", ".js": "text/javascript", ".css": "text/css",
  ".svg": "image/svg+xml", ".png": "image/png", ".ico": "image/x-icon",
  ".json": "application/json", ".webmanifest": "application/manifest+json", ".woff2": "font/woff2",
};

const CSP = [
  "default-src 'self'",
  "script-src 'self'",
  "style-src 'self' 'unsafe-inline'",
  "img-src 'self' data: blob: https://*.giphy.com https://media.tenor.com https://c.tenor.com https://i.imgur.com https://static.klipy.com",
  "media-src 'self' blob:",
  "connect-src 'self' ws: wss:",
  "worker-src 'self'",
  "frame-ancestors 'none'",
].join("; ");

function json(res, status, body) {
  res.writeHead(status, { "content-type": "application/json", "cache-control": "no-store" });
  res.end(JSON.stringify(body));
}

async function searchGiphy(q, offset) {
  const endpoint = q ? "search" : "trending";
  const params = new URLSearchParams({ api_key: GIPHY_API_KEY, limit: "24", offset: String(offset), rating: GIPHY_RATING });
  if (q) params.set("q", q.slice(0, 50));
  const r = await fetch(`https://api.giphy.com/v1/gifs/${endpoint}?${params}`);
  if (!r.ok) throw new Error(`GIPHY responded ${r.status}`);
  const body = await r.json();
  return {
    enabled: true,
    next: body.pagination ? body.pagination.offset + body.pagination.count : null,
    results: (body.data ?? []).map((g) => ({
      id: g.id,
      title: g.title,
      preview: g.images?.fixed_width?.url ?? g.images?.downsized?.url,
      url: g.images?.downsized_medium?.url ?? g.images?.original?.url,
      width: Number(g.images?.fixed_width?.width ?? 200),
      height: Number(g.images?.fixed_width?.height ?? 200),
    })).filter((g) => g.preview && g.url),
  };
}

function serveStatic(req, res) {
  const urlPath = decodeURIComponent(new URL(req.url, "http://x").pathname);
  let file = path.join(DIST, path.normalize(urlPath));
  if (!file.startsWith(DIST)) return json(res, 400, { error: "bad path" });
  if (!fs.existsSync(file) || fs.statSync(file).isDirectory()) file = path.join(DIST, "index.html"); // SPA: /any-room
  if (!fs.existsSync(file)) {
    res.writeHead(404, { "content-type": "text/plain" });
    return res.end("Client not built. Run `npm run build`, or use `npm run dev` during development.");
  }
  const ext = path.extname(file);
  const cache = file.includes(`${path.sep}assets${path.sep}`) ? "public, max-age=31536000, immutable" : "no-cache";
  res.writeHead(200, {
    "content-type": MIME[ext] ?? "application/octet-stream",
    "cache-control": cache,
    "content-security-policy": CSP,
    "x-content-type-options": "nosniff",
    "referrer-policy": "no-referrer",
  });
  fs.createReadStream(file).pipe(res);
}

/** A link preview's image, fetched and checked by the server (never anything else). */
function serveLinkImage(res, key) {
  const image = previews.image(key);
  if (!image) return json(res, 404, { error: "not found" });
  res.writeHead(200, {
    "content-type": image.type,
    "content-length": image.data.length,
    "cache-control": "public, max-age=86400",
    "content-security-policy": "default-src 'none'; sandbox",
    "x-content-type-options": "nosniff",
    "cross-origin-resource-policy": "same-origin",
  });
  res.end(image.data);
}

const server = http.createServer(async (req, res) => {
  const url = new URL(req.url, "http://x");
  try {
    if (url.pathname === "/api/config") return json(res, 200, { giphy: !!GIPHY_API_KEY, translation: translator.enabled, pushKey: vapid?.publicKey ?? null, videoMaxBytes: VIDEO_LIMITS.maxBytes });
    const videoUpload = /^\/api\/rooms\/([^/]+)\/videos$/.exec(url.pathname);
    if (videoUpload) return await handleVideoUpload(req, res, decodeURIComponent(videoUpload[1]), url);
    const videoFile = /^\/api\/videos\/([0-9a-f]{32})$/.exec(url.pathname);
    if (videoFile) return serveVideo(req, res, videoFile[1]);
    const notifyMatch = /^\/api\/rooms\/([^/]+)\/messages$/.exec(url.pathname);
    if (notifyMatch) return await handleNotify(req, res, decodeURIComponent(notifyMatch[1]));
    const imageMatch = /^\/api\/link-image\/([0-9a-f]{32})$/.exec(url.pathname);
    if (imageMatch) return serveLinkImage(res, imageMatch[1]);
    const passkeyMatch = /^\/api\/rooms\/([^/]+)\/passkeys(\/options|\/unlock)?$/.exec(url.pathname);
    if (passkeyMatch) return await handlePasskeys(req, res, decodeURIComponent(passkeyMatch[1]), passkeyMatch[2] ?? "");
    if (url.pathname.startsWith("/api/rooms/")) {
      const info = store.info(decodeURIComponent(url.pathname.slice("/api/rooms/".length)));
      if (!info) return json(res, 400, { error: "Room names use letters, numbers, - and _ (max 40)." });
      // Every browser gets its device cookie here, before it opens the room's WebSocket.
      const device = ensureDevice(req, res);
      if (info.exists && info.hasPassword) {
        const room = store.get(info.name);
        info.unlocked = sessions.valid(room, device); // this device can open it without the password
        info.passkeys = db.roomPasskeys(room.name, passwordVersion(room)).length > 0;
      }
      return json(res, 200, info);
    }
    if (url.pathname === "/api/gifs") {
      if (!GIPHY_API_KEY) return json(res, 200, { enabled: false, results: [] });
      const offset = Math.max(0, Math.min(4999, Number(url.searchParams.get("offset")) || 0));
      return json(res, 200, await searchGiphy(url.searchParams.get("q")?.trim() ?? "", offset));
    }
    if (url.pathname.startsWith("/api/")) return json(res, 404, { error: "not found" });
    serveStatic(req, res);
  } catch (err) {
    console.error(err);
    json(res, 502, { error: "Something went wrong." });
  }
});

// ---------- Videos: upload into a room, and play them back ----------

/** True unless the request says it comes from another site's page. */
function sameSite(req) {
  const origin = req.headers.origin;
  if (!origin) return true;
  try { return new URL(origin).host === req.headers.host; } catch { return false; }
}

/**
 * POST /api/rooms/<room>/videos with the video file as the body. Only someone who has
 * the room open right now (their browser's secret id is in the x-flare-client header)
 * can upload. Replies with the upload's id, which the browser then sends as a message.
 */
async function handleVideoUpload(req, res, rawRoom, url) {
  const refuse = (status, error) => {
    // Don't read a refused upload: say why and close, so the browser stops sending.
    res.writeHead(status, { "content-type": "application/json", "cache-control": "no-store", connection: "close" });
    res.end(JSON.stringify({ error }));
  };
  if (req.method !== "POST") return refuse(405, "Use POST.");
  if (!sameSite(req)) return refuse(403, "Not allowed from another site.");
  const name = normalizeRoomName(rawRoom);
  const room = name ? store.get(name) : null;
  if (!room) return refuse(404, "This room doesn't exist.");
  const clientId = req.headers["x-flare-client"];
  if (typeof clientId !== "string" || clientId.length < 16 || clientId.length > 100) return refuse(400, "Missing client id.");
  const authorId = authorIdFor(clientId);
  if (!room.isConnected(authorId)) return refuse(403, "Open the room first, then send the video.");
  if (room.hasPassword && !sessions.valid(room, deviceOf(req))) return refuse(403, "Open the room first, then send the video.");
  try {
    const row = await videos.receive(req, {
      room: room.name, authorId,
      width: url.searchParams.get("w"), height: url.searchParams.get("h"), duration: url.searchParams.get("d"),
    });
    return json(res, 201, { id: row.id, size: row.size });
  } catch (err) {
    if (err instanceof UploadError) return refuse(err.status, err.message);
    throw err;
  }
}

/** GET /api/videos/<id>: a video that was sent in a room, with byte ranges so phones can play and seek. */
function serveVideo(req, res, id) {
  if (req.method !== "GET" && req.method !== "HEAD") return json(res, 405, { error: "Use GET." });
  const row = videos.get(id);
  const room = row?.messageId ? store.get(row.room) : null;
  if (!room) return json(res, 404, { error: "That video is gone." });
  // A password room's videos play only on devices signed in to it, like its messages.
  if (room.hasPassword && !sessions.valid(room, deviceOf(req))) return json(res, 403, { error: "Open the room to watch this video." });
  let stat;
  try { stat = fs.statSync(videos.file(row)); } catch { return json(res, 404, { error: "That video is gone." }); }
  const headers = {
    "content-type": VIDEO_TYPES[row.ext] ?? "application/octet-stream",
    "accept-ranges": "bytes",
    "cache-control": "private, max-age=604800, immutable",
    "content-security-policy": "default-src 'none'; sandbox",
    "x-content-type-options": "nosniff",
    "cross-origin-resource-policy": "same-origin",
  };
  let start = 0;
  let end = stat.size - 1;
  let status = 200;
  const range = /^bytes=(\d*)-(\d*)$/.exec(String(req.headers.range ?? "").trim());
  if (range && (range[1] || range[2])) {
    if (range[1]) { start = Number(range[1]); if (range[2]) end = Math.min(Number(range[2]), stat.size - 1); }
    else start = Math.max(0, stat.size - Number(range[2])); // the last N bytes
    if (start > end || start >= stat.size) {
      res.writeHead(416, { ...headers, "content-range": `bytes */${stat.size}` });
      return res.end();
    }
    status = 206;
    headers["content-range"] = `bytes ${start}-${end}/${stat.size}`;
  }
  headers["content-length"] = end - start + 1;
  res.writeHead(status, headers);
  if (req.method === "HEAD") return res.end();
  const stream = fs.createReadStream(videos.file(row), { start, end });
  stream.on("error", () => res.destroy());
  res.on("close", () => stream.destroy());
  stream.pipe(res);
}

// ---------- Passkeys: open a password room with Face ID or a fingerprint ----------

const passkeyFailures = new Map(); // ip -> { count, until }: 10 failed passkey checks, then a minute's lockout

/** The site's own host name, which passkeys are tied to (PASSKEY_RP_ID overrides it). */
function rpIdOf(req) {
  if (process.env.PASSKEY_RP_ID) return process.env.PASSKEY_RP_ID;
  return String(req.headers.host ?? "").replace(/:\d+$/, "").toLowerCase();
}

async function handlePasskeys(req, res, rawRoom, action) {
  if (req.method !== "POST") return json(res, 405, { error: "Use POST." });
  // Only Flare's own pages may call these (the device cookie is SameSite=Lax as well).
  const origin = req.headers.origin;
  if (origin) {
    let sameSite = false;
    try { sameSite = new URL(origin).host === req.headers.host; } catch { /* bad origin */ }
    if (!sameSite) return json(res, 403, { error: "Not allowed from another site." });
  }
  const ip = req.headers["x-forwarded-for"]?.split(",")[0].trim() || req.socket.remoteAddress;
  const fail = passkeyFailures.get(ip);
  if (fail && fail.until > Date.now()) return json(res, 429, { error: "Too many tries. Wait a minute and try again." });
  const failed = (status, error) => {
    const f = passkeyFailures.get(ip) ?? { count: 0, until: 0 };
    f.count += 1;
    if (f.count >= 10) { f.count = 0; f.until = Date.now() + 60_000; }
    passkeyFailures.set(ip, f);
    return json(res, status, { error });
  };

  const name = normalizeRoomName(rawRoom);
  const room = name ? store.get(name) : null;
  if (!room) return json(res, 404, { error: "This room doesn't exist." });
  if (!room.hasPassword) return json(res, 400, { error: "This room has no password, so it doesn't need a passkey." });
  const device = ensureDevice(req, res);
  const rpId = rpIdOf(req);
  const version = passwordVersion(room);
  const roomKeys = () => db.roomPasskeys(room.name, version);
  let body;
  try { body = await readJson(req, 16_384); } catch (err) { return json(res, err.status ?? 400, { error: err.error ?? "Body must be JSON." }); }

  // 1. Options for the browser: a fresh challenge, for adding a passkey or for unlocking.
  if (action === "/options") {
    if (body?.purpose === "register") {
      if (!sessions.valid(room, device)) return json(res, 403, { error: "Open the room on this device first." });
      const existing = roomKeys();
      if (existing.length >= PASSKEY_LIMITS.maxPerRoom) return json(res, 400, { error: "This room has as many passkeys as it can hold." });
      return json(res, 200, {
        challenge: challenges.issue("register", room.name, device),
        rp: { id: rpId, name: "Flare" },
        // A new random user handle each time, so passkeys for different rooms never replace each other.
        user: { id: crypto.randomBytes(16).toString("base64url"), name: `#${room.name}`, displayName: `#${room.name} on Flare` },
        pubKeyCredParams: ALGORITHMS.map((alg) => ({ type: "public-key", alg })),
        timeout: 120_000,
        attestation: "none",
        authenticatorSelection: { residentKey: "preferred", requireResidentKey: false, userVerification: "required" },
        excludeCredentials: existing.map((p) => ({ type: "public-key", id: p.id })), // one per device is enough
      });
    }
    if (body?.purpose === "unlock") {
      const keys = roomKeys();
      if (!keys.length) return json(res, 404, { error: "Nobody has added a passkey to this room yet." });
      return json(res, 200, {
        challenge: challenges.issue("unlock", room.name, device),
        rpId,
        allowCredentials: keys.map((p) => ({ type: "public-key", id: p.id })),
        userVerification: "required",
        timeout: 120_000,
      });
    }
    return json(res, 400, { error: "Unknown purpose." });
  }

  const takeChallenge = (purpose) => (c) => typeof c === "string" && challenges.take(c, purpose, room.name, device);

  // 2. Save a new passkey (only from a device already signed in to the room).
  if (action === "") {
    if (!sessions.valid(room, device)) return json(res, 403, { error: "Open the room on this device first." });
    if (typeof body?.clientId !== "string" || body.clientId.length < 16 || body.clientId.length > 100) return json(res, 400, { error: "Missing client id." });
    let key;
    try { key = verifyRegistration(body.credential, { rpId, takeChallenge: takeChallenge("register") }); }
    catch (err) { return failed(400, err instanceof SyntaxError ? "That passkey couldn't be read." : err.message); }
    if (db.getPasskey(key.id)) return json(res, 409, { error: "This passkey is already saved." });
    if (roomKeys().length >= PASSKEY_LIMITS.maxPerRoom) return json(res, 400, { error: "This room has as many passkeys as it can hold." });
    db.addPasskey({ ...key, room: room.name, pwVersion: version, authorId: authorIdFor(body.clientId), createdAt: Date.now() });
    return json(res, 201, { ok: true });
  }

  // 3. Unlock: a signed challenge from one of this room's passkeys signs this device in.
  if (action === "/unlock") {
    const id = body?.credential?.id;
    const passkey = typeof id === "string" ? db.getPasskey(id) : null;
    if (!passkey || passkey.room !== room.name || passkey.pwVersion !== version) {
      return failed(401, "That passkey isn't for this room. Use the room password instead.");
    }
    let signCount;
    try { signCount = verifyAssertion(body.credential, passkey, { rpId, takeChallenge: takeChallenge("unlock") }); }
    catch (err) { return failed(401, err instanceof SyntaxError ? "That passkey couldn't be read." : err.message); }
    db.usePasskey(passkey.id, signCount, Date.now());
    sessions.remember(room, device, null);
    passkeyFailures.delete(ip);
    return json(res, 200, { ok: true });
  }
  return json(res, 404, { error: "not found" });
}

// ---------- Notification endpoint: post into a room with its token ----------

const notifyBuckets = new Map(); // room -> { tokens, at }: posts allowed per minute per room
const notifyFailures = new Map(); // ip -> { count, until }: wrong tokens, 10 tries then a minute's lockout

function clientIp(req) {
  return req.headers["x-forwarded-for"]?.split(",")[0].trim() || req.socket.remoteAddress;
}

async function handleNotify(req, res, rawRoom) {
  if (req.method !== "POST") {
    res.setHeader("allow", "POST");
    return json(res, 405, { error: "Use POST." });
  }
  const ip = clientIp(req);
  const fail = notifyFailures.get(ip);
  if (fail && fail.until > Date.now()) return json(res, 429, { error: "Too many wrong tokens. Try again in a minute." });

  const name = normalizeRoomName(rawRoom);
  const token = bearerToken(req);
  // Either the room owner's agent token (set in the room menu) or one from NOTIFY_TOKENS.
  const room = name ? store.get(name) : undefined;
  if (!name || !(store.agentTokenAllows(room, token) || tokenAllows(notifyTokens, name, token))) {
    const f = fail ?? { count: 0, until: 0 };
    f.count += 1;
    if (f.count >= 10) { f.count = 0; f.until = Date.now() + 60_000; }
    notifyFailures.set(ip, f);
    res.setHeader("www-authenticate", 'Bearer realm="flare"');
    return json(res, 401, { error: "Missing or wrong token for this room." });
  }
  notifyFailures.delete(ip);

  const now = Date.now();
  const bucket = notifyBuckets.get(name) ?? { tokens: NOTIFY_LIMITS.perMinute, at: now };
  bucket.tokens = Math.min(NOTIFY_LIMITS.perMinute, bucket.tokens + ((now - bucket.at) / 60_000) * NOTIFY_LIMITS.perMinute);
  bucket.at = now;
  notifyBuckets.set(name, bucket);
  if (bucket.tokens < 1) return json(res, 429, { error: `Limited to ${NOTIFY_LIMITS.perMinute} posts a minute.` });

  let built;
  try {
    built = buildNotification(await readJson(req), { maxText: LIMITS.text, maxName: LIMITS.userName });
  } catch (err) {
    if (err?.status) return json(res, err.status, { error: err.error });
    throw err;
  }

  // Look the room up again: it may have been deleted (or reloaded) while the body arrived.
  const target = store.get(name);
  if (!target) return json(res, 404, { error: `Room ${name} doesn't exist yet. Open /${name} in a browser to create it (and give it a password), then try again.` });
  if (target !== room && !(store.agentTokenAllows(target, token) || tokenAllows(notifyTokens, name, token))) return json(res, 401, { error: "Missing or wrong token for this room." });
  let message;
  try {
    message = store.postNotification(target, built);
  } catch (err) {
    if (err instanceof ChatError) return json(res, 404, { error: err.message });
    throw err;
  }
  bucket.tokens -= 1;
  deliverMessage(target, message);
  pushToRoom(target, message);
  attachPreview(target, message);
  return json(res, 201, { id: message.id, seq: message.seq, room: name });
}

// ---------- Link previews ----------

/**
 * Fetches a preview for the message's first link in the background. When it's
 * ready it's saved with the message and sent to everyone in the room as an update.
 */
function attachPreview(room, message) {
  if (!previews.enabled || message.preview) return;
  const url = firstUrl(message.text);
  if (!url) return;
  previews.preview(url).then((preview) => {
    if (!preview || store.rooms.get(room.name) !== room) return;
    const saved = store.savePreview(room, message.id, url, preview);
    if (saved) broadcastOrbit(room, saved.channel, { type: "message_updated", message: publicMessage(saved) });
  }).catch((err) => console.error("link preview:", err));
}

// ---------- Web Push: notifications for devices that aren't looking ----------

// Per connection: the push endpoint of the device (if it turned push on) and
// whether the chat is on screen right now. A device looking at the room gets no push.
const connPush = new WeakMap(); // ws -> { endpoint, looking }

// An open page says something at least every 25 seconds (its ping). A phone that locked
// or froze the page before it could say "not looking" goes quiet, so its last word only
// counts for this long; after that it gets pushes even though its socket hasn't closed yet.
const LOOKING_FRESH_MS = Math.max(1000, Number(process.env.PUSH_LOOKING_FRESH_MS) || 40_000); // tests shorten it

/** True if the device has this orbit of the room on screen (looking at another orbit still gets a push). */
function deviceIsLooking(room, endpoint, channel, now = Date.now()) {
  for (const [ws, member] of room.connections) {
    const p = connPush.get(ws);
    if (p?.endpoint === endpoint && p.looking && member.channel === channel && ws.readyState === ws.OPEN
      && now - (ws.lastHeard ?? 0) < LOOKING_FRESH_MS) return true;
  }
  return false;
}

const pushHost = (endpoint) => { try { return new URL(endpoint).hostname; } catch { return "?"; } };

async function pushTo(roomName, sub, payload) {
  const result = await sendPush(vapid, sub, payload);
  if (result === "gone") {
    const room = store.get(roomName);
    if (room?.pushSubs.get(sub.endpoint) === sub) store.removePushSub(room, sub.endpoint);
  }
  return result;
}

/** Pushes a new message to every subscribed device in the room, except the sender's and any on screen. */
function pushToRoom(room, message) {
  if (!vapid) return;
  const payload = messageNotification(room.name, message, room.channels.get(message.channel)?.name);
  const counts = { sent: 0, gone: 0, failed: 0 };
  let onScreen = 0;
  const sends = [];
  for (const sub of room.pushSubs.values()) {
    if (sub.authorId === message.authorId) continue;
    if (deviceIsLooking(room, sub.endpoint, message.channel)) { onScreen += 1; continue; }
    sends.push(pushTo(room.name, sub, payload).then((r) => { counts[r] = (counts[r] ?? 0) + 1; }, (err) => { counts.failed += 1; console.error("push:", err); }));
  }
  // One line per message, so the logs show whether a push went out (no names or text).
  Promise.all(sends).then(() => {
    if (sends.length === 0 && onScreen === 0) return console.log(`push #${room.name}: no other devices have lock-screen notifications on`);
    console.log(`push #${room.name}: ${counts.sent} sent, ${counts.gone} expired, ${counts.failed} failed, ${onScreen} skipped (on screen)`);
  });
}

// ---------- WebSocket: the chat itself ----------

const wss = new WebSocketServer({ server, path: "/ws", maxPayload: 5 * 1024 * 1024 });

function send(ws, msg) {
  if (ws.readyState === ws.OPEN) ws.send(JSON.stringify(msg));
}

function broadcast(room, msg) {
  const data = JSON.stringify(msg);
  for (const ws of room.connections.keys()) if (ws.readyState === ws.OPEN) ws.send(data);
}

/** Sends to the connections looking at one orbit (and, with `authorId`, to that person's other tabs too). */
function broadcastOrbit(room, channel, msg, authorId = null) {
  const data = JSON.stringify(msg);
  for (const [ws, member] of room.connections) {
    if ((member.channel === channel || member.authorId === authorId) && ws.readyState === ws.OPEN) ws.send(data);
  }
}

/** Someone's name changed: their messages, reactions, member row and screen shares show the new one. */
function broadcastRename(room, authorId, name, old) {
  broadcast(room, { type: "renamed", authorId, name, old, members: room.members(), shares: [...room.shares.values()].map(publicShare) });
}

const ACTIVITY_TEXT = 200;

/**
 * A new message: everyone looking at its orbit gets it in full (so do the author's own
 * tabs, to confirm it). Everyone else in the room gets a short note for unread dots
 * and notifications, without images, so a busy orbit costs other orbits little.
 */
function deliverMessage(room, message) {
  const full = JSON.stringify({ type: "message", message: publicMessage(message) });
  const text = message.text && message.text.length > ACTIVITY_TEXT ? `${message.text.slice(0, ACTIVITY_TEXT - 1)}…` : message.text;
  const note = JSON.stringify({
    type: "orbit_activity",
    channel: message.channel,
    seq: message.seq,
    message: { id: message.id, authorId: message.authorId, name: message.name, kind: message.kind, text, bot: message.bot || undefined },
  });
  for (const [ws, member] of room.connections) {
    if (ws.readyState !== ws.OPEN) continue;
    ws.send(member.channel === message.channel || member.authorId === message.authorId ? full : note);
  }
}

function orbitsMessage(room, event) {
  return { type: "orbits", channels: room.publicChannels(), event };
}

/**
 * Translates a message in the background. The message is already posted and
 * in order; when the translation arrives it's saved and sent as an update.
 * `only` limits the update to one connection (an on-demand request).
 */
function translateMessage(room, message, to, requester = null) {
  const sourceText = message.text;
  if (!translator.enabled || !sourceText || !message.lang || to === message.lang) return;
  message.translating ??= new Set();
  message.waiting ??= new Map(); // lang -> connections that asked for it
  if (requester) {
    if (!message.waiting.has(to)) message.waiting.set(to, new Set());
    message.waiting.get(to).add(requester);
  }
  if (message.translating.has(to)) return; // already on its way; the requester is now waiting too
  message.translating.add(to);
  const takeWaiting = () => { const w = message.waiting.get(to) ?? new Set(); message.waiting.delete(to); return w; };
  translator.translate(sourceText, message.lang, to)
    .then((text) => {
      message.translating.delete(to);
      const waiting = takeWaiting();
      const saved = store.saveTranslation(room, message.id, sourceText, to, text);
      if (!saved || !store.rooms.has(room.name)) return;
      const update = { type: "message_updated", message: publicMessage(saved) };
      if (to === saved.sentLang) broadcastOrbit(room, saved.channel, update);
      else for (const ws of waiting) send(ws, update);
    })
    .catch((err) => {
      message.translating.delete(to);
      const waiting = takeWaiting();
      console.error(`translation ${message.lang}->${to} failed:`, err.message);
      if (!store.rooms.has(room.name) || message.text !== sourceText) return;
      if (to === message.sentLang) {
        message.translationFailed = true;
        broadcastOrbit(room, message.channel, { type: "message_updated", message: publicMessage(message) });
      } else {
        for (const ws of waiting) send(ws, { type: "error", code: "translation_failed", message: "Couldn't translate that message right now.", request: "translate", id: message.id });
      }
    });
}

const pushTestAt = new Map(); // endpoint -> last test push time

// ---------- Screen sharing: who is sharing, and set-up messages between browsers ----------

const connIds = new WeakMap(); // ws -> connId (a new one for every connection)

function sharesMessage(room, event) {
  return { type: "shares", shares: [...room.shares.values()].map(publicShare), event };
}

/**
 * A connection is gone from the room (closed, left or kicked by a deleted room). If it was
 * sharing, everyone learns the share ended; sharers learn a viewer may be gone.
 */
function connectionGone(room, connId, { quiet }) {
  const share = room.shares.get(connId);
  if (share) {
    room.shares.delete(connId);
    broadcast(room, sharesMessage(room, { kind: quiet ? "drop" : "stop", connId, name: share.name, authorId: share.authorId }));
  }
  for (const other of room.connections.keys()) {
    if (room.shares.has(connIds.get(other))) send(other, { type: "peer_left", connId });
  }
}

// Wrong-password attempts per IP+room: 5 tries, then a 60 second lockout.
const attempts = new Map();
function checkLockout(key) {
  const a = attempts.get(key);
  if (a && a.until > Date.now()) throw new ChatError("rate_limited", "Too many wrong passwords. Try again in a minute.");
}
function recordFailure(key) {
  const a = attempts.get(key) ?? { count: 0, until: 0 };
  a.count += 1;
  if (a.count >= 5) { a.count = 0; a.until = Date.now() + 60_000; }
  attempts.set(key, a);
}

wss.on("connection", (ws, req) => {
  const ip = req.headers["x-forwarded-for"]?.split(",")[0].trim() || req.socket.remoteAddress;
  const device = deviceOf(req); // from the HttpOnly device cookie (server/sessions.js)
  let room = null;
  let member = null;
  let tokens = 10; // message rate limit: bursts of 10, refilling 2 per second
  let translateTokens = 20; // on-demand translations: bursts of 20, refilling 1 per 2 seconds
  const refill = setInterval(() => { tokens = Math.min(10, tokens + 1); }, 500);
  const refillTranslate = setInterval(() => { translateTokens = Math.min(20, translateTokens + 1); }, 2000);
  const connId = newConnId();
  connIds.set(ws, connId);
  const rtcAllowance = rtcBucket();
  ws.isAlive = true;
  ws.on("pong", () => { ws.isAlive = true; });

  ws.lastHeard = Date.now();
  ws.on("message", (raw) => {
    ws.lastHeard = Date.now(); // anything from the page, its 25-second ping included
    let msg;
    try { msg = JSON.parse(raw); } catch { return; }
    if (!msg || typeof msg !== "object") return;
    try {
      if (msg.type === "ping") return send(ws, { type: "pong" });

      if (msg.type === "join") {
        if (room) throw new ChatError("invalid", "Already in a room.");
        const key = `${ip}|${String(msg.room).toLowerCase()}`;
        checkLockout(key);
        // A device that already signed in to this password room doesn't need the password again.
        const existing = store.get(normalizeRoomName(msg.room) ?? "");
        const unlocked = !!existing && sessions.valid(existing, device);
        let joined;
        try {
          joined = store.join(ws, msg, { unlocked });
        } catch (err) {
          if (err.code === "bad_password") recordFailure(key);
          throw err;
        }
        attempts.delete(key);
        ({ room, member } = joined);
        if (room.hasPassword) sessions.remember(room, device, member.authorId); // starts or refreshes the remembered sign-in
        send(ws, {
          type: "joined",
          room: room.name,
          created: joined.created,
          hasPassword: room.hasPassword,
          background: room.background,
          you: { ...member, isOwner: room.ownerId === member.authorId },
          connId, // this connection's address for screen-share set-up messages
          shares: [...room.shares.values()].map(publicShare),
          iceServers: ice.current(),
          // Only the owner learns whether an agent token is set (never the token itself).
          agentTokenSetAt: room.ownerId === member.authorId ? room.agentToken?.createdAt ?? null : undefined,
          members: room.members(),
          channel: member.channel, // the orbit on screen (main if the one asked for is gone)
          // Password rooms: whether this device stays signed in, and this person's passkeys here.
          signIn: room.hasPassword ? {
            remembered: !!device,
            days: SESSION_IDLE_DAYS,
            passkeys: db.roomPasskeys(room.name, passwordVersion(room)).filter((p) => p.authorId === member.authorId).length,
          } : undefined,
          channels: room.publicChannels(),
          messages: room.channelMessages(member.channel).map(publicMessage),
        });
        // They changed their name since they were last here: everyone sees the old one become the new one.
        if (joined.renamedFrom) broadcastRename(room, member.authorId, member.name, joined.renamedFrom);
        if (joined.firstConnection) {
          // "X joined" only when they pressed the join button (announce). A reconnect,
          // a reload or opening the room link with a saved name just updates the member list.
          const update = msg.announce === true
            ? { type: "presence", event: "join", member, members: room.members() }
            : { type: "members", members: room.members() };
          for (const other of room.connections.keys()) {
            if (other !== ws && room.connections.get(other).authorId !== member.authorId) send(other, update);
          }
        }
        return;
      }

      if (!room || !store.rooms.has(room.name)) throw new ChatError("invalid", "Join a room first.");

      if (msg.type === "leave") {
        // The leave button: the only time others see "X left".
        const was = room;
        const left = store.leave(ws, was);
        sessions.forget(was, device); // Leave room signs this device out of a password room
        room = null;
        member = null;
        send(ws, { type: "left" });
        connectionGone(was, connId, { quiet: true });
        if (left) broadcast(was, { type: "presence", event: "leave", member: left, members: was.members() });
        return;
      }

      if (msg.type === "share_start") {
        // `resume` = the same browser coming back after a dropped connection: no "started sharing" line.
        if (!room.shares.has(connId)) {
          if (room.shares.size >= SHARE_LIMITS.sharesPerRoom) {
            throw new ChatError("rate_limited", `Only ${SHARE_LIMITS.sharesPerRoom} people can share their screen at once in a room.`);
          }
          room.shares.set(connId, { connId, authorId: member.authorId, name: member.name, color: member.color, startedAt: Date.now() });
        }
        return broadcast(room, sharesMessage(room, { kind: msg.resume === true ? "resume" : "start", connId, name: member.name, authorId: member.authorId }));
      }
      if (msg.type === "share_stop") {
        const share = room.shares.get(connId);
        if (!share) return;
        room.shares.delete(connId);
        return broadcast(room, sharesMessage(room, { kind: "stop", connId, name: share.name, authorId: share.authorId }));
      }
      if (msg.type === "rtc") {
        // A set-up message for one other connection in this room (never stored).
        if (JSON.stringify(msg).length > SHARE_LIMITS.rtcBytes + 1000) throw new ChatError("too_large", "Screen-share set-up message too large.");
        if (!rtcAllowance()) throw new ChatError("rate_limited", "Too many screen-share messages. Try again in a moment.");
        const data = cleanRtc(msg.data);
        if (!data || typeof msg.to !== "string") throw new ChatError("invalid", "Bad screen-share message.");
        if (!rtcAllowed(room, connId, msg.to, data.kind)) {
          // Usually a share that just ended; tell the asker so it can stop waiting.
          return send(ws, { type: "rtc", from: msg.to, data: { kind: "bye", sid: data.sid } });
        }
        let target = null;
        for (const other of room.connections.keys()) if (connIds.get(other) === msg.to) { target = other; break; }
        if (!target) return send(ws, { type: "rtc", from: msg.to, data: { kind: "bye", sid: data.sid } });
        return send(target, { type: "rtc", from: connId, data });
      }

      if (msg.type === "send") {
        // Already arrived before the connection dropped: just confirm it to the sender again.
        const already = store.alreadyPosted(room, member, msg.tempId);
        if (already) return send(ws, { type: "message", message: publicMessage(already) });
        if (tokens <= 0) throw new ChatError("rate_limited", "Slow down a little.");
        tokens -= 1;
        if (!translator.enabled) delete msg.translateTo;
        const message = store.post(room, member, msg);
        if (message.kind === "video") videos.sweep(); // older videos the room had to let go of
        if (message.sentLang && translator.enabled) message.translating = new Set([message.sentLang]);
        deliverMessage(room, message);
        pushToRoom(room, message);
        attachPreview(room, message);
        if (message.sentLang) { message.translating?.clear(); translateMessage(room, message, message.sentLang); }
        return;
      }
      if (msg.type === "push_subscribe") {
        if (!vapid) throw new ChatError("invalid", "Lock-screen notifications aren't set up on this server.");
        const sub = cleanSubscription(msg.subscription, PUSH_TEST_HOSTS);
        if (!sub) throw new ChatError("invalid", "This browser's push subscription wasn't usable.");
        const known = room.pushSubs.has(sub.endpoint);
        store.addPushSub(room, member, sub);
        connPush.set(ws, { endpoint: sub.endpoint, looking: !!msg.looking });
        if (!known) console.log(`push #${room.name}: device added (${pushHost(sub.endpoint)}), ${room.pushSubs.size} in room`);
        return send(ws, { type: "push_subscribed", endpoint: sub.endpoint });
      }
      if (msg.type === "push_unsubscribe") {
        const endpoint = typeof msg.endpoint === "string" ? msg.endpoint : connPush.get(ws)?.endpoint;
        const sub = endpoint && room.pushSubs.get(endpoint);
        // Only the person who subscribed a device can turn it off.
        if (sub && sub.authorId === member.authorId) store.removePushSub(room, endpoint);
        connPush.delete(ws);
        return send(ws, { type: "push_unsubscribed" });
      }
      if (msg.type === "looking") {
        const p = connPush.get(ws);
        if (p) p.looking = !!msg.looking;
        return;
      }
      if (msg.type === "push_test") {
        // Sends a test push to this device after a delay, so there's time to lock the phone.
        const p = connPush.get(ws);
        const sub = p && room.pushSubs.get(p.endpoint);
        if (!vapid || !sub || sub.authorId !== member.authorId) throw new ChatError("invalid", "Turn on lock-screen notifications for this room first.");
        if (pushTestAt.get(sub.endpoint) > Date.now() - 30_000) throw new ChatError("rate_limited", "One test every 30 seconds.");
        pushTestAt.set(sub.endpoint, Date.now());
        const delayMs = Math.max(0, Math.min(30_000, Number(msg.delayMs) || 0));
        const roomName = room.name;
        setTimeout(() => {
          pushTo(roomName, sub, { title: "Flare test", body: `Lock-screen notifications from #${roomName} are working.`, tag: `test-${roomName}`, url: `/${roomName}` })
            .then((result) => { console.log(`push #${roomName}: test ${result} (${pushHost(sub.endpoint)})`); send(ws, { type: "push_test_result", result }); })
            .catch((err) => console.error("push test:", err));
        }, delayMs).unref();
        return;
      }
      if (msg.type === "edit") {
        const message = store.edit(room, member, msg);
        if (message.sentLang && translator.enabled) { message.translating = new Set([message.sentLang]); }
        broadcastOrbit(room, message.channel, { type: "message_updated", message: publicMessage(message) });
        attachPreview(room, message);
        if (message.sentLang) { message.translating?.clear(); translateMessage(room, message, message.sentLang); }
        return;
      }
      if (msg.type === "delete") {
        const message = store.delete(room, member, msg);
        if (message.kind === "video") videos.sweep(); // its file goes now
        return broadcastOrbit(room, message.channel, { type: "message_deleted", id: message.id });
      }
      if (msg.type === "react") {
        const message = store.react(room, member, msg);
        return broadcastOrbit(room, message.channel, { type: "message_updated", message: publicMessage(message) });
      }
      if (msg.type === "view") {
        // Switch this tab to another orbit: send its messages, and tell the room where they are.
        const channel = store.view(room, ws, msg.channel);
        send(ws, { type: "orbit_messages", channel, messages: room.channelMessages(channel).map(publicMessage) });
        return broadcast(room, { type: "members", members: room.members() });
      }
      if (msg.type === "create_orbit") {
        if (tokens <= 0) throw new ChatError("rate_limited", "Slow down a little.");
        tokens -= 1;
        const channel = store.createChannel(room, member, msg);
        return broadcast(room, orbitsMessage(room, { kind: "create", id: channel.id, name: channel.name, by: member.name, authorId: member.authorId }));
      }
      if (msg.type === "rename_orbit") {
        const { channel, old } = store.renameChannel(room, member, msg);
        return broadcast(room, orbitsMessage(room, { kind: "rename", id: channel.id, name: channel.name, old, by: member.name, authorId: member.authorId }));
      }
      if (msg.type === "delete_orbit") {
        const { channel, moved } = store.deleteChannel(room, member, msg);
        videos.sweep(); // the orbit's videos go with it
        broadcast(room, orbitsMessage(room, { kind: "delete", id: channel.id, name: channel.name, by: member.name, authorId: member.authorId }));
        const main = JSON.stringify({ type: "orbit_messages", channel: DEFAULT_CHANNEL, messages: room.channelMessages(DEFAULT_CHANNEL).map(publicMessage) });
        for (const other of moved) if (other.readyState === other.OPEN) other.send(main);
        if (moved.length) broadcast(room, { type: "members", members: room.members() });
        return;
      }
      if (msg.type === "translate") {
        if (!translator.enabled) throw new ChatError("invalid", "Translation isn't set up on this server.");
        if (!isLanguage(msg.to)) throw new ChatError("invalid", "Unknown language.");
        const message = room.find(msg.id);
        if (!message.text || !message.lang) throw new ChatError("invalid", "That message can't be translated.");
        if (message.translations[msg.to] || msg.to === message.lang) return send(ws, { type: "message_updated", message: publicMessage(message) });
        if (translateTokens <= 0) throw new ChatError("rate_limited", "Too many translations at once. Try again in a moment.");
        translateTokens -= 1;
        return translateMessage(room, message, msg.to, ws);
      }
      if (msg.type === "set_background") {
        const background = store.setBackground(room, member, msg);
        return broadcast(room, { type: "room_updated", background, by: member.name });
      }
      if (msg.type === "set_name") {
        if (tokens <= 0) throw new ChatError("rate_limited", "Slow down a little.");
        tokens -= 1;
        const renamed = store.setName(room, member, msg);
        if (!renamed) return send(ws, { type: "renamed", authorId: member.authorId, name: member.name, old: member.name, members: room.members() });
        return broadcastRename(room, member.authorId, renamed.name, renamed.old);
      }
      if (msg.type === "set_color") {
        const color = store.setColor(room, member, msg);
        return broadcast(room, { type: "recolor", authorId: member.authorId, color, members: room.members(), shares: [...room.shares.values()].map(publicShare) });
      }
      if (msg.type === "passkeys_off") {
        // Removes the passkeys this person added to the room (the passkey itself stays in their password manager).
        db.deleteAuthorPasskeys(room.name, member.authorId);
        return send(ws, { type: "passkeys", mine: 0 });
      }
      if (msg.type === "sign_out_devices") {
        if (room.ownerId !== member.authorId) throw new ChatError("forbidden", "Only the person who started the room can sign out saved devices.");
        const devices = sessions.forgetOthers(room, device);
        const passkeys = db.deleteOtherPasskeys(room.name, member.authorId);
        return send(ws, { type: "devices_signed_out", devices, passkeys });
      }
      if (msg.type === "create_agent_token") {
        const { token, createdAt } = store.createAgentToken(room, member);
        return send(ws, { type: "agent_token", token, createdAt }); // shown once, to this browser only
      }
      if (msg.type === "revoke_agent_token") {
        store.revokeAgentToken(room, member);
        return send(ws, { type: "agent_token", token: null, createdAt: null });
      }
      if (msg.type === "delete_room") {
        store.deleteRoom(room, member);
        videos.sweep(); // and the room's videos
        room.shares.clear();
        broadcast(room, { type: "room_deleted", by: member.name });
        for (const other of room.connections.keys()) other.close(4000, "room deleted");
        room.connections.clear();
        return;
      }
      throw new ChatError("invalid", "Unknown request.");
    } catch (err) {
      if (!(err instanceof ChatError)) console.error(err);
      send(ws, {
        type: "error",
        code: err.code ?? "server_error",
        message: err instanceof ChatError ? err.message : "Something went wrong.",
        request: msg.type,
        id: msg.id,
        tempId: msg.tempId,
      });
    }
  });

  ws.on("close", () => {
    clearInterval(refill);
    clearInterval(refillTranslate);
    if (!room) return;
    const left = store.leave(ws, room);
    if (store.rooms.has(room.name)) connectionGone(room, connId, { quiet: true });
    // A dropped connection (tab closed, phone locked, network lost) leaves quietly.
    if (left && store.rooms.has(room.name)) broadcast(room, { type: "members", members: room.members() });
  });
});

// Drop connections that stopped answering (phone went to sleep, network lost).
setInterval(() => {
  for (const ws of wss.clients) {
    if (!ws.isAlive) { ws.terminate(); continue; }
    ws.isAlive = false;
    ws.ping();
  }
}, 30_000).unref();

setInterval(() => {
  store.sweep({ idleMs: 30 * 60_000, ttlMs: ROOM_TTL_MS });
  for (const [k, a] of attempts) if (a.until < Date.now() && a.count === 0) attempts.delete(k);
  for (const [k, f] of notifyFailures) if (f.until < Date.now()) notifyFailures.delete(k);
  for (const [k, f] of passkeyFailures) if (f.until < Date.now() && f.count === 0) passkeyFailures.delete(k);
  sessions.sweep();
  challenges.sweep();
  videos.sweep();
  for (const [k, at] of pushTestAt) if (at < Date.now() - 60_000) pushTestAt.delete(k);
}, 10 * 60_000).unref();
setInterval(() => previews.sweep(), 6 * 3600_000).unref();

// Close the database cleanly when Railway stops the old container during a deploy.
for (const signal of ["SIGTERM", "SIGINT"]) {
  process.on(signal, () => {
    for (const ws of wss.clients) ws.close(1012, "server restarting");
    server.close();
    db.close();
    process.exit(0);
  });
}

// Big videos on slow phone connections can take a while to arrive.
server.requestTimeout = 30 * 60_000;

server.listen(PORT, () => {
  console.log(`Flare server on http://localhost:${PORT}${GIPHY_API_KEY ? "" : " (GIF search off: set GIPHY_API_KEY)"}${translator.enabled ? ` (translation: ${translator.provider})` : " (translation off: set ANTHROPIC_API_KEY or DEEPL_API_KEY)"}${vapid ? " (web push on)" : " (web push off: set VAPID_PUBLIC_KEY and VAPID_PRIVATE_KEY)"}${previews.enabled ? " (link previews on)" : " (link previews off)"}${ice.turn ? " (screen share: STUN + TURN)" : " (screen share: STUN only)"}`);
});

export { server, store };
