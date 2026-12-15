import { useCallback, useEffect, useRef, useState } from "react";
import { pickScreen, screenShareSupported, ShareHost, ShareViewer, type RtcData, type ViewerState } from "./screenShare";
import type { Share } from "./types";
import type { RtcEvent } from "./useChat";

type Chat = {
  status: string;
  connId: string | null;
  shares: Share[];
  iceServers: RTCIceServer[];
  rtcHandler: { current: ((e: RtcEvent) => void) | null };
  startShare: () => void;
  stopShare: () => void;
  sendRtc: (to: string, data: RtcData) => boolean;
};

export type Watching = { authorId: string; name: string; connId: string; state: ViewerState; stream: MediaStream | null };

/**
 * Screen sharing for one room: sharing this tab's screen, and watching one person's share.
 * Survives dropped connections: a sharer re-announces, and a viewer reconnects to the same
 * person's share when it comes back.
 */
export function useScreenShare(chat: Chat, onError: (message: string) => void) {
  const host = useRef<ShareHost | null>(null);
  const viewer = useRef<ShareViewer | null>(null);
  const [sharing, setSharing] = useState(false);
  const [viewers, setViewers] = useState(0);
  const [watching, setWatching] = useState<Watching | null>(null);
  const watchingRef = useRef<Watching | null>(null);
  watchingRef.current = watching;
  const chatRef = useRef(chat);
  chatRef.current = chat;

  const send = useCallback((to: string, data: RtcData) => chatRef.current.sendRtc(to, data), []);

  // Set-up messages from the room go to whichever side they're for.
  useEffect(() => {
    chat.rtcHandler.current = (e) => {
      if (e.type === "peer_left") { host.current?.peerLeft(e.connId); return; }
      if (e.data.kind === "watch") { host.current ? host.current.handle(e.from, e.data) : send(e.from, { kind: "bye", sid: e.data.sid }); return; }
      if (viewer.current && viewer.current.hostConnId === e.from && viewer.current.sid === e.data.sid) viewer.current.handle(e.data);
      else host.current?.handle(e.from, e.data);
    };
    return () => { chat.rtcHandler.current = null; };
  }, [chat.rtcHandler, send]);

  useEffect(() => { host.current?.setIceServers(chat.iceServers); }, [chat.iceServers]);

  const stopSharing = useCallback(() => {
    host.current?.stop();
    host.current = null;
    setSharing(false);
    setViewers(0);
    chatRef.current.stopShare();
  }, []);

  const startSharing = useCallback(async () => {
    if (host.current) return;
    if (!screenShareSupported()) {
      onError("This browser can't share its screen. Use Chrome, Edge, Firefox or Safari on a computer. Phones can watch, but can't share.");
      return;
    }
    let stream: MediaStream | null;
    try {
      stream = await pickScreen();
    } catch {
      onError("Couldn't start screen sharing. Check that this browser is allowed to record the screen in your system settings.");
      return;
    }
    if (!stream) return; // cancelled the picker
    const h = new ShareHost(stream, send, chatRef.current.iceServers, setViewers);
    host.current = h;
    setSharing(true);
    // Pressing the browser's own "Stop sharing" ends the share here too.
    stream.getVideoTracks()[0]?.addEventListener("ended", () => { if (host.current === h) stopSharing(); });
    chatRef.current.startShare();
  }, [send, stopSharing, onError]);

  const stopWatching = useCallback(() => {
    viewer.current?.close();
    viewer.current = null;
    setWatching(null);
  }, []);

  const watch = useCallback((share: Pick<Share, "connId" | "authorId" | "name">) => {
    viewer.current?.close();
    const base: Watching = { authorId: share.authorId, name: share.name, connId: share.connId, state: "connecting", stream: null };
    setWatching(base);
    const v: ShareViewer = new ShareViewer(
      share.connId, send, chatRef.current.iceServers,
      (stream) => { if (viewer.current === v) setWatching((w) => (w ? { ...w, stream } : w)); },
      (state) => {
        if (viewer.current !== v) return;
        setWatching((w) => (w ? { ...w, state } : w));
        if (state !== "connecting" && state !== "live") viewer.current = null;
      },
    );
    viewer.current = v;
  }, [send]);

  // Follow the share as people come and go, and as connections drop and come back.
  const lastConnId = useRef(chat.connId);
  useEffect(() => {
    const w = watchingRef.current;
    const myConnChanged = lastConnId.current !== chat.connId;
    lastConnId.current = chat.connId;
    if (!w || chat.status !== "open") return;
    const same = chat.shares.find((s) => s.connId === w.connId);
    const again = chat.shares.find((s) => s.authorId === w.authorId);
    if (same && !myConnChanged) return; // still there, nothing changed
    if (again) {
      // Same person's share (they or we reconnected): pick it up again.
      if (w.state === "connecting" || w.state === "live" || myConnChanged || again.connId !== w.connId) watch(again);
      return;
    }
    // Their share is gone.
    viewer.current?.close(false);
    viewer.current = null;
    setWatching((cur) => (cur ? { ...cur, state: "ended", stream: null } : cur));
  }, [chat.shares, chat.connId, chat.status, watch]);

  // Leaving the room page ends everything.
  useEffect(() => () => {
    host.current?.stop();
    host.current = null;
    viewer.current?.close();
    viewer.current = null;
  }, []);

  return { sharing, viewers, watching, startSharing, stopSharing, watch, stopWatching, supported: screenShareSupported() };
}
