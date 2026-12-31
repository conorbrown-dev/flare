# Flare

Mobile-first chat rooms in the browser. Node + WebSockets on the server, Vite + React + Tailwind on the client, styled with Brackman's `theme.css` (primary switched from red to orange).

## Run it

Requires Node 22.13 or newer.

```bash
npm install
npm run dev          # server on :3001, Vite on :5173 (open http://localhost:5173/any-room)
```

Production:

```bash
npm run build        # client → dist/
GIPHY_API_KEY=... npm start   # serves dist/ and the WebSocket on PORT (default 3001)
npm test             # server tests over real WebSockets
```

To try it on your phone during development, open `http://<your-computer's-LAN-IP>:5173/room` (Vite listens on your network). Notifications won't work over a plain `http://` LAN address — see below.

### Settings (environment variables)

| Variable | Default | What it does |
|---|---|---|
| `PORT` | `3001` | Port for the server (and the Vite dev proxy target). |
| `GIPHY_API_KEY` | — | Turns on GIF search. Get a free key at developers.giphy.com. Without it, pasted GIF links still work. |
| `GIPHY_RATING` | `pg-13` | GIPHY content rating filter (`g`, `pg`, `pg-13`, `r`). |
| `DATA_DIR` | `./data` | Folder for the database file (`flare.db`). On Railway this is the mounted volume, `/data`. |
| `ANTHROPIC_API_KEY` | — | Turns on translation using Claude (model `claude-haiku-5-5`, override with `TRANSLATE_MODEL`). |
| `DEEPL_API_KEY` | — | Turns on translation using DeepL instead (keys ending in `:fx` use the free API). Used only if no Anthropic key is set. |
| `ROOM_TTL_DAYS` | `0` (never) | If set, rooms with no activity for this many days are deleted. |
| `NOTIFY_TOKENS` | — | Room tokens for the notification endpoint, as `room=token` pairs separated by commas. See below. |
| `VAPID_PUBLIC_KEY`, `VAPID_PRIVATE_KEY` | — | Turn on lock-screen notifications (Web Push). Make a pair with `npm run vapid-keys`. Keep the private key secret; changing the pair means everyone turns lock-screen notifications on again. |
| `VAPID_SUBJECT` | `https://` + `RAILWAY_PUBLIC_DOMAIN` | Contact address the push services see: this site's `https://` address or a `mailto:` address. |
| `LINK_PREVIEWS` | on | Set to `off` to stop fetching link previews. |
| `PASSKEY_RP_ID` | the site's host name | The domain passkeys are tied to. Leave unset unless the site moves behind another domain (passkeys only work on the domain they were made on). |
| `VIDEO_MAX_MB` | `100` | Largest video someone can send, in MB. |
| `VIDEO_ROOM_MB` | `1000` | Videos one room keeps; past this, that room's oldest videos are removed. |
| `VIDEO_STORAGE_MB` | `2500` | Videos the whole server keeps. When full, new uploads are refused until videos are deleted (nothing is removed from other rooms). |
| `TURN_KEY_ID`, `TURN_KEY_API_TOKEN` | — | Optional relay for screen sharing (a Cloudflare Realtime TURN key). Without them, sharing uses free public STUN servers only. |

## Posting into a room with a token (notifications)

A script or an AI assistant can post into one room without joining it, using that room's token. Handy for a room like `/work-notifications` that tells you when a task needs your check. Messages from the endpoint show live to everyone in the room, trigger the usual notifications, and carry a **BOT** badge. Nobody can edit or delete them as their own.

**1. Create the room yourself.** Open `/work-notifications` in your browser, pick your name and give it a password. That makes you its owner, and keeps other people from reading it. The endpoint never creates rooms; posting to a room that doesn't exist returns 404.

**2. Make the room's agent token.** In the room, open ⋮ → **Agent token…** → **Make a token**, then **Copy token**. Only the room's owner sees this. Flare keeps only a fingerprint of the token, so it's shown once; making a new one stops the old one at once, and **Turn off the token** stops agents posting. Give the token to your agent (for example as `FLARE_TOKEN`).

**3. (Optional) Server-wide tokens.** Instead of, or as well as, the owner's token, the server can hold tokens in the `NOTIFY_TOKENS` variable (on Railway: the service → Variables), then redeploy:

```
NOTIFY_TOKENS=work-notifications=PASTE_TOKEN_HERE
```

Make one with `openssl rand -hex 32`. If you'd rather the variable hold only a hash, store `sha256:` plus the token's SHA-256 instead:

```bash
printf %s "PASTE_TOKEN_HERE" | sha256sum   # → NOTIFY_TOKENS=work-notifications=sha256:<that hex>
```

More rooms: `NOTIFY_TOKENS=work-notifications=TOKEN_A,builds=TOKEN_B`. Each token only works for its own room. Tokens must be at least 24 characters.

**4. Post:**

```bash
curl -X POST https://YOUR-FLARE-HOST/api/rooms/work-notifications/messages \
  -H "Authorization: Bearer $FLARE_TOKEN" \
  -H "Content-Type: application/json" \
  -d '{"name": "Claude", "title": "Ready for review", "text": "The login fix PR is ready for you to look at.", "link": "https://github.com/you/repo/pull/12"}'
```

| Field | Required | Notes |
|---|---|---|
| `text` | `text` or `title` | The message, up to 4000 characters in all. |
| `title` | | First line of the message (200 characters max). |
| `link` | | An `http(s)` address, shown as a clickable link on the last line. |
| `name` | | Who it's from, up to 24 characters. Defaults to `Notifier`. |
| `orbit` | | Which orbit to post in, by the name in its address (`/work-notifications/builds` → `builds`). Defaults to `main`. `channel` works too. |

Replies: `201 {"id", "seq", "room"}` on success, `401` for a missing or wrong token (10 wrong tries from one address lock it out for a minute), `404` if the room or the orbit doesn't exist, `400`/`413` for a bad or too-large body, `429` past 30 posts a minute per room.

**Rotating a token:** for the owner's token, use **Make a new token** in the room menu. For a `NOTIFY_TOKENS` token, make a new one, replace it in the variable and redeploy; the old one stops working at once. To switch over without a gap, list both for a while (`work-notifications=NEW,work-notifications=OLD`), then remove the old one.

Agent posts are also sent as lock-screen notifications to devices with them on for the room (see below).

## Screen sharing

On a computer, the screen button in a room's header (or "Share your screen" in the menu) lets someone share a screen, window or tab. Everyone in the room sees "Ann is sharing their screen" with a Watch button, and the video plays above the chat.

- The video goes straight from the sharer's browser to each viewer (WebRTC). The server only passes the set-up messages between two people in the same room, so the room's password still decides who can watch. Nothing is recorded or stored.
- Up to 8 people can watch one share, since the sharer's upload carries each viewer; up to 3 people can share at once in a room.
- Phones can watch but can't share: mobile browsers, iPhone's included, don't offer screen capture to web pages.
- By default browsers find each other with public STUN servers (Cloudflare and Google). That works on most home and office networks; on a few strict networks the video won't connect. Setting `TURN_KEY_ID` and `TURN_KEY_API_TOKEN` to a Cloudflare Realtime TURN key adds a relay for those cases (Cloudflare lists the first 1,000 GB a month as free, then $0.05 per GB).

## How each requirement is met

- **`/room_name` creates or joins.** Visiting a path asks the server whether the room exists. New room → you pick a name and an optional password, and you become its owner. Existing open room → straight in (or a name prompt the first time). Existing password room → a password prompt; the server checks it with scrypt, and 5 wrong tries from one IP lock that room for a minute. Room names are letters, numbers, `-` and `_`, up to 40 characters, lower-cased.
- **Staying signed in to password rooms.** Each browser gets a random device key in an `HttpOnly` cookie (page scripts can't read it; the server stores only its SHA-256). Once a device gets into a password room, it can open that room again without the password, also after the phone locks or iOS/Android closes the home-screen app, for 30 days after it last opened the room (each visit starts the 30 days again). Leave room signs that device out, the room's owner can sign out every other device (⋮ → Sign out saved devices…), and every remembered sign-in ends if the room's password changes or the room is deleted.
- **Face ID or fingerprint (passkeys).** In a password room, ⋮ → "Open with Face ID or fingerprint" adds a passkey (WebAuthn) for that room. Later, the password prompt shows "Use Face ID or fingerprint", which signs the device in without the password. The private key stays on the phone or in its password manager (iCloud Keychain, Google Password Manager), so it can also work on the person's other devices; the server keeps only the public key and checks a signature over a one-time challenge, the site's domain, and that the device checked a face, fingerprint or screen lock (`server/webauthn.js`, no extra packages). Works in Safari and the home-screen app on iPhone/iPad (iOS 16+), Chrome on Android, and desktop browsers with Touch ID, Windows Hello or a phone nearby. ⋮ → "Turn off Face ID or fingerprint" removes that person's passkeys for the room (the passkey entry itself is deleted in the phone's password settings). Passkeys stop working if the room's password changes, and the owner's "Sign out saved devices" removes everyone else's.
- **Bold and italic.** Write `**bold**` and `*italic*` or `_italic_` (Markdown style), or select words and press **B** / **I** above the message box (Ctrl/⌘+B and +I on a keyboard). Markers inside words and links stay as typed (`snake_case`, `2*3*4`), `\*` keeps a literal star, and the text is never treated as HTML. Notifications show the words without the markers.
- **Code blocks.** Put code between ``` fences, with the language after the opening fence (```` ```rust ````), and it's shown in a monospace block colored by language. Colored: C# (`cs`, `csharp`, `c#`), TypeScript (`ts`), JSX and TSX (`jsx`, `tsx`), JavaScript (`js`), Rust (`rs`, `rust`) and Python (`py`, `python`). Other languages show as plain monospace. Nothing inside a block is formatted, the code is never treated as HTML, and notifications show the code without the fences. Use Shift+Enter for new lines.
- **Pasted text and images.** Paste an image anywhere (or attach / drag-drop one). Photos are resized to 1600px and re-encoded as WebP/JPEG in the browser before sending; GIFs are sent untouched (max about 2.5 MB).
- **Videos.** Attach a video with the paperclip (on a phone this opens the camera roll or the camera), or drag, drop or paste one. It shows in the box with its length and size, can get a caption, and appears in the chat straight away, playing from your device with an "uploading 42%" counter and bar while it goes up; then it's sent like any message (same order, reactions, edit the caption, delete, notifications say "🎬 sent a video"). Everyone gets a player in the chat that keeps the video's shape, plays inline on phones, and loads only a little until someone presses play. MP4, iPhone MOV and WebM files up to 100 MB (`VIDEO_MAX_MB`), checked by their first bytes, not their name. Files are saved on the data volume next to the database (`DATA_DIR/videos`), not in it, and served from `/api/videos/<id>` with byte ranges so phones can seek; in a password room, only devices signed in to the room can play or upload them. Deleting the message, its orbit or its room deletes the file, and an upload that isn't sent within the hour is removed. If a browser can't play a clip (an iPhone HEVC video on some Windows computers), the player offers the file to download instead. The upload goes over HTTP, so a dropped connection shows **Retry**, which sends the video again.
- **GIFs.** The GIF button searches GIPHY through the server, so your API key never reaches browsers. Pasting a GIF link from GIPHY (including normal `giphy.com/gifs/...` page links), Tenor, Imgur or KLIPY sends it as a GIF. Tenor isn't offered as a search source because Google shut down the Tenor API in 2026.
- **Notifications.** A one-time prompt in the chat (or the 🔔 in the header) turns on system notifications for new messages and for people leaving. They appear whenever you're not looking at the chat, and each new message alerts again. ⋮ → "Send a test notification" shows one immediately — if that doesn't appear, the computer's own notification settings (or Do Not Disturb / Focus) are hiding Chrome's notifications. "X left the room" also appears as an in-app notice, and the tab title shows an unread count.
- **Joined and left lines.** "X joined" shows only when someone presses the Join (or Create) room button, and "X left" only when they press Leave room in the ⋮ menu. Reconnects, reloads, opening a room with a saved name, closing the tab or a phone going to sleep just update the member list quietly.
- **Recent rooms.** The opening screen lists the rooms this device has been in, newest first (up to 12, kept in the browser's local storage), each with a **Join** button and a × to take it off the list. A recent room's Join button counts as pressing Join room, so others see "X joined". Leaving with Leave room keeps the room on the list; rooms that were deleted drop off it.
- **Switching rooms.** Inside a room, tap the room name in the header to see your rooms (the same list, with the room you're in first and each room's theme color beside it) and tap one to go there, or type another room's name to open it. On wide screens (1280 px and up) the list also sits down the left side. Switching opens the room fresh, so it keeps its own theme color, a password room this device signed in to in the last 30 days opens without the password, and nobody sees a "joined" line.
- **Message sound.** A short chime plays for new messages while you're not looking at the chat (on by default; ⋮ → Message sound turns it off). Browsers only allow sound after you've tapped or typed in the page once. When the chime plays, the page's own notification is silent so you don't hear two sounds; with lock-screen notifications on, Flare stays quiet and the phone's notification sound plays instead. Web pages can't choose the system notification sound itself.
- **Lock-screen notifications (Web Push).** With the VAPID keys set, a device with notifications on is subscribed to Web Push in every room it opens, with no per-room step (⋮ → Lock screen turns it off for one room; turning notifications off drops it everywhere). If the browser won't give a subscription without a tap, the room shows a "Turn on" offer. The server then sends each new message, from people or from the agent endpoint, through Apple's, Google's or Mozilla's push service, encrypted so only that device can read it (RFC 8291, signed with VAPID, RFC 8292). Nobody gets a push for their own messages, and a device that has the room on screen gets none. "On screen" only counts while the page keeps talking (its ping every 25 s): a phone that locked before it could say so gets pushes again after 40 s, even if its connection hasn't closed yet. The server logs one line per message saying how many pushes went out, expired, failed or were skipped. ⋮ → "Test lock-screen notification (10 s)" sends one after ten seconds, so there's time to lock the phone. Works in Chrome, Edge and Firefox, and on iPhone/iPad only in the home-screen app (iOS 16.4+). Subscriptions are saved per room and dropped when the push service says they're gone.
- **Order.** The server stamps every message with an increasing sequence number and everyone sorts by it, so all screens show the same order. Messages you send while offline are queued and sent in order on reconnect, without duplicates.
- **`Name:` in a rainbow color.** Each person gets one of red, orange, yellow, green, blue, indigo, violet — the least-used one in the room — and keeps it if they rejoin.
- **Changing your name.** Tap your name in the header (or ⋮ → Your name…, or Change name on your row in the member list), type a new one and Save. Everyone in the room sees "Old is now New", and your earlier messages and reactions there show the new name. Names are 1-24 characters; you can't take a name someone in the room has right now, or one on another person's messages still in the room's history (changing only the capitals of your own name is fine). The device remembers it, so other rooms you open switch to it too, and your older messages there take the new name when you next open them. The room's owner stays the owner, and colors, sign-ins and passkeys stay as they were, because they follow the device, not the name.
- **Emoji.** Insert emoji in the message box, and react to any message (yours or others') by tapping it. Tap a reaction to add or remove yours.
- **Edit / delete.** Tap your own message → Edit or Delete. On a keyboard, ↑ in an empty box edits your last message.
- **Backgrounds.** Every room starts with an animated deep-space scene drawn like a sci-fi comic panel: an inked, posterized nebula with halftone edges and "Kirby crackle", a starburst sun, a cel-shaded ringed gas giant, and a von Neumann-style probe with its drone escort and sensor pings — inspired by the Bobiverse books, all artwork original and generated in code. It runs at up to 30 fps, pauses in background tabs, and holds still for people who prefer reduced motion. The room's creator can upload a custom background image from the ⋮ menu; everyone sees it, and it's saved with the room.
- **Languages and translation.** In ⋮ → Language, each person sets the language they write and read in (defaults to their browser's) and, optionally, a language to send their messages in. A message sent "in Japanese" is posted immediately in its original form, translated on the server, and then shown to everyone in Japanese, keeping its place in the order. Anyone can tap the 🌐 line under a message to flip to the original, or tap the message to pick the sent version, the original, or their own language. Translations into a reader's language are made on demand and saved with the message. Without a translation key, these options are hidden and messages show as written.
- **Link previews.** When a message (from a person or the agent endpoint) contains a web link, the server fetches the first link's page and adds a card under the message with its title, description, site name and picture, read from Open Graph, Twitter card or plain `<title>`/description tags. It updates live for everyone a moment after the message appears, and links to pictures get a picture card. The server does the fetching, so readers' browsers never contact the linked site, and pictures are copied and served from Flare itself (`/api/link-image/...`). The fetcher only goes to public addresses on ports 80 and 443 (private, loopback, link-local and cloud metadata addresses are refused, also after redirects and DNS lookups), follows at most 5 redirects, gives up after 8 seconds, reads at most 512 KB of a page and 1.5 MB of a picture, and only accepts real PNG, JPEG, GIF or WebP files. Results are cached for a day (failures for an hour) and old ones are cleared after 30 days. Pages with no title, description or picture get no card. Editing a message to a different link refreshes its card.
- **Blur images and link previews.** ⋮ → "Blur images and link previews" (off by default, saved on each device) blurs every image, GIF and link preview until you tap **Show** on it; **Hide** blurs it again. Turning the setting on blurs everything again.
- **Orbits (topic channels).** Each room has orbits, shown as a strip under the header, so different subjects can be talked about separately. Every room has `main`, which holds everything posted before orbits existed. Anyone in the room can start one with **+ Orbit**; its address is `/room/<orbit>` (made from its first name), so it can be shared or bookmarked, and the address stays the same if it's renamed. Whoever started an orbit can rename or delete it, and the room's owner can rename or delete any of them; `main` can be renamed by the owner but never deleted. Deleting an orbit removes its messages and moves anyone looking at it back to `main`. Up to 20 orbits per room, names up to 32 characters. Each tab shows one orbit and only receives that orbit's messages in full; the others get a short note so a dot shows on orbits with something new and notifications still arrive (titled `Name · #room › orbit`, opening that orbit). Lock-screen notifications cover every orbit, except the one a device has on screen. Screen sharing, the member list and joined/left lines stay room-wide; the member list shows which orbit each person is in.
- **Delete room.** Only the browser that created the room sees "Delete room…" in the ⋮ menu. Everyone in the room is told and sent out.

## Things to know

- **Rooms persist.** Rooms, messages, edits, reactions, passwords, owners and colors are saved to a SQLite database (Node's built-in `node:sqlite`, so nothing extra to install) and survive restarts and deploys. Rooms in use are kept in memory; others load from disk when someone visits. Each orbit keeps its latest 500 messages (and each room at most ~60 MB of images and 1 GB of videos). Because the database is one file on one disk, run a single server instance.
- **Identity is per browser, not per account.** A random secret ID in `localStorage` decides which messages are yours and who owns a room. Clearing site data or switching browsers means you can't edit old messages or delete a room you created.
- **Notifications need HTTPS** (or `localhost`). On iPhone, Safari only allows them after "Add to Home Screen" (iOS 16.4+); the app includes a manifest so that works. Android Chrome uses the included service worker (`public/sw.js`).
- **Deploying behind a proxy:** make sure it forwards WebSocket upgrades on `/ws` (nginx needs `proxy_set_header Upgrade $http_upgrade; proxy_set_header Connection "upgrade";`).

## Layout

```
server/index.js     HTTP (room lookup, GIF search, static files) + WebSocket handling, rate limits
server/push.js      Web Push: encryption, VAPID signing, sending
server/rooms.js     Room rules: create/join, passwords, ordering, edit, delete, reactions
server/db.js        Saving rooms and messages to SQLite
server/translate.js Translation through Claude or DeepL (plus a fake one for tests)
server/notify.js    Room tokens and message checks for the notification endpoint
server/videos.js    Video uploads: size and type checks, files on the volume, clean-up
server/sessions.js  Remembered sign-ins for password rooms (device cookie)
server/webauthn.js  Passkeys: checking Face ID / fingerprint sign-ins
shared/format.js    **bold**, _italic_ and ``` code block parsing, shared by server and browser
shared/highlight.js syntax highlighting for code blocks (C#, TypeScript, JSX/TSX, JavaScript, Rust, Python)
src/components/SpaceBackground.tsx  The animated space scene (canvas)
src/lib/useChat.ts  WebSocket connection, reconnecting, message order, unsent-message queue
src/components/     ChatScreen, MessageItem, Composer, EmojiPicker, GifPicker, Sheet
src/theme.css       Brackman theme with orange primary
test/               Server tests, including a restart test that checks rooms come back
```
