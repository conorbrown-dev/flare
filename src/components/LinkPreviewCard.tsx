import { memo, useState } from "react";
import type { LinkPreview } from "../lib/types";

/**
 * The card under a message with a link: picture, site, title and description.
 * Everything here is plain text from the server (React escapes it); the picture
 * loads from Flare itself, so the linked site never sees who's reading.
 */
export const LinkPreviewCard = memo(function LinkPreviewCard({ preview: p }: { preview: LinkPreview }) {
  const [imageFailed, setImageFailed] = useState(false);
  if (!/^https?:\/\//i.test(p.url)) return null;
  const image = !imageFailed && p.image?.startsWith("/api/link-image/") ? p.image : null;
  if (!image && !p.title && !p.description) return null;

  // Wide pictures (the usual 1200x630 share image) go across the top; small or
  // square ones (logos, avatars) sit beside the text as a thumbnail.
  const w = p.imageWidth ?? 0, h = p.imageHeight ?? 0;
  const imageOnly = !p.title && !p.description;
  const big = !!image && (imageOnly || (w >= 400 && h > 0 && w / h >= 1.3));
  const ratio = w > 0 && h > 0 ? `${w} / ${h}` : undefined;
  const label = [p.siteName, p.title].filter(Boolean).join(": ") || p.url;

  return (
    <a
      href={p.url}
      target="_blank"
      rel="noopener noreferrer nofollow"
      className="link-preview block w-full overflow-hidden border border-line border-l-[3px] border-l-primary bg-panel hover:bg-panel-2 no-underline"
      aria-label={`Link preview: ${label}`}
    >
      {big && (
        <img
          src={image!}
          alt=""
          loading="lazy"
          className="block w-full max-h-64 object-cover bg-panel-2"
          style={ratio ? { aspectRatio: ratio } : undefined}
          onError={() => setImageFailed(true)}
        />
      )}
      {!imageOnly && (
        <div className="flex gap-3 p-2.5">
          <div className="flex-1 min-w-0">
            {p.siteName && <div className="text-[11.5px] text-dim truncate">{p.siteName}</div>}
            {p.title && <div className="text-[14px] font-semibold text-text leading-snug line-clamp-2 break-words">{p.title}</div>}
            {p.description && <div className="mt-0.5 text-[12.5px] text-dim leading-snug line-clamp-3 break-words">{p.description}</div>}
          </div>
          {image && !big && (
            <img
              src={image}
              alt=""
              loading="lazy"
              className="flex-none w-16 h-16 object-cover bg-panel-2"
              onError={() => setImageFailed(true)}
            />
          )}
        </div>
      )}
      {imageOnly && p.siteName && <div className="px-2.5 py-1.5 text-[11.5px] text-dim truncate">{p.siteName}</div>}
    </a>
  );
});
