import { useCallback, useEffect, useRef, useState } from "react";
import { clientId, savedName, saveName, uid } from "./storage";
import type { PickedVideo } from "./media";
import type { Me, Member, Message, Orbit, Outgoing, Share, SystemLine } from "./types";
import { DEFAULT_ICE, type RtcData } from "./screenShare";

export type ChatStatus = "connecting" | "open" | "reconnecting" | "join_error" | "deleted";

export type ChatEvent =
  | { type: "message"; message: Message }
  | { type: "join" | "leave"; member: Member }
  | { type: "error"; message: string; request?: string; id?: string }
  | { type: "deleted"; by: string }
  | { type: "background"; by: string; background: string | null }
  | { type: "push_subscribed" }
  | { type: "push_test_result"; result: "sent" | "gone" | "failed" }
  | { type: "share"; kind: "start" | "stop" | "drop" | "resume"; name: string; authorId: string; connId: string }
  /** A new message in an orbit this tab isn't looking at (a short note: no images). */
  | { type: "activity"; channel: string; message: Pick<Message, "id" | "authorId" | "name" | "kind" | "text" | "bot"> }
  /** Someone started, renamed or deleted an orbit. */
  | { type: "orbit"; kind: "create" | "rename" | "delete"; id: string; name: string; old?: string; by: string; authorId: string; mine: boolean }
  /** This tab now shows another orbit (after switching, or because the one on screen was deleted). */
  | { type: "orbit_view"; channel: string }
  /** Someone changed their name (`old` equals `name` when nothing changed). */
  | { type: "renamed"; authorId: string; name: string; old: string; mine: boolean }
  /** Someone picked a new color (their messages and name change with it). */
  | { type: "recolor"; authorId: string; color: number }
  /** The owner signed out every other saved device (this many). */
  | { type: "devices_signed_out"; devices: number };

/** Screen-share set-up traffic, handed to the screen-share code (not shown in the chat). */
export type RtcEvent =
  | { type: "rtc"; from: string; data: RtcData }
  | { type: "peer_left"; connId: string };

type Options = {
  room: string;
  name: string;
  password: string | null;
  /** True when the person pressed the join button, so others see "X joined" (once). */
  announce: boolean;
  /** The orbit to open first (from the address); main if missing or gone. */
  channel?: string;
  onEvent: (e: ChatEvent) => void;
};

/**
 * Keeps confirmed messages in server order (by `seq`), then our own unconfirmed
 * messages after them in the order we sent them. The server's `seq` is the single
 * source of truth for order, so everyone sees the same sequence.
 */
function ordered(list: Message[]) {
  const confirmed = list.filter((m) => !m.pending && !m.failed).sort((a, b) => a.seq - b.seq);
  const unconfirmed = list.filter((m) => m.pending || m.failed);
  return [...confirmed, ...unconfirmed];
}

const MAIN = "main";

/** A message with one person's name changed, on the message itself and on their reactions. */
function renamedIn(m: Message, authorId: string, name: string): Message {
  const reacted = m.reactions.some((r) => r.users.some((u) => u.authorId === authorId && u.name !== name));
  if ((m.authorId !== authorId || m.name === name) && !reacted) return m;
  return {
    ...m,
    name: m.authorId === authorId ? name : m.name,
    reactions: reacted ? m.reactions.map((r) => ({ ...r, users: r.users.map((u) => (u.authorId === authorId ? { ...u, name } : u)) })) : m.reactions,
  };
}

export function useChat({ room, name, password, announce, channel: initialChannel, onEvent }: Options) {
  const [status, setStatus] = useState<ChatStatus>("connecting");
  const [joinError, setJoinError] = useState<{ code: string; message: string } | null>(null);
  const [me, setMe] = useState<Me | null>(null);
  const [members, setMembers] = useState<Member[]>([]);
  const [messages, setMessages] = useState<Message[]>([]);
  // Orbits: the room's topic channels, and the one this tab shows.
  const [orbits, setOrbits] = useState<Orbit[]>([]);
  const [channel, setChannelState] = useState(initialChannel || MAIN);
  const [switching, setSwitching] = useState(false); // waiting for the server to send an orbit's messages
  const channelRef = useRef(initialChannel || MAIN);
  const setChannel = (id: string) => { channelRef.current = id; setChannelState(id); };
  const [system, setSystem] = useState<SystemLine[]>([]);
  const [background, setBackground] = useState<string | null>(null);
  // Owner only: when the room's agent token was made (null = none), and a just-made token to show once.
  const [agentTokenSetAt, setAgentTokenSetAt] = useState<number | null>(null);
  const [newAgentToken, setNewAgentToken] = useState<string | null>(null);
  // Password rooms: this device stays signed in for `days` since it last opened the room;
  // `passkeys` counts the Face ID / fingerprint passkeys this person added here.
  const [signIn, setSignIn] = useState<{ days: number; passkeys: number } | null>(null);
  // Screen sharing: this tab's address in the room, who is sharing, and the network helpers to use.
  const [connId, setConnId] = useState<string | null>(null);
  const [shares, setShares] = useState<Share[]>([]);
  const [iceServers, setIceServers] = useState<RTCIceServer[]>(DEFAULT_ICE);
  const sharing = useRef(false); // this tab is sharing; re-announced after a reconnect
  const rtcHandler = useRef<((e: RtcEvent) => void) | null>(null);

  const ws = useRef<WebSocket | null>(null);
  const meRef = useRef<Me | null>(null);
  // The name to join with. This device's saved name wins, so a name changed in another tab or room is used here too.
  const nameRef = useRef(name);
  const joined = useRef(false);
  const stopped = useRef(false); // true after a fatal error, room deletion or leaving
  // "X joined" is for pressing the join button, so only the first successful join announces.
  // Reconnects after a dropped connection join quietly.
  const announced = useRef(!announce);
  const leaving = useRef<(() => void) | null>(null); // resolves leave() once the server confirms
  const outbox = useRef(new Map<string, Message>()); // tempId -> our unconfirmed message (with its orbit)
  // tempId -> a video we're sending: the file (kept for Retry) and its upload while it runs.
  const videoFiles = useRef(new Map<string, { video: PickedVideo; xhr?: XMLHttpRequest }>());
  /** Our video was posted or discarded: stop any upload and let go of the file. */
  const forgetVideo = (tempId: string) => {
    const entry = videoFiles.current.get(tempId);
    if (!entry) return;
    videoFiles.current.delete(tempId);
    entry.xhr?.abort();
    // The posted message plays from the server now; give the page a moment to switch over.
    setTimeout(() => URL.revokeObjectURL(entry.video.url), 5000);
  };
  const lastSeq = useRef(0);
  // This device's Web Push subscription for the room, re-sent on every (re)join so the
  // server knows which connection belongs to which device.
  const pushSub = useRef<PushSubscriptionJSON | null>(null);
  const pendingUnsub = useRef<string | null>(null); // a turn-off that couldn't be sent yet
  const looking = () => document.visibilityState === "visible" && document.hasFocus();
  const onEventRef = useRef(onEvent);
  onEventRef.current = onEvent;

  const raw = useCallback((data: object) => {
    const sock = ws.current;
    if (sock && sock.readyState === WebSocket.OPEN && joined.current) {
      sock.send(JSON.stringify(data));
      return true;
    }
    return false;
  }, []);

  /** An orbit's newest message moved on (for unread dots). */
  const bumpOrbit = (id: string, seq: number) =>
    setOrbits((list) => list.map((o) => (o.id === id && seq > o.lastSeq ? { ...o, lastSeq: seq } : o)));

  const addSystem = (text: string) =>
    setSystem((s) => [...s.slice(-49), { id: uid(8), afterSeq: lastSeq.current, text, at: Date.now() }]);

  useEffect(() => {
    stopped.current = false;
    let retry = 0;
    let timer: ReturnType<typeof setTimeout> | undefined;
    let pinger: ReturnType<typeof setInterval> | undefined;

    function connect() {
      if (stopped.current) return;
      clearTimeout(timer);
      const proto = location.protocol === "https:" ? "wss:" : "ws:";
      const sock = new WebSocket(`${proto}//${location.host}/ws`);
      ws.current = sock;
      joined.current = false;

      sock.onopen = () => {
        nameRef.current = savedName() || nameRef.current;
        sock.send(JSON.stringify({ type: "join", room, name: nameRef.current, password, clientId: clientId(), announce: !announced.current, channel: channelRef.current }));
        pinger = setInterval(() => sock.readyState === WebSocket.OPEN && sock.send('{"type":"ping"}'), 25_000);
      };

      sock.onmessage = (ev) => {
        const msg = JSON.parse(ev.data);
        switch (msg.type) {
          case "joined": {
            retry = 0;
            joined.current = true;
            announced.current = true;
            meRef.current = msg.you;
            setMe(msg.you);
            setMembers(msg.members);
            setBackground(msg.background ?? null);
            setAgentTokenSetAt(msg.agentTokenSetAt ?? null);
            setSignIn(msg.signIn ? { days: msg.signIn.days, passkeys: msg.signIn.passkeys ?? 0 } : null);
            setConnId(msg.connId ?? null);
            setShares(msg.shares ?? []);
            if (Array.isArray(msg.iceServers) && msg.iceServers.length) setIceServers(msg.iceServers);
            setJoinError(null);
            setStatus("open");
            const server: Message[] = msg.messages;
            const list: Orbit[] = msg.channels ?? [];
            setOrbits(list);
            const shown: string = msg.channel ?? MAIN;
            if (shown !== channelRef.current) onEventRef.current({ type: "orbit_view", channel: shown });
            setChannel(shown);
            setSwitching(false);
            lastSeq.current = Math.max(server.at(-1)?.seq ?? 0, ...list.map((o) => o.lastSeq));
            // Anything we sent that the server already has is done; the rest is resent in order.
            const known = new Set(server.filter((m) => m.authorId === msg.you.authorId).map((m) => m.tempId));
            for (const id of known) if (id) outbox.current.delete(id);
            setMessages(ordered([...server, ...[...outbox.current.values()].filter((m) => (m.channel ?? MAIN) === shown)]));
            if (pendingUnsub.current) { sock.send(JSON.stringify({ type: "push_unsubscribe", endpoint: pendingUnsub.current })); pendingUnsub.current = null; }
            if (pushSub.current) sock.send(JSON.stringify({ type: "push_subscribe", subscription: pushSub.current, looking: looking() }));
            // Still sharing after a dropped connection: tell the room again (quietly).
            if (sharing.current) sock.send(JSON.stringify({ type: "share_start", resume: true }));
            for (const m of outbox.current.values()) {
              // A video still uploading is sent once its upload finishes.
              if (!m.failed && !(m.kind === "video" && !m.src)) sock.send(JSON.stringify({ type: "send", tempId: m.tempId, kind: m.kind, text: m.text, src: m.src, lang: m.lang, translateTo: m.sentLang, channel: m.channel ?? MAIN }));
            }
            break;
          }
          case "message": {
            const m: Message = msg.message;
            lastSeq.current = Math.max(lastSeq.current, m.seq);
            const mine = m.authorId === meRef.current?.authorId;
            if (mine && m.tempId) { outbox.current.delete(m.tempId); forgetVideo(m.tempId); }
            const where = m.channel ?? MAIN;
            bumpOrbit(where, m.seq);
            // Our own message from another tab, posted in an orbit this tab isn't showing.
            if (where !== channelRef.current) {
              if (mine && m.tempId) setMessages((list) => list.filter((x) => !(x.tempId === m.tempId && x.pending)));
              break;
            }
            setMessages((list) => ordered([...list.filter((x) => x.id !== m.id && !(mine && m.tempId && x.tempId === m.tempId && x.pending)), m]));
            if (!mine) onEventRef.current({ type: "message", message: m });
            break;
          }
          case "orbit_activity": {
            lastSeq.current = Math.max(lastSeq.current, msg.seq);
            bumpOrbit(msg.channel, msg.seq);
            if (msg.message?.authorId !== meRef.current?.authorId) onEventRef.current({ type: "activity", channel: msg.channel, message: msg.message });
            break;
          }
          case "orbit_messages": {
            // The orbit this tab shows now: its history, then our unsent messages for it.
            const server: Message[] = msg.messages;
            const known = new Set(server.filter((m) => m.authorId === meRef.current?.authorId).map((m) => m.tempId));
            for (const id of known) if (id) outbox.current.delete(id);
            const moved = msg.channel !== channelRef.current;
            setChannel(msg.channel);
            setSwitching(false);
            setMessages(ordered([...server, ...[...outbox.current.values()].filter((m) => (m.channel ?? MAIN) === msg.channel)]));
            if (moved) onEventRef.current({ type: "orbit_view", channel: msg.channel });
            break;
          }
          case "orbits": {
            setOrbits(msg.channels ?? []);
            const ev = msg.event;
            if (ev) {
              if (ev.kind === "delete") for (const [id, m] of outbox.current) if (m.channel === ev.id) outbox.current.delete(id);
              onEventRef.current({ type: "orbit", kind: ev.kind, id: ev.id, name: ev.name, old: ev.old, by: ev.by, authorId: ev.authorId, mine: ev.authorId === meRef.current?.authorId });
            }
            break;
          }
          case "message_updated":
            setMessages((list) => list.map((x) => (x.id === msg.message.id ? msg.message : x)));
            break;
          case "message_deleted":
            setMessages((list) => list.filter((x) => x.id !== msg.id));
            break;
          case "members": // someone's connection opened or dropped: no line, just the list
            setMembers(msg.members);
            break;
          case "presence": { // someone pressed the join or leave button
            setMembers(msg.members);
            addSystem(`${msg.member.name} ${msg.event === "join" ? "joined" : "left"}`);
            onEventRef.current({ type: msg.event, member: msg.member });
            break;
          }
          case "recolor": { // someone picked a new color: their messages, name and shares change with it
            const { authorId, color } = msg;
            setMembers(msg.members ?? []);
            if (msg.shares) setShares(msg.shares);
            const cur = meRef.current;
            if (cur && cur.authorId === authorId) {
              meRef.current = { ...cur, color };
              setMe(meRef.current);
              for (const [id, m] of outbox.current) outbox.current.set(id, { ...m, color });
            }
            setMessages((list) => list.map((m) => (m.authorId === authorId && m.color !== color ? { ...m, color } : m)));
            onEventRef.current({ type: "recolor", authorId, color });
            break;
          }
          case "renamed": { // someone changed their name: their messages, reactions, member row and shares follow
            const { authorId, name: newName, old } = msg;
            if (msg.members) setMembers(msg.members);
            if (msg.shares) setShares(msg.shares);
            const cur = meRef.current;
            const mine = !!cur && cur.authorId === authorId;
            if (mine && cur) {
              meRef.current = { ...cur, name: newName };
              setMe(meRef.current);
              nameRef.current = newName;
              saveName(newName); // other rooms on this device use it from now on
              for (const [id, m] of outbox.current) outbox.current.set(id, { ...m, name: newName });
            }
            if (old !== newName) {
              setMessages((list) => list.map((m) => renamedIn(m, authorId, newName)));
              if (old) addSystem(`${old} is now ${newName}`);
            }
            onEventRef.current({ type: "renamed", authorId, name: newName, old: old ?? newName, mine });
            break;
          }
          case "left":
            leaving.current?.();
            break;
          case "room_updated":
            setBackground(msg.background ?? null);
            onEventRef.current({ type: "background", by: msg.by, background: msg.background ?? null });
            break;
          case "shares": {
            setShares(msg.shares ?? []);
            const ev = msg.event;
            if (ev?.kind === "start") addSystem(`${ev.name} started sharing their screen`);
            else if (ev?.kind === "stop") addSystem(`${ev.name} stopped sharing their screen`);
            if (ev) onEventRef.current({ type: "share", kind: ev.kind, name: ev.name, authorId: ev.authorId, connId: ev.connId });
            break;
          }
          case "rtc":
            rtcHandler.current?.({ type: "rtc", from: msg.from, data: msg.data });
            break;
          case "peer_left":
            rtcHandler.current?.({ type: "peer_left", connId: msg.connId });
            break;
          case "agent_token":
            setAgentTokenSetAt(msg.createdAt ?? null);
            setNewAgentToken(msg.token ?? null);
            break;
          case "passkeys":
            setSignIn((s) => (s ? { ...s, passkeys: msg.mine ?? 0 } : s));
            break;
          case "devices_signed_out":
            onEventRef.current({ type: "devices_signed_out", devices: msg.devices ?? 0 });
            break;
          case "push_subscribed":
            onEventRef.current({ type: "push_subscribed" });
            break;
          case "push_test_result":
            onEventRef.current({ type: "push_test_result", result: msg.result });
            break;
          case "room_deleted":
            stopped.current = true;
            setStatus("deleted");
            onEventRef.current({ type: "deleted", by: msg.by });
            break;
          case "error": {
            if (msg.request === "push_subscribe") pushSub.current = null;
            if (msg.request === "rtc") break; // a lost set-up message; the screen-share code times out and offers a retry
            if (msg.request === "share_start") sharing.current = false;
            if (msg.request === "view") {
              // That orbit is gone: show main instead (the toast says why).
              setChannel(MAIN);
              sock.send(JSON.stringify({ type: "view", channel: MAIN }));
            }
            if (msg.request === "join") {
              const transient = msg.code === "server_error";
              if (!transient) {
                stopped.current = true;
                setJoinError({ code: msg.code, message: msg.message });
                setStatus("join_error");
                sock.close();
              }
              break;
            }
            if (msg.request === "send" && msg.tempId && outbox.current.has(msg.tempId)) {
              const failed = { ...outbox.current.get(msg.tempId)!, pending: false, failed: msg.message };
              outbox.current.set(msg.tempId, failed);
              setMessages((list) => ordered(list.map((x) => (x.tempId === msg.tempId && (x.pending || x.failed) ? failed : x))));
              break;
            }
            onEventRef.current({ type: "error", message: msg.message, request: msg.request, id: msg.id });
            break;
          }
        }
      };

      sock.onclose = () => {
        clearInterval(pinger);
        joined.current = false;
        if (ws.current !== sock || stopped.current) return;
        setStatus("reconnecting");
        retry += 1;
        timer = setTimeout(connect, Math.min(15_000, 500 * 2 ** retry));
      };
    }

    // Phones drop sockets when they sleep; reconnect straight away when we come back.
    const wake = () => {
      const s = ws.current;
      if (!stopped.current && document.visibilityState === "visible" && (!s || s.readyState === WebSocket.CLOSED)) {
        retry = 0;
        connect();
      }
    };

    // Tell the server whether the chat is on screen, so it doesn't push to a device that's looking.
    const reportLooking = () => {
      const s = ws.current;
      if (pushSub.current && s?.readyState === WebSocket.OPEN && joined.current) s.send(JSON.stringify({ type: "looking", looking: looking() }));
    };

    setStatus("connecting");
    connect();
    window.addEventListener("online", wake);
    document.addEventListener("visibilitychange", wake);
    document.addEventListener("visibilitychange", reportLooking);
    window.addEventListener("focus", reportLooking);
    window.addEventListener("blur", reportLooking);
    window.addEventListener("pagehide", reportLooking);
    return () => {
      stopped.current = true;
      clearTimeout(timer);
      clearInterval(pinger);
      window.removeEventListener("online", wake);
      document.removeEventListener("visibilitychange", wake);
      document.removeEventListener("visibilitychange", reportLooking);
      window.removeEventListener("focus", reportLooking);
      window.removeEventListener("blur", reportLooking);
      window.removeEventListener("pagehide", reportLooking);
      ws.current?.close();
      ws.current = null;
      leaving.current?.();
    };
  }, [room, name, password]);

  /**
   * The leave button: tells the room you left on purpose (others see "X left"), then
   * resolves so the page can move on. Never waits more than a moment.
   */
  const leave = useCallback(() => new Promise<void>((resolve) => {
    const done = () => { clearTimeout(t); leaving.current = null; resolve(); };
    const t = setTimeout(done, 1500);
    leaving.current = done;
    if (!raw({ type: "leave" })) return done();
    stopped.current = true; // don't reconnect when the page closes the socket
  }), [raw]);

  const send = useCallback((out: Outgoing) => {
    const me = meRef.current;
    const tempId = uid(12);
    const temp: Message = {
      id: `temp-${tempId}`, seq: Number.MAX_SAFE_INTEGER, tempId, pending: true,
      authorId: me?.authorId ?? "", name: me?.name ?? name, color: me?.color ?? 0,
      kind: out.kind, text: out.text, src: out.src, createdAt: Date.now(), reactions: [], channel: channelRef.current,
      lang: out.lang,
      sentLang: out.text && out.translateTo && out.translateTo !== out.lang ? out.translateTo : undefined,
    };
    outbox.current.set(tempId, temp);
    setMessages((list) => ordered([...list, temp]));
    raw({ type: "send", tempId, ...out, channel: channelRef.current }); // if offline it goes out after reconnecting
  }, [name, raw]);

  /** Changes one of our unconfirmed messages, in the outbox and on screen. */
  const patchOutgoing = (tempId: string, patch: Partial<Message>) => {
    const m = outbox.current.get(tempId);
    if (!m) return;
    const next = { ...m, ...patch };
    outbox.current.set(tempId, next);
    setMessages((list) => ordered(list.map((x) => (x.tempId === tempId && (x.pending || x.failed) ? next : x))));
  };

  /**
   * Uploads a video (over HTTP, with progress), then sends it as a message. The video
   * plays from this device while it uploads; a failed upload shows Retry.
   */
  const startUpload = (tempId: string) => {
    const entry = videoFiles.current.get(tempId);
    if (!entry || !outbox.current.has(tempId)) return;
    entry.xhr?.abort();
    const { video } = entry;
    const xhr = new XMLHttpRequest();
    entry.xhr = xhr;
    const q = new URLSearchParams();
    if (video.width) q.set("w", String(video.width));
    if (video.height) q.set("h", String(video.height));
    if (video.duration) q.set("d", String(video.duration));
    xhr.open("POST", `/api/rooms/${encodeURIComponent(room)}/videos?${q}`);
    xhr.setRequestHeader("x-flare-client", clientId());
    xhr.setRequestHeader("content-type", video.file.type || "application/octet-stream");
    let shown = 0;
    xhr.upload.onprogress = (e) => {
      if (!e.lengthComputable) return;
      const p = e.loaded / e.total;
      if (p - shown >= 0.02 || p === 1) { shown = p; patchOutgoing(tempId, { uploading: p }); }
    };
    const fail = (why: string) => {
      if (entry.xhr !== xhr) return;
      entry.xhr = undefined;
      patchOutgoing(tempId, { pending: false, failed: why, uploading: undefined, src: undefined });
    };
    xhr.onerror = () => fail("the upload stopped. Check your connection.");
    xhr.ontimeout = () => fail("the upload took too long.");
    xhr.onload = () => {
      if (entry.xhr !== xhr) return;
      let body: { id?: string; error?: string } = {};
      try { body = JSON.parse(xhr.responseText); } catch { /* not JSON */ }
      if (xhr.status !== 201 || !body.id) return fail(body.error ? body.error.replace(/\.$/, "") : `the server said ${xhr.status}`);
      entry.xhr = undefined;
      patchOutgoing(tempId, { src: body.id, uploading: undefined });
      const m = outbox.current.get(tempId)!;
      raw({ type: "send", tempId, kind: "video", src: body.id, text: m.text, lang: m.lang, translateTo: m.sentLang, channel: m.channel ?? MAIN });
    };
    patchOutgoing(tempId, { pending: true, failed: undefined, uploading: 0, src: undefined });
    xhr.send(video.file);
  };

  const sendVideo = useCallback((video: PickedVideo, out: Omit<Outgoing, "kind" | "src">) => {
    const me = meRef.current;
    const tempId = uid(12);
    const temp: Message = {
      id: `temp-${tempId}`, seq: Number.MAX_SAFE_INTEGER, tempId, pending: true,
      authorId: me?.authorId ?? "", name: me?.name ?? name, color: me?.color ?? 0,
      kind: "video", text: out.text, localSrc: video.url, uploading: 0,
      media: { size: video.file.size, width: video.width, height: video.height, duration: video.duration },
      createdAt: Date.now(), reactions: [], channel: channelRef.current, lang: out.lang,
      sentLang: out.text && out.translateTo && out.translateTo !== out.lang ? out.translateTo : undefined,
    };
    outbox.current.set(tempId, temp);
    videoFiles.current.set(tempId, { video });
    setMessages((list) => ordered([...list, temp]));
    startUpload(tempId);
  }, [name, room, raw]); // eslint-disable-line react-hooks/exhaustive-deps

  const retryFailed = useCallback((tempId: string) => {
    const m = outbox.current.get(tempId);
    if (!m) return;
    // A video goes up again (its earlier upload may have run out).
    if (m.kind === "video" && videoFiles.current.has(tempId)) return startUpload(tempId);
    const again = { ...m, pending: true, failed: undefined };
    outbox.current.set(tempId, again);
    setMessages((list) => ordered(list.map((x) => (x.tempId === tempId && (x.failed || x.pending) ? again : x))));
    raw({ type: "send", tempId, kind: m.kind, text: m.text, src: m.src, lang: m.lang, translateTo: m.sentLang, channel: m.channel ?? MAIN });
  }, [raw]);

  /**
   * Shows another orbit in this tab. Switches straight away; the server sends that orbit's
   * messages. While offline the next join opens it.
   */
  const viewOrbit = useCallback((id: string) => {
    if (id === channelRef.current) return;
    setChannel(id);
    setMessages(ordered([...outbox.current.values()].filter((m) => (m.channel ?? MAIN) === id)));
    setSwitching(raw({ type: "view", channel: id }));
  }, [raw]);

  const discardFailed = useCallback((tempId: string) => {
    outbox.current.delete(tempId);
    forgetVideo(tempId);
    setMessages((list) => list.filter((x) => !(x.tempId === tempId && (x.failed || x.pending))));
  }, []);

  const offline = () => onEventRef.current({ type: "error", message: "You're offline. Try again when reconnected." });

  return {
    status, joinError, me, members, messages, system, orbits, channel, switching, viewOrbit, background, agentTokenSetAt, newAgentToken, signIn,
    /** After this device adds a passkey. */
    passkeyAdded: () => setSignIn((s) => (s ? { ...s, passkeys: s.passkeys + 1 } : s)),
    passkeysOff: () => raw({ type: "passkeys_off" }) || offline(),
    signOutDevices: () => raw({ type: "sign_out_devices" }) || offline(),
    connId, shares, iceServers, rtcHandler,
    send, sendVideo, retryFailed, discardFailed, leave,
    edit: (id: string, text: string) => raw({ type: "edit", id, text }) || offline(),
    remove: (id: string) => raw({ type: "delete", id }) || offline(),
    react: (id: string, emoji: string) => raw({ type: "react", id, emoji }) || offline(),
    translate: (id: string, to: string) => raw({ type: "translate", id, to }) || offline(),
    createOrbit: (orbitName: string) => raw({ type: "create_orbit", name: orbitName }) || offline(),
    renameOrbit: (id: string, orbitName: string) => raw({ type: "rename_orbit", id, name: orbitName }) || offline(),
    deleteOrbit: (id: string) => raw({ type: "delete_orbit", id }) || offline(),
    deleteRoom: () => raw({ type: "delete_room" }) || offline(),
    setBackground: (src: string | null) => raw({ type: "set_background", src }) || offline(),
    setColor: (color: number) => raw({ type: "set_color", color }) || offline(),
    setName: (newName: string) => raw({ type: "set_name", name: newName }) || offline(),
    createAgentToken: () => raw({ type: "create_agent_token" }) || offline(),
    revokeAgentToken: () => raw({ type: "revoke_agent_token" }) || offline(),
    forgetNewAgentToken: () => setNewAgentToken(null),
    /** Turns on lock-screen notifications for this room on this device (sent now if connected, else on join). */
    setPush: (subscription: PushSubscriptionJSON) => {
      pushSub.current = subscription;
      if (pendingUnsub.current === subscription.endpoint) pendingUnsub.current = null;
      raw({ type: "push_subscribe", subscription, looking: looking() });
    },
    stopPush: () => {
      const endpoint = pushSub.current?.endpoint;
      pushSub.current = null;
      if (endpoint && !raw({ type: "push_unsubscribe", endpoint })) pendingUnsub.current = endpoint;
    },
    testPush: (delayMs: number) => raw({ type: "push_test", delayMs }) || offline(),
    /** Tells the room this tab is sharing its screen (again after every reconnect). */
    startShare: () => { sharing.current = true; raw({ type: "share_start" }); },
    stopShare: () => { sharing.current = false; raw({ type: "share_stop" }); },
    sendRtc: (to: string, data: RtcData) => raw({ type: "rtc", to, data }),
  };
}
