import { SpaceBackground } from "./SpaceBackground";

/**
 * The page background: the animated space scene by default, or a room's custom
 * image (set by the room's creator). A custom image is never cropped: if it is
 * bigger than the screen it is scaled down to fit whole, centered on the page;
 * if it is smaller it shows at its own size, centered. A dark wash keeps chat
 * text readable over bright photos.
 */
export function Backdrop({ image }: { image: string | null }) {
  if (!image) return <SpaceBackground />;
  return (
    <div className="fixed inset-0 -z-10 pointer-events-none bg-[#05060b]" aria-hidden="true">
      <img src={image} alt="" draggable={false} className="absolute inset-0 w-full h-full object-scale-down object-center select-none" />
      <div className="absolute inset-0 bg-[#05060b]/30" />
    </div>
  );
}
