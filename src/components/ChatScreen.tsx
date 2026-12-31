import { Fragment, useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState, type ReactNode } from "react";
import { colorFor, colorName, PALETTE } from "../lib/colors";
import { applyTheme, DEFAULT_THEME, normalizeHex, THEME_PRESETS, themeFor, themeName } from "../lib/theme";
import { existingPushSubscription, notificationPermission, notify, notifyNow, pushSupported, requestNotifications, subscribePush, unsubscribePush } from "../lib/notify";
import { browserLanguage, fullName, isLanguage, LANGUAGES, nativeName } from "../lib/languages";
import { isVideoFile, prepareImage } from "../lib/media";
import {
  notificationsWanted, pushWanted, rememberRoom, saveLastRoom, savedPrimaryLanguage, setPushWanted, savedTranslateTo, savePrimaryLanguage, saveTranslateTo, setNotificationsWanted,
  setSoundWanted, soundWanted, uid, blurMediaWanted, setBlurMediaWanted, seenOrbits, saveSeenOrbits, savePassword, clientId,
  savedTheme, saveTheme, themeKey,
} from "../lib/storage";
import { addPasskey, passkeyErrorMessage, passkeysSupported } from "../lib/passkeys";
import { playMessageSound, primeSound } from "../lib/sound";
import type { Message, Orbit } from "../lib/types";
import { useChat, type ChatEvent } from "../lib/useChat";
import { useScreenShare } from "../lib/useScreenShare";
import { ScreenShareView } from "./ScreenShareView";
import { Composer, type ComposerHandle } from "./Composer";
import { EmojiPicker } from "./EmojiPicker";
import { MessageItem } from "./MessageItem";
import { Sheet } from "./Sheet";
import { RoomSidebar, RoomSwitcherSheet } from "./RoomSwitcher";
import { plainText } from "../../shared/format.js";

type Toast = { id: string; text: string; tone?: "error" };

// Room menu buttons: two to a row, short enough that the whole menu fits on a phone.
const MENU_BTN = "btn text-left !py-2.5 !px-3 text-[13px] leading-snug min-w-0";
function MenuGroup({ label, children }: { label: string; children: ReactNode }) {
  return (
    <section aria-label={label}>
      <p className="text-[11px] uppercase tracking-[0.1em] text-dim mb-1.5">{label}</p>
      <div className="grid grid-cols-2 gap-2">{children}</div>
    </section>
  );
}

type Props = {
  room: string;
  /** The orbit (topic channel) in the address, if any. */
  orbit?: string;
  name: string;
  password: string | null;
  /** True when they got here by pressing the join button (others see "X joined"). */
  announce: boolean;
  onJoinError: (code: string, message: string) => void;
  onDeleted: (by: string, byMe: boolean) => void;
  onBackground: (image: string | null) => void;
};

const dayLabel = (ms: number) => {
  const d = new Date(ms);
  const today = new Date();
  const yesterday = new Date(Date.now() - 86_400_000);
  if (d.toDateString() === today.toDateString()) return "Today";
  if (d.toDateString() === yesterday.toDateString()) return "Yesterday";
  return d.toLocaleDateString([], { weekday: "short", month: "short", day: "numeric", year: d.getFullYear() === today.getFullYear() ? undefined : "numeric" });
};

/** A message as one line of plain text (notifications, the delete prompt), without ** or _ marks. */
function preview(m: Pick<Message, "kind" | "text">) {
  const text = m.text ? plainText(m.text) : "";
  if (m.kind === "image") return text ? `📷 ${text}` : "📷 sent an image";
  if (m.kind === "gif") return "sent a GIF";
  if (m.kind === "video") return text ? `🎬 ${text}` : "🎬 sent a video";
  return text;
}

const MAIN = "main";
const ORBIT_NAME_MAX = 32;
const USER_NAME_MAX = 24;
const orbitPath = (room: string, id: string) => (id === MAIN ? `/${room}` : `/${room}/${id}`);

export function ChatScreen({ room, orbit, name, password, announce, onJoinError, onDeleted, onBackground }: Props) {
  const [toasts, setToasts] = useState<Toast[]>([]);
  const [unread, setUnread] = useState(0);
  const [selected, setSelected] = useState<string | null>(null);
  const [editing, setEditing] = useState<Message | null>(null);
  const [sheet, setSheet] = useState<null | "rooms" | "members" | "menu" | "name" | "color" | "theme" | "delete-room" | "sign-out-devices" | "background" | "language" | "agent-token" | "new-orbit" | "orbits" | { reactTo: string } | { confirmDelete: Message } | { image: string } | { renameOrbit: Orbit } | { deleteOrbit: Orbit }>(null);
  // This room's theme color on this device (null = Flare orange). Separate from the name color above.
  const [themeColor, setThemeColor] = useState<string | null>(() => normalizeHex(savedTheme(room)));
  const pickTheme = (hex: string | null) => {
    const picked = hex === DEFAULT_THEME ? null : normalizeHex(hex);
    setThemeColor(picked);
    saveTheme(room, picked);
    applyTheme(picked);
  };
  useEffect(() => {
    const sync = (e: StorageEvent) => { if (e.key === themeKey(room)) setThemeColor(normalizeHex(e.newValue)); };
    window.addEventListener("storage", sync);
    return () => window.removeEventListener("storage", sync);
  }, [room]);
  const [orbitDraft, setOrbitDraft] = useState("");
  const [nameDraft, setNameDraft] = useState("");
  const [renaming, setRenaming] = useState(false); // waiting for the server to take a new name
  // Orbits: what this tab shows and the room's list, kept in refs for the event handler below.
  const orbitsRef = useRef<Orbit[]>([]);
  const channelRef = useRef(orbit || MAIN);
  const startedHere = useRef(0); // when this tab last asked to start an orbit
  const orbitLabel = (id: string) => orbitsRef.current.find((o) => o.id === id)?.name ?? id;
  const [notifyOn, setNotifyOn] = useState(() => notificationsWanted() && notificationPermission() === "granted");
  // Offer notifications once, in the chat, to people who haven't decided yet.
  const [offerNotify, setOfferNotify] = useState(() => {
    try { if (localStorage.getItem("chat.notifyOffered")) return false; } catch { /* ignore */ }
    return !notifyOn && notificationPermission() === "default";
  });
  const dismissOffer = () => { setOfferNotify(false); try { localStorage.setItem("chat.notifyOffered", "1"); } catch { /* ignore */ } };
  // Lock-screen notifications (Web Push) for this room on this device.
  const [pushKey, setPushKey] = useState<string | null>(null); // the server's key; null = push not set up there
  const [pushOn, setPushOn] = useState(() => notifyOn && pushWanted(room));
  const pushOnRef = useRef(pushOn);
  pushOnRef.current = pushOn;
  // The new-message sound, on unless turned off. It plays when a message arrives while you're
  // not looking at this chat. With lock-screen notifications on, those carry the phone's own
  // sound instead, so Flare stays quiet to avoid two sounds for one message.
  const [soundOn, setSoundOn] = useState(soundWanted);
  // Blur images, GIFs and link previews until tapped (a setting on this device, off by default).
  const [blurMedia, setBlurMedia] = useState(blurMediaWanted);
  const soundOnRef = useRef(soundOn);
  soundOnRef.current = soundOn;
  useEffect(() => { primeSound(); }, []);
  const [pushOfferDismissed, setPushOfferDismissed] = useState(() => {
    try { return !!localStorage.getItem(`chat.pushOffered.${room}`); } catch { return false; }
  });
  const dismissPushOffer = () => { setPushOfferDismissed(true); try { localStorage.setItem(`chat.pushOffered.${room}`, "1"); } catch { /* ignore */ } };
  const [dragging, setDragging] = useState(false);
  const myIdRef = useRef<string | null>(null);
  const deletedByMe = useRef(false);
  const deletedBy = useRef("");

  // ---- Language settings ----
  const [myLang, setMyLang] = useState(() => { const l = savedPrimaryLanguage(); return isLanguage(l) ? l : browserLanguage(); });
  const [translateTo, setTranslateTo] = useState<string | null>(() => { const l = savedTranslateTo(); return isLanguage(l) ? l : null; });
  const [canTranslate, setCanTranslate] = useState(false);
  const [chosen, setChosen] = useState<Record<string, string>>({}); // message id -> language picked by this reader
  useEffect(() => {
    fetch("/api/config").then((r) => r.json()).then((c) => {
      setCanTranslate(!!c.translation);
      setPushKey(typeof c.pushKey === "string" ? c.pushKey : null);
    }).catch(() => {});
  }, []);

  const toast = useCallback((text: string, tone?: "error") => {
    const id = uid(6);
    setToasts((t) => [...t.slice(-2), { id, text, tone }]);
    setTimeout(() => setToasts((t) => t.filter((x) => x.id !== id)), tone === "error" ? 5000 : 3500);
  }, []);

  const onEvent = useCallback((e: ChatEvent) => {
    const away = document.visibilityState !== "visible" || !document.hasFocus();
    if (e.type === "message" || e.type === "activity") {
      // A message in the orbit on screen, or a short note about one in another orbit.
      const where = e.type === "activity" ? e.channel : e.message.channel ?? channelRef.current;
      if (away) setUnread((n) => n + 1);
      // With lock-screen notifications on, the server's push shows this one (once).
      if (!pushOnRef.current) {
        const chimed = away && soundOnRef.current && playMessageSound();
        const title = where === MAIN ? `${e.message.name} · #${room}` : `${e.message.name} · #${room} › ${orbitLabel(where)}`;
        const body = preview(e.message as Message);
        notify(title, body, where === MAIN ? `room-${room}` : `room-${room}-${where}`, chimed, orbitPath(room, where));
      }
    } else if (e.type === "orbit") {
      if (e.mine) {
        // You just started it in this tab: go there (your other tabs stay where they are).
        if (e.kind === "create" && Date.now() - startedHere.current < 15_000) { startedHere.current = 0; viewRef.current?.(e.id); }
      } else if (e.kind === "create") {
        toast(`${e.by} started the orbit ${e.name}`);
      } else if (e.kind === "rename") {
        toast(`${e.by} renamed ${e.old ?? "an orbit"} to ${e.name}`);
      } else {
        toast(channelRef.current === e.id ? `${e.by} deleted the orbit ${e.name}. You're back in ${orbitLabel(MAIN)}.` : `${e.by} deleted the orbit ${e.name}`);
      }
    } else if (e.type === "leave") {
      toast(`${e.member.name} left the room`);
      notify(`#${room}`, `${e.member.name} left the room`, `room-${room}-presence`);
    } else if (e.type === "renamed") {
      if (e.mine) {
        setRenaming(false);
        setSheet((s) => (s === "name" ? null : s));
        if (e.old !== e.name) toast(`You're now ${e.name}.`);
      }
    } else if (e.type === "recolor") {
      if (e.authorId === myIdRef.current) toast(`Your color is now ${colorName(e.color).toLowerCase()}.`);
    } else if (e.type === "devices_signed_out") {
      toast(e.devices === 1 ? "Signed out 1 other device." : `Signed out ${e.devices} other devices.`);
    } else if (e.type === "background") {
      toast(e.background ? `${e.by} changed the room background` : `${e.by} switched the room back to the space background`);
    } else if (e.type === "error") {
      if (e.request === "set_name") setRenaming(false);
      if (e.request === "translate" && e.id) setChosen((c) => { const { [e.id!]: _, ...rest } = c; return rest; });
      toast(e.message, "error");
    } else if (e.type === "push_test_result") {
      if (e.result !== "sent") toast(e.result === "gone"
        ? "This device's push subscription has expired. Turn lock-screen notifications off and on again."
        : "The push service didn't take the test. Try again in a minute.", "error");
    } else if (e.type === "share") {
      if (e.kind === "start" && e.authorId !== myIdRef.current && away) notify(`#${room}`, `${e.name} is sharing their screen`, `room-${room}-share`);
    } else if (e.type === "deleted") {
      deletedBy.current = e.by;
      notify(`#${room}`, `${e.by} deleted this room`);
    }
  }, [room, toast]);

  const chat = useChat({ room, name, password, announce, channel: orbit, onEvent });
  orbitsRef.current = chat.orbits;
  channelRef.current = chat.channel;
  const viewRef = useRef(chat.viewOrbit);
  viewRef.current = chat.viewOrbit;
  const current = chat.orbits.find((o) => o.id === chat.channel);
  const currentName = current?.name ?? (chat.channel === MAIN ? MAIN : chat.channel);
  const openNameSheet = () => { setNameDraft(chat.me?.name ?? name); setRenaming(false); setSheet("name"); };
  const submitName = () => {
    const next = nameDraft.trim().replace(/\s+/g, " ");
    if (!next || renaming) return;
    if (next === chat.me?.name) return setSheet(null);
    if (chat.setName(next)) setRenaming(true);
  };
  const canManage = (o: Orbit) => !!chat.me && (chat.me.isOwner || (o.id !== MAIN && o.createdBy === chat.me.authorId));

  // The address follows the orbit on screen, so links and reloads open it.
  useEffect(() => {
    const want = orbitPath(room, chat.channel);
    if (location.pathname !== want) history.replaceState(null, "", want);
  }, [room, chat.channel]);

  // Unread dots: the newest message seen in each orbit, kept on this device. An orbit this
  // device hasn't seen before starts as read; the one on screen is always read.
  const [seen, setSeen] = useState<Record<string, number>>(() => seenOrbits(room));
  useEffect(() => {
    if (chat.status !== "open") return;
    setSeen((prev) => {
      let next = prev;
      for (const o of chat.orbits) {
        if (prev[o.id] === undefined || (o.id === chat.channel && prev[o.id] < o.lastSeq)) next = { ...next, [o.id]: o.lastSeq };
      }
      for (const id of Object.keys(next)) if (!chat.orbits.some((o) => o.id === id)) { const { [id]: _, ...rest } = next; next = rest; }
      if (next !== prev) saveSeenOrbits(room, next);
      return next;
    });
  }, [chat.orbits, chat.channel, chat.status]); // eslint-disable-line react-hooks/exhaustive-deps
  const unseen = (o: Orbit) => o.id !== chat.channel && o.lastSeq > (seen[o.id] ?? o.lastSeq);
  myIdRef.current = chat.me?.authorId ?? null;
  const screen = useScreenShare(chat, useCallback((m: string) => toast(m, "error"), [toast]));
  const otherShares = chat.shares.filter((s) => s.connId !== chat.connId);
  function toggleScreenShare() {
    setSheet(null);
    if (screen.sharing) { screen.stopSharing(); toast("You stopped sharing your screen."); }
    else void screen.startSharing();
  }

  // Notifications are on (and lock-screen ones weren't switched off for this room): hand
  // this device's subscription to the chat, which sends it on every join, so every room
  // reaches the lock screen without its own switch. If the browser has no subscription yet
  // or dropped it (Android renews them now and then), get one quietly while notification
  // permission is granted. If that fails, offer the Turn on banner for this visit; the
  // room's setting stays as it was, so the next visit tries again.
  useEffect(() => {
    if (!pushKey || !pushOn) return;
    if (!pushSupported()) { setPushOn(false); return; }
    let cancelled = false;
    existingPushSubscription(pushKey)
      .then((sub) => sub ?? (notificationPermission() === "granted" ? subscribePush(pushKey).catch(() => null) : null))
      .then((sub) => {
        if (cancelled) return;
        if (sub) chat.setPush(sub);
        else { setPushOn(false); setPushOfferDismissed(false); }
      });
    return () => { cancelled = true; };
  }, [pushKey]); // eslint-disable-line react-hooks/exhaustive-deps

  const canPush = !!pushKey && pushSupported();

  /** Turns on lock-screen notifications. Must run straight from a tap (iPhone requires it). */
  async function enablePush(): Promise<boolean> {
    if (!pushKey) return false;
    try {
      const sub = await subscribePush(pushKey);
      chat.setPush(sub);
      setPushWanted(room, true); setPushOn(true); dismissPushOffer();
      return true;
    } catch {
      return false;
    }
  }

  function disablePush() {
    chat.stopPush();
    setPushWanted(room, false); setPushOn(false);
  }
  const { status, me, members, messages, system } = chat;

  // The page background lives above this screen (in App); keep it in sync with the room.
  useEffect(() => { onBackground(chat.background); }, [chat.background]); // eslint-disable-line react-hooks/exhaustive-deps
  useEffect(() => () => onBackground(null), []); // eslint-disable-line react-hooks/exhaustive-deps
  const [bgBusy, setBgBusy] = useState(false);
  const bgInput = useRef<HTMLInputElement>(null);
  async function uploadBackground(file: File) {
    setBgBusy(true);
    try {
      chat.setBackground(await prepareImage(file, 2048));
      setSheet(null);
    } catch (err) {
      toast((err as Error).message || "Couldn't use that image.", "error");
    } finally {
      setBgBusy(false);
    }
  }

  // Joined: put the room at the top of this device's recent rooms on the opening screen.
  useEffect(() => { if (status === "open") { rememberRoom(room); saveLastRoom(room); } }, [status, room]);

  useEffect(() => {
    if (status === "join_error" && chat.joinError) onJoinError(chat.joinError.code, chat.joinError.message);
    if (status === "deleted") onDeleted(deletedBy.current, deletedByMe.current);
  }, [status]); // eslint-disable-line react-hooks/exhaustive-deps

  // Unread count in the tab title while you're looking elsewhere.
  useEffect(() => {
    document.title = unread ? `(${unread}) #${room}` : `#${room}`;
  }, [unread, room]);
  useEffect(() => {
    const seen = () => document.visibilityState === "visible" && setUnread(0);
    window.addEventListener("focus", seen);
    document.addEventListener("visibilitychange", seen);
    return () => { window.removeEventListener("focus", seen); document.removeEventListener("visibilitychange", seen); };
  }, []);

  // ---- Scrolling: stick to the bottom unless the reader has scrolled up ----
  const list = useRef<HTMLDivElement>(null);
  const atBottom = useRef(true);
  const [newBelow, setNewBelow] = useState(0);
  const lastCount = useRef(0);
  const scrollToBottom = (smooth = false) => {
    const el = list.current;
    if (el) el.scrollTo({ top: el.scrollHeight, behavior: smooth ? "smooth" : "auto" });
  };
  // Another orbit on screen: start at its newest message, with nothing counted as new.
  useLayoutEffect(() => {
    atBottom.current = true;
    lastCount.current = 0;
    setNewBelow(0);
    setSelected(null);
    setEditing(null);
  }, [chat.channel]);
  useLayoutEffect(() => {
    const added = messages.length - lastCount.current;
    lastCount.current = messages.length;
    const last = messages.at(-1);
    if (atBottom.current || (added > 0 && last?.pending)) {
      scrollToBottom();
      setNewBelow(0);
    } else if (added > 0) {
      setNewBelow((n) => n + added);
    }
  }, [messages, system.length]);

  // A reader picks which version of a message to see; fetch the translation if it isn't saved yet.
  const chooseLang = useCallback((m: Message, lang: string) => {
    setChosen((c) => ({ ...c, [m.id]: lang }));
    if (lang !== m.lang && !m.translations?.[lang]) chat.translate(m.id, lang);
  }, [chat.translate]); // eslint-disable-line react-hooks/exhaustive-deps

  // ---- Build the visible list: messages in server order, with "X left" lines and day dividers ----
  const rows = useMemo(() => {
    const out: ReactNode[] = [];
    const lines = [...system].sort((a, b) => a.afterSeq - b.afterSeq);
    let li = 0;
    let lastDay = "";
    const sys = (text: string, key: string) => (
      <li key={key} className="px-3 py-1 text-center text-[12px] text-dim" role="status">{text}</li>
    );
    for (const m of messages) {
      if (!m.pending && !m.failed) while (li < lines.length && lines[li].afterSeq < m.seq) { out.push(sys(lines[li].text, lines[li].id)); li++; }
      const day = dayLabel(m.createdAt);
      if (day !== lastDay) {
        out.push(
          <li key={`day-${m.id}`} className="flex items-center gap-3 px-3 py-2 text-[11px] uppercase tracking-[0.12em] text-dim" aria-hidden="true">
            <span className="flex-1 border-t border-line" />{day}<span className="flex-1 border-t border-line" />
          </li>,
        );
        lastDay = day;
      }
      out.push(
        <Fragment key={m.id}>
          <MessageItem
            message={m}
            me={me}
            selected={selected === m.id}
            onSelect={setSelected}
            onReact={chat.react}
            onMoreReactions={(id) => setSheet({ reactTo: id })}
            onEdit={(msg) => { setSelected(null); setEditing(msg); }}
            onDelete={(msg) => setSheet({ confirmDelete: msg })}
            onRetry={chat.retryFailed}
            onDiscard={chat.discardFailed}
            onViewImage={(src) => setSheet({ image: src })}
            myLang={myLang}
            chosenLang={chosen[m.id]}
            canTranslate={canTranslate}
            onChooseLang={chooseLang}
            blurMedia={blurMedia}
          />
        </Fragment>,
      );
    }
    while (li < lines.length) { out.push(sys(lines[li].text, lines[li].id)); li++; }
    return out;
  }, [messages, system, me, selected, myLang, chosen, canTranslate, blurMedia]); // eslint-disable-line react-hooks/exhaustive-deps

  // ---- Paste/drop an image anywhere on the page ----
  const composer = useRef<ComposerHandle | null>(null);
  useEffect(() => {
    const paste = (e: ClipboardEvent) => {
      if ((e.target as HTMLElement)?.closest?.("textarea,input")) return; // the composer handles its own
      const file = Array.from(e.clipboardData?.items ?? []).find((i) => i.kind === "file" && (i.type.startsWith("image/") || i.type.startsWith("video/")))?.getAsFile();
      if (file) { e.preventDefault(); composer.current?.attach(file); }
    };
    window.addEventListener("paste", paste);
    return () => window.removeEventListener("paste", paste);
  }, []);

  function toggleBlurMedia() {
    const on = !blurMedia;
    setBlurMediaWanted(on); setBlurMedia(on);
    toast(on ? "Images, videos and link previews are blurred until you tap Show." : "Images, videos and link previews show right away.");
  }

  // Face ID / fingerprint unlock for this password room (a passkey on this device or in its password manager).
  const [passkeyBusy, setPasskeyBusy] = useState(false);
  async function togglePasskey() {
    if (!chat.signIn) return;
    if (chat.signIn.passkeys) {
      chat.passkeysOff();
      toast("Face ID and fingerprint unlock is off for this room. You can also delete the passkey in your password settings.");
      return;
    }
    setPasskeyBusy(true);
    try {
      await addPasskey(room, clientId());
      chat.passkeyAdded();
      setSheet(null);
      toast("Done. If this device is ever signed out, open the room with Face ID or your fingerprint.");
    } catch (err) {
      toast(passkeyErrorMessage(err), "error");
    } finally {
      setPasskeyBusy(false);
    }
  }

  function toggleSound() {
    const on = !soundOn;
    setSoundWanted(on); setSoundOn(on);
    if (!on) return toast("Message sound off");
    // The tap that turned it on lets the page play sound, so play it once to show what it's like.
    playMessageSound();
    toast(pushOn
      ? "Message sound on. With lock-screen notifications on, your phone's notification sound plays instead."
      : "Message sound on. It plays for new messages while you're not looking at this chat.");
  }

  async function toggleNotifications() {
    const permission = notificationPermission();
    if (notifyOn) {
      // Off everywhere: drop this room's subscription and the browser's own, so no room
      // reaches the lock screen any more (the push service tells the server it's gone).
      // Each room's own setting stays, so turning notifications on again brings them back.
      if (pushOn) { chat.stopPush(); setPushOn(false); }
      unsubscribePush();
      setNotificationsWanted(false); setNotifyOn(false);
      return toast("Notifications off");
    }
    if (permission === "unsupported") {
      return toast(
        window.isSecureContext
          ? "This browser can't show notifications here. On iPhone, add this page to your Home Screen first."
          : "Notifications need a secure (https) address. They work on localhost or once the app is deployed with https.",
        "error",
      );
    }
    if (permission === "denied") return toast("Notifications are blocked for this site. Allow them in your browser's site settings.", "error");
    // Where the browser supports it, subscribing to push asks for permission too, in the same tap.
    if (canPush && await enablePush()) {
      setNotificationsWanted(true); setNotifyOn(true); dismissOffer();
      return toast("Notifications on, including when your phone is locked or Flare is closed.");
    }
    if (await requestNotifications()) {
      setNotificationsWanted(true); setNotifyOn(true); dismissOffer();
      toast("Notifications on. You'll get them for new messages and people leaving whenever you're not looking at this chat.");
    } else {
      toast("Notifications weren't allowed.", "error");
    }
  }

  async function testNotification() {
    setSheet(null);
    if (notificationPermission() !== "granted") return toggleNotifications();
    const shown = await notifyNow("Flare test", `Notifications from #${room} are working.`);
    toast(shown
      ? "Test sent. If no pop-up appeared, your computer is hiding Chrome's notifications: check Notifications in your system settings and any Do Not Disturb or Focus mode."
      : "Chrome refused to show a notification. Check this site's notification setting in Chrome.", shown ? undefined : "error");
  }

  async function togglePush() {
    setSheet(null);
    if (pushOn) { disablePush(); return toast("Lock-screen notifications off for this room. You'll still get them while Flare is open."); }
    if (await enablePush()) {
      if (!notifyOn) { setNotificationsWanted(true); setNotifyOn(true); dismissOffer(); }
      toast("Lock-screen notifications on. Messages here will reach you while your phone is locked or Flare is closed.");
    } else {
      toast(notificationPermission() === "denied"
        ? "Notifications are blocked for this site. Allow them in your settings, then try again."
        : "This device didn't allow lock-screen notifications.", "error");
    }
  }

  function testPush() {
    setSheet(null);
    chat.testPush(10_000);
    toast("A test is on its way in 10 seconds. Lock your phone or switch apps now.");
  }

  async function shareLink() {
    const url = location.href;
    setSheet(null);
    try {
      if (navigator.share) return await navigator.share({ title: `#${room}`, url });
      await navigator.clipboard.writeText(url);
      toast(chat.channel === MAIN ? "Room link copied" : `Link to ${currentName} copied`);
    } catch { /* share sheet dismissed */ }
  }

  const [tokenCopied, setTokenCopied] = useState(false);
  const agentCurl = [
    `curl -X POST ${location.origin}/api/rooms/${room}/messages \\`,
    `  -H "Authorization: Bearer $FLARE_TOKEN" \\`,
    `  -H "Content-Type: application/json" \\`,
    chat.channel === MAIN
      ? `  -d '{"name": "Claude", "title": "Ready for review", "text": "The PR is ready for you to check."}'`
      : `  -d '{"name": "Claude", "orbit": "${chat.channel}", "title": "Ready for review", "text": "The PR is ready for you to check."}'`,
  ].join("\n");

  async function copyAgentToken() {
    if (!chat.newAgentToken) return;
    try {
      await navigator.clipboard.writeText(chat.newAgentToken);
      setTokenCopied(true);
    } catch {
      toast("Couldn't copy. Select the token and copy it by hand.");
    }
  }

  const editLast = () => {
    const mine = [...messages].reverse().find((m) => m.authorId === me?.authorId && !m.pending && !m.failed && m.kind === "text");
    if (mine) setEditing(mine);
  };

  return (
    <div
      className="flex flex-col h-dvh w-full max-w-3xl mx-auto bg-[#07080d]/55 sm:border-x sm:border-line/70 relative"
      onClick={(e) => { if (selected && !(e.target as HTMLElement).closest(".msg")) setSelected(null); }}
      onDragOver={(e) => { if (e.dataTransfer.types.includes("Files")) { e.preventDefault(); setDragging(true); } }}
      onDragLeave={(e) => { if (e.currentTarget === e.target) setDragging(false); }}
      onDrop={(e) => {
        setDragging(false);
        const file = Array.from(e.dataTransfer.files).find((f) => f.type.startsWith("image/") || isVideoFile(f));
        if (file) { e.preventDefault(); composer.current?.attach(file); }
      }}
    >
      <RoomSidebar current={room} />

      {/* Header */}
      <header className="flex-none flex items-center gap-1 h-14 pl-3 pr-1 border-b border-line bg-panel/90 pt-[env(safe-area-inset-top)] box-content">
        <div className="flex-1 min-w-0">
          {/* The room name opens the list of your rooms, to switch between them. */}
          <h1 className="text-[15px] font-semibold m-0">
            <button
              className="max-w-full bg-transparent border-0 p-0 text-inherit [font:inherit] cursor-pointer !flex items-center gap-1 text-left"
              onClick={() => setSheet("rooms")}
              aria-haspopup="dialog"
              aria-label={`#${room}${chat.channel !== MAIN ? ` › ${currentName}` : ""}. Switch rooms`}
              title="Switch rooms"
            >
              <span className="truncate">
                <span className="text-primary">#</span>{room}
                {chat.channel !== MAIN && <span className="text-dim font-normal"> › {currentName}</span>}
              </span>
              <svg className="flex-none text-dim" width="12" height="12" viewBox="0 0 12 12" fill="none" stroke="currentColor" strokeWidth="1.6" aria-hidden="true"><path d="M2.5 4.5 6 8l3.5-3.5" /></svg>
            </button>
          </h1>
          <p className="text-[12px] text-dim truncate">
            {status === "open" ? `${members.length} here${chat.me ? ` · you're ` : ""}` : status === "reconnecting" ? "Reconnecting…" : "Connecting…"}
            {status === "open" && me && (
              <button className="bg-transparent border-0 p-0 cursor-pointer underline decoration-dotted underline-offset-2" style={{ color: colorFor(me.color) }} onClick={() => openNameSheet()} aria-label={`${me.name}, change your name or its color`} title="Change your name or its color">{me.name}</button>
            )}
          </p>
        </div>
        {screen.supported && status === "open" && (
          <button className={`icon-btn !w-11 !h-11 ${screen.sharing ? "!text-primary" : ""}`} onClick={toggleScreenShare} aria-pressed={screen.sharing} aria-label={screen.sharing ? "Stop sharing your screen" : "Share your screen"} title={screen.sharing ? "Stop sharing your screen" : "Share your screen"}>
            <svg width="20" height="20" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.7" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
              <rect x="2.5" y="4" width="19" height="13" /><path d="M8 21h8M12 17v4" />
              {screen.sharing ? <path d="M9 8.5l6 5M15 8.5l-6 5" /> : <path d="M12 14V7.5M9 10l3-3 3 3" />}
            </svg>
          </button>
        )}
        <button className={`icon-btn !w-11 !h-11 ${notifyOn ? "!text-primary" : ""}`} onClick={toggleNotifications} aria-pressed={notifyOn} aria-label={notifyOn ? "Turn notifications off" : "Turn notifications on"} title={notifyOn ? "Notifications on" : "Notifications off"}>
          <svg width="20" height="20" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.7" strokeLinecap="round" aria-hidden="true">
            <path d="M6 9a6 6 0 0 1 12 0c0 6 2.5 7.5 2.5 7.5h-17S6 15 6 9M10 20a2.2 2.2 0 0 0 4 0" />
            {!notifyOn && <path d="M3 3l18 18" />}
          </svg>
        </button>
        <button className="icon-btn !w-auto !h-11 px-2 gap-1 !flex items-center" onClick={() => setSheet("members")} aria-label={`${members.length} people here`}>
          <svg width="20" height="20" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.7" aria-hidden="true"><circle cx="9" cy="8" r="3.5" /><path d="M2.5 20a6.5 6.5 0 0 1 13 0M16 4.6a3.5 3.5 0 0 1 0 6.8M18 13.6a6.5 6.5 0 0 1 3.5 6.4" /></svg>
          <span className="text-[13px] tabular-nums">{members.length}</span>
        </button>
        <button className="icon-btn !w-11 !h-11" onClick={() => setSheet("menu")} aria-label="Room menu">
          <svg width="20" height="20" viewBox="0 0 24 24" fill="currentColor" aria-hidden="true"><circle cx="12" cy="5" r="1.8" /><circle cx="12" cy="12" r="1.8" /><circle cx="12" cy="19" r="1.8" /></svg>
        </button>
      </header>

      {/* Orbits: the room's topic channels */}
      <nav className="flex-none flex items-center gap-1.5 px-2 h-10 border-b border-line bg-panel/80 overflow-x-auto overscroll-x-contain" aria-label="Orbits">
        {(chat.orbits.length ? chat.orbits : [{ id: MAIN, name: MAIN } as Orbit]).map((o) => {
          const on = o.id === chat.channel;
          const dot = unseen(o);
          return (
            <button
              key={o.id}
              className={`chip flex-none max-w-[12rem] truncate !flex items-center gap-1.5 ${on ? "on" : ""} ${dot ? "!text-text" : ""}`}
              aria-current={on ? "page" : undefined}
              aria-label={`${o.name}${dot ? ", new messages" : ""}`}
              onClick={() => chat.viewOrbit(o.id)}
            >
              <span className="truncate">{o.name}</span>
              {dot && <span className="w-1.5 h-1.5 flex-none bg-primary" aria-hidden="true" />}
            </button>
          );
        })}
        {status === "open" && (
          <button className="chip flex-none !border-dashed" onClick={() => { setOrbitDraft(""); setSheet("new-orbit"); }} aria-label="Start a new orbit">+ Orbit</button>
        )}
      </nav>

      {notifyOn && canPush && !pushOn && !pushOfferDismissed && status === "open" && (
        <div className="flex-none flex items-center gap-2 px-3 py-2 text-[13px] bg-panel/90 border-b border-line" role="region" aria-label="Lock-screen notifications">
          <span className="flex-1">Get notifications even when your phone is locked or Flare is closed?</span>
          <button className="btn primary !py-1 !px-3 !min-h-0" onClick={togglePush}>Turn on</button>
          <button className="chip" onClick={dismissPushOffer}>Not now</button>
        </div>
      )}

      {offerNotify && status === "open" && (
        <div className="flex-none flex items-center gap-2 px-3 py-2 text-[13px] bg-panel/90 border-b border-line" role="region" aria-label="Notifications">
          <span className="flex-1">Get notified about new messages when you're not looking?</span>
          <button className="btn primary !py-1 !px-3 !min-h-0" onClick={() => { dismissOffer(); toggleNotifications(); }}>Turn on</button>
          <button className="chip" onClick={dismissOffer}>Not now</button>
        </div>
      )}

      {status === "reconnecting" && (
        <div className="flex-none px-3 py-1.5 text-[12px] bg-panel-2 border-b border-primary-dim text-text" role="status">
          Connection lost. Reconnecting… messages you send will go out when it's back.
        </div>
      )}

      {screen.sharing && (
        <div className="flex-none flex items-center gap-2 px-3 py-2 text-[13px] bg-panel-2 border-b border-primary-dim" role="status">
          <span className="text-primary" aria-hidden="true">●</span>
          <span className="flex-1">You're sharing your screen · {screen.viewers === 0 ? "nobody watching yet" : `${screen.viewers} watching`}</span>
          <button className="btn primary !py-1 !px-3 !min-h-0" onClick={toggleScreenShare}>Stop sharing</button>
        </div>
      )}

      {status === "open" && otherShares.filter((s) => !(screen.watching && screen.watching.authorId === s.authorId)).map((s) => (
        <div key={s.connId} className="flex-none flex items-center gap-2 px-3 py-2 text-[13px] bg-panel/90 border-b border-line" role="region" aria-label={`${s.name} is sharing their screen`}>
          <span className="flex-1 truncate"><span style={{ color: colorFor(s.color) }}>{s.name}</span> is sharing {s.authorId === me?.authorId ? "a screen from another tab" : "their screen"}</span>
          <button className="btn primary !py-1 !px-3 !min-h-0" onClick={() => screen.watch(s)}>Watch</button>
        </div>
      ))}

      {screen.watching && (
        <ScreenShareView
          watching={screen.watching}
          stillSharing={otherShares.some((s) => s.authorId === screen.watching!.authorId)}
          onRetry={() => { const s = otherShares.find((x) => x.authorId === screen.watching!.authorId); if (s) screen.watch(s); }}
          onClose={screen.stopWatching}
        />
      )}

      {/* Toasts */}
      <div className="absolute left-0 right-0 top-[calc(6rem+env(safe-area-inset-top)+0.5rem)] z-30 flex flex-col items-center gap-1.5 px-3 pointer-events-none" aria-live="polite">
        {toasts.map((t) => (
          <div key={t.id} className={`toast-in max-w-md w-fit px-3 py-2 text-[13px] bg-panel-2 border shadow-lg ${t.tone === "error" ? "border-primary text-text" : "border-line"}`}>
            {t.text}
          </div>
        ))}
      </div>

      {/* Messages */}
      <div
        ref={list}
        className="flex-1 min-h-0 overflow-y-auto overscroll-contain"
        onScroll={(e) => {
          const el = e.currentTarget;
          atBottom.current = el.scrollHeight - el.scrollTop - el.clientHeight < 80;
          if (atBottom.current) setNewBelow(0);
        }}
        onLoadCapture={() => atBottom.current && scrollToBottom()}
      >
        {messages.length === 0 && status === "open" && (
          <div className="h-full grid place-items-center p-8 text-center">
            <div className="space-y-2 max-w-xs">
              <p className="text-primary text-[13px] uppercase tracking-[0.12em]">#{room}{chat.channel !== MAIN && ` › ${currentName}`}</p>
              <p className="text-dim text-sm">
                {chat.switching ? "Loading…" : chat.channel === MAIN
                  ? "No messages yet. Say hello, paste an image, or share the link so others can join."
                  : `Nothing in ${currentName} yet. Start the conversation here.`}
              </p>
              {!chat.switching && <button className="btn" onClick={shareLink}>{chat.channel === MAIN ? "Share room link" : "Share this orbit's link"}</button>}
            </div>
          </div>
        )}
        {status !== "open" && messages.length === 0 && (
          <div className="h-full grid place-items-center text-dim text-sm">Connecting…</div>
        )}
        <ul className="py-2">{rows}</ul>
      </div>

      {newBelow > 0 && (
        <button className="btn primary absolute left-1/2 -translate-x-1/2 bottom-24 z-20 shadow-lg !rounded-none" onClick={() => scrollToBottom(true)}>
          {newBelow} new ↓
        </button>
      )}

      <Composer
        handle={composer}
        editing={editing}
        onSend={(out) => { atBottom.current = true; chat.send({ ...out, lang: myLang, translateTo: canTranslate ? translateTo : null }); }}
        onSendVideo={(video, text) => { atBottom.current = true; chat.sendVideo(video, { text, lang: myLang, translateTo: canTranslate ? translateTo : null }); }}
        languageNote={canTranslate && translateTo && translateTo !== myLang ? `Writing in ${nativeName(myLang)} · sending in ${nativeName(translateTo)}` : null}
        onOpenLanguage={() => setSheet("language")}
        onSaveEdit={chat.edit}
        onCancelEdit={() => setEditing(null)}
        onEditLast={editLast}
        onError={(m) => toast(m, "error")}
      />

      {dragging && (
        <div className="absolute inset-0 z-50 grid place-items-center bg-black/60 border-2 border-dashed border-primary pointer-events-none">
          <p className="text-primary text-lg">Drop the image or video to send it</p>
        </div>
      )}

      {/* Sheets */}
      {sheet === "members" && (
        <Sheet title={`In #${room} (${members.length})`} onClose={() => setSheet(null)}>
          <ul className="overflow-y-auto -mx-1">
            {members.map((m) => (
              <li key={m.authorId} className="row !cursor-default !items-center" style={{ borderLeftColor: colorFor(m.color) }}>
                <span className="w-3 h-3 flex-none" style={{ background: colorFor(m.color) }} />
                <span className="grow min-w-0 flex flex-col">
                  <span className="font-semibold truncate" style={{ color: colorFor(m.color) }}>{m.name}</span>
                  {chat.orbits.length > 1 && m.channel && <span className="text-[12px] text-dim truncate">in {orbitLabel(m.channel)}</span>}
                </span>
                {m.authorId === me?.authorId && <button className="chip flex-none" onClick={() => openNameSheet()}>Change name</button>}
                {m.authorId === me?.authorId && <span className="tag">you</span>}
              </li>
            ))}
          </ul>
        </Sheet>
      )}

      {sheet === "rooms" && <RoomSwitcherSheet current={room} onClose={() => setSheet(null)} />}

      {sheet === "menu" && (
        <Sheet title={`#${room}`} onClose={() => setSheet(null)}>
          {/* Grouped two to a row so the whole menu fits on a phone screen; it scrolls if it ever doesn't. */}
          <div className="flex flex-col gap-3">
            <MenuGroup label="Room">
              <button className={MENU_BTN} onClick={shareLink}>{chat.channel === MAIN ? "Share room link" : "Share orbit link"}</button>
              <button className={MENU_BTN} onClick={() => setSheet("orbits")}>
                Orbits… <span className="text-dim text-[12px] ml-1">{chat.orbits.length || 1}</span>
              </button>
              <button className={MENU_BTN} onClick={toggleScreenShare}>
                {screen.sharing ? "Stop sharing screen" : "Share your screen"}
                {!screen.supported && <span className="text-dim text-[12px] ml-1">computer only</span>}
              </button>
              {me?.isOwner && <button className={MENU_BTN} onClick={() => setSheet("background")}>Background…</button>}
              {me?.isOwner && (
                <button className={MENU_BTN} onClick={() => setSheet("agent-token")}>
                  Agent token… <span className="text-dim text-[12px] ml-1">{chat.agentTokenSetAt ? "on" : "off"}</span>
                </button>
              )}
            </MenuGroup>
            <MenuGroup label="Look and language">
              <button className={`${MENU_BTN} !flex items-center gap-1.5`} onClick={() => openNameSheet()}>
                <span className="truncate">Your name…</span>
                <span className="text-[12px] truncate" style={{ color: colorFor(me?.color ?? 0) }}>{me?.name}</span>
              </button>
              <button className={`${MENU_BTN} !flex items-center gap-1.5`} onClick={() => setSheet("color")}>
                <span className="w-3 h-3 flex-none" style={{ background: colorFor(me?.color ?? 0) }} aria-hidden="true" />
                <span className="truncate">Name color…</span>
                <span className="text-[12px] truncate" style={{ color: colorFor(me?.color ?? 0) }}>{colorName(me?.color ?? 0)}</span>
              </button>
              <button className={`${MENU_BTN} !flex items-center gap-1.5`} onClick={() => setSheet("theme")}>
                <span className="w-3 h-3 flex-none bg-primary" aria-hidden="true" />
                <span className="truncate">Theme color…</span>
                <span className="text-[12px] text-primary truncate">{themeName(themeColor)}</span>
              </button>
              <button className={MENU_BTN} onClick={() => setSheet("language")}>
                Language… <span className="text-dim text-[12px] ml-1">{nativeName(myLang)}{translateTo && canTranslate ? ` → ${nativeName(translateTo)}` : ""}</span>
              </button>
              <button className={MENU_BTN} onClick={toggleBlurMedia} aria-pressed={blurMedia}>
                Blur images <span className="text-dim text-[12px] ml-1">{blurMedia ? "on" : "off"}</span>
              </button>
            </MenuGroup>
            <MenuGroup label="Alerts">
              <button className={MENU_BTN} onClick={() => { setSheet(null); toggleNotifications(); }} aria-pressed={notifyOn}>
                Notifications <span className="text-dim text-[12px] ml-1">{notifyOn ? "on" : "off"}</span>
              </button>
              {canPush && (
                <button className={MENU_BTN} onClick={togglePush} aria-pressed={pushOn}>
                  Lock screen <span className="text-dim text-[12px] ml-1">{pushOn ? "on" : "off"}</span>
                </button>
              )}
              <button className={MENU_BTN} onClick={toggleSound} aria-pressed={soundOn}>
                Message sound <span className="text-dim text-[12px] ml-1">{soundOn ? "on" : "off"}</span>
              </button>
              {notifyOn && <button className={MENU_BTN} onClick={testNotification}>Test notification</button>}
              {pushOn && <button className={MENU_BTN} onClick={testPush}>Test lock screen (10 s)</button>}
            </MenuGroup>
            <MenuGroup label="Sign-in">
              {chat.signIn && passkeysSupported() && (
                <button className={MENU_BTN} onClick={togglePasskey} disabled={passkeyBusy} aria-pressed={!!chat.signIn.passkeys}>
                  Face ID / fingerprint <span className="text-dim text-[12px] ml-1">{chat.signIn.passkeys ? "on" : "off"}</span>
                </button>
              )}
              {chat.signIn && me?.isOwner && (
                <button className={MENU_BTN} onClick={() => setSheet("sign-out-devices")}>Sign out devices…</button>
              )}
              <a
                className={`${MENU_BTN} no-underline`}
                href="/"
                onClick={(e) => { e.preventDefault(); setSheet(null); savePassword(room, null); saveLastRoom(null); chat.leave().then(() => location.assign("/")); }}
              >Leave room</a>
              {me?.isOwner && (
                <button className={`${MENU_BTN} !text-primary !border-primary-dim`} onClick={() => setSheet("delete-room")}>Delete room…</button>
              )}
            </MenuGroup>
          </div>
          {(chat.signIn || me?.isOwner) && (
            <p className="text-[12px] text-dim mt-3">
              {chat.signIn && <>This device stays signed in to #{room} for {chat.signIn.days} days after you last open it. Leave room signs it out. </>}
              {me?.isOwner && <>You started this room, so you can change its background, give AI agents a token, or delete it.</>}
            </p>
          )}
        </Sheet>
      )}

      {sheet === "name" && (
        <Sheet
          title="Your name"
          onClose={() => setSheet(null)}
          footer={
            <>
              <button className="btn" onClick={() => setSheet(null)}>Cancel</button>
              <button className="btn primary" form="rename-me" disabled={!nameDraft.trim() || renaming}>{renaming ? "Saving…" : "Save"}</button>
            </>
          }
        >
          <form id="rename-me" className="form !overflow-visible" onSubmit={(e) => { e.preventDefault(); submitName(); }}>
            <label className="field">
              <span className="field-label">Name</span>
              <input
                className="input !text-base"
                autoFocus
                maxLength={USER_NAME_MAX}
                value={nameDraft}
                onChange={(e) => setNameDraft(e.target.value)}
                autoComplete="nickname"
                enterKeyHint="done"
              />
              <span className="field-msg">
                Everyone in #{room} sees the change, and your earlier messages here show your new name. Other rooms you open on this device switch to it too.
              </span>
            </label>
          </form>
          <button className={`${MENU_BTN} !flex items-center gap-1.5 mt-3 w-full`} onClick={() => setSheet("color")}>
            <span className="w-3 h-3 flex-none" style={{ background: colorFor(me?.color ?? 0) }} aria-hidden="true" />
            <span className="truncate">Name color…</span>
            <span className="text-[12px] truncate" style={{ color: colorFor(me?.color ?? 0) }}>{colorName(me?.color ?? 0)}</span>
          </button>
        </Sheet>
      )}

      {sheet === "color" && (
        <Sheet title="Your name color" onClose={() => setSheet(null)}>
          <p className="text-[13px] text-dim mb-3">
            Pick how your name shows in #{room}. Everyone here sees it, and your earlier messages here change too. Colors someone here is using right now are taken.
            To change the color of buttons and highlights instead, use Theme color in the room menu.
          </p>
          <div className="grid grid-cols-4 gap-2">
            {PALETTE.map((c, i) => {
              const mine = me?.color === i;
              const holder = members.find((m) => m.color === i && m.authorId !== me?.authorId);
              return (
                <button
                  key={c.hex}
                  className={`flex flex-col items-center gap-1 py-2 px-1 border bg-transparent text-inherit ${mine ? "border-text" : "border-line"} ${holder ? "opacity-40 cursor-not-allowed" : "cursor-pointer hover:border-dim"}`}
                  disabled={!!holder || status !== "open"}
                  aria-pressed={mine}
                  aria-label={`${c.name}${mine ? ", your color" : holder ? `, ${holder.name} is using it` : ""}`}
                  onClick={() => { if (!mine) chat.setColor(i); setSheet(null); }}
                >
                  <span className="w-7 h-7" style={{ background: c.hex }} aria-hidden="true" />
                  <span className="text-[11px] truncate max-w-full" style={{ color: c.hex }}>{mine ? "Yours" : holder ? holder.name : c.name}</span>
                </button>
              );
            })}
          </div>
        </Sheet>
      )}

      {sheet === "theme" && (() => {
        const current = themeFor(themeColor).primary;
        const custom = themeName(themeColor) === "Custom";
        return (
          <Sheet title="App theme color" onClose={() => setSheet(null)}>
            <p className="text-[13px] text-dim mb-3">
              Changes the color of buttons, links and highlights in #{room} on this device. Other rooms keep their own color.
              Only you see it, and your name color stays the same.
            </p>
            <div className="grid grid-cols-4 gap-2">
              {THEME_PRESETS.map((p) => {
                const on = (themeColor ?? DEFAULT_THEME) === p.hex;
                return (
                  <button
                    key={p.hex}
                    className={`flex flex-col items-center gap-1 py-2 px-1 border bg-transparent text-inherit cursor-pointer ${on ? "border-text" : "border-line hover:border-dim"}`}
                    aria-pressed={on}
                    aria-label={`${p.name}${on ? ", your theme color" : ""}`}
                    onClick={() => pickTheme(p.hex)}
                  >
                    <span className="w-7 h-7" style={{ background: p.hex }} aria-hidden="true" />
                    <span className="text-[11px] truncate max-w-full" style={{ color: themeFor(p.hex).primary }}>{on ? "Yours" : p.name}</span>
                  </button>
                );
              })}
            </div>
            <label className={`mt-3 flex items-center gap-3 px-3 py-2 border cursor-pointer ${custom ? "border-text" : "border-line hover:border-dim"}`}>
              <input
                type="color"
                className="w-9 h-9 p-0 border-0 bg-transparent cursor-pointer flex-none"
                value={normalizeHex(themeColor) ?? DEFAULT_THEME}
                onChange={(e) => pickTheme(e.target.value)}
                aria-label="Pick any color"
              />
              <span className="flex-1 text-[13px]">{custom ? "Your own color" : "Pick any color…"}</span>
              {custom && <span className="text-[12px] text-dim">{current}</span>}
            </label>
            {custom && current !== normalizeHex(themeColor) && (
              <p className="text-[12px] text-dim mt-2">That color is very dark, so it's lightened a little to keep links and headings readable.</p>
            )}
            <div className="flex items-center gap-2 mt-4">
              <span className="flex-1" />
              <button className="btn primary" onClick={() => setSheet(null)}>Done</button>
              {themeColor && <button className="btn" onClick={() => pickTheme(null)}>Back to orange</button>}
            </div>
          </Sheet>
        );
      })()}

      {sheet === "language" && (
        <Sheet title="Language" onClose={() => setSheet(null)}>
          <div className="form !overflow-visible gap-4">
            <label className="field">
              <span className="field-label">I write and read in</span>
              <select
                className="input !text-base !py-2.5"
                value={myLang}
                onChange={(e) => { setMyLang(e.target.value); savePrimaryLanguage(e.target.value); setChosen({}); }}
              >
                {LANGUAGES.map((l) => <option key={l.code} value={l.code}>{fullName(l.code)}</option>)}
              </select>
              <span className="field-msg">Messages in other languages can be shown in this language with one tap.</span>
            </label>
            <label className="field">
              <span className="field-label">Send my messages in</span>
              <select
                className="input !text-base !py-2.5"
                value={translateTo ?? ""}
                disabled={!canTranslate}
                onChange={(e) => { const v = e.target.value || null; setTranslateTo(v); saveTranslateTo(v); }}
              >
                <option value="">{nativeName(myLang)} (don't translate)</option>
                {LANGUAGES.filter((l) => l.code !== myLang).map((l) => <option key={l.code} value={l.code}>{fullName(l.code)}</option>)}
              </select>
              <span className="field-msg">
                {canTranslate
                  ? "You keep writing in your language; everyone sees it in this one. They can tap to see your original."
                  : "Translation isn't set up on this server yet."}
              </span>
            </label>
          </div>
        </Sheet>
      )}

      {sheet === "background" && (
        <Sheet title="Room background" onClose={() => setSheet(null)}>
          <p className="text-sm text-dim leading-relaxed mb-3">Everyone in #{room} sees this background.</p>
          <div className="aspect-video w-full border border-line mb-3 relative overflow-hidden bg-[#05060b] grid place-items-center">
            {chat.background
              ? <img src={chat.background} alt="Current background" className="absolute inset-0 w-full h-full object-contain" />
              : <span className="text-[12px] uppercase tracking-[0.12em] text-dim">Space (default)</span>}
          </div>
          <div className="flex flex-col gap-2">
            <button className="btn primary !py-3" disabled={bgBusy} onClick={() => bgInput.current?.click()}>
              {bgBusy ? "Preparing image…" : "Upload an image"}
            </button>
            {chat.background && (
              <button className="btn !py-3" onClick={() => { chat.setBackground(null); setSheet(null); }}>Use the space background</button>
            )}
          </div>
          <p className="text-[12px] text-dim mt-3">Large photos are resized automatically. A dark tint is added so messages stay easy to read.</p>
          <input
            ref={bgInput}
            type="file"
            accept="image/png,image/jpeg,image/gif,image/webp"
            hidden
            onChange={(e) => { const f = e.target.files?.[0]; if (f) uploadBackground(f); e.target.value = ""; }}
          />
        </Sheet>
      )}

      {sheet === "agent-token" && (
        <Sheet title="Agent token" onClose={() => { chat.forgetNewAgentToken(); setTokenCopied(false); setSheet(null); }}>
          <div className="overflow-y-auto flex flex-col gap-3">
            <p className="text-sm text-dim leading-relaxed">
              Give this token to an AI agent or script so it can post into #{room}, for example to tell you when a task needs your check.
              Its messages show with a BOT badge. Anyone with the token can post here, so keep it private.
            </p>
            {chat.newAgentToken ? (
              <>
                <label className="field">
                  <span className="field-label">Your new token</span>
                  <input className="input !text-[13px] font-mono" readOnly value={chat.newAgentToken} onFocus={(e) => e.target.select()} aria-label="Agent token" />
                  <span className="field-msg">Copy it now. Flare only keeps a fingerprint of it, so it can't be shown again.</span>
                </label>
                <button className="btn primary !py-3" onClick={copyAgentToken}>{tokenCopied ? "Copied" : "Copy token"}</button>
                <div>
                  <span className="field-label">How the agent posts</span>
                  <pre className="mt-1 p-2 bg-panel border border-line text-[11.5px] leading-snug whitespace-pre-wrap break-all select-all">{agentCurl}</pre>
                  <p className="text-[12px] text-dim mt-1">JSON fields: text, and optionally title, link, name (who it's from) and orbit (which orbit to post in, by the name in its address; main if left out).</p>
                </div>
              </>
            ) : (
              <p className="text-sm">
                {chat.agentTokenSetAt
                  ? `A token is on, made ${new Date(chat.agentTokenSetAt).toLocaleString()}.`
                  : "No token yet, so agents can't post here."}
              </p>
            )}
            <div className="flex flex-col gap-2">
              <button className={`btn !py-3 ${chat.newAgentToken ? "" : "primary"}`} onClick={() => { setTokenCopied(false); chat.createAgentToken(); }}>
                {chat.agentTokenSetAt ? "Make a new token" : "Make a token"}
              </button>
              {chat.agentTokenSetAt && (
                <button className="btn !py-3 !text-primary !border-primary-dim" onClick={() => { setTokenCopied(false); chat.revokeAgentToken(); }}>Turn off the token</button>
              )}
            </div>
            {chat.agentTokenSetAt && <p className="text-[12px] text-dim">Making a new token stops the old one from working at once.</p>}
          </div>
        </Sheet>
      )}

      {sheet === "new-orbit" && (
        <Sheet
          title="New orbit"
          onClose={() => setSheet(null)}
          footer={
            <>
              <button className="btn" onClick={() => setSheet(null)}>Cancel</button>
              <button className="btn primary" form="new-orbit" disabled={!orbitDraft.trim()}>Start orbit</button>
            </>
          }
        >
          <form
            id="new-orbit"
            className="form !overflow-visible"
            onSubmit={(e) => { e.preventDefault(); if (orbitDraft.trim()) { startedHere.current = Date.now(); chat.createOrbit(orbitDraft.trim()); setSheet(null); } }}
          >
            <label className="field">
              <span className="field-label">Name</span>
              <input className="input !text-base" autoFocus maxLength={ORBIT_NAME_MAX} value={orbitDraft} onChange={(e) => setOrbitDraft(e.target.value)} placeholder="game night, recipes, builds…" />
              <span className="field-msg">An orbit is a topic inside #{room}. Everyone in the room can see it, post in it and start their own.</span>
            </label>
          </form>
        </Sheet>
      )}

      {sheet === "orbits" && (
        <Sheet title={`Orbits in #${room}`} onClose={() => setSheet(null)}>
          <ul className="overflow-y-auto -mx-1">
            {chat.orbits.map((o) => (
              <li key={o.id} className="row !cursor-default !items-center gap-2">
                <button className="grow min-w-0 text-left flex flex-col bg-transparent border-0 p-0 text-inherit cursor-pointer" onClick={() => { chat.viewOrbit(o.id); setSheet(null); }}>
                  <span className={`truncate ${o.id === chat.channel ? "text-primary" : ""}`}>{o.name}</span>
                  <span className="text-[12px] text-dim truncate">/{room}{o.id === MAIN ? "" : `/${o.id}`}</span>
                </button>
                {canManage(o) && <button className="chip flex-none" onClick={() => { setOrbitDraft(o.name); setSheet({ renameOrbit: o }); }}>Rename</button>}
                {canManage(o) && o.id !== MAIN && <button className="chip flex-none !text-primary" onClick={() => setSheet({ deleteOrbit: o })}>Delete</button>}
              </li>
            ))}
          </ul>
          <button className="btn primary !py-3 mt-3 w-full" onClick={() => { setOrbitDraft(""); setSheet("new-orbit"); }}>Start a new orbit</button>
          <p className="text-[12px] text-dim mt-3">
            Anyone here can start an orbit. Whoever started one can rename or delete it, and the room's owner can rename or delete any of them. The main orbit can't be deleted.
          </p>
        </Sheet>
      )}

      {sheet && typeof sheet === "object" && "renameOrbit" in sheet && (
        <Sheet
          title={`Rename ${sheet.renameOrbit.name}`}
          onClose={() => setSheet("orbits")}
          footer={
            <>
              <button className="btn" onClick={() => setSheet("orbits")}>Cancel</button>
              <button className="btn primary" form="rename-orbit" disabled={!orbitDraft.trim()}>Rename</button>
            </>
          }
        >
          <form
            id="rename-orbit"
            className="form !overflow-visible"
            onSubmit={(e) => { e.preventDefault(); if (orbitDraft.trim()) { chat.renameOrbit(sheet.renameOrbit.id, orbitDraft.trim()); setSheet("orbits"); } }}
          >
            <label className="field">
              <span className="field-label">New name</span>
              <input className="input !text-base" autoFocus maxLength={ORBIT_NAME_MAX} value={orbitDraft} onChange={(e) => setOrbitDraft(e.target.value)} />
              <span className="field-msg">Its link stays the same, so saved links keep working.</span>
            </label>
          </form>
        </Sheet>
      )}

      {sheet && typeof sheet === "object" && "deleteOrbit" in sheet && (
        <Sheet
          title={`Delete ${sheet.deleteOrbit.name}?`}
          onClose={() => setSheet("orbits")}
          footer={
            <>
              <button className="btn" onClick={() => setSheet("orbits")}>Cancel</button>
              <button className="btn primary" onClick={() => { chat.deleteOrbit(sheet.deleteOrbit.id); setSheet(null); }}>Delete orbit</button>
            </>
          }
        >
          <p className="text-sm leading-relaxed">
            Its messages will be gone for everyone, and anyone looking at it moves back to {orbitLabel(MAIN)}.
          </p>
        </Sheet>
      )}

      {sheet === "sign-out-devices" && (
        <Sheet
          title="Sign out saved devices?"
          onClose={() => setSheet(null)}
          footer={
            <>
              <button className="btn" onClick={() => setSheet(null)}>Cancel</button>
              <button className="btn primary" onClick={() => { chat.signOutDevices(); setSheet(null); }}>Sign them out</button>
            </>
          }
        >
          <p className="text-sm leading-relaxed">
            Every other phone and computer that's signed in to <span className="text-primary">#{room}</span> will need the room password the next time it opens the room,
            and other people's Face ID and fingerprint unlocks for this room stop working. Anyone with the room open right now stays connected for the moment.
            This device stays signed in.
          </p>
        </Sheet>
      )}

      {sheet === "delete-room" && (
        <Sheet
          title="Delete this room?"
          onClose={() => setSheet(null)}
          footer={
            <>
              <button className="btn" onClick={() => setSheet(null)}>Cancel</button>
              <button className="btn primary" onClick={() => { deletedByMe.current = true; chat.deleteRoom(); setSheet(null); }}>Delete room</button>
            </>
          }
        >
          <p className="text-sm leading-relaxed">
            Everyone in <span className="text-primary">#{room}</span> will be removed and all messages will be gone for good.
            Anyone who visits the link afterwards will start a new, empty room.
          </p>
        </Sheet>
      )}

      {sheet && typeof sheet === "object" && "confirmDelete" in sheet && (
        <Sheet
          title="Delete message?"
          onClose={() => setSheet(null)}
          footer={
            <>
              <button className="btn" onClick={() => setSheet(null)}>Cancel</button>
              <button className="btn primary" onClick={() => { chat.remove(sheet.confirmDelete.id); setSelected(null); setSheet(null); }}>Delete</button>
            </>
          }
        >
          <p className="text-sm text-dim break-words line-clamp-4">{preview(sheet.confirmDelete) || "This message"}</p>
          <p className="text-sm mt-2">It will be removed for everyone.</p>
        </Sheet>
      )}

      {sheet && typeof sheet === "object" && "reactTo" in sheet && (
        <EmojiPicker title="React" onPick={(e) => { chat.react(sheet.reactTo, e); setSelected(null); }} onClose={() => setSheet(null)} />
      )}

      {sheet && typeof sheet === "object" && "image" in sheet && (
        <div className="overlay z-50 !bg-black/90 p-2" onClick={() => setSheet(null)} role="dialog" aria-label="Image">
          <img src={sheet.image} alt="" className="max-w-full max-h-full object-contain" />
          <button className="icon-btn absolute top-[max(0.5rem,env(safe-area-inset-top))] right-2 !w-11 !h-11 !text-text" aria-label="Close image">✕</button>
        </div>
      )}
    </div>
  );
}
