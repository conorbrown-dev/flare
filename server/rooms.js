// Room state and rules. Rooms in use are kept in memory for speed; every change
// is also written to the database (server/db.js) so rooms survive restarts.
import { PUSH_LIMITS } from "./push.js";
import crypto from "node:crypto";
import { isLanguage } from "./translate.js";
import { firstUrl } from "./linkPreview.js";

export const LIMITS = {
  roomName: /^[a-z0-9][a-z0-9_-]{0,39}$/, // 1-40 chars, URL-safe
  userName: 24,
  password: 128,
  text: 4000,
  imageBytes: 3_500_000, // base64 characters of a data URL (~2.6 MB binary)
  backgroundBytes: 3_500_000, // same limit for a room's custom background
  roomImageBytes: 60_000_000, // all images kept in one room's history
  // All videos kept in one room; past this the room's oldest videos are removed (VIDEO_ROOM_MB).
  roomVideoBytes: Math.round((Number(process.env.VIDEO_ROOM_MB) > 0 ? Number(process.env.VIDEO_ROOM_MB) : 1000) * 1024 * 1024),
  history: 500, // messages kept per orbit
  channels: 20, // orbits per room, "main" included
  channelName: 32,
  reactionsPerMessage: 20,
  translationsPerMessage: 8, // cached languages kept per message
  colors: 16, // 0-6 are the original rainbow; see src/lib/colors.ts for the full palette
};

// Hosts that GIF links may point at. Tenor's search API is gone, but links to
// its media CDN still load, so they stay allowed for pasted links.
export const GIF_HOSTS = [
  "media.giphy.com",
  "i.giphy.com",
  /^media\d+\.giphy\.com$/,
  "media.tenor.com",
  "c.tenor.com",
  "i.imgur.com",
  "static.klipy.com",
];

const DATA_IMAGE = /^data:image\/(png|jpeg|gif|webp);base64,[A-Za-z0-9+/]+=*$/;
const EMOJI = /\p{Extended_Pictographic}|\p{Regional_Indicator}/u;

/** Every room has this orbit. It holds the room's messages from before orbits existed. */
export const DEFAULT_CHANNEL = "main";
const CHANNEL_ID = /^[a-z0-9][a-z0-9_-]{0,31}$/;

/** An orbit's address part (/room/<id>), made from its first name: "Game night!" -> "game-night". */
export function channelSlug(raw) {
  return String(raw ?? "").trim().toLowerCase().normalize("NFKD").replace(/[\u0300-\u036f]/g, "")
    .replace(/\s+/g, "-").replace(/[^a-z0-9_-]/g, "").replace(/-{2,}/g, "-").replace(/^[-_]+|[-_]+$/g, "").slice(0, 32);
}

export function normalizeChannelId(raw) {
  const id = String(raw ?? "").trim().toLowerCase();
  return CHANNEL_ID.test(id) ? id : null;
}

function cleanChannelName(raw) {
  const name = String(raw ?? "").trim().replace(/\s+/g, " ");
  if (!name || name.length > LIMITS.channelName) throw new ChatError("invalid", `Orbit names are 1-${LIMITS.channelName} characters.`);
  return name;
}

/** A person's name: spaces squeezed, no control characters, 1-24 characters. */
export function cleanUserName(raw) {
  const name = String(raw ?? "").replace(/\s+/g, " ").replace(/\p{Cc}/gu, "").trim();
  if (!name || name.length > LIMITS.userName) throw new ChatError("invalid", `Pick a name of 1-${LIMITS.userName} characters.`);
  return name;
}

export function normalizeRoomName(raw) {
  const name = String(raw ?? "").trim().toLowerCase();
  return LIMITS.roomName.test(name) ? name : null;
}

export function isAllowedGifUrl(raw) {
  if (typeof raw !== "string" || raw.length > 1000) return false;
  let url;
  try { url = new URL(raw); } catch { return false; }
  if (url.protocol !== "https:" || url.username || url.password) return false;
  return GIF_HOSTS.some((h) => (typeof h === "string" ? url.hostname === h : h.test(url.hostname)));
}

export function isValidEmoji(raw) {
  return typeof raw === "string" && raw.length > 0 && raw.length <= 16 && EMOJI.test(raw) && !/\s/.test(raw);
}

/** Public, stable ID for a browser. The secret clientId never leaves the server. */
export function authorIdFor(clientId) {
  return crypto.createHash("sha256").update(String(clientId)).digest("hex").slice(0, 16);
}

const sha256 = (s) => crypto.createHash("sha256").update(String(s)).digest();

function hashPassword(password) {
  const salt = crypto.randomBytes(16);
  const hash = crypto.scryptSync(password, salt, 32);
  return { salt, hash };
}

function checkPassword(password, stored) {
  const hash = crypto.scryptSync(String(password ?? ""), stored.salt, 32);
  return crypto.timingSafeEqual(hash, stored.hash);
}

export class ChatError extends Error {
  constructor(code, message) {
    super(message);
    this.code = code;
  }
}

class Room {
  /** `saved` is a room loaded from the database; without it this is a brand-new room. */
  constructor(name, ownerId, password, saved = null) {
    this.name = name;
    this.ownerId = saved?.ownerId ?? ownerId;
    this.password = saved ? saved.password : password ? hashPassword(password) : null;
    this.createdAt = saved?.createdAt ?? Date.now();
    this.lastActivity = saved?.lastActivity ?? Date.now();
    this.seq = saved?.seq ?? 0; // increases by one per message; defines the one true order
    this.messages = saved?.messages ?? [];
    this.imageBytes = this.messages.reduce((n, m) => n + (m.kind === "image" ? m.src.length : 0), 0);
    this.videoBytes = this.messages.reduce((n, m) => n + videoSize(m), 0);
    this.connections = new Map(); // connection -> member
    this.colorByAuthor = saved?.colors ?? new Map(); // keeps someone's color if they rejoin
    this.background = saved?.background ?? null; // custom background image (data URL); null = default space scene
    this.agentToken = saved?.agentToken ?? null; // { hash, createdAt }: lets an agent post here; set by the owner
    this.pushSubs = saved?.pushSubs ?? new Map(); // endpoint -> { endpoint, p256dh, auth, authorId, createdAt }: Web Push devices
    this.shares = new Map(); // connId -> { connId, authorId, name, color, startedAt }: screens being shared right now (memory only)
    // Orbits: topic channels inside the room, in the order they were made. "main" always exists.
    this.channels = new Map((saved?.channels ?? []).map((c) => [c.id, c]));
    if (!this.channels.has(DEFAULT_CHANNEL)) {
      this.channels = new Map([[DEFAULT_CHANNEL, { id: DEFAULT_CHANNEL, name: DEFAULT_CHANNEL, createdBy: this.ownerId, createdAt: this.createdAt }], ...this.channels]);
    }
  }

  /** The orbit list everyone sees, with each orbit's newest message number (for unread dots). */
  publicChannels() {
    const lastSeq = new Map();
    for (const m of this.messages) lastSeq.set(m.channel, m.seq);
    return [...this.channels.values()].map((c) => ({ id: c.id, name: c.name, createdBy: c.createdBy, createdAt: c.createdAt, lastSeq: lastSeq.get(c.id) ?? 0 }));
  }

  channelMessages(id) {
    return this.messages.filter((m) => m.channel === id);
  }

  get hasPassword() { return this.password !== null; }

  members() {
    const byAuthor = new Map();
    for (const m of this.connections.values()) byAuthor.set(m.authorId, m);
    return [...byAuthor.values()].map(publicMember);
  }

  isConnected(authorId) {
    for (const m of this.connections.values()) if (m.authorId === authorId) return true;
    return false;
  }

  /**
   * Returns [color, isNew]. Someone keeps the same color whenever they come back.
   * A newcomer gets a random color that nobody here now, and nobody with messages
   * still in the room's history, is using. If every color is taken that way, any
   * color nobody here now has; if even those run out, one of the least-used.
   */
  pickColor(authorId) {
    if (this.colorByAuthor.has(authorId)) return [this.colorByAuthor.get(authorId), false];
    const palette = [...Array(LIMITS.colors).keys()];
    const here = this.members().map((m) => m.color);
    const recent = new Set(here);
    for (const m of this.messages) recent.add(this.colorByAuthor.get(m.authorId) ?? m.color);
    let choices = palette.filter((c) => !recent.has(c));
    if (!choices.length) choices = palette.filter((c) => !here.includes(c));
    if (!choices.length) {
      const used = palette.map((c) => here.filter((h) => h === c).length);
      const least = Math.min(...used);
      choices = palette.filter((c) => used[c] === least);
    }
    const color = choices[crypto.randomInt(choices.length)];
    this.colorByAuthor.set(authorId, color);
    return [color, true];
  }

  find(id) {
    const msg = this.messages.find((m) => m.id === id);
    if (!msg) throw new ChatError("not_found", "That message no longer exists.");
    return msg;
  }

  /** Adds a message; returns any old messages trimmed to stay within the history limits. */
  add(message) {
    message.seq = ++this.seq;
    message.channel ??= DEFAULT_CHANNEL;
    this.messages.push(message);
    this.imageBytes += message.kind === "image" ? message.src.length : 0;
    this.videoBytes += videoSize(message);
    const trimmed = [];
    // Each orbit keeps its own latest messages, so a busy orbit never pushes out a quiet one's.
    const inOrbit = this.messages.filter((m) => m.channel === message.channel);
    for (const old of inOrbit.slice(0, Math.max(0, inOrbit.length - LIMITS.history))) {
      trimmed.push(old);
      this.remove(old);
    }
    while (this.imageBytes > LIMITS.roomImageBytes) {
      trimmed.push(this.messages[0]);
      this.remove(this.messages[0]);
    }
    // Too many videos: the room's oldest videos go (never the one just sent).
    while (this.videoBytes > LIMITS.roomVideoBytes) {
      const oldest = this.messages.find((m) => m.kind === "video" && m !== message);
      if (!oldest) break;
      trimmed.push(oldest);
      this.remove(oldest);
    }
    this.lastActivity = Date.now();
    return trimmed;
  }

  remove(message) {
    const i = this.messages.indexOf(message);
    if (i === -1) return;
    this.messages.splice(i, 1);
    if (message.kind === "image") this.imageBytes -= message.src.length;
    this.videoBytes -= videoSize(message);
  }
}

const videoSize = (m) => (m.kind === "video" ? Number(m.media?.size) || 0 : 0);

function publicMember(m) {
  return { authorId: m.authorId, name: m.name, color: m.color, channel: m.channel };
}

export function publicMessage(msg) {
  return {
    id: msg.id,
    seq: msg.seq,
    tempId: msg.tempId,
    authorId: msg.authorId,
    name: msg.name,
    color: msg.color,
    kind: msg.kind,
    text: msg.text,
    src: msg.src,
    createdAt: msg.createdAt,
    editedAt: msg.editedAt,
    lang: msg.lang ?? undefined, // the language it was written in
    sentLang: msg.sentLang ?? undefined, // the language the author asked to send it as
    translations: msg.translations && Object.keys(msg.translations).length ? msg.translations : undefined,
    translating: msg.translating?.size ? [...msg.translating] : undefined, // languages being translated right now
    translationFailed: msg.translationFailed || undefined,
    bot: msg.bot || undefined, // posted through the notification endpoint, not by a person
    preview: msg.preview ?? undefined, // link preview card (title, description, image) for the first link
    channel: msg.channel ?? DEFAULT_CHANNEL, // the orbit it was posted in
    media: msg.media ?? undefined, // a video's size, width, height and length, for its player
    reactions: [...msg.reactions].map(([emoji, users]) => ({
      emoji,
      users: [...users].map(([authorId, name]) => ({ authorId, name })),
    })),
  };
}

export class RoomStore {
  /**
   * `db` (optional) saves everything to disk; without it rooms live only in memory.
   * `videos` (optional, server/videos.js) holds uploaded videos; without it videos can't be sent.
   */
  constructor(db = null, { videos = null } = {}) {
    this.db = db;
    this.videos = videos;
    this.rooms = new Map(); // rooms currently in memory; others are loaded from disk on demand
  }

  /** The room, from memory or loaded from disk, or undefined if it doesn't exist. */
  get(name) {
    let room = this.rooms.get(name);
    if (!room && this.db) {
      const saved = this.db.loadRoom(name);
      if (saved) {
        room = new Room(name, null, null, saved);
        this.rooms.set(name, room);
      }
    }
    return room;
  }

  info(rawName) {
    const name = normalizeRoomName(rawName);
    if (!name) return null;
    const room = this.get(name);
    return { name, exists: !!room, hasPassword: room?.hasPassword ?? false };
  }

  /**
   * Joins a room, creating it when it doesn't exist. Creating sets the password
   * (optional) and makes this browser the owner. Joining an existing room with
   * a password requires the right password, unless `unlocked` says this device is
   * already signed in to the room (a remembered sign-in, see server/sessions.js).
   */
  join(conn, { room: rawRoom, name: rawName, password, clientId, channel: rawChannel }, { unlocked = false } = {}) {
    const roomName = normalizeRoomName(rawRoom);
    if (!roomName) throw new ChatError("invalid", "Room names use letters, numbers, - and _ (max 40).");
    const name = cleanUserName(rawName);
    if (typeof clientId !== "string" || clientId.length < 16 || clientId.length > 100) throw new ChatError("invalid", "Missing client id.");
    if (password != null && (typeof password !== "string" || password.length > LIMITS.password)) throw new ChatError("invalid", "Password is too long.");

    const authorId = authorIdFor(clientId);
    let room = this.get(roomName);
    let created = false;
    if (!room) {
      room = new Room(roomName, authorId, password || null);
      this.db?.createRoom(room);
      this.rooms.set(roomName, room);
      created = true;
    } else if (room.hasPassword && !unlocked) {
      if (!password) throw new ChatError("password_required", "This room needs a password.");
      if (!checkPassword(password, room.password)) throw new ChatError("bad_password", "Wrong password.");
    }

    // (A brand-new room has nobody in it yet, so this only applies to existing rooms.)
    const lower = name.toLowerCase();
    for (const m of room.connections.values()) {
      if (m.authorId !== authorId && m.name.toLowerCase() === lower) {
        throw new ChatError("name_taken", `Someone here is already called ${m.name}.`);
      }
    }

    // Changed your name since you were last here (in another room, or on the join form)?
    // Your earlier messages here take the new one, so you show up under one name.
    const renamedFrom = created ? null : this.renameAuthor(room, authorId, name);

    const wasConnected = room.isConnected(authorId);
    const [color, newColor] = room.pickColor(authorId);
    if (newColor) this.db?.saveColors(room);
    // Open the orbit they asked for, or main if it's gone (or they didn't ask).
    const wanted = normalizeChannelId(rawChannel);
    const member = { authorId, name, color, channel: wanted && room.channels.has(wanted) ? wanted : DEFAULT_CHANNEL };
    room.connections.set(conn, member);
    room.lastActivity = Date.now();
    return { room, member, created, firstConnection: !wasConnected, renamedFrom };
  }

  /**
   * Gives everything of this person's in the room their new name: their open tabs,
   * their screen shares, their earlier messages and their reactions. Ownership,
   * colors and sign-ins follow the person's id, not their name, so they stay as they are.
   * Returns the name they had before (null if nothing had another name).
   */
  renameAuthor(room, authorId, name) {
    let old = null;
    const reacted = [];
    let renamedMessages = false;
    for (const msg of room.messages) {
      if (msg.authorId === authorId && msg.name !== name) {
        old = msg.name;
        msg.name = name;
        renamedMessages = true;
      }
      let changed = false;
      for (const users of msg.reactions.values()) {
        if (users.has(authorId) && users.get(authorId) !== name) { users.set(authorId, name); changed = true; }
      }
      if (changed) reacted.push(msg);
    }
    for (const m of room.connections.values()) {
      if (m.authorId === authorId && m.name !== name) { old = m.name; m.name = name; }
    }
    for (const s of room.shares.values()) if (s.authorId === authorId) s.name = name;
    if (renamedMessages || reacted.length) this.db?.renameAuthor(room, authorId, name, reacted);
    return old;
  }

  /**
   * Someone changes their name while in the room. Nobody else here right now can
   * have it, and neither can anyone whose messages are still in the room's history
   * (so nobody can take over another person's name on older messages). A change of
   * capitals only ("bob" to "Bob") is fine. Returns { name, old }, or null if unchanged.
   */
  setName(room, member, { name: rawName }) {
    const name = cleanUserName(rawName);
    if (name === member.name) return null;
    const lower = name.toLowerCase();
    for (const m of room.connections.values()) {
      if (m.authorId !== member.authorId && m.name.toLowerCase() === lower) throw new ChatError("name_taken", `Someone here is already called ${m.name}.`);
    }
    for (const msg of room.messages) {
      if (msg.authorId !== member.authorId && msg.name.toLowerCase() === lower) {
        throw new ChatError("name_taken", `${msg.name} already has messages in #${room.name}. Pick another name.`);
      }
    }
    const old = member.name;
    room.lastActivity = Date.now();
    this.renameAuthor(room, member.authorId, name);
    return { name, old };
  }

  /** Returns the member if this was their last open connection (they really left). */
  leave(conn, room) {
    const member = room.connections.get(conn);
    if (!member) return null;
    room.connections.delete(conn);
    room.lastActivity = Date.now();
    return room.isConnected(member.authorId) ? null : member;
  }

  /** A message this person sent before a dropped connection that already arrived (so a resend isn't posted twice). */
  alreadyPosted(room, member, tempId) {
    if (typeof tempId !== "string" || !tempId) return null;
    const id = tempId.slice(0, 64);
    return room.messages.find((m) => m.tempId === id && m.authorId === member.authorId) ?? null;
  }

  post(room, member, { tempId, kind, text, src, lang, translateTo, channel: rawChannel }) {
    let video = null;
    // Messages go to the orbit they were written in (it may differ from the one on screen
    // when a message waited to be resent); older clients that send none post to the one on screen.
    const channel = rawChannel == null ? member.channel ?? DEFAULT_CHANNEL : normalizeChannelId(rawChannel);
    if (!channel || !room.channels.has(channel)) throw new ChatError("not_found", "That orbit no longer exists.");
    text = typeof text === "string" ? text.trim() : "";
    if (text.length > LIMITS.text) throw new ChatError("too_large", `Messages are limited to ${LIMITS.text} characters.`);
    if (kind === "text") {
      if (!text) throw new ChatError("invalid", "Empty message.");
      src = undefined;
    } else if (kind === "image") {
      if (typeof src !== "string" || src.length > LIMITS.imageBytes) throw new ChatError("too_large", "That image is too large.");
      if (!DATA_IMAGE.test(src)) throw new ChatError("invalid", "Only PNG, JPEG, GIF and WebP images can be sent.");
    } else if (kind === "gif") {
      if (!isAllowedGifUrl(src)) throw new ChatError("invalid", "GIFs must come from GIPHY, Tenor, Imgur or KLIPY.");
    } else if (kind === "video") {
      // `src` is the id the upload endpoint gave back; the video must be this person's, in this room, not sent yet.
      video = this.videos?.pending(src, room.name, member.authorId) ?? null;
      if (!video) throw new ChatError("not_found", "That video's upload has run out. Send the video again.");
      src = `/api/videos/${video.id}`;
    } else {
      throw new ChatError("invalid", "Unknown message type.");
    }
    const message = {
      id: crypto.randomUUID(),
      tempId: typeof tempId === "string" ? tempId.slice(0, 64) : undefined,
      authorId: member.authorId,
      name: member.name,
      color: member.color,
      kind,
      text: text || undefined,
      src,
      createdAt: Date.now(),
      editedAt: undefined,
      reactions: new Map(), // emoji -> Map(authorId -> name)
      lang: isLanguage(lang) ? lang : null,
      sentLang: null,
      translations: {}, // lang -> translated text
      channel,
      media: video ? { size: video.size, width: video.width ?? undefined, height: video.height ?? undefined, duration: video.duration ?? undefined } : undefined,
    };
    // Ask for a translation only when there's text, a known source language, and a different target.
    if (text && message.lang && isLanguage(translateTo) && translateTo !== message.lang) message.sentLang = translateTo;
    const trimmed = room.add(message);
    this.db?.addMessage(room, message, trimmed, video?.id);
    return message;
  }

  /**
   * Posts a message from the notification endpoint (a script or assistant with
   * the room's token). It's marked as a bot message and can't be edited by anyone.
   */
  postNotification(room, { name, text, channel = DEFAULT_CHANNEL }) {
    if (!room.channels.has(channel)) throw new ChatError("not_found", `There's no orbit called ${channel} in this room.`);
    const authorId = `bot-${authorIdFor(`notifier:${name.toLowerCase()}`)}`;
    const [color, newColor] = room.pickColor(authorId);
    if (newColor) this.db?.saveColors(room);
    const message = {
      id: crypto.randomUUID(),
      authorId,
      name,
      color,
      kind: "text",
      text,
      createdAt: Date.now(),
      reactions: new Map(),
      lang: null,
      sentLang: null,
      translations: {},
      bot: true,
      channel,
    };
    const trimmed = room.add(message);
    this.db?.addMessage(room, message, trimmed);
    return message;
  }

  edit(room, member, { id, text }) {
    const msg = room.find(id);
    if (msg.authorId !== member.authorId) throw new ChatError("forbidden", "You can only edit your own messages.");
    text = typeof text === "string" ? text.trim() : "";
    if (text.length > LIMITS.text) throw new ChatError("too_large", `Messages are limited to ${LIMITS.text} characters.`);
    if (!text && msg.kind === "text") throw new ChatError("invalid", "A message can't be empty. Delete it instead.");
    msg.text = text || undefined;
    msg.editedAt = Date.now();
    msg.translations = {}; // old translations no longer match the text
    msg.translationFailed = false;
    room.lastActivity = Date.now();
    this.db?.updateMessage(room, msg);
    // The link changed or went away: its old preview no longer fits.
    if (msg.preview && firstUrl(msg.text) !== msg.preview.url) {
      msg.preview = null;
      this.db?.savePreview(msg);
    }
    return msg;
  }

  /**
   * Attaches a fetched link preview, if the message still exists and its first
   * link is still `url` (it may have been edited or deleted while the page loaded).
   */
  savePreview(room, id, url, preview) {
    const msg = room.messages.find((m) => m.id === id);
    if (!msg || !preview || firstUrl(msg.text) !== url) return null;
    msg.preview = preview;
    this.db?.savePreview(msg);
    return msg;
  }

  delete(room, member, { id }) {
    const msg = room.find(id);
    if (msg.authorId !== member.authorId) throw new ChatError("forbidden", "You can only delete your own messages.");
    room.remove(msg);
    room.lastActivity = Date.now();
    this.db?.deleteMessage(room, msg);
    return msg;
  }

  react(room, member, { id, emoji }) {
    if (!isValidEmoji(emoji)) throw new ChatError("invalid", "That isn't an emoji.");
    const msg = room.find(id);
    let users = msg.reactions.get(emoji);
    if (users?.has(member.authorId)) {
      users.delete(member.authorId);
      if (users.size === 0) msg.reactions.delete(emoji);
    } else {
      if (!users) {
        if (msg.reactions.size >= LIMITS.reactionsPerMessage) throw new ChatError("invalid", "This message has too many different reactions.");
        users = new Map();
        msg.reactions.set(emoji, users);
      }
      users.set(member.authorId, member.name);
    }
    this.db?.updateMessage(room, msg);
    return msg;
  }

  /** Saves a finished translation, if the message still exists and its text hasn't changed since. */
  saveTranslation(room, id, sourceText, lang, translated) {
    const msg = room.messages.find((m) => m.id === id);
    if (!msg || msg.text !== sourceText) return null;
    const langs = Object.keys(msg.translations);
    if (!(lang in msg.translations) && langs.length >= LIMITS.translationsPerMessage) {
      // Keep the author's chosen language; drop the oldest of the others.
      const drop = langs.find((l) => l !== msg.sentLang);
      if (drop) delete msg.translations[drop];
    }
    msg.translations[lang] = translated;
    if (lang === msg.sentLang) msg.translationFailed = false;
    this.db?.updateMessage(room, msg);
    return msg;
  }

  /**
   * The room's creator makes a token that lets an AI agent or script post into
   * this room (POST /api/rooms/<room>/messages). Only its hash is kept, so the
   * token is shown once. Making a new one replaces the old one.
   */
  createAgentToken(room, member) {
    if (room.ownerId !== member.authorId) throw new ChatError("forbidden", "Only the person who started the room can make its agent token.");
    const token = `flare_${crypto.randomBytes(32).toString("base64url")}`;
    room.agentToken = { hash: sha256(token), createdAt: Date.now() };
    this.db?.saveAgentToken(room);
    return { token, createdAt: room.agentToken.createdAt };
  }

  /** The room's creator turns the agent token off. */
  revokeAgentToken(room, member) {
    if (room.ownerId !== member.authorId) throw new ChatError("forbidden", "Only the person who started the room can turn off its agent token.");
    room.agentToken = null;
    this.db?.saveAgentToken(room);
  }

  /** True if `token` is this room's agent token. */
  agentTokenAllows(room, token) {
    if (!room?.agentToken || typeof token !== "string" || !token || token.length > 512) return false;
    return crypto.timingSafeEqual(sha256(token), room.agentToken.hash);
  }

  /** The room's creator can set a custom background image, or pass null for the default. */
  setBackground(room, member, { src }) {
    if (room.ownerId !== member.authorId) throw new ChatError("forbidden", "Only the person who started the room can change its background.");
    if (src != null) {
      if (typeof src !== "string" || src.length > LIMITS.backgroundBytes) throw new ChatError("too_large", "That image is too large.");
      if (!DATA_IMAGE.test(src)) throw new ChatError("invalid", "Backgrounds can be PNG, JPEG, GIF or WebP images.");
    }
    room.background = src ?? null;
    room.lastActivity = Date.now();
    this.db?.saveBackground(room);
    return room.background;
  }

  /**
   * Remembers a device's Web Push subscription for this room (`sub` already
   * checked by cleanSubscription). Keeps the newest few per person and per room.
   */
  addPushSub(room, member, sub) {
    const entry = { ...sub, authorId: member.authorId, createdAt: Date.now() };
    room.pushSubs.delete(sub.endpoint); // re-adding moves it to the newest
    room.pushSubs.set(sub.endpoint, entry);
    this.db?.savePushSub(room, entry);
    const mine = [...room.pushSubs.values()].filter((s) => s.authorId === member.authorId);
    for (const old of mine.slice(0, Math.max(0, mine.length - PUSH_LIMITS.perAuthor))) this.removePushSub(room, old.endpoint);
    for (const old of [...room.pushSubs.values()].slice(0, Math.max(0, room.pushSubs.size - PUSH_LIMITS.perRoom))) this.removePushSub(room, old.endpoint);
    return entry;
  }

  removePushSub(room, endpoint) {
    if (!room.pushSubs.delete(endpoint)) return false;
    this.db?.deletePushSub(room, endpoint);
    return true;
  }

  /**
   * Someone picks their own color. It can't be one that another person in the
   * room right now is using. Their earlier messages change to the new color too.
   */
  setColor(room, member, { color }) {
    if (!Number.isInteger(color) || color < 0 || color >= LIMITS.colors) throw new ChatError("invalid", "That isn't one of Flare's colors.");
    for (const m of room.connections.values()) {
      if (m.authorId !== member.authorId && m.color === color) throw new ChatError("color_taken", `${m.name} is using that color right now.`);
    }
    room.colorByAuthor.set(member.authorId, color);
    for (const m of room.connections.values()) if (m.authorId === member.authorId) m.color = color;
    for (const s of room.shares.values()) if (s.authorId === member.authorId) s.color = color;
    for (const msg of room.messages) if (msg.authorId === member.authorId) msg.color = color;
    room.lastActivity = Date.now();
    this.db?.saveColors(room);
    this.db?.recolorMessages(room, member.authorId, color);
    return color;
  }

  /** Moves one of the member's connections to another orbit (what they see and get messages from). */
  view(room, conn, rawChannel) {
    const member = room.connections.get(conn);
    const id = normalizeChannelId(rawChannel);
    if (!member) throw new ChatError("invalid", "Join a room first.");
    if (!id || !room.channels.has(id)) throw new ChatError("not_found", "That orbit no longer exists.");
    member.channel = id;
    return id;
  }

  /** Anyone in the room can start an orbit. Its address comes from the name and never changes. */
  createChannel(room, member, { name: rawName }) {
    const name = cleanChannelName(rawName);
    const id = channelSlug(name);
    if (!id) throw new ChatError("invalid", "Use at least one letter or number in the orbit's name.");
    if (room.channels.has(id)) throw new ChatError("invalid", `There's already an orbit called ${room.channels.get(id).name}.`);
    if (room.channels.size >= LIMITS.channels) throw new ChatError("invalid", `A room can have up to ${LIMITS.channels} orbits.`);
    const channel = { id, name, createdBy: member.authorId, createdAt: Date.now() };
    room.channels.set(id, channel);
    room.lastActivity = Date.now();
    this.db?.saveChannel(room, channel);
    return channel;
  }

  /** Who may rename or delete an orbit: whoever started it, and the room's owner. */
  canManageChannel(room, member, channel) {
    if (room.ownerId === member.authorId) return true;
    return channel.id !== DEFAULT_CHANNEL && channel.createdBy === member.authorId;
  }

  renameChannel(room, member, { id, name: rawName }) {
    const channel = room.channels.get(normalizeChannelId(id) ?? "");
    if (!channel) throw new ChatError("not_found", "That orbit no longer exists.");
    if (!this.canManageChannel(room, member, channel)) throw new ChatError("forbidden", "Only whoever started this orbit, or the room's owner, can rename it.");
    const name = cleanChannelName(rawName);
    const old = channel.name;
    channel.name = name;
    room.lastActivity = Date.now();
    this.db?.saveChannel(room, channel);
    return { channel, old };
  }

  /** Deletes an orbit and its messages. Main can't be deleted. */
  deleteChannel(room, member, { id }) {
    const channel = room.channels.get(normalizeChannelId(id) ?? "");
    if (!channel) throw new ChatError("not_found", "That orbit no longer exists.");
    if (channel.id === DEFAULT_CHANNEL) throw new ChatError("forbidden", "The main orbit can't be deleted.");
    if (!this.canManageChannel(room, member, channel)) throw new ChatError("forbidden", "Only whoever started this orbit, or the room's owner, can delete it.");
    room.channels.delete(channel.id);
    for (const m of room.channelMessages(channel.id)) room.remove(m);
    room.lastActivity = Date.now();
    this.db?.deleteChannel(room, channel.id);
    // Anyone looking at it moves back to main.
    const moved = [];
    for (const [conn, m] of room.connections) if (m.channel === channel.id) { m.channel = DEFAULT_CHANNEL; moved.push(conn); }
    return { channel, moved };
  }

  deleteRoom(room, member) {
    if (room.ownerId !== member.authorId) throw new ChatError("forbidden", "Only the person who started the room can delete it.");
    this.rooms.delete(room.name);
    this.db?.deleteRoom(room.name);
  }

  /**
   * Housekeeping. Empty rooms are dropped from memory after `idleMs` (they stay
   * on disk and reload when someone visits). Rooms with no activity for `ttlMs`
   * are deleted for good; a ttlMs of 0 keeps rooms forever.
   */
  sweep({ idleMs, ttlMs }) {
    const now = Date.now();
    for (const [name, room] of this.rooms) {
      if (room.connections.size > 0) continue;
      const idle = now - room.lastActivity;
      if (ttlMs > 0 && idle > ttlMs) {
        this.rooms.delete(name);
        this.db?.deleteRoom(name);
      } else if (this.db && idle > idleMs) {
        this.db.touchRoom(room); // remember when it was last used
        this.rooms.delete(name); // still saved on disk
      }
    }
    if (ttlMs > 0 && this.db) {
      for (const name of this.db.staleRoomNames(now - ttlMs)) {
        if (!this.rooms.has(name)) this.db.deleteRoom(name);
      }
    }
  }
}
