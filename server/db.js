// Saves rooms and messages to a SQLite file so they survive restarts and deploys.
// Uses Node's built-in SQLite (Node 22.13+), so there is nothing extra to install.
import fs from "node:fs";
import path from "node:path";
import { DatabaseSync } from "node:sqlite";

const SCHEMA = `
  PRAGMA journal_mode = WAL;
  PRAGMA synchronous = NORMAL;
  PRAGMA foreign_keys = ON;

  CREATE TABLE IF NOT EXISTS rooms (
    name          TEXT PRIMARY KEY,
    owner_id      TEXT NOT NULL,
    pw_salt       BLOB,
    pw_hash       BLOB,
    created_at    INTEGER NOT NULL,
    last_activity INTEGER NOT NULL,
    seq           INTEGER NOT NULL DEFAULT 0,
    colors        TEXT NOT NULL DEFAULT '{}'
  );

  CREATE TABLE IF NOT EXISTS messages (
    id         TEXT PRIMARY KEY,
    room       TEXT NOT NULL REFERENCES rooms(name) ON DELETE CASCADE,
    seq        INTEGER NOT NULL,
    temp_id    TEXT,
    author_id  TEXT NOT NULL,
    name       TEXT NOT NULL,
    color      INTEGER NOT NULL,
    kind       TEXT NOT NULL,
    text       TEXT,
    src        TEXT,
    created_at INTEGER NOT NULL,
    edited_at  INTEGER,
    reactions  TEXT NOT NULL DEFAULT '[]'
  );
  CREATE INDEX IF NOT EXISTS messages_by_room ON messages (room, seq);

  -- Orbits: topic channels inside a room (see server/rooms.js). Every room has "main".
  CREATE TABLE IF NOT EXISTS channels (
    room       TEXT NOT NULL REFERENCES rooms(name) ON DELETE CASCADE,
    id         TEXT NOT NULL,
    name       TEXT NOT NULL,
    created_by TEXT NOT NULL,
    created_at INTEGER NOT NULL,
    PRIMARY KEY (room, id)
  );

  -- Web Push: devices that asked for notifications from a room (see server/push.js).
  CREATE TABLE IF NOT EXISTS push_subs (
    room       TEXT NOT NULL REFERENCES rooms(name) ON DELETE CASCADE,
    endpoint   TEXT NOT NULL,
    p256dh     TEXT NOT NULL,
    auth       TEXT NOT NULL,
    author_id  TEXT NOT NULL,
    created_at INTEGER NOT NULL,
    PRIMARY KEY (room, endpoint)
  );

  -- Remembered sign-ins to password rooms, one per device (see server/sessions.js).
  -- device is a SHA-256 of the device cookie; pw_version ties it to the current password.
  CREATE TABLE IF NOT EXISTS room_sessions (
    room       TEXT NOT NULL REFERENCES rooms(name) ON DELETE CASCADE,
    device     TEXT NOT NULL,
    pw_version TEXT NOT NULL,
    author_id  TEXT,
    created_at INTEGER NOT NULL,
    last_used  INTEGER NOT NULL,
    PRIMARY KEY (room, device)
  );

  -- Passkeys (Face ID, fingerprint...) that open a password room (see server/webauthn.js).
  CREATE TABLE IF NOT EXISTS room_passkeys (
    id         TEXT PRIMARY KEY,
    room       TEXT NOT NULL REFERENCES rooms(name) ON DELETE CASCADE,
    public_key TEXT NOT NULL,
    alg        INTEGER NOT NULL,
    sign_count INTEGER NOT NULL DEFAULT 0,
    pw_version TEXT NOT NULL,
    author_id  TEXT NOT NULL,
    created_at INTEGER NOT NULL,
    last_used  INTEGER
  );
  CREATE INDEX IF NOT EXISTS room_passkeys_by_room ON room_passkeys (room);

  -- Link previews (see server/linkPreview.js): cached page details and preview images.
  CREATE TABLE IF NOT EXISTS link_previews (
    key        TEXT PRIMARY KEY,
    url        TEXT NOT NULL,
    data       TEXT,
    fetched_at INTEGER NOT NULL
  );
  -- Video uploads (see server/videos.js): the file is on disk as <id>.<ext>.
  -- message_id is set once the upload is sent as a message.
  CREATE TABLE IF NOT EXISTS videos (
    id         TEXT PRIMARY KEY,
    room       TEXT NOT NULL REFERENCES rooms(name) ON DELETE CASCADE,
    author_id  TEXT NOT NULL,
    ext        TEXT NOT NULL,
    size       INTEGER NOT NULL,
    width      INTEGER,
    height     INTEGER,
    duration   REAL,
    created_at INTEGER NOT NULL,
    message_id TEXT
  );
  CREATE TABLE IF NOT EXISTS link_images (
    key        TEXT PRIMARY KEY,
    url        TEXT NOT NULL,
    type       TEXT NOT NULL,
    width      INTEGER,
    height     INTEGER,
    data       BLOB NOT NULL,
    fetched_at INTEGER NOT NULL
  );
`;

const parsePreview = (json) => { if (!json) return null; try { return JSON.parse(json); } catch { return null; } };

// Reactions are Map(emoji -> Map(authorId -> name)) in memory; stored as JSON pairs.
const reactionsToJson = (reactions) => JSON.stringify([...reactions].map(([emoji, users]) => [emoji, [...users]]));
const reactionsFromJson = (json) => new Map(JSON.parse(json).map(([emoji, users]) => [emoji, new Map(users)]));

export class Db {
  constructor(file) {
    if (file !== ":memory:") fs.mkdirSync(path.dirname(file), { recursive: true });
    this.db = new DatabaseSync(file);
    this.db.exec(SCHEMA);
    // Columns added after the first release; existing databases get them on startup.
    const columns = new Set(this.db.prepare("PRAGMA table_info(rooms)").all().map((c) => c.name));
    if (!columns.has("background")) this.db.exec("ALTER TABLE rooms ADD COLUMN background TEXT");
    if (!columns.has("agent_token_hash")) this.db.exec("ALTER TABLE rooms ADD COLUMN agent_token_hash BLOB");
    if (!columns.has("agent_token_created")) this.db.exec("ALTER TABLE rooms ADD COLUMN agent_token_created INTEGER");
    const msgColumns = new Set(this.db.prepare("PRAGMA table_info(messages)").all().map((c) => c.name));
    if (!msgColumns.has("lang")) this.db.exec("ALTER TABLE messages ADD COLUMN lang TEXT");
    if (!msgColumns.has("sent_lang")) this.db.exec("ALTER TABLE messages ADD COLUMN sent_lang TEXT");
    if (!msgColumns.has("translations")) this.db.exec("ALTER TABLE messages ADD COLUMN translations TEXT NOT NULL DEFAULT '{}'");
    if (!msgColumns.has("bot")) this.db.exec("ALTER TABLE messages ADD COLUMN bot INTEGER NOT NULL DEFAULT 0");
    if (!msgColumns.has("preview")) this.db.exec("ALTER TABLE messages ADD COLUMN preview TEXT");
    if (!msgColumns.has("media")) this.db.exec("ALTER TABLE messages ADD COLUMN media TEXT"); // a video's size and shape
    // Messages from before orbits existed all belong to the room's main orbit.
    if (!msgColumns.has("channel")) this.db.exec("ALTER TABLE messages ADD COLUMN channel TEXT NOT NULL DEFAULT 'main'");
    const q = (sql) => this.db.prepare(sql);
    this.q = {
      getRoom: q("SELECT * FROM rooms WHERE name = ?"),
      insertRoom: q("INSERT INTO rooms (name, owner_id, pw_salt, pw_hash, created_at, last_activity, seq, colors) VALUES (?, ?, ?, ?, ?, ?, 0, '{}')"),
      touchRoom: q("UPDATE rooms SET last_activity = ?, seq = ? WHERE name = ?"),
      saveColors: q("UPDATE rooms SET colors = ? WHERE name = ?"),
      saveBackground: q("UPDATE rooms SET background = ? WHERE name = ?"),
      saveAgentToken: q("UPDATE rooms SET agent_token_hash = ?, agent_token_created = ? WHERE name = ?"),
      deleteRoom: q("DELETE FROM rooms WHERE name = ?"),
      getMessages: q("SELECT * FROM messages WHERE room = ? ORDER BY seq"),
      insertMessage: q(`INSERT INTO messages (id, room, seq, temp_id, author_id, name, color, kind, text, src, created_at, edited_at, reactions, lang, sent_lang, translations, bot, channel, media)
                        VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`),
      updateMessage: q("UPDATE messages SET text = ?, edited_at = ?, reactions = ?, translations = ? WHERE id = ?"),
      deleteMessage: q("DELETE FROM messages WHERE id = ?"),
      getChannels: q("SELECT * FROM channels WHERE room = ? ORDER BY created_at"),
      saveChannel: q(`INSERT INTO channels (room, id, name, created_by, created_at) VALUES (?, ?, ?, ?, ?)
                      ON CONFLICT (room, id) DO UPDATE SET name = excluded.name`),
      deleteChannel: q("DELETE FROM channels WHERE room = ? AND id = ?"),
      deleteChannelMessages: q("DELETE FROM messages WHERE room = ? AND channel = ?"),
      staleRooms: q("SELECT name FROM rooms WHERE last_activity < ?"),
      getPushSubs: q("SELECT * FROM push_subs WHERE room = ? ORDER BY created_at"),
      savePushSub: q(`INSERT INTO push_subs (room, endpoint, p256dh, auth, author_id, created_at) VALUES (?, ?, ?, ?, ?, ?)
                      ON CONFLICT (room, endpoint) DO UPDATE SET p256dh = excluded.p256dh, auth = excluded.auth, author_id = excluded.author_id, created_at = excluded.created_at`),
      deletePushSub: q("DELETE FROM push_subs WHERE room = ? AND endpoint = ?"),
      savePreview: q("UPDATE messages SET preview = ? WHERE id = ?"),
      recolorMessages: q("UPDATE messages SET color = ? WHERE room = ? AND author_id = ?"),
      renameMessages: q("UPDATE messages SET name = ? WHERE room = ? AND author_id = ?"),
      getSession: q("SELECT * FROM room_sessions WHERE room = ? AND device = ?"),
      saveSession: q(`INSERT INTO room_sessions (room, device, pw_version, author_id, created_at, last_used) VALUES (?, ?, ?, ?, ?, ?)
                      ON CONFLICT (room, device) DO UPDATE SET pw_version = excluded.pw_version, author_id = excluded.author_id, last_used = excluded.last_used`),
      deleteSession: q("DELETE FROM room_sessions WHERE room = ? AND device = ?"),
      deleteOtherSessions: q("DELETE FROM room_sessions WHERE room = ? AND device != ?"),
      sweepSessions: q("DELETE FROM room_sessions WHERE last_used < ?"),
      getPasskey: q("SELECT * FROM room_passkeys WHERE id = ?"),
      roomPasskeys: q("SELECT * FROM room_passkeys WHERE room = ? AND pw_version = ? ORDER BY created_at"),
      insertPasskey: q("INSERT INTO room_passkeys (id, room, public_key, alg, sign_count, pw_version, author_id, created_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?)"),
      usePasskey: q("UPDATE room_passkeys SET sign_count = ?, last_used = ? WHERE id = ?"),
      deleteAuthorPasskeys: q("DELETE FROM room_passkeys WHERE room = ? AND author_id = ?"),
      deleteOtherPasskeys: q("DELETE FROM room_passkeys WHERE room = ? AND author_id != ?"),
      getLinkPreview: q("SELECT * FROM link_previews WHERE key = ?"),
      saveLinkPreview: q(`INSERT INTO link_previews (key, url, data, fetched_at) VALUES (?, ?, ?, ?)
                          ON CONFLICT (key) DO UPDATE SET url = excluded.url, data = excluded.data, fetched_at = excluded.fetched_at`),
      getLinkImage: q("SELECT * FROM link_images WHERE key = ?"),
      saveLinkImage: q(`INSERT INTO link_images (key, url, type, width, height, data, fetched_at) VALUES (?, ?, ?, ?, ?, ?, ?)
                        ON CONFLICT (key) DO UPDATE SET url = excluded.url, type = excluded.type, width = excluded.width,
                          height = excluded.height, data = excluded.data, fetched_at = excluded.fetched_at`),
      addVideo: q(`INSERT INTO videos (id, room, author_id, ext, size, width, height, duration, created_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)`),
      getVideo: q("SELECT * FROM videos WHERE id = ?"),
      claimVideo: q("UPDATE videos SET message_id = ? WHERE id = ?"),
      deleteVideo: q("DELETE FROM videos WHERE id = ?"),
      videoBytes: q("SELECT COALESCE(SUM(size), 0) AS total FROM videos"),
      videoIds: q("SELECT id FROM videos"),
      // Uploads never sent in time, and videos whose message no longer exists.
      orphanVideos: q(`SELECT id, ext FROM videos WHERE (message_id IS NULL AND created_at < ?)
                       OR (message_id IS NOT NULL AND NOT EXISTS (SELECT 1 FROM messages WHERE messages.id = videos.message_id))`),
      sweepLinkPreviews: q("DELETE FROM link_previews WHERE fetched_at < ?"),
      // An old image goes only once no saved message shows it.
      sweepLinkImages: q(`DELETE FROM link_images WHERE fetched_at < ?
                          AND NOT EXISTS (SELECT 1 FROM messages WHERE messages.preview LIKE '%/api/link-image/' || link_images.key || '%')`),
    };
  }

  /** Everything needed to rebuild a room in memory, or null if it doesn't exist. */
  loadRoom(name) {
    const row = this.q.getRoom.get(name);
    if (!row) return null;
    return {
      ownerId: row.owner_id,
      password: row.pw_hash ? { salt: Buffer.from(row.pw_salt), hash: Buffer.from(row.pw_hash) } : null,
      createdAt: row.created_at,
      lastActivity: row.last_activity,
      seq: row.seq,
      colors: new Map(Object.entries(JSON.parse(row.colors))),
      background: row.background ?? null,
      agentToken: row.agent_token_hash ? { hash: Buffer.from(row.agent_token_hash), createdAt: row.agent_token_created } : null,
      channels: this.q.getChannels.all(name).map((c) => ({ id: c.id, name: c.name, createdBy: c.created_by, createdAt: c.created_at })),
      pushSubs: new Map(this.q.getPushSubs.all(name).map((s) => [s.endpoint, {
        endpoint: s.endpoint, p256dh: s.p256dh, auth: s.auth, authorId: s.author_id, createdAt: s.created_at,
      }])),
      messages: this.q.getMessages.all(name).map((m) => ({
        id: m.id,
        seq: m.seq,
        tempId: m.temp_id ?? undefined,
        authorId: m.author_id,
        name: m.name,
        color: m.color,
        kind: m.kind,
        text: m.text ?? undefined,
        src: m.src ?? undefined,
        createdAt: m.created_at,
        editedAt: m.edited_at ?? undefined,
        reactions: reactionsFromJson(m.reactions),
        lang: m.lang ?? null,
        sentLang: m.sent_lang ?? null,
        translations: JSON.parse(m.translations ?? "{}"),
        bot: !!m.bot,
        preview: parsePreview(m.preview),
        channel: m.channel ?? "main",
        media: parsePreview(m.media) ?? undefined,
      })),
    };
  }

  createRoom(room) {
    this.q.insertRoom.run(room.name, room.ownerId, room.password?.salt ?? null, room.password?.hash ?? null, room.createdAt, room.lastActivity);
  }

  saveColors(room) {
    this.q.saveColors.run(JSON.stringify(Object.fromEntries(room.colorByAuthor)), room.name);
  }

  /** Someone changed their color: their earlier messages in the room change with it. */
  recolorMessages(room, authorId, color) {
    this.q.recolorMessages.run(color, room.name, authorId);
  }

  /**
   * Someone changed their name: their earlier messages in the room show the new one,
   * and so do their reactions (`reacted`: the messages whose reactions changed).
   */
  renameAuthor(room, authorId, name, reacted = []) {
    this.transaction(() => {
      this.q.renameMessages.run(name, room.name, authorId);
      for (const m of reacted) this.q.updateMessage.run(m.text ?? null, m.editedAt ?? null, reactionsToJson(m.reactions), JSON.stringify(m.translations ?? {}), m.id);
      this.q.touchRoom.run(room.lastActivity, room.seq, room.name);
    });
  }

  saveBackground(room) {
    this.q.saveBackground.run(room.background, room.name);
  }

  saveAgentToken(room) {
    this.q.saveAgentToken.run(room.agentToken?.hash ?? null, room.agentToken?.createdAt ?? null, room.name);
  }

  /** Adds an orbit, or saves a new name for one. */
  saveChannel(room, c) {
    this.q.saveChannel.run(room.name, c.id, c.name, c.createdBy, c.createdAt);
  }

  /** Removes an orbit and every message in it. */
  deleteChannel(room, id) {
    this.transaction(() => {
      this.q.deleteChannelMessages.run(room.name, id);
      this.q.deleteChannel.run(room.name, id);
      this.q.touchRoom.run(room.lastActivity, room.seq, room.name);
    });
  }

  savePushSub(room, sub) {
    this.q.savePushSub.run(room.name, sub.endpoint, sub.p256dh, sub.auth, sub.authorId, sub.createdAt);
  }

  deletePushSub(room, endpoint) {
    this.q.deletePushSub.run(room.name, endpoint);
  }

  /** Adds a message (claiming its video upload, if any) and drops any trimmed ones in a single transaction. */
  addMessage(room, m, trimmed, videoId = null) {
    this.transaction(() => {
      this.q.insertMessage.run(m.id, room.name, m.seq, m.tempId ?? null, m.authorId, m.name, m.color, m.kind,
        m.text ?? null, m.src ?? null, m.createdAt, m.editedAt ?? null, reactionsToJson(m.reactions),
        m.lang ?? null, m.sentLang ?? null, JSON.stringify(m.translations ?? {}), m.bot ? 1 : 0, m.channel ?? "main", m.media ? JSON.stringify(m.media) : null);
      if (videoId) this.q.claimVideo.run(m.id, videoId); // the upload now belongs to this message
      for (const old of trimmed) this.q.deleteMessage.run(old.id);
      this.q.touchRoom.run(room.lastActivity, room.seq, room.name);
    });
  }

  updateMessage(room, m) {
    this.transaction(() => {
      this.q.updateMessage.run(m.text ?? null, m.editedAt ?? null, reactionsToJson(m.reactions), JSON.stringify(m.translations ?? {}), m.id);
      this.q.touchRoom.run(room.lastActivity, room.seq, room.name);
    });
  }

  /** Saves (or clears, with null) a message's link preview. */
  savePreview(m) {
    this.q.savePreview.run(m.preview ? JSON.stringify(m.preview) : null, m.id);
  }

  getLinkPreview(key) {
    const row = this.q.getLinkPreview.get(key);
    return row ? { key: row.key, url: row.url, data: parsePreview(row.data), fetchedAt: row.fetched_at } : null;
  }

  saveLinkPreview({ key, url, data, fetchedAt }) {
    this.q.saveLinkPreview.run(key, url, data ? JSON.stringify(data) : null, fetchedAt);
  }

  getLinkImage(key) {
    const row = this.q.getLinkImage.get(key);
    return row ? { key: row.key, url: row.url, type: row.type, width: row.width, height: row.height, data: Buffer.from(row.data), fetchedAt: row.fetched_at } : null;
  }

  saveLinkImage({ key, url, type, width, height, data, fetchedAt }) {
    this.q.saveLinkImage.run(key, url, type, width ?? null, height ?? null, data, fetchedAt);
  }

  sweepLinkPreviews(cutoff) {
    this.q.sweepLinkPreviews.run(cutoff);
    this.q.sweepLinkImages.run(cutoff);
  }

  // ----- Video uploads (server/videos.js) -----
  #video(r) {
    return r ? { id: r.id, room: r.room, authorId: r.author_id, ext: r.ext, size: r.size, width: r.width, height: r.height, duration: r.duration, createdAt: r.created_at, messageId: r.message_id } : null;
  }
  addVideo(v) { this.q.addVideo.run(v.id, v.room, v.authorId, v.ext, v.size, v.width ?? null, v.height ?? null, v.duration ?? null, v.createdAt); }
  getVideo(id) { return this.#video(this.q.getVideo.get(id)); }
  claimVideo(id, messageId) { this.q.claimVideo.run(messageId, id); }
  deleteVideo(id) { this.q.deleteVideo.run(id); }
  videoBytes() { return Number(this.q.videoBytes.get().total); }
  videoIds() { return this.q.videoIds.all().map((r) => r.id); }
  orphanVideos(unclaimedBefore) { return this.q.orphanVideos.all(unclaimedBefore); }

  // ----- Remembered sign-ins (server/sessions.js) -----
  getSession(room, device) {
    const r = this.q.getSession.get(room, device);
    return r ? { pwVersion: r.pw_version, authorId: r.author_id, createdAt: r.created_at, lastUsed: r.last_used } : null;
  }
  saveSession(room, device, pwVersion, authorId, at) { this.q.saveSession.run(room, device, pwVersion, authorId ?? null, at, at); }
  deleteSession(room, device) { this.q.deleteSession.run(room, device); }
  deleteOtherSessions(room, keepDevice) { return Number(this.q.deleteOtherSessions.run(room, keepDevice).changes); }
  sweepSessions(cutoff) { this.q.sweepSessions.run(cutoff); }

  // ----- Passkeys (server/webauthn.js) -----
  #passkey(r) {
    return r ? { id: r.id, room: r.room, publicKey: JSON.parse(r.public_key), alg: r.alg, signCount: r.sign_count, pwVersion: r.pw_version, authorId: r.author_id, createdAt: r.created_at, lastUsed: r.last_used } : null;
  }
  getPasskey(id) { return this.#passkey(this.q.getPasskey.get(id)); }
  /** The room's passkeys that still match its current password. */
  roomPasskeys(room, pwVersion) { return this.q.roomPasskeys.all(room, pwVersion).map((r) => this.#passkey(r)); }
  addPasskey(p) { this.q.insertPasskey.run(p.id, p.room, JSON.stringify(p.publicKey), p.alg, p.signCount, p.pwVersion, p.authorId, p.createdAt); }
  usePasskey(id, signCount, at) { this.q.usePasskey.run(signCount, at, id); }
  deleteAuthorPasskeys(room, authorId) { return Number(this.q.deleteAuthorPasskeys.run(room, authorId).changes); }
  deleteOtherPasskeys(room, keepAuthorId) { return Number(this.q.deleteOtherPasskeys.run(room, keepAuthorId).changes); }

  deleteMessage(room, m) {
    this.transaction(() => {
      this.q.deleteMessage.run(m.id);
      this.q.touchRoom.run(room.lastActivity, room.seq, room.name);
    });
  }

  touchRoom(room) {
    this.q.touchRoom.run(room.lastActivity, room.seq, room.name);
  }

  deleteRoom(name) {
    this.q.deleteRoom.run(name); // messages go with it (ON DELETE CASCADE)
  }

  staleRoomNames(cutoff) {
    return this.q.staleRooms.all(cutoff).map((r) => r.name);
  }

  transaction(fn) {
    this.db.exec("BEGIN");
    try { fn(); this.db.exec("COMMIT"); } catch (err) { this.db.exec("ROLLBACK"); throw err; }
  }

  close() { this.db.close(); }
}
