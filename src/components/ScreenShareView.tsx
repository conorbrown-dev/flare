import { useEffect, useRef, useState } from "react";
import type { Watching } from "../lib/useScreenShare";

type Props = {
  watching: Watching;
  /** Is this person's share still on? (Used to offer "Try again".) */
  stillSharing: boolean;
  onRetry: () => void;
  onClose: () => void;
};

const STATE_TEXT: Record<Watching["state"], string> = {
  connecting: "Connecting…",
  live: "",
  full: "This share already has as many viewers as it can take.",
  failed: "Couldn't connect to their screen. Your two networks may not be able to reach each other directly.",
  ended: "They stopped sharing.",
};

/**
 * Someone's shared screen, inside the chat. Starts as a panel above the messages;
 * Expand fills the chat area, and Full screen uses the whole display.
 */
export function ScreenShareView({ watching, stillSharing, onRetry, onClose }: Props) {
  const video = useRef<HTMLVideoElement>(null);
  const box = useRef<HTMLDivElement>(null);
  const [expanded, setExpanded] = useState(false);
  const [muted, setMuted] = useState(true); // browsers only autoplay muted video
  const [hasAudio, setHasAudio] = useState(false);

  useEffect(() => {
    const el = video.current;
    if (!el) return;
    if (el.srcObject !== watching.stream) el.srcObject = watching.stream;
    const stream = watching.stream;
    const check = () => setHasAudio(!!stream && stream.getAudioTracks().length > 0);
    check();
    stream?.addEventListener("addtrack", check);
    if (stream) el.play().catch(() => { /* autoplay refused: the controls still work */ });
    return () => stream?.removeEventListener("addtrack", check);
  }, [watching.stream]);

  useEffect(() => { if (video.current) video.current.muted = muted; }, [muted]);

  useEffect(() => {
    if (!expanded) return;
    const key = (e: KeyboardEvent) => e.key === "Escape" && setExpanded(false);
    window.addEventListener("keydown", key);
    return () => window.removeEventListener("keydown", key);
  }, [expanded]);

  function fullScreen() {
    const el = box.current as (HTMLDivElement & { webkitRequestFullscreen?: () => void }) | null;
    const v = video.current as (HTMLVideoElement & { webkitEnterFullscreen?: () => void }) | null;
    if (el?.requestFullscreen) el.requestFullscreen().catch(() => v?.webkitEnterFullscreen?.());
    else if (el?.webkitRequestFullscreen) el.webkitRequestFullscreen();
    else v?.webkitEnterFullscreen?.(); // iPhone: only the video itself can go full screen
  }

  const note = STATE_TEXT[watching.state];
  const live = watching.state === "live" || (watching.state === "connecting" && !!watching.stream);

  return (
    <div
      ref={box}
      className={`${expanded ? "absolute inset-x-0 bottom-0 top-[calc(3.5rem+env(safe-area-inset-top))] z-30" : "flex-none h-[42dvh] min-h-[180px] relative"} bg-black border-b border-line flex flex-col`}
      role="region"
      aria-label={`${watching.name}'s screen`}
    >
      <div className="flex-none flex items-center gap-1 px-2 py-1 bg-panel/90 text-[13px]">
        <span className="flex-1 truncate">
          <span className="text-primary">●</span> {watching.name}'s screen{watching.state === "connecting" && !watching.stream ? " · connecting…" : ""}
        </span>
        {hasAudio && live && (
          <button className="chip" onClick={() => setMuted((m) => !m)} aria-pressed={!muted}>{muted ? "Sound on" : "Sound off"}</button>
        )}
        {live && <button className="chip" onClick={fullScreen}>Full screen</button>}
        <button className="chip" onClick={() => setExpanded((x) => !x)} aria-pressed={expanded}>{expanded ? "Shrink" : "Expand"}</button>
        <button className="icon-btn !w-9 !h-9" onClick={onClose} aria-label="Stop watching">
          <svg width="16" height="16" viewBox="0 0 16 16" fill="none" stroke="currentColor" strokeWidth="1.6" aria-hidden="true"><path d="M3 3l10 10M13 3 3 13" /></svg>
        </button>
      </div>
      <div className="flex-1 min-h-0 relative">
        <video ref={video} className="w-full h-full object-contain bg-black" autoPlay playsInline muted={muted} />
        {!live && note && (
          <div className="absolute inset-0 grid place-items-center p-4 text-center">
            <div className="space-y-3 max-w-sm">
              <p className="text-sm text-dim">{note}</p>
              {(watching.state === "failed" || watching.state === "full") && stillSharing && (
                <button className="btn" onClick={onRetry}>Try again</button>
              )}
            </div>
          </div>
        )}
      </div>
    </div>
  );
}
