/** `channel` is the orbit that person has on screen. */
export type Member = { authorId: string; name: string; color: number; channel?: string };

/**
 * An orbit: a topic channel inside a room. Its `id` is its address (/room/<id>) and
 * never changes; `name` can be renamed. "main" always exists and holds the room's
 * older messages. `lastSeq` is the newest message's sequence number, for unread dots.
 */
export type Orbit = { id: string; name: string; createdBy: string; createdAt: number; lastSeq: number };

/** A link's preview, made by the server. `image` is a same-site address (/api/link-image/...). */
export type LinkPreview = {
  url: string;
  title?: string;
  description?: string;
  siteName?: string;
  image?: string;
  imageWidth?: number;
  imageHeight?: number;
};

/** What Flare knows about a video, so its player has the right shape before it loads. */
export type VideoInfo = { size?: number; width?: number; height?: number; duration?: number };

export type Reaction = { emoji: string; users: { authorId: string; name: string }[] };

export type Message = {
  id: string;
  seq: number;
  tempId?: string;
  authorId: string;
  name: string;
  color: number;
  kind: "text" | "image" | "gif" | "video";
  channel?: string; // the orbit it was posted in ("main" if missing)
  text?: string;
  src?: string;
  createdAt: number;
  editedAt?: number;
  reactions: Reaction[];
  lang?: string; // language it was written in
  sentLang?: string; // language the author chose to send it as
  translations?: Record<string, string>; // lang -> translated text
  translating?: string[]; // languages the server is translating into right now
  translationFailed?: boolean; // the author's chosen translation couldn't be made
  bot?: boolean; // posted through the notification endpoint (a script or assistant), not by a person
  preview?: LinkPreview; // card for the first link in the text, fetched by the server
  media?: VideoInfo; // a video's size and shape (videos only)
  localSrc?: string; // our own video, played from this device while it uploads
  uploading?: number; // our own video's upload progress, 0 to 1
  pending?: boolean; // sent by us, not yet confirmed by the server
  failed?: string; // why the server refused it
};

/** A line like "Ben left" shown between messages. Never sent to the server. */
export type SystemLine = { id: string; afterSeq: number; text: string; at: number };

export type Me = Member & { isOwner: boolean };

/** Someone sharing their screen in the room right now. `connId` is the tab that shares. */
export type Share = { connId: string; authorId: string; name: string; color: number; startedAt: number };

export type Outgoing = { kind: Message["kind"]; text?: string; src?: string; lang?: string; translateTo?: string | null };
