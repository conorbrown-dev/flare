// Screen sharing: the server only passes WebRTC set-up messages between two people
// in the same room. The video itself goes straight from the sharer's browser to each
// viewer's browser (peer to peer), so it never passes through this server.
//
// A connection that shares is listed in room.shares. Viewers ask a sharer for the
// picture ("watch"), and the two browsers swap an offer, an answer and network
// addresses ("ice") through here. Only people who got into the room (with its
// password, if it has one) can see who is sharing or ask to watch.
import crypto from "node:crypto";

export const SHARE_LIMITS = {
  sharesPerRoom: 3, // people sharing at once in one room
  rtcBytes: 64_000, // one set-up message (an offer with many codecs is ~10 KB)
  rtcBurst: 150, // set-up messages per connection, refilling at rtcPerSecond
  rtcPerSecond: 30,
};

// Kinds of set-up message, and who may send each.
const FROM_VIEWER = new Set(["watch", "answer", "ice", "bye"]);
const FROM_SHARER = new Set(["offer", "ice", "bye", "full"]);

/** A short random id for one open connection (a browser tab), used to address set-up messages. */
export function newConnId() {
  return crypto.randomBytes(9).toString("base64url");
}

export function publicShare(share) {
  return { connId: share.connId, authorId: share.authorId, name: share.name, color: share.color, startedAt: share.startedAt };
}

/**
 * Checks one set-up message and rebuilds it with only the fields browsers need,
 * so nothing else can ride along to the other person. Returns null if it's not usable.
 */
export function cleanRtc(data) {
  if (!data || typeof data !== "object" || Array.isArray(data)) return null;
  const { kind, sid } = data;
  if (typeof kind !== "string" || typeof sid !== "string" || !/^[A-Za-z0-9_-]{4,40}$/.test(sid)) return null;
  if (kind === "watch" || kind === "bye" || kind === "full") return { kind, sid };
  if (kind === "offer" || kind === "answer") {
    if (typeof data.sdp !== "string" || data.sdp.length === 0 || data.sdp.length > SHARE_LIMITS.rtcBytes) return null;
    return { kind, sid, sdp: data.sdp };
  }
  if (kind === "ice") {
    const c = data.candidate;
    if (!c || typeof c !== "object" || typeof c.candidate !== "string" || c.candidate.length > 2000) return null;
    const candidate = { candidate: c.candidate };
    if (c.sdpMid != null) {
      if (typeof c.sdpMid !== "string" || c.sdpMid.length > 64) return null;
      candidate.sdpMid = c.sdpMid;
    }
    if (c.sdpMLineIndex != null) {
      if (!Number.isInteger(c.sdpMLineIndex) || c.sdpMLineIndex < 0 || c.sdpMLineIndex > 64) return null;
      candidate.sdpMLineIndex = c.sdpMLineIndex;
    }
    if (c.usernameFragment != null) {
      if (typeof c.usernameFragment !== "string" || c.usernameFragment.length > 256) return null;
      candidate.usernameFragment = c.usernameFragment;
    }
    return { kind, sid, candidate };
  }
  return null;
}

/**
 * May `fromConn` send this kind of message to `toConn`? One of the two must be sharing:
 * a viewer talks to a sharer, or a sharer answers a viewer. Nobody else can use the relay.
 */
export function rtcAllowed(room, fromConnId, toConnId, kind) {
  if (fromConnId === toConnId) return false;
  if (room.shares.has(toConnId) && FROM_VIEWER.has(kind)) return true;
  if (room.shares.has(fromConnId) && FROM_SHARER.has(kind)) return true;
  return false;
}

/** A per-connection allowance for set-up messages: bursts of rtcBurst, refilling rtcPerSecond. */
export function rtcBucket(now = Date.now()) {
  let tokens = SHARE_LIMITS.rtcBurst;
  let at = now;
  return (t = Date.now()) => {
    tokens = Math.min(SHARE_LIMITS.rtcBurst, tokens + ((t - at) / 1000) * SHARE_LIMITS.rtcPerSecond);
    at = t;
    if (tokens < 1) return false;
    tokens -= 1;
    return true;
  };
}

// Free public STUN servers: they let two browsers find each other's address.
// They're enough on most home networks. A TURN server (below) relays the video
// when both sides are behind strict networks, such as some mobile carriers.
export const DEFAULT_ICE_SERVERS = [
  { urls: ["stun:stun.cloudflare.com:3478", "stun:stun.l.google.com:19302"] },
];

/**
 * Network helpers handed to people in a room. With TURN_KEY_ID and TURN_KEY_API_TOKEN
 * set (a Cloudflare Realtime TURN key), the server asks Cloudflare for short-lived TURN
 * credentials, keeps them for a few hours and gives them only to people who joined a room.
 * Without them, only STUN is used.
 */
export function createIceProvider({ turnKeyId, turnToken, fetchImpl = fetch, ttlSeconds = 86_400, refreshMs = 6 * 3600_000 } = {}) {
  const turn = !!(turnKeyId && turnToken);
  let current = DEFAULT_ICE_SERVERS;
  let fetchedAt = 0;
  let inFlight = null;

  async function refresh() {
    if (!turn) return current;
    if (inFlight) return inFlight;
    inFlight = (async () => {
      try {
        const res = await fetchImpl(`https://rtc.live.cloudflare.com/v1/turn/keys/${encodeURIComponent(turnKeyId)}/credentials/generate-ice-servers`, {
          method: "POST",
          headers: { authorization: `Bearer ${turnToken}`, "content-type": "application/json" },
          body: JSON.stringify({ ttl: ttlSeconds, customIdentifier: "flare" }),
          signal: AbortSignal.timeout(8000),
        });
        if (!res.ok) throw new Error(`Cloudflare TURN answered ${res.status}`);
        const body = await res.json();
        const servers = Array.isArray(body.iceServers) ? body.iceServers : body.iceServers ? [body.iceServers] : [];
        const cleaned = servers
          .map((s) => ({ ...s, urls: [].concat(s.urls ?? []).filter((u) => typeof u === "string") }))
          .filter((s) => s.urls.length);
        if (cleaned.length) { current = cleaned; fetchedAt = Date.now(); }
      } catch (err) {
        console.error("TURN credentials:", err.message);
      } finally {
        inFlight = null;
      }
      return current;
    })();
    return inFlight;
  }

  return {
    turn,
    /** The servers to hand out now (never waits). Starts a refresh when they're getting old. */
    current() {
      if (turn && Date.now() - fetchedAt > refreshMs) refresh();
      return current;
    },
    refresh,
  };
}
