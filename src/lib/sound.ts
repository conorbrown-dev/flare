// Flare's new-message sound: a short, soft two-note chime made with Web Audio, so there's
// no sound file to load. Browsers only let a page make sound after you've tapped or typed
// in it, so the first tap or key press anywhere on the page switches the audio on.

type Ctx = AudioContext;
let ctx: Ctx | null = null;
let listening = false;

function audioContext(): Ctx | null {
  if (ctx) return ctx;
  const AC: typeof AudioContext | undefined =
    typeof window === "undefined" ? undefined : window.AudioContext ?? (window as unknown as { webkitAudioContext?: typeof AudioContext }).webkitAudioContext;
  if (!AC) return null;
  try { ctx = new AC(); } catch { ctx = null; }
  return ctx;
}

function unlock() {
  const c = audioContext();
  if (c && c.state === "suspended") c.resume().catch(() => {});
  if (c && c.state === "running") stopListening();
}

function stopListening() {
  if (!listening) return;
  listening = false;
  for (const type of ["pointerdown", "keydown", "touchend"] as const) window.removeEventListener(type, unlock, true);
}

/** Call once when a chat opens: the next tap or key press lets the page play sound. */
export function primeSound() {
  if (typeof window === "undefined" || listening) return;
  if (ctx?.state === "running") return;
  listening = true;
  for (const type of ["pointerdown", "keydown", "touchend"] as const) window.addEventListener(type, unlock, true);
}

/** Plays the chime. Returns false when the browser hasn't allowed sound yet. */
export function playMessageSound(): boolean {
  const c = audioContext();
  if (!c) return false;
  if (c.state !== "running") {
    c.resume().catch(() => {});
    if (c.state !== "running") return false;
  }
  const start = c.currentTime + 0.01;
  const notes: [number, number][] = [[659.25, 0], [987.77, 0.11]]; // E5, then B5
  for (const [freq, offset] of notes) {
    const osc = c.createOscillator();
    const gain = c.createGain();
    osc.type = "sine";
    osc.frequency.value = freq;
    const t = start + offset;
    gain.gain.setValueAtTime(0, t);
    gain.gain.linearRampToValueAtTime(0.16, t + 0.015);
    gain.gain.exponentialRampToValueAtTime(0.0001, t + 0.42);
    osc.connect(gain).connect(c.destination);
    osc.start(t);
    osc.stop(t + 0.45);
  }
  return true;
}
