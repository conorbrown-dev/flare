import { useState } from "react";
import { clock, megabytes } from "../lib/media";
import type { VideoInfo } from "../lib/types";

/**
 * A video in the chat. It keeps its shape before it loads (from the size the sender's
 * browser read), plays inline on phones instead of jumping to full screen, and loads
 * only a little until someone presses play. If this browser can't play it (an iPhone
 * HEVC clip on some computers, say) it offers the file to download instead.
 */
export function VideoPlayer({ src, info, local, label }: { src: string; info?: VideoInfo; local?: boolean; label: string }) {
  const [broken, setBroken] = useState(false);
  const ratio = info?.width && info?.height ? info.width / info.height : 16 / 9;
  if (broken && !local) {
    return (
      <div className="px-3 py-2.5 border border-line bg-panel text-[13px] text-dim max-w-xs">
        This browser can't play this video.{" "}
        <a href={src} download className="text-primary underline underline-offset-2">Download it</a>
        {info?.size ? ` (${megabytes(info.size)})` : ""} to watch it.
      </div>
    );
  }
  return (
    <div className="relative">
      <video
        // "#t=0.1" makes iPhones show the first frame instead of a black box.
        src={local ? src : `${src}#t=0.1`}
        controls
        playsInline
        preload="metadata"
        aria-label={label}
        onError={() => setBroken(true)}
        className="block bg-black border border-line max-w-full max-h-80"
        style={{ aspectRatio: String(ratio), width: ratio >= 1 ? "min(100%, 420px)" : "auto", height: ratio >= 1 ? "auto" : "min(20rem, 60vh)" }}
      />
      {info?.duration && (
        <span className="pointer-events-none absolute top-1.5 right-1.5 rounded bg-black/70 px-1.5 py-px text-[11px] tabular-nums text-white">
          {clock(info.duration)}
        </span>
      )}
    </div>
  );
}
