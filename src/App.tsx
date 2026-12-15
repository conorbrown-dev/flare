import { useEffect, useState, type FormEvent, type ReactNode } from "react";
import { Backdrop } from "./components/Backdrop";
import { ChatScreen } from "./components/ChatScreen";
import { lastVisited, type RecentRoom } from "./lib/recentRooms";
import { passkeyErrorMessage, passkeysSupported, prepareUnlock, unlockWithPasskey } from "./lib/passkeys";
import { forgetRooms, markJoinPress, recentRooms, savedName, savedPassword, saveName, savePassword, takeJoinPress } from "./lib/storage";

const ROOM_RE = /^[a-z0-9][a-z0-9_-]{0,39}$/;
const ORBIT_RE = /^[a-z0-9][a-z0-9_-]{0,31}$/;
const slug = (s: string) => s.trim().toLowerCase().replace(/\s+/g, "-").replace(/[^a-z0-9_-]/g, "").replace(/^[-_]+/, "").slice(0, 40);

// unlocked: this device signed in to the password room recently, so no password needed.
// passkeys: someone added a Face ID / fingerprint passkey to the room.
type RoomInfo = { name: string; exists: boolean; hasPassword: boolean; unlocked?: boolean; passkeys?: boolean };
type Phase =
  | { at: "checking" }
  | { at: "form"; info: RoomInfo; error?: string }
  | { at: "chat"; name: string; password: string | null; announce: boolean }
  | { at: "deleted"; by: string; byMe: boolean }
  | { at: "unreachable" };

function Frame({ children }: { children: ReactNode }) {
  return (
    <main className="min-h-dvh grid place-items-center p-4 pt-[max(1rem,env(safe-area-inset-top))]">
      <div className="w-full max-w-sm bg-panel/92 border border-line p-5 flex flex-col gap-4 shadow-2xl">{children}</div>
    </main>
  );
}

function Landing({ error }: { error?: string }) {
  const [name, setName] = useState("");
  const go = (e: FormEvent) => {
    e.preventDefault();
    const room = slug(name);
    if (ROOM_RE.test(room)) location.assign(`/${room}`);
  };
  return (
    <Frame>
      <h2>Flare</h2>
      <p className="text-sm text-dim leading-relaxed">
        Pick a room name. If nobody's using it yet, you'll start it (and can add a password). If it exists, you'll join it.
      </p>
      {error && <p className="error text-sm">{error}</p>}
      <form onSubmit={go} className="flex flex-col gap-3">
        <label className="field">
          <span className="field-label">Room</span>
          <div className="flex items-center input !p-0 focus-within:outline-2 focus-within:outline-focus">
            <span className="pl-2.5 text-primary">/</span>
            <input
              className="flex-1 min-w-0 bg-transparent outline-none px-1.5 py-2.5 text-base"
              value={name}
              onChange={(e) => setName(e.target.value)}
              placeholder="friday-game-night"
              autoCapitalize="none"
              autoCorrect="off"
              spellCheck={false}
              autoFocus
              aria-label="Room name"
            />
          </div>
          {name && slug(name) !== name && <span className="field-msg">Will open /{slug(name) || "…"}</span>}
        </label>
        <button className="btn primary !py-2.5" disabled={!ROOM_RE.test(slug(name))}>Go to room</button>
      </form>
      <RecentRooms />
    </Frame>
  );
}

type RoomStatus = "open" | "locked" | "unknown";

/** Rooms this device has been in, newest first, each with a Join button. */
function RecentRooms() {
  const [rooms, setRooms] = useState<RecentRoom[]>(recentRooms);
  const [status, setStatus] = useState<Record<string, RoomStatus>>({});

  useEffect(() => {
    let live = true;
    // Ask the server about each room: show which need a password, and drop rooms that
    // were deleted (or expired), since their Join button would only start a new, empty room.
    Promise.all(rooms.map(async ({ room }) => {
      try {
        const r = await fetch(`/api/rooms/${encodeURIComponent(room)}`);
        if (!r.ok) return [room, "unknown"] as const;
        const info: RoomInfo = await r.json();
        return [room, !info.exists ? "gone" : info.hasPassword && !info.unlocked ? "locked" : "open"] as const;
      } catch {
        return [room, "unknown"] as const;
      }
    })).then((results) => {
      if (!live) return;
      const gone = results.filter(([, st]) => st === "gone").map(([room]) => room);
      if (gone.length) {
        forgetRooms(gone);
        setRooms((list) => list.filter((r) => !gone.includes(r.room)));
      }
      setStatus(Object.fromEntries(results.filter(([, st]) => st !== "gone")) as Record<string, RoomStatus>);
    });
    return () => { live = false; };
  }, []); // eslint-disable-line react-hooks/exhaustive-deps

  if (!rooms.length) return null;
  const now = Date.now();
  const join = (room: string) => { markJoinPress(room); location.assign(`/${room}`); };
  const remove = (room: string) => { forgetRooms([room]); setRooms((list) => list.filter((r) => r.room !== room)); };

  return (
    <section aria-labelledby="recent-rooms" className="flex flex-col gap-2 border-t border-line pt-4">
      <h3 id="recent-rooms" className="text-[12px] tracking-[0.12em] uppercase text-dim m-0 font-normal">Your recent rooms</h3>
      <ul className="flex flex-col gap-1.5 m-0 p-0 list-none">
        {rooms.map(({ room, at }) => (
          <li key={room} className="flex items-center gap-2">
            <div className="flex-1 min-w-0">
              <div className="truncate">#{room}</div>
              <div className="text-[12px] text-dim truncate">
                {lastVisited(at, now)}{status[room] === "locked" ? " · password" : ""}
              </div>
            </div>
            <button className="btn primary !py-1.5 !px-3" onClick={() => join(room)} aria-label={`Join #${room}`}>Join</button>
            <button
              className="btn !py-1.5 !px-2.5 text-dim"
              onClick={() => remove(room)}
              aria-label={`Remove #${room} from your recent rooms`}
              title="Remove from this list"
            >×</button>
          </li>
        ))}
      </ul>
    </section>
  );
}

function JoinForm({ info, error, onJoin }: { info: RoomInfo; error?: string; onJoin: (name: string, password: string | null) => void }) {
  const [name, setName] = useState(savedName());
  const [password, setPassword] = useState("");
  const creating = !info.exists;
  const needsPassword = info.exists && info.hasPassword;
  // Face ID / fingerprint: the challenge is fetched ahead, because Safari only shows Face ID straight from a tap.
  const canPasskey = needsPassword && !!info.passkeys && passkeysSupported();
  const [unlock, setUnlock] = useState<Awaited<ReturnType<typeof prepareUnlock>> | null>(null);
  const [passkeyBusy, setPasskeyBusy] = useState(false);
  const [passkeyError, setPasskeyError] = useState<string | null>(null);
  const refreshUnlock = () => prepareUnlock(info.name).then(setUnlock, () => setUnlock(null));
  useEffect(() => { if (canPasskey) refreshUnlock(); }, [canPasskey]); // eslint-disable-line react-hooks/exhaustive-deps
  const openWithPasskey = async () => {
    if (!unlock) return;
    if (!name.trim()) { setPasskeyError("Enter your name first."); return; }
    setPasskeyBusy(true);
    setPasskeyError(null);
    try {
      await unlockWithPasskey(info.name, unlock);
      onJoin(name.trim().replace(/\s+/g, " "), null);
    } catch (err) {
      setPasskeyError(passkeyErrorMessage(err));
      refreshUnlock(); // each challenge works once
    } finally {
      setPasskeyBusy(false);
    }
  };
  const submit = (e: FormEvent) => {
    e.preventDefault();
    if (!name.trim() || (needsPassword && !password)) return;
    onJoin(name.trim().replace(/\s+/g, " "), password || null);
  };
  return (
    <Frame>
      <div>
        <h2>#{info.name}</h2>
        <p className="text-sm text-dim mt-1.5 leading-relaxed">
          {creating
            ? "This room doesn't exist yet. You'll start it, and you'll be the only one who can delete it."
            : needsPassword
              ? "This room is password protected."
              : "Pick a name to join the room."}
        </p>
      </div>
      {error && <p className="error text-sm" role="alert">{error}</p>}
      {passkeyError && <p className="error text-sm" role="alert">{passkeyError}</p>}
      <form onSubmit={submit} className="flex flex-col gap-3">
        <label className="field">
          <span className="field-label">Your name</span>
          <input
            className="input !text-base !py-2.5"
            value={name}
            onChange={(e) => setName(e.target.value)}
            maxLength={24}
            autoComplete="nickname"
            autoFocus={!name}
            required
          />
        </label>
        {(creating || needsPassword) && (
          <label className="field">
            <span className="field-label">{creating ? "Password (optional)" : "Room password"}</span>
            <input
              className="input !text-base !py-2.5"
              type="password"
              value={password}
              onChange={(e) => setPassword(e.target.value)}
              maxLength={128}
              autoComplete={creating ? "new-password" : "current-password"}
              autoFocus={!!name && needsPassword}
              required={needsPassword}
            />
            {creating && <span className="field-msg">Leave empty for a room anyone with the link can join.</span>}
          </label>
        )}
        <button className="btn primary !py-2.5" disabled={!name.trim() || (needsPassword && !password)}>
          {creating ? "Create room" : "Join room"}
        </button>
        {canPasskey && (
          <button type="button" className="btn !py-2.5" onClick={openWithPasskey} disabled={!unlock || passkeyBusy}>
            {passkeyBusy ? "Checking…" : "Use Face ID or fingerprint"}
          </button>
        )}
      </form>
      <a href="/" className="text-[12px] text-dim self-center hover:text-primary">Choose a different room</a>
    </Frame>
  );
}

export default function App() {
  const [background, setBackground] = useState<string | null>(null);
  return (
    <>
      <Backdrop image={background} />
      <Screens onBackground={setBackground} />
    </>
  );
}

function Screens({ onBackground }: { onBackground: (image: string | null) => void }) {
  // The address is /<room>, or /<room>/<orbit> for one of the room's orbits (topic channels).
  const path = decodeURIComponent(location.pathname.replace(/^\/+|\/+$/g, ""));
  const [raw, rawOrbit = ""] = path.split("/");
  const room = raw.toLowerCase();
  const orbit = ORBIT_RE.test(rawOrbit.toLowerCase()) ? rawOrbit.toLowerCase() : undefined;
  const valid = ROOM_RE.test(room) && path.split("/").length <= 2;
  const [phase, setPhase] = useState<Phase>({ at: "checking" });

  async function check(error?: string) {
    try {
      const r = await fetch(`/api/rooms/${encodeURIComponent(room)}`);
      if (!r.ok) throw new Error();
      const info: RoomInfo = await r.json();
      const name = savedName();
      const pw = savedPassword(room);
      // Came here by a recent room's Join button: that counts as pressing "Join room".
      const pressed = takeJoinPress(room);
      // Open rooms let you straight in if we already know your name.
      // Password rooms too, when this device has the password or signed in recently (info.unlocked).
      if (!error && info.exists && name && (!info.hasPassword || pw || info.unlocked)) return setPhase({ at: "chat", name, password: pw, announce: pressed });
      setPhase({ at: "form", info, error });
    } catch {
      setPhase({ at: "unreachable" });
    }
  }

  useEffect(() => {
    if (!valid) return;
    const clean = orbit && orbit !== "main" ? `/${room}/${orbit}` : `/${room}`;
    if (path !== clean.slice(1)) history.replaceState(null, "", clean);
    document.title = `#${room}`;
    check();
  }, []); // eslint-disable-line react-hooks/exhaustive-deps

  if (!raw) return <Landing />;
  if (!valid) return <Landing error={`"/${path}" isn't a valid room. Use letters, numbers, - and _ (up to 40).`} />;

  switch (phase.at) {
    case "checking":
      return <Frame><p className="text-dim text-sm">Looking for #{room}…</p></Frame>;
    case "unreachable":
      return (
        <Frame>
          <h2>Can't reach the server</h2>
          <p className="text-sm text-dim">Check your connection and try again.</p>
          <button className="btn primary" onClick={() => { setPhase({ at: "checking" }); check(); }}>Try again</button>
        </Frame>
      );
    case "form":
      return (
        <JoinForm
          info={phase.info}
          error={phase.error}
          onJoin={(name, password) => {
            saveName(name);
            savePassword(room, password);
            setPhase({ at: "chat", name, password, announce: true });
          }}
        />
      );
    case "chat":
      return (
        <ChatScreen
          room={room}
          orbit={orbit}
          name={phase.name}
          password={phase.password}
          announce={phase.announce}
          onJoinError={(code, message) => {
            if (code === "bad_password" || code === "password_required") savePassword(room, null);
            check(message); // re-check: the room may have been created by someone else meanwhile
          }}
          onDeleted={(by, byMe) => { savePassword(room, null); forgetRooms([room]); setPhase({ at: "deleted", by, byMe }); }}
          onBackground={onBackground}
        />
      );
    case "deleted":
      return (
        <Frame>
          <h2>Room deleted</h2>
          <p className="text-sm text-dim leading-relaxed">
            {phase.byMe ? `You deleted #${room}.` : `${phase.by || "The room's creator"} deleted #${room}.`} All of its messages are gone.
          </p>
          <div className="flex gap-2">
            <a className="btn no-underline" href="/">Home</a>
            <a className="btn primary no-underline" href={`/${room}`}>Start #{room} again</a>
          </div>
        </Frame>
      );
  }
}
