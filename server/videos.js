// Video uploads. The file goes to the data volume (DATA_DIR/videos), one row per
// upload goes in the database (the `videos` table), and the chat message points
// at /api/videos/<id>. An upload that isn't sent as a message within the hour,
// and a video whose message is gone (deleted, trimmed, its orbit or room deleted),
// is removed by sweep().
import fs from "node:fs";
import path from "node:path";
import crypto from "node:crypto";

const MB = 1024 * 1024;
const mb = (raw, fallback) => {
  const n = Number(raw);
  return Math.round((Number.isFinite(n) && n > 0 ? n : fallback) * MB);
};

export const VIDEO_LIMITS = {
  maxBytes: mb(process.env.VIDEO_MAX_MB, 100), // one video
  totalBytes: mb(process.env.VIDEO_STORAGE_MB, 2500), // every video on the server
  reserveBytes: 300 * MB, // free disk always left for the database
  unclaimedMs: 60 * 60_000, // an upload must be sent as a message within this long
  uploadsPerWindow: 12, // per person, per window
  windowMs: 10 * 60_000,
  concurrent: 2, // uploads at once per person
};

export const VIDEO_ID = /^[0-9a-f]{32}$/;

/** How a file is served. QuickTime (.mov) is sent as MP4: Chrome only plays it under that name, Safari plays both. */
export const VIDEO_TYPES = { mp4: "video/mp4", mov: "video/mp4", webm: "video/webm" };

/**
 * Looks at a file's first bytes and says what kind of video it is: MP4 and QuickTime
 * (iPhone) files start with an "ftyp" box, WebM with an EBML header naming "webm".
 * Anything else (including other files renamed to .mp4) returns null.
 */
export function sniffVideo(buf) {
  if (!buf || buf.length < 12) return null;
  const box = buf.toString("latin1", 4, 8);
  if (box === "ftyp") {
    const brand = buf.toString("latin1", 8, 12);
    if (/^(avif|avis|heic|heix|mif1|msf1|jp2 |crx |M4A |M4B |M4P )$/.test(brand)) return null; // pictures and audio in the same container
    return brand === "qt  " ? { ext: "mov" } : { ext: "mp4" };
  }
  if (["moov", "mdat", "wide", "free"].includes(box)) return { ext: "mov" }; // older QuickTime files
  if (buf[0] === 0x1a && buf[1] === 0x45 && buf[2] === 0xdf && buf[3] === 0xa3) {
    return buf.subarray(0, 64).includes(Buffer.from("webm")) ? { ext: "webm" } : null;
  }
  return null;
}

export class UploadError extends Error {
  constructor(status, message) {
    super(message);
    this.status = status;
  }
}

const clampInt = (v, max) => { const n = Math.round(Number(v)); return Number.isFinite(n) && n > 0 && n <= max ? n : null; };

/** `dir` is where files go; `db` is the Db (server/db.js). */
export function createVideoStore({ db, dir, limits = VIDEO_LIMITS, now = () => Date.now() }) {
  fs.mkdirSync(dir, { recursive: true });
  const fileOf = (row) => path.join(dir, `${row.id}.${row.ext}`);
  const recent = new Map(); // authorId -> upload times in the window
  const active = new Map(); // authorId -> uploads running now

  function freeBytes() {
    try { const s = fs.statfsSync(dir); return s.bavail * s.bsize; } catch { return Infinity; }
  }

  return {
    limits,
    dir,
    file: fileOf,
    get: (id) => (VIDEO_ID.test(String(id)) ? db.getVideo(id) : null),

    /**
     * Saves an upload from `req` (the raw file as the request body). Checks its size
     * against the limits before and while reading, and its first bytes for a real video.
     */
    async receive(req, { room, authorId, width, height, duration }) {
      const length = Number(req.headers["content-length"]);
      if (!Number.isInteger(length) || length <= 0) throw new UploadError(411, "The upload needs its size.");
      if (length > limits.maxBytes) throw new UploadError(413, `Videos can be up to ${Math.round(limits.maxBytes / MB)} MB.`);
      const t = now();
      const times = (recent.get(authorId) ?? []).filter((at) => at > t - limits.windowMs);
      if (times.length >= limits.uploadsPerWindow) throw new UploadError(429, "That's a lot of videos at once. Try again in a few minutes.");
      if ((active.get(authorId) ?? 0) >= limits.concurrent) throw new UploadError(429, `Up to ${limits.concurrent} videos can upload at once.`);
      if (db.videoBytes() + length > limits.totalBytes || freeBytes() - length < limits.reserveBytes) {
        throw new UploadError(507, "Flare's video storage is full right now.");
      }
      times.push(t);
      recent.set(authorId, times);
      active.set(authorId, (active.get(authorId) ?? 0) + 1);

      const id = crypto.randomBytes(16).toString("hex");
      const tmp = path.join(dir, `.tmp-${id}`);
      try {
        const kind = await new Promise((resolve, reject) => {
          const out = fs.createWriteStream(tmp, { flags: "wx" });
          let received = 0;
          let head = Buffer.alloc(0);
          let sniffed = null;
          let failed = false;
          const fail = (err) => {
            if (failed) return;
            failed = true;
            req.unpipe?.(out);
            out.destroy();
            reject(err);
          };
          req.on("data", (chunk) => {
            if (failed) return;
            received += chunk.length;
            if (received > length || received > limits.maxBytes) return fail(new UploadError(413, `Videos can be up to ${Math.round(limits.maxBytes / MB)} MB.`));
            if (!sniffed) {
              head = Buffer.concat([head, chunk]).subarray(0, 64);
              if (head.length >= 64 || received === length) {
                sniffed = sniffVideo(head);
                if (!sniffed) return fail(new UploadError(415, "That file isn't a video Flare can play. Send an MP4, MOV or WebM video."));
              }
            }
            if (!out.write(chunk)) { req.pause(); out.once("drain", () => req.resume()); }
          });
          req.on("end", () => {
            if (failed) return;
            if (received !== length || !sniffed) return fail(new UploadError(400, "The upload stopped part way. Try again."));
            out.end(() => resolve(sniffed));
          });
          req.on("aborted", () => fail(new UploadError(400, "The upload stopped part way. Try again.")));
          req.on("error", fail);
          out.on("error", fail);
        });
        const row = {
          id, room, authorId, ext: kind.ext, size: length,
          width: clampInt(width, 16384), height: clampInt(height, 16384),
          duration: Number.isFinite(Number(duration)) && Number(duration) > 0 ? Math.min(Number(duration), 86_400) : null,
          createdAt: now(),
        };
        fs.renameSync(tmp, fileOf(row));
        db.addVideo(row);
        return row;
      } catch (err) {
        fs.rm(tmp, { force: true }, () => {});
        throw err;
      } finally {
        active.set(authorId, (active.get(authorId) ?? 1) - 1);
      }
    },

    /** An upload this person made in this room that hasn't been sent as a message yet. */
    pending(id, room, authorId) {
      const row = this.get(id);
      if (!row || row.room !== room || row.authorId !== authorId || row.messageId) return null;
      if (row.createdAt < now() - limits.unclaimedMs) return null;
      return row;
    },

    claim(id, messageId) { db.claimVideo(id, messageId); },

    /** Removes expired uploads, videos whose messages are gone, and files with no row. */
    sweep() {
      for (const row of db.orphanVideos(now() - limits.unclaimedMs)) {
        db.deleteVideo(row.id);
        fs.rm(fileOf(row), { force: true }, () => {});
      }
      const known = new Set(db.videoIds());
      let names = [];
      try { names = fs.readdirSync(dir); } catch { return; }
      for (const name of names) {
        const full = path.join(dir, name);
        if (name.startsWith(".tmp-")) {
          // An upload still running has a fresh file; a stale one was cut off.
          try { if (fs.statSync(full).mtimeMs < now() - limits.unclaimedMs) fs.rmSync(full, { force: true }); } catch { /* gone */ }
          continue;
        }
        const id = name.split(".")[0];
        if (VIDEO_ID.test(id) && !known.has(id)) fs.rm(full, { force: true }, () => {});
      }
    },
  };
}
