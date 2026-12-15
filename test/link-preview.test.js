// Link previews: parsing, the private-address guard, fetching from a local test
// server, caching, and how previews attach to messages. Run with `npm test`.
import { test, before, after } from "node:test";
import assert from "node:assert/strict";
import http from "node:http";
import zlib from "node:zlib";
import {
  createLinkPreviewer, firstUrl, normalizeUrl, isBlockedAddress, parsePreview, sniffImage, decodeEntities,
} from "../server/linkPreview.js";
import { RoomStore, publicMessage } from "../server/rooms.js";
import { Db } from "../server/db.js";

/** A tiny PNG header: enough for sniffImage (signature + IHDR with the size). */
function png(width, height) {
  const buf = Buffer.alloc(33);
  Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]).copy(buf, 0);
  buf.writeUInt32BE(13, 8);
  buf.write("IHDR", 12, "latin1");
  buf.writeUInt32BE(width, 16);
  buf.writeUInt32BE(height, 20);
  buf[24] = 8; buf[25] = 6;
  return buf;
}

let server;
let base;
const hits = []; // paths the test server was asked for
const routes = new Map(); // path -> (req, res) => void

before(async () => {
  server = http.createServer((req, res) => {
    hits.push(req.url);
    const route = routes.get(req.url.split("?")[0]);
    if (route) return route(req, res);
    res.writeHead(404); res.end();
  });
  await new Promise((r) => server.listen(0, "127.0.0.1", r));
  base = `http://127.0.0.1:${server.address().port}`;
});
after(() => server.close());

const html = (body, headers = {}) => (req, res) => { res.writeHead(200, { "content-type": "text/html; charset=utf-8", ...headers }); res.end(body); };
const previewer = (opts = {}) => createLinkPreviewer({ allowHosts: ["127.0.0.1"], limits: { timeoutMs: 2000, imageTimeoutMs: 2000 }, ...opts });

// ---------- Pure helpers ----------

test("firstUrl finds the first http(s) link, without trailing punctuation", () => {
  assert.equal(firstUrl("see https://example.com/a?b=1. ok"), "https://example.com/a?b=1");
  assert.equal(firstUrl("(https://example.com/x) and http://two.example"), "https://example.com/x");
  assert.equal(firstUrl("https://example.com/page#section"), "https://example.com/page");
  assert.equal(firstUrl("no links here"), null);
  assert.equal(firstUrl("ftp://example.com"), null);
  assert.equal(firstUrl(undefined), null);
  assert.equal(normalizeUrl("https://user:pw@example.com/"), null);
  assert.equal(normalizeUrl("javascript:alert(1)"), null);
});

test("private, loopback, link-local and reserved addresses are blocked", () => {
  for (const ip of ["127.0.0.1", "10.1.2.3", "172.16.0.1", "192.168.1.1", "169.254.169.254", "100.64.0.1", "0.0.0.0",
    "224.0.0.1", "255.255.255.255", "::1", "::", "fd12:3456::1", "fe80::1", "::ffff:127.0.0.1", "::ffff:7f00:1",
    "::ffff:169.254.169.254", "64:ff9b::10.0.0.1", "not-an-ip"]) {
    assert.equal(isBlockedAddress(ip), true, ip);
  }
  for (const ip of ["93.184.216.34", "1.1.1.1", "2606:4700:4700::1111", "::ffff:8.8.8.8"]) {
    assert.equal(isBlockedAddress(ip), false, ip);
  }
});

test("parsePreview reads Open Graph tags in any attribute order and decodes entities", () => {
  const page = `<html><head>
    <title>Fallback title</title>
    <meta content="Tom &amp; Jerry&#39;s &quot;big&quot; day" property="og:title">
    <meta name="description" content="Plain description">
    <meta property='og:description' content='OG description &#x2014; with a dash'>
    <meta property="og:site_name" content="Example News">
    <meta property="og:image" content="/images/share.png">
    <!-- <meta property="og:title" content="commented out"> -->
    <script>var x = '<meta property="og:title" content="in a script">';</script>
  </head><body><meta property="og:title" content="in the body"></body></html>`;
  const p = parsePreview(page, "https://example.com/articles/1");
  assert.equal(p.title, `Tom & Jerry's "big" day`);
  assert.equal(p.description, "OG description — with a dash");
  assert.equal(p.siteName, "Example News");
  assert.equal(p.image, "https://example.com/images/share.png");
});

test("parsePreview falls back to <title> and the description meta tag, and trims long text", () => {
  const p = parsePreview(`<head><title>  Just a   title\n</title><meta name="description" content="${"word ".repeat(200)}"></head>`, "https://example.com/");
  assert.equal(p.title, "Just a title");
  assert.ok(p.description.length <= 300 && p.description.endsWith("…"));
  assert.equal(p.image, undefined);
  assert.equal(parsePreview(`<head><meta property="og:image" content="javascript:alert(1)"></head>`, "https://example.com/").image, undefined);
});

test("decodeEntities leaves unknown entities and refuses bad code points", () => {
  assert.equal(decodeEntities("&amp;&lt;b&gt; &unknown; &#0; &#xD800;"), "&<b> &unknown;  ");
});

test("sniffImage checks the bytes, not the label", () => {
  assert.deepEqual(sniffImage(png(1200, 630)), { type: "image/png", width: 1200, height: 630 });
  assert.equal(sniffImage(Buffer.from("<html>not an image</html>")), null);
  const gif = Buffer.from("GIF89a\x10\x00\x20\x00", "latin1");
  assert.deepEqual(sniffImage(gif), { type: "image/gif", width: 16, height: 32 });
});

// ---------- Fetching (against a local server the tests allow) ----------

test("a page with Open Graph tags gives a preview with the image served from Flare", async () => {
  routes.set("/og", html(`<head><meta property="og:title" content="A page"><meta property="og:description" content="About it">
    <meta property="og:image" content="/share.png"></head>`));
  routes.set("/share.png", (req, res) => { res.writeHead(200, { "content-type": "image/png" }); res.end(png(1200, 630)); });
  const p = previewer();
  const preview = await p.preview(`${base}/og`);
  assert.equal(preview.title, "A page");
  assert.equal(preview.description, "About it");
  assert.equal(preview.siteName, "127.0.0.1");
  assert.match(preview.image, /^\/api\/link-image\/[0-9a-f]{32}$/);
  assert.equal(preview.imageWidth, 1200);
  assert.equal(preview.imageHeight, 630);
  const image = p.image(preview.image.split("/").pop());
  assert.equal(image.type, "image/png");
  assert.deepEqual(image.data, png(1200, 630));
});

test("previews are cached: the same link isn't fetched twice", async () => {
  let count = 0;
  routes.set("/cached", (req, res) => { count++; html("<title>Cached</title>")(req, res); });
  const p = previewer();
  const [a, b] = await Promise.all([p.preview(`${base}/cached`), p.preview(`${base}/cached`)]);
  const c = await p.preview(`${base}/cached#another-part`);
  assert.equal(a.title, "Cached");
  assert.deepEqual(a, b);
  assert.deepEqual(a, c);
  assert.equal(count, 1);
});

test("a page with only a <title> still gets a small preview; one with nothing gets none", async () => {
  routes.set("/title-only", html("<html><head><title>Only a title</title></head><body>hi</body></html>"));
  routes.set("/nothing", html("<html><head></head><body>no tags</body></html>"));
  const p = previewer();
  const preview = await p.preview(`${base}/title-only`);
  assert.equal(preview.title, "Only a title");
  assert.equal(preview.image, undefined);
  assert.equal(await p.preview(`${base}/nothing`), null);
});

test("only HTML is parsed; JSON and text get no preview", async () => {
  routes.set("/data.json", (req, res) => { res.writeHead(200, { "content-type": "application/json" }); res.end('{"title":"<title>x</title>"}'); });
  routes.set("/notes.txt", (req, res) => { res.writeHead(200, { "content-type": "text/plain" }); res.end("<title>nope</title>"); });
  const p = previewer();
  assert.equal(await p.preview(`${base}/data.json`), null);
  assert.equal(await p.preview(`${base}/notes.txt`), null);
});

test("a direct link to a picture shows the picture", async () => {
  routes.set("/photo", (req, res) => { res.writeHead(200, { "content-type": "image/png" }); res.end(png(800, 600)); });
  const preview = await previewer().preview(`${base}/photo`);
  assert.match(preview.image, /^\/api\/link-image\//);
  assert.equal(preview.title, undefined);
});

test("an 'image' that isn't one, or is too big, is left out", async () => {
  routes.set("/fake-image-page", html(`<head><title>Fake</title><meta property="og:image" content="/fake.png"></head>`));
  routes.set("/fake.png", html("<script>alert(1)</script>", { "content-type": "image/png" }));
  routes.set("/huge-image-page", html(`<head><title>Huge</title><meta property="og:image" content="/huge.png"></head>`));
  routes.set("/huge.png", (req, res) => { res.writeHead(200, { "content-type": "image/png" }); res.end(Buffer.concat([png(10, 10), Buffer.alloc(2_000_000)])); });
  const p = previewer();
  const fake = await p.preview(`${base}/fake-image-page`);
  assert.equal(fake.title, "Fake");
  assert.equal(fake.image, undefined);
  const huge = await p.preview(`${base}/huge-image-page`);
  assert.equal(huge.title, "Huge");
  assert.equal(huge.image, undefined);
});

test("gzip pages and other character sets are decoded", async () => {
  routes.set("/gzip", (req, res) => {
    res.writeHead(200, { "content-type": "text/html", "content-encoding": "gzip" });
    res.end(zlib.gzipSync("<head><title>Squeezed</title></head>"));
  });
  routes.set("/latin1", (req, res) => {
    res.writeHead(200, { "content-type": "text/html; charset=windows-1252" });
    res.end(Buffer.from("<head><title>Caf\xe9 \x93quoted\x94</title></head>", "latin1"));
  });
  const p = previewer();
  assert.equal((await p.preview(`${base}/gzip`)).title, "Squeezed");
  assert.equal((await p.preview(`${base}/latin1`)).title, "Café “quoted”");
});

test("a huge page is read only up to the limit, and </head> ends the read", async () => {
  routes.set("/big", (req, res) => {
    res.writeHead(200, { "content-type": "text/html" });
    res.write("<head><title>Big page</title></head><body>");
    res.end("x".repeat(3_000_000));
  });
  const preview = await previewer().preview(`${base}/big`);
  assert.equal(preview.title, "Big page");
});

test("a slow page times out with no preview", async () => {
  routes.set("/slow", (req, res) => { setTimeout(() => html("<title>Too late</title>")(req, res), 1500); });
  const p = createLinkPreviewer({ allowHosts: ["127.0.0.1"], limits: { timeoutMs: 300 } });
  const started = Date.now();
  assert.equal(await p.preview(`${base}/slow`), null);
  assert.ok(Date.now() - started < 1200);
});

// ---------- The private-address guard ----------

test("without the test allowance, the server's own loopback address is never contacted", async () => {
  routes.set("/secret", html("<title>Internal only</title>"));
  const before = hits.length;
  const p = createLinkPreviewer(); // production settings
  assert.equal(await p.preview(`${base}/secret`), null);
  assert.equal(await p.preview(`http://localhost:${server.address().port}/secret`), null);
  assert.equal(await p.preview("http://169.254.169.254/latest/meta-data/"), null);
  assert.equal(await p.preview("http://[::1]/"), null);
  assert.equal(await p.preview("http://2130706433/"), null); // 127.0.0.1 written as a number
  assert.equal(hits.length, before);
});

test("a redirect to a private address is refused", async () => {
  const port = server.address().port;
  routes.set("/to-metadata", (req, res) => { res.writeHead(302, { location: "http://169.254.169.254/latest/meta-data/" }); res.end(); });
  routes.set("/to-localhost", (req, res) => { res.writeHead(301, { location: `http://localhost:${port}/secret` }); res.end(); });
  routes.set("/to-ipv6-loopback", (req, res) => { res.writeHead(307, { location: `http://[::ffff:127.0.0.1]:${port}/secret` }); res.end(); });
  const p = previewer();
  const before = hits.length;
  assert.equal(await p.preview(`${base}/to-metadata`), null);
  assert.equal(await p.preview(`${base}/to-localhost`), null);
  assert.equal(await p.preview(`${base}/to-ipv6-loopback`), null);
  // Each redirect was asked for, and nothing after it.
  assert.deepEqual(hits.slice(before), ["/to-metadata", "/to-localhost", "/to-ipv6-loopback"]);
});

test("a redirect loop stops", async () => {
  routes.set("/loop", (req, res) => { res.writeHead(302, { location: "/loop" }); res.end(); });
  const before = hits.length;
  assert.equal(await previewer().preview(`${base}/loop`), null);
  assert.equal(hits.length - before, 6); // the first request and 5 redirects
});

test("an image link pointing at a private address isn't fetched", async () => {
  routes.set("/sneaky-image", html(`<head><title>Sneaky</title><meta property="og:image" content="http://10.0.0.5/admin.png"></head>`));
  const preview = await previewer().preview(`${base}/sneaky-image`);
  assert.equal(preview.title, "Sneaky");
  assert.equal(preview.image, undefined);
});

test("previews can be turned off", async () => {
  routes.set("/off", html("<title>Off</title>"));
  const before = hits.length;
  assert.equal(await previewer({ enabled: false }).preview(`${base}/off`), null);
  assert.equal(hits.length, before);
});

// ---------- Messages ----------

function joinRoom(store, name = "links") {
  const conn = {};
  const { room, member } = store.join(conn, { room: name, name: "Conor", clientId: "client-id-0123456789" });
  return { room, member };
}

test("a preview attaches to its message, survives a restart, and goes when the link is edited away", () => {
  const db = new Db(":memory:");
  const store = new RoomStore(db);
  const { room, member } = joinRoom(store);
  const msg = store.post(room, member, { kind: "text", text: "look https://example.com/a" });
  const preview = { url: "https://example.com/a", title: "A", siteName: "example.com" };

  assert.equal(store.savePreview(room, msg.id, "https://example.com/other", preview), null); // not this message's link
  assert.ok(store.savePreview(room, msg.id, "https://example.com/a", preview));
  assert.deepEqual(publicMessage(msg).preview, preview);

  // Reload from the database: the preview is still there.
  const reloaded = new RoomStore(db).get("links").messages.find((m) => m.id === msg.id);
  assert.deepEqual(reloaded.preview, preview);

  // Editing the text but keeping the link keeps the preview.
  store.edit(room, member, { id: msg.id, text: "still https://example.com/a!" });
  assert.deepEqual(msg.preview, preview);
  // A different link drops it (the server then fetches the new one).
  store.edit(room, member, { id: msg.id, text: "now https://example.com/b" });
  assert.equal(msg.preview, null);
  assert.equal(publicMessage(msg).preview, undefined);
  assert.equal(new RoomStore(db).get("links").messages.find((m) => m.id === msg.id).preview, null);
  db.close();
});

test("bot posts get previews too", () => {
  const store = new RoomStore();
  const { room } = joinRoom(store, "work-notifications");
  const msg = store.postNotification(room, { name: "Claude", text: "Task ready\nhttps://example.com/pr/1" });
  assert.ok(store.savePreview(room, msg.id, firstUrl(msg.text), { url: "https://example.com/pr/1", title: "PR 1" }));
  assert.equal(publicMessage(msg).preview.title, "PR 1");
});

test("the database cache keeps previews and images, and sweeps only unused old images", async () => {
  const db = new Db(":memory:");
  routes.set("/db-page", html(`<head><title>From the database</title><meta property="og:image" content="/db.png"></head>`));
  routes.set("/db.png", (req, res) => { res.writeHead(200, { "content-type": "image/png" }); res.end(png(64, 64)); });
  const p = createLinkPreviewer({ db, allowHosts: ["127.0.0.1"] });
  const preview = await p.preview(`${base}/db-page`);
  const key = preview.image.split("/").pop();
  assert.equal(p.image(key).type, "image/png");

  // A second previewer on the same database answers from the cache.
  let count = 0;
  routes.set("/db-page", (req, res) => { count++; res.end(); });
  assert.deepEqual(await createLinkPreviewer({ db, allowHosts: ["127.0.0.1"] }).preview(`${base}/db-page`), preview);
  assert.equal(count, 0);

  // Old and unused: swept. Old but shown in a message: kept.
  const store = new RoomStore(db);
  const { room, member } = joinRoom(store, "sweep");
  const msg = store.post(room, member, { kind: "text", text: `${base}/db-page` });
  store.savePreview(room, msg.id, firstUrl(msg.text), preview);
  db.db.exec("UPDATE link_images SET fetched_at = 0; UPDATE link_previews SET fetched_at = 0");
  db.sweepLinkPreviews(Date.now() - 1000);
  assert.ok(p.image(key), "image still used by a message");
  store.delete(room, member, { id: msg.id });
  db.sweepLinkPreviews(Date.now() - 1000);
  assert.equal(p.image(key), null);
  assert.equal(p.image("../../etc/passwd"), null);
  db.close();
});
