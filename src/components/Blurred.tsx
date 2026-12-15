import { useEffect, useState, type ReactNode } from "react";

/**
 * Hides a picture or link preview behind a blur until "Show" is tapped, when the
 * "Blur images and link previews" setting is on. Once shown, "Hide" blurs it again.
 * While blurred, the content can't be tapped or reached with the keyboard.
 */
export function Blurred({ blur, label, className = "", children }: { blur: boolean; label: string; className?: string; children: ReactNode }) {
  const [shown, setShown] = useState(false);
  useEffect(() => { if (blur) setShown(false); }, [blur]); // turning the setting on blurs everything again
  if (!blur) return <div className={className}>{children}</div>;
  const hidden = !shown;
  return (
    <div className={`relative overflow-hidden ${className}`}>
      <div
        className={hidden ? "pointer-events-none select-none" : undefined}
        style={hidden ? { filter: "blur(24px) saturate(0.6)", transform: "scale(1.06)" } : undefined}
        inert={hidden}
        aria-hidden={hidden || undefined}
      >
        {children}
      </div>
      {hidden ? (
        <button
          type="button"
          className="absolute inset-0 grid place-items-center bg-bg/30 text-text"
          onClick={(e) => { e.stopPropagation(); setShown(true); }}
          aria-label={`Show ${label}`}
        >
          <span className="chip !py-1 !px-3 flex items-center gap-1.5 bg-panel/90">
            <svg width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" aria-hidden="true">
              <path d="M2 12s3.6-7 10-7 10 7 10 7-3.6 7-10 7S2 12 2 12z" /><circle cx="12" cy="12" r="3" />
            </svg>
            Show {label}
          </span>
        </button>
      ) : (
        <button
          type="button"
          className="chip absolute top-1.5 right-1.5 !py-0.5 !px-2 !text-[12px] bg-panel/90"
          onClick={(e) => { e.stopPropagation(); setShown(false); }}
          aria-label={`Hide ${label}`}
        >
          Hide
        </button>
      )}
    </div>
  );
}
