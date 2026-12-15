// Message formatting: **bold**, *italic* and _italic_ (a small, chat-sized subset of Markdown).
// Shared by the browser (rendering) and the server (plain text for notifications).
//
// The result is a tree of plain strings, links and bold/italic groups. It never contains
// HTML: the browser renders it with React elements, so a message can't inject markup.
//
// Rules, close to Markdown's but stricter for chat:
// - Markers only work at word edges: `2*3*4`, `snake_case_name` and `foo**bar**` stay as typed.
// - Web links are kept whole, so underscores or asterisks inside a link never format it,
//   but a link can sit inside bold or italic text.
// - A backslash before * or _ shows the character as typed: \*not italic\*.
// - Anything that doesn't pair up is shown as typed.

/** Same link pattern the message list uses to make links clickable. */
// A link never ends in * or _, so **https://example.com** is a bold link.
export const URL_RE = /(https?:\/\/[^\s<]+[^\s<.,;:!?)\]'"*_])/g;

const MARKERS = new Set(["*", "_"]);
const SPACE_RE = /\s/u;
const PUNCT_RE = /[\p{P}\p{S}]/u;

/** "space" (or the start/end of the text), "punct", or "other" (letters, digits, links...). */
function kindOf(unit) {
  if (!unit) return "space";
  if (unit.url) return "other";
  if (SPACE_RE.test(unit.ch)) return "space";
  if (PUNCT_RE.test(unit.ch)) return "punct";
  return "other";
}

/** Splits text into one unit per character, with each web link as a single unit. */
function toUnits(text) {
  const units = [];
  const pushText = (s) => {
    const chars = Array.from(s);
    for (let i = 0; i < chars.length; i++) {
      const ch = chars[i];
      if (ch === "\\" && MARKERS.has(chars[i + 1])) {
        units.push({ ch: chars[i + 1], literal: true });
        i++;
      } else {
        units.push({ ch, literal: false });
      }
    }
  };
  let last = 0;
  for (const m of text.matchAll(URL_RE)) {
    if (m.index > last) pushText(text.slice(last, m.index));
    units.push({ url: m[0] });
    last = m.index + m[0].length;
  }
  if (last < text.length) pushText(text.slice(last));
  return units;
}

/**
 * Parses a message into nodes:
 *   string               plain text
 *   { link: string }     a web link
 *   { bold: Node[] }     bold text
 *   { italic: Node[] }   italic text
 */
export function parseFormatting(text) {
  const units = toUnits(String(text ?? ""));

  // 1. Find runs of the same marker and whether each can open and/or close.
  const runs = [];
  for (let i = 0; i < units.length; ) {
    const u = units[i];
    if (u.url || u.literal || !MARKERS.has(u.ch)) { i++; continue; }
    let j = i;
    while (j < units.length && !units[j].url && !units[j].literal && units[j].ch === u.ch) j++;
    const prev = kindOf(units[i - 1]);
    const next = kindOf(units[j]);
    const leftFlanking = next !== "space" && (next !== "punct" || prev === "space" || prev === "punct");
    const rightFlanking = prev !== "space" && (prev !== "punct" || next === "space" || next === "punct");
    runs.push({
      ch: u.ch,
      lo: i, // remaining marker characters are units[lo..hi)
      hi: j,
      // No formatting inside words, for * as well as _.
      canOpen: leftFlanking && (!rightFlanking || prev === "punct"),
      canClose: rightFlanking && (!leftFlanking || next === "punct"),
      active: true,
    });
    i = j;
  }

  // 2. Pair closers with the nearest earlier opener of the same marker.
  const events = new Map(); // unit index -> { open|close, type, width }
  for (let c = 0; c < runs.length; c++) {
    const closer = runs[c];
    if (!closer.canClose) continue;
    while (closer.hi > closer.lo) {
      let o = c - 1;
      while (o >= 0 && !(runs[o].active && runs[o].canOpen && runs[o].ch === closer.ch && runs[o].hi > runs[o].lo)) o--;
      if (o < 0) break;
      const opener = runs[o];
      const width = opener.hi - opener.lo >= 2 && closer.hi - closer.lo >= 2 ? 2 : 1;
      const type = width === 2 ? "bold" : "italic";
      opener.hi -= width;
      events.set(opener.hi, { open: true, type, width });
      events.set(closer.lo, { open: false, type, width });
      closer.lo += width;
      // Markers between a matched pair can no longer pair with anything (keeps nesting tidy).
      for (let k = o + 1; k < c; k++) runs[k].active = false;
      if (opener.hi === opener.lo) opener.active = false;
    }
  }

  // 3. Build the tree.
  const root = [];
  const stack = [root];
  const emit = (node) => {
    const list = stack[stack.length - 1];
    if (typeof node === "string" && typeof list[list.length - 1] === "string") list[list.length - 1] += node;
    else list.push(node);
  };
  for (let i = 0; i < units.length; ) {
    const ev = events.get(i);
    if (ev?.open) {
      const children = [];
      emit({ [ev.type]: children });
      stack.push(children);
      i += ev.width;
    } else if (ev) {
      stack.pop();
      i += ev.width;
    } else {
      const u = units[i];
      emit(u.url ? { link: u.url } : u.ch);
      i++;
    }
  }
  return root;
}

/** True when the text uses any bold or italic. */
export function hasFormatting(text) {
  const walk = (nodes) => nodes.some((n) => typeof n === "object" && (n.bold || n.italic));
  return walk(parseFormatting(text));
}

/** The message as plain text, without the formatting marks (for notifications). */
export function plainText(text) {
  const flat = (nodes) => nodes.map((n) => (typeof n === "string" ? n : n.link ?? flat(n.bold ?? n.italic))).join("");
  return flat(parseFormatting(text));
}
