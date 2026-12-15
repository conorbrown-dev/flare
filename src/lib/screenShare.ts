// Screen sharing in the browser, peer to peer (WebRTC).
//
// The sharer's browser sends its screen straight to each viewer's browser. Flare's
// server only passes the short set-up messages between them (see server/screenShare.js),
// so the video never goes through the server. Each viewer gets their own copy, which
// uses the sharer's upload, so one share is capped at MAX_VIEWERS.

/** Set-up messages, matching what server/screenShare.js lets through. */
export type RtcData =
  | { kind: "watch"; sid: string }
  | { kind: "offer" | "answer"; sid: string; sdp: string }
  | { kind: "ice"; sid: string; candidate: RTCIceCandidateInit }
  | { kind: "bye" | "full"; sid: string };

export type SendRtc = (to: string, data: RtcData) => boolean;

/** People who can watch one share at once (each one is a separate upload from the sharer). */
export const MAX_VIEWERS = 8;
/** Top video bitrate sent to each viewer. Text on a 1080p screen stays sharp at this rate. */
const MAX_BITRATE = 2_500_000;

export const DEFAULT_ICE: RTCIceServer[] = [{ urls: ["stun:stun.cloudflare.com:3478", "stun:stun.l.google.com:19302"] }];

/** Phones (iPhone, Android) can't share their screen from a browser, but they can watch. */
export function screenShareSupported() {
  return typeof navigator !== "undefined" && !!navigator.mediaDevices?.getDisplayMedia
    && typeof RTCPeerConnection !== "undefined" && typeof window !== "undefined" && window.isSecureContext;
}

export function watchSupported() {
  return typeof RTCPeerConnection !== "undefined";
}

const sessionId = () => {
  const a = new Uint8Array(9);
  crypto.getRandomValues(a);
  return btoa(String.fromCharCode(...a)).replace(/\+/g, "-").replace(/\//g, "_");
};

/**
 * Asks the browser for a screen, window or tab. Returns null if the person cancelled.
 * Tab and system audio come along where the browser offers it (Chrome and Edge).
 */
export async function pickScreen(): Promise<MediaStream | null> {
  const video = { frameRate: { ideal: 15, max: 30 } };
  // Chrome-only hints; other browsers ignore unknown options.
  const extras = { selfBrowserSurface: "exclude", surfaceSwitching: "include", systemAudio: "include" };
  let stream: MediaStream;
  try {
    stream = await navigator.mediaDevices.getDisplayMedia({ video, audio: true, ...extras } as DisplayMediaStreamOptions);
  } catch (err) {
    const name = (err as DOMException)?.name;
    if (name === "NotAllowedError" || name === "AbortError") return null; // cancelled the picker
    // Some browsers (Safari) refuse audio; try once more with the picture only.
    stream = await navigator.mediaDevices.getDisplayMedia({ video } as DisplayMediaStreamOptions);
  }
  for (const track of stream.getVideoTracks()) {
    // "detail" asks the encoder to keep text sharp rather than motion smooth.
    try { track.contentHint = "detail"; } catch { /* not supported */ }
  }
  return stream;
}

/** The sharer's side: one connection per viewer. */
export class ShareHost {
  private peers = new Map<string, { pc: RTCPeerConnection; sid: string }>();
  private stopped = false;

  constructor(
    readonly stream: MediaStream,
    private send: SendRtc,
    private iceServers: RTCIceServer[],
    private onViewers: (count: number) => void,
  ) {}

  get viewers() { return this.peers.size; }

  setIceServers(servers: RTCIceServer[]) { this.iceServers = servers; }

  handle(from: string, data: RtcData) {
    if (this.stopped) return;
    if (data.kind === "watch") { void this.addViewer(from, data.sid); return; }
    const peer = this.peers.get(from);
    if (!peer || peer.sid !== data.sid) return;
    if (data.kind === "answer") {
      peer.pc.setRemoteDescription({ type: "answer", sdp: data.sdp }).catch(() => this.drop(from));
    } else if (data.kind === "ice") {
      peer.pc.addIceCandidate(data.candidate).catch(() => { /* a stale address; harmless */ });
    } else if (data.kind === "bye") {
      this.drop(from, false);
    }
  }

  /** A viewer's connection to the room closed (the server says so). */
  peerLeft(connId: string) { this.drop(connId, false); }

  private async addViewer(from: string, sid: string) {
    this.drop(from, false); // a viewer asking again starts fresh
    if (this.peers.size >= MAX_VIEWERS) { this.send(from, { kind: "full", sid }); return; }
    const pc = new RTCPeerConnection({ iceServers: this.iceServers });
    this.peers.set(from, { pc, sid });
    this.onViewers(this.peers.size);
    for (const track of this.stream.getTracks()) pc.addTrack(track, this.stream);
    pc.onicecandidate = (e) => { if (e.candidate?.candidate) this.send(from, { kind: "ice", sid, candidate: e.candidate.toJSON() }); };
    pc.onconnectionstatechange = () => {
      if ((pc.connectionState === "failed" || pc.connectionState === "closed") && this.peers.get(from)?.pc === pc) this.drop(from, false);
    };
    try {
      await pc.setLocalDescription(await pc.createOffer());
      for (const sender of pc.getSenders()) {
        if (sender.track?.kind !== "video") continue;
        const params = sender.getParameters();
        if (!params.encodings?.length) params.encodings = [{}];
        params.encodings[0].maxBitrate = MAX_BITRATE;
        sender.setParameters(params).catch(() => { /* keep the browser's default */ });
      }
      if (this.peers.get(from)?.pc !== pc) return;
      this.send(from, { kind: "offer", sid, sdp: pc.localDescription!.sdp });
    } catch {
      this.drop(from);
    }
  }

  private drop(connId: string, tell = true) {
    const peer = this.peers.get(connId);
    if (!peer) return;
    this.peers.delete(connId);
    peer.pc.onconnectionstatechange = null;
    peer.pc.close();
    if (tell) this.send(connId, { kind: "bye", sid: peer.sid });
    this.onViewers(this.peers.size);
  }

  /** Ends the share: hangs up on every viewer and turns off the capture. */
  stop() {
    if (this.stopped) return;
    for (const id of [...this.peers.keys()]) this.drop(id);
    this.stopped = true;
    for (const track of this.stream.getTracks()) track.stop();
  }
}

export type ViewerState = "connecting" | "live" | "full" | "failed" | "ended";

/** The viewer's side: one connection to one sharer. */
export class ShareViewer {
  readonly sid = sessionId();
  private pc: RTCPeerConnection;
  private timer: ReturnType<typeof setTimeout>;
  private closed = false;
  stream: MediaStream | null = null;

  constructor(
    readonly hostConnId: string,
    private send: SendRtc,
    iceServers: RTCIceServer[],
    private onStream: (stream: MediaStream) => void,
    private onState: (state: ViewerState) => void,
  ) {
    const pc = new RTCPeerConnection({ iceServers });
    this.pc = pc;
    pc.ontrack = (e) => {
      const stream = e.streams[0] ?? this.stream ?? new MediaStream();
      if (!e.streams[0]) stream.addTrack(e.track);
      this.stream = stream;
      this.onStream(stream);
    };
    pc.onicecandidate = (e) => { if (e.candidate?.candidate) this.send(hostConnId, { kind: "ice", sid: this.sid, candidate: e.candidate.toJSON() }); };
    pc.onconnectionstatechange = () => {
      if (this.closed) return;
      if (pc.connectionState === "connected") { clearTimeout(this.timer); this.onState("live"); }
      else if (pc.connectionState === "failed") this.fail();
    };
    this.onState("connecting");
    // No picture within 20 seconds: the two networks likely can't reach each other.
    this.timer = setTimeout(() => { if (pc.connectionState !== "connected") this.fail(); }, 20_000);
    if (!this.send(hostConnId, { kind: "watch", sid: this.sid })) this.fail();
  }

  handle(data: RtcData) {
    if (this.closed || data.sid !== this.sid) return;
    if (data.kind === "offer") {
      // Called straight away so later "ice" messages queue up behind it inside the browser.
      this.pc.setRemoteDescription({ type: "offer", sdp: data.sdp })
        .then(() => this.pc.createAnswer())
        .then((answer) => this.pc.setLocalDescription(answer))
        .then(() => { if (!this.closed) this.send(this.hostConnId, { kind: "answer", sid: this.sid, sdp: this.pc.localDescription!.sdp }); })
        .catch(() => this.fail());
    } else if (data.kind === "ice") {
      this.pc.addIceCandidate(data.candidate).catch(() => { /* a stale address; harmless */ });
    } else if (data.kind === "full") {
      this.finish("full");
    } else if (data.kind === "bye") {
      this.finish("ended");
    }
  }

  private fail() { this.finish("failed", true); }

  private finish(state: ViewerState, tell = false) {
    if (this.closed) return;
    this.close(tell);
    this.onState(state);
  }

  /** Stops watching. `tell` lets the sharer free the slot straight away. */
  close(tell = true) {
    if (this.closed) return;
    this.closed = true;
    clearTimeout(this.timer);
    this.pc.ontrack = null;
    this.pc.onconnectionstatechange = null;
    this.pc.close();
    if (tell) this.send(this.hostConnId, { kind: "bye", sid: this.sid });
  }
}
