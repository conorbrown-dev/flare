// Link previews: when a message holds a web link, the server fetches the page and
// pulls out its title, description, site name and preview image (Open Graph and
// Twitter card tags, falling back to <title>). The server does the fetching so
// viewers' browsers never contact the linked site (their IP addresses stay
// private) and no CORS is involved. The image is fetched too and served from
// /api/link-image/<key>, so it loads from Flare itself.
//
// Fetching arbitrary addresses from a server is risky (server-side request
// forgery), so every request, including each redirect, is checked:
//   - only http and https on ports 80 and 443, no user:password@ in the address
//   - the host name must resolve only to public addresses: loopback, private,
//     link-local (cloud metadata), carrier-grade NAT, multicast, reserved and
//     IPv6 unique-local addresses are refused. The check runs at connect time,
//     on the address actually dialled, so DNS rebinding can't slip past it.
//   - pages are read up to 512 KB (stopping at </head>), images up to 1.5 MB,
//     with a time limit for the whole fetch, at most 5 redirects
//   - only HTML is parsed; images must really be PNG, JPEG, GIF or WebP
//     (checked from their first bytes, not the server's word)
// Results are cached (24 hours for a preview, 1 hour for "no preview").
import crypto from "node:crypto";
import dns from "node:dns";
import http from "node:http";
import https from "node:https";
import net from "node:net";
import zlib from "node:zlib";

export const PREVIEW_LIMITS = {
  url: 2000,
  htmlBytes: 512 * 1024,
  imageBytes: 1_500_000,
  timeoutMs: 8000, // whole page fetch, redirects included
  imageTimeoutMs: 8000,
  redirects: 5,
  title: 200,
  description: 300,
  siteName: 80,
  concurrent: 4, // fetches at once, server-wide
  okTtlMs: 24 * 3600_000,
  failTtlMs: 3600_000,
  keepMs: 30 * 86_400_000, // cached previews are dropped after 30 days; images too, once no message shows them
};

const USER_AGENT = "Mozilla/5.0 (compatible; FlareLinkPreview/1.0; +link preview for a chat message)";

// Same rule the client uses to make links clickable (src/components/MessageItem.tsx).
const URL_RE = /(https?:\/\/[^\s<]+[^\s<.,;:!?)\]'"])/g;

/** The first http(s) link in a message's text, or null. */
export function firstUrl(text) {
  if (typeof text !== "string") return null;
  for (const m of text.matchAll(URL_RE)) {
    const url = normalizeUrl(m[0]);
    if (url) return url;
  }
  return null;
}

/** A clean http(s) URL string (fragment removed), or null if it isn't one we'd fetch. */
export function normalizeUrl(raw) {
  if (typeof raw !== "string" || raw.length > PREVIEW_LIMITS.url) return null;
  let url;
  try { url = new URL(raw); } catch { return null; }
  if (url.protocol !== "http:" && url.protocol !== "https:") return null;
  if (url.username || url.password) return null;
  url.hash = "";
  return url.href;
}

const keyFor = (s) => crypto.createHash("sha256").update(s).digest("hex").slice(0, 32);

// ---------- Address checks ----------

const BLOCKED = new net.BlockList();
for (const [addr, bits] of [
  ["0.0.0.0", 8], ["10.0.0.0", 8], ["100.64.0.0", 10], ["127.0.0.0", 8], ["169.254.0.0", 16],
  ["172.16.0.0", 12], ["192.0.0.0", 24], ["192.0.2.0", 24], ["192.88.99.0", 24], ["192.168.0.0", 16],
  ["198.18.0.0", 15], ["198.51.100.0", 24], ["203.0.113.0", 24], ["224.0.0.0", 4], ["240.0.0.0", 4],
]) BLOCKED.addSubnet(addr, bits, "ipv4");
for (const [addr, bits] of [
  ["::", 128], ["::1", 128], ["fc00::", 7], ["fe80::", 10], ["fec0::", 10], ["ff00::", 8],
  ["2001:db8::", 32], ["100::", 64], ["2001::", 32], ["2002::", 16],
]) BLOCKED.addSubnet(addr, bits, "ipv6");

/** IPv4 address hidden inside an IPv6 one (::ffff:a.b.c.d, ::a.b.c.d, 64:ff9b::a.b.c.d), or null. */
function embeddedIpv4(ip) {
  const lower = ip.toLowerCase();
  const m = /^(?:::ffff:|::|64:ff9b::)(?:(\d+\.\d+\.\d+\.\d+)|([0-9a-f]{1,4}):([0-9a-f]{1,4}))$/.exec(lower);
  if (!m) return null;
  if (m[1]) return m[1];
  const hi = parseInt(m[2], 16), lo = parseInt(m[3], 16);
  return `${hi >> 8}.${hi & 255}.${lo >> 8}.${lo & 255}`;
}

/** True if this IP address is one a link preview must never reach. */
export function isBlockedAddress(ip) {
  const family = net.isIP(ip);
  if (family === 4) return BLOCKED.check(ip, "ipv4");
  if (family === 6) {
    const v4 = embeddedIpv4(ip);
    if (v4) return BLOCKED.check(v4, "ipv4");
    return BLOCKED.check(ip, "ipv6");
  }
  return true; // not an IP address at all
}

const BLOCKED_NAMES = /(^|\.)(localhost|local|internal|localdomain|home|lan|intranet|corp|private)$/i;

class PreviewError extends Error {}

/** Throws unless this URL is one we may connect to. `allowHosts` is for tests only. */
function checkUrl(url, allowHosts) {
  if (url.protocol !== "http:" && url.protocol !== "https:") throw new PreviewError("not http(s)");
  if (url.username || url.password) throw new PreviewError("credentials in URL");
  const host = url.hostname.replace(/^\[|\]$/g, "");
  if (allowHosts.includes(host.toLowerCase())) return host;
  const port = url.port ? Number(url.port) : url.protocol === "https:" ? 443 : 80;
  if (port !== 80 && port !== 443) throw new PreviewError("port not allowed");
  if (net.isIP(host)) {
    if (isBlockedAddress(host)) throw new PreviewError("blocked address");
  } else if (!host.includes(".") || BLOCKED_NAMES.test(host.replace(/\.$/, ""))) {
    throw new PreviewError("blocked host name");
  }
  return host;
}

/**
 * dns.lookup replacement for http.request: resolves the name and refuses it if
 * any of its addresses is private. Runs at connect time, so the address that's
 * checked is the address that's dialled.
 */
function safeLookup(hostname, options, callback) {
  if (typeof options === "function") { callback = options; options = {}; }
  dns.lookup(hostname, { all: true, family: options.family || 0 }, (err, addresses) => {
    if (err) return callback(err);
    if (!addresses.length || addresses.some((a) => isBlockedAddress(a.address))) {
      return callback(Object.assign(new PreviewError(`${hostname} resolves to a private address`), { code: "EPREVIEWBLOCKED" }));
    }
    if (options.all) return callback(null, addresses);
    return callback(null, addresses[0].address, addresses[0].family);
  });
}

// ---------- Fetching ----------

/**
 * One guarded GET, following redirects (each one checked again).
 * Resolves { url, status, type, charset, body } with the body cut at `maxBytes`
 * (or rejects when `strictSize` and the body is bigger).
 */
async function guardedGet(start, { accept, maxBytes, strictSize, timeoutMs, stopAtHeadEnd, allowHosts }) {
  const deadline = Date.now() + timeoutMs;
  let url = new URL(start);
  for (let hop = 0; hop <= PREVIEW_LIMITS.redirects; hop++) {
    const host = checkUrl(url, allowHosts);
    const res = await requestOnce(url, host, { accept, deadline, allowHosts });
    const location = res.headers.location;
    if ([301, 302, 303, 307, 308].includes(res.statusCode) && location) {
      res.destroy();
      url = new URL(location, url);
      continue;
    }
    if (res.statusCode < 200 || res.statusCode >= 300) { res.destroy(); throw new PreviewError(`status ${res.statusCode}`); }
    const contentType = String(res.headers["content-type"] ?? "").toLowerCase();
    const type = contentType.split(";")[0].trim();
    const charset = /charset\s*=\s*"?([\w.:-]+)/.exec(contentType)?.[1] ?? null;
    const body = await readBody(res, { maxBytes, strictSize, deadline, stopAtHeadEnd: stopAtHeadEnd && type.includes("html") });
    return { url, status: res.statusCode, type, charset, body };
  }
  throw new PreviewError("too many redirects");
}

function requestOnce(url, host, { accept, deadline, allowHosts }) {
  return new Promise((resolve, reject) => {
    const lib = url.protocol === "https:" ? https : http;
    const allowed = allowHosts.includes(host.toLowerCase());
    const remaining = deadline - Date.now();
    if (remaining <= 0) return reject(new PreviewError("timed out"));
    const req = lib.request({
      method: "GET",
      protocol: url.protocol,
      hostname: host,
      port: url.port || undefined,
      path: url.pathname + url.search,
      servername: net.isIP(host) ? undefined : host,
      lookup: allowed ? undefined : safeLookup,
      agent: false,
      headers: {
        "user-agent": USER_AGENT,
        accept,
        "accept-language": "en,*;q=0.5",
        "accept-encoding": "gzip, deflate, br",
      },
    });
    const timer = setTimeout(() => req.destroy(new PreviewError("timed out")), remaining);
    req.on("response", (res) => { clearTimeout(timer); resolve(res); });
    req.on("error", (err) => { clearTimeout(timer); reject(err); });
    req.end();
  });
}

function readBody(res, { maxBytes, strictSize, deadline, stopAtHeadEnd }) {
  return new Promise((resolve, reject) => {
    const declared = Number(res.headers["content-length"]);
    if (strictSize && declared > maxBytes) { res.destroy(); return reject(new PreviewError("too large")); }
    const encoding = String(res.headers["content-encoding"] ?? "").toLowerCase().trim();
    let stream = res;
    if (encoding === "gzip" || encoding === "x-gzip") stream = res.pipe(zlib.createGunzip());
    else if (encoding === "deflate") stream = res.pipe(zlib.createInflate());
    else if (encoding === "br") stream = res.pipe(zlib.createBrotliDecompress());
    else if (encoding && encoding !== "identity") { res.destroy(); return reject(new PreviewError("unknown encoding")); }

    const chunks = [];
    let size = 0;
    let done = false;
    const finish = (err) => {
      if (done) return;
      done = true;
      clearTimeout(timer);
      res.destroy();
      if (stream !== res) stream.destroy();
      if (err) reject(err); else resolve(Buffer.concat(chunks));
    };
    const timer = setTimeout(() => finish(new PreviewError("timed out")), Math.max(0, deadline - Date.now()));
    stream.on("data", (chunk) => {
      if (done) return;
      size += chunk.length;
      if (size > maxBytes) {
        if (strictSize) return finish(new PreviewError("too large"));
        chunks.push(chunk.subarray(0, chunk.length - (size - maxBytes)));
        return finish();
      }
      chunks.push(chunk);
      // The tags we want are in <head>; stop reading once it ends.
      if (stopAtHeadEnd && chunk.toString("latin1").toLowerCase().includes("</head")) finish();
    });
    stream.on("end", () => finish());
    stream.on("error", (err) => finish(err));
    res.on("error", (err) => finish(err));
  });
}

// ---------- Images ----------

/** { type, width, height } from an image's first bytes, or null if it isn't PNG, JPEG, GIF or WebP. */
export function sniffImage(buf) {
  if (buf.length >= 24 && buf.readUInt32BE(0) === 0x89504e47 && buf.readUInt32BE(4) === 0x0d0a1a0a) {
    return { type: "image/png", width: buf.readUInt32BE(16), height: buf.readUInt32BE(20) };
  }
  if (buf.length >= 10 && buf.toString("latin1", 0, 4) === "GIF8") {
    return { type: "image/gif", width: buf.readUInt16LE(6), height: buf.readUInt16LE(8) };
  }
  if (buf.length >= 30 && buf.toString("latin1", 0, 4) === "RIFF" && buf.toString("latin1", 8, 12) === "WEBP") {
    const chunk = buf.toString("latin1", 12, 16);
    let width = null, height = null;
    if (chunk === "VP8X") { width = 1 + buf.readUIntLE(24, 3); height = 1 + buf.readUIntLE(27, 3); }
    else if (chunk === "VP8 ") { width = buf.readUInt16LE(26) & 0x3fff; height = buf.readUInt16LE(28) & 0x3fff; }
    else if (chunk === "VP8L") { const b = buf.readUInt32LE(21); width = 1 + (b & 0x3fff); height = 1 + ((b >> 14) & 0x3fff); }
    return { type: "image/webp", width, height };
  }
  if (buf.length >= 4 && buf[0] === 0xff && buf[1] === 0xd8 && buf[2] === 0xff) {
    let width = null, height = null;
    let i = 2;
    while (i + 9 < buf.length) {
      if (buf[i] !== 0xff) { i++; continue; }
      const marker = buf[i + 1];
      if (marker === 0xd8 || marker === 0x01 || (marker >= 0xd0 && marker <= 0xd7) || marker === 0xff) { i += marker === 0xff ? 1 : 2; continue; }
      const len = buf.readUInt16BE(i + 2);
      if (marker >= 0xc0 && marker <= 0xcf && marker !== 0xc4 && marker !== 0xc8 && marker !== 0xcc) {
        height = buf.readUInt16BE(i + 5);
        width = buf.readUInt16BE(i + 7);
        break;
      }
      i += 2 + len;
    }
    return { type: "image/jpeg", width, height };
  }
  return null;
}

// ---------- HTML ----------

const NAMED = {
  amp: "&", lt: "<", gt: ">", quot: '"', apos: "'", nbsp: " ", hellip: "…", mdash: "—", ndash: "–",
  rsquo: "’", lsquo: "‘", rdquo: "”", ldquo: "“", laquo: "«", raquo: "»", copy: "©", reg: "®",
  trade: "™", middot: "·", bull: "•", times: "×", eacute: "é", egrave: "è", aacute: "á", oacute: "ó",
  iacute: "í", uacute: "ú", ntilde: "ñ", uuml: "ü", ouml: "ö", auml: "ä", ccedil: "ç", deg: "°", euro: "€", pound: "£",
};

export function decodeEntities(s) {
  return s.replace(/&(#x[0-9a-f]+|#\d+|[a-z]+);?/gi, (whole, ent) => {
    if (ent[0] === "#") {
      const code = ent[1] === "x" || ent[1] === "X" ? parseInt(ent.slice(2), 16) : parseInt(ent.slice(1), 10);
      return Number.isFinite(code) && code > 0 && code <= 0x10ffff && !(code >= 0xd800 && code <= 0xdfff) ? String.fromCodePoint(code) : "";
    }
    return NAMED[ent.toLowerCase()] ?? whole;
  });
}

/** Plain, single-line text: entities decoded, tags and control characters removed, cut to `max`. */
function clean(s, max) {
  if (typeof s !== "string") return undefined;
  let out = decodeEntities(s.replace(/<[^>]*>/g, " "))
    .replace(/[\u0000-\u001f\u007f-\u009f​-‏‪-‮⁦-⁩]/g, " ")
    .replace(/\s+/g, " ")
    .trim();
  if (!out) return undefined;
  if (out.length > max) out = `${out.slice(0, max - 1).trimEnd()}…`;
  return out;
}

function parseAttributes(s) {
  const attrs = {};
  for (const m of s.matchAll(/([^\s"'<>/=]+)\s*=\s*("([^"]*)"|'([^']*)'|([^\s"'<>`]+))/g)) {
    attrs[m[1].toLowerCase()] = m[3] ?? m[4] ?? m[5] ?? "";
  }
  return attrs;
}

/** The charset a page declares in a <meta> tag, if any. */
function metaCharset(head) {
  return /<meta[^>]+charset\s*=\s*["']?([\w.:-]+)/i.exec(head)?.[1] ?? null;
}

function decodeHtml(body, headerCharset) {
  const sniff = body.subarray(0, 2048).toString("latin1");
  const label = headerCharset || metaCharset(sniff) || "utf-8";
  try { return new TextDecoder(label, { fatal: false }).decode(body); }
  catch { return new TextDecoder("utf-8").decode(body); }
}

/** Pulls the preview fields out of a page's HTML. Image URL is resolved against `pageUrl`. */
export function parsePreview(html, pageUrl) {
  const headEnd = html.search(/<\/head\s*>/i);
  let head = headEnd >= 0 ? html.slice(0, headEnd) : html;
  head = head.replace(/<!--[\s\S]*?-->/g, " ").replace(/<(script|style|noscript)\b[\s\S]*?<\/\1\s*>/gi, " ");
  const meta = {};
  for (const m of head.matchAll(/<meta\b([^>]*)>/gi)) {
    const a = parseAttributes(m[1]);
    const key = (a.property || a.name || a.itemprop || "").toLowerCase().trim();
    if (key && a.content != null && !(key in meta)) meta[key] = a.content;
  }
  const titleTag = /<title\b[^>]*>([\s\S]*?)<\/title\s*>/i.exec(head)?.[1];
  const title = clean(meta["og:title"] ?? meta["twitter:title"] ?? titleTag ?? meta["title"], PREVIEW_LIMITS.title);
  const description = clean(meta["og:description"] ?? meta["twitter:description"] ?? meta["description"], PREVIEW_LIMITS.description);
  const siteName = clean(meta["og:site_name"] ?? meta["application-name"], PREVIEW_LIMITS.siteName);
  let image;
  const rawImage = meta["og:image:secure_url"] ?? meta["og:image:url"] ?? meta["og:image"] ?? meta["twitter:image"] ?? meta["twitter:image:src"] ?? meta["image"];
  if (rawImage) {
    try {
      const u = new URL(decodeEntities(rawImage.trim()), pageUrl);
      if ((u.protocol === "http:" || u.protocol === "https:") && !u.username && !u.password && u.href.length <= PREVIEW_LIMITS.url) image = u.href;
    } catch { /* bad image URL: no image */ }
  }
  return { title, description, siteName, image };
}

/** The object without its empty fields (so it reads the same after a trip through JSON). */
const compact = (o) => Object.fromEntries(Object.entries(o).filter(([, v]) => v != null));

/** "www.example.com" → "example.com", for showing where a link goes. */
function displayHost(url) {
  return new URL(url).hostname.replace(/^www\./, "");
}

// ---------- The previewer ----------

/**
 * Makes link previews, caching them in the database (or in memory without one).
 * `allowHosts` lets tests reach a local server; never set it in production.
 */
export function createLinkPreviewer({ db = null, allowHosts = [], enabled = true, limits = {} } = {}) {
  const L = { ...PREVIEW_LIMITS, ...limits };
  const hosts = allowHosts.map((h) => h.toLowerCase());
  const memory = { previews: new Map(), images: new Map() }; // used when there's no database
  const inFlight = new Map(); // url -> promise, so one link posted twice is fetched once
  let running = 0;
  const waiting = [];

  async function limited(fn) {
    if (running >= L.concurrent) await new Promise((r) => waiting.push(r));
    running++;
    try { return await fn(); } finally {
      running--;
      waiting.shift()?.();
    }
  }

  const store = {
    getPreview: (key) => db ? db.getLinkPreview(key) : memory.previews.get(key) ?? null,
    savePreview: (row) => db ? db.saveLinkPreview(row) : memory.previews.set(row.key, row),
    getImage: (key) => db ? db.getLinkImage(key) : memory.images.get(key) ?? null,
    saveImage: (row) => db ? db.saveLinkImage(row) : memory.images.set(row.key, row),
  };

  async function fetchImage(imageUrl) {
    const key = keyFor(imageUrl);
    const cached = store.getImage(key);
    if (cached && Date.now() - cached.fetchedAt < L.okTtlMs) return cached;
    try {
      const res = await guardedGet(imageUrl, {
        accept: "image/avif;q=0,image/webp,image/png,image/jpeg,image/gif;q=0.8,*/*;q=0.1",
        maxBytes: L.imageBytes, strictSize: true, timeoutMs: L.imageTimeoutMs, allowHosts: hosts,
      });
      const info = sniffImage(res.body);
      if (!info) return null;
      const row = { key, url: imageUrl, type: info.type, width: info.width, height: info.height, data: res.body, fetchedAt: Date.now() };
      store.saveImage(row);
      return row;
    } catch {
      return cached ?? null;
    }
  }

  async function build(url) {
    const page = await guardedGet(url, {
      accept: "text/html,application/xhtml+xml;q=0.9,image/*;q=0.5,*/*;q=0.1",
      maxBytes: L.htmlBytes, strictSize: false, timeoutMs: L.timeoutMs, stopAtHeadEnd: true, allowHosts: hosts,
    });
    const finalUrl = page.url.href;
    // A link straight to a picture: the picture is the preview.
    if (page.type.startsWith("image/")) {
      const image = await fetchImage(finalUrl); // again, with the image size limit
      if (!image) return null;
      return compact({ url, siteName: displayHost(url), image: `/api/link-image/${image.key}`, imageWidth: image.width ?? undefined, imageHeight: image.height ?? undefined });
    }
    if (page.type !== "text/html" && page.type !== "application/xhtml+xml") return null;
    const html = decodeHtml(page.body, page.charset);
    const found = parsePreview(html, finalUrl);
    let image = null;
    if (found.image) image = await fetchImage(found.image);
    if (!found.title && !found.description && !image) return null; // nothing worth showing
    return compact({
      url,
      title: found.title,
      description: found.description,
      siteName: found.siteName ?? displayHost(finalUrl),
      image: image ? `/api/link-image/${image.key}` : undefined,
      imageWidth: image?.width ?? undefined,
      imageHeight: image?.height ?? undefined,
    });
  }

  return {
    enabled,

    /** The preview for a link (cached), or null when there's nothing to show. Never throws. */
    async preview(raw) {
      const url = normalizeUrl(raw);
      if (!enabled || !url) return null;
      const key = keyFor(url);
      const cached = store.getPreview(key);
      if (cached && Date.now() - cached.fetchedAt < (cached.data ? L.okTtlMs : L.failTtlMs)) return cached.data;
      if (inFlight.has(url)) return inFlight.get(url);
      const job = limited(() => build(url))
        .catch(() => null)
        .then((data) => {
          // A failed refresh keeps the last good preview.
          const result = data ?? (cached?.data && Date.now() - cached.fetchedAt < L.keepMs ? cached.data : null);
          store.savePreview({ key, url, data: result, fetchedAt: Date.now() });
          return result;
        })
        .finally(() => inFlight.delete(url));
      inFlight.set(url, job);
      return job;
    },

    /** A cached preview image by key: { type, data } or null. */
    image(key) {
      if (typeof key !== "string" || !/^[0-9a-f]{32}$/.test(key)) return null;
      const row = store.getImage(key);
      return row ? { type: row.type, data: row.data } : null;
    },

    /** Drops previews and images nobody has needed for a while. */
    sweep() {
      const cutoff = Date.now() - L.keepMs;
      if (db) db.sweepLinkPreviews(cutoff);
      else {
        for (const [k, row] of memory.previews) if (row.fetchedAt < cutoff) memory.previews.delete(k);
        for (const [k, row] of memory.images) if (row.fetchedAt < cutoff) memory.images.delete(k);
      }
    },
  };
}
