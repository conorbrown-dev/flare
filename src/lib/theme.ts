// The app's theme color: the accent on buttons, links, borders, highlights and
// the scrollbar (orange unless someone picks another). Each person picks their
// own on their device, for one room at a time; it isn't shared with the room.
// This is separate from a member's name color (colors.ts), which everyone in the room sees.

/** The room in an address like /games or /games/orbit, or "" on the opening screen. */
export function roomFromPath(pathname: string): string {
  let path = pathname;
  try { path = decodeURIComponent(pathname); } catch { /* keep as is */ }
  return (path.replace(/^\/+|\/+$/g, "").split("/")[0] ?? "").toLowerCase();
}

export const DEFAULT_THEME = "#f57c1f";

/** Ready-made choices for the picker. Anything else can be picked as a custom color. */
export const THEME_PRESETS: { hex: string; name: string }[] = [
  { hex: DEFAULT_THEME, name: "Orange" },
  { hex: "#e8443a", name: "Red" },
  { hex: "#ec4899", name: "Pink" },
  { hex: "#b45cf0", name: "Violet" },
  { hex: "#6d6bf5", name: "Indigo" },
  { hex: "#2f86eb", name: "Blue" },
  { hex: "#18b4d4", name: "Cyan" },
  { hex: "#14b8a6", name: "Teal" },
  { hex: "#2fb35a", name: "Green" },
  { hex: "#8cc43c", name: "Lime" },
  { hex: "#f2c230", name: "Gold" },
  { hex: "#c99a6b", name: "Sand" },
];

/** The CSS variables the theme sets on the page. */
export type ThemeVars = {
  primary: string;
  primaryHover: string;
  primaryDim: string;
  focus: string;
  /** Text and icons drawn on top of a filled primary button. */
  onPrimary: string;
};

// The darkest backgrounds the accent sits on, from theme.css.
const BG = "#121315";
const DARK_TEXT = BG;

type RGB = [number, number, number];

/** "#abc" or "#aabbcc" (any case) to "#aabbcc", or null if it isn't a hex color. */
export function normalizeHex(value: string | null | undefined): string | null {
  if (typeof value !== "string") return null;
  const m = /^#?([0-9a-f]{3}|[0-9a-f]{6})$/i.exec(value.trim());
  if (!m) return null;
  const h = m[1].length === 3 ? m[1].replace(/./g, (c) => c + c) : m[1];
  return `#${h.toLowerCase()}`;
}

const toRgb = (hex: string): RGB => {
  const n = parseInt((normalizeHex(hex) ?? "#000000").slice(1), 16);
  return [(n >> 16) & 255, (n >> 8) & 255, n & 255];
};
const toHex = ([r, g, b]: RGB) => `#${[r, g, b].map((v) => Math.round(Math.min(255, Math.max(0, v))).toString(16).padStart(2, "0")).join("")}`;

/** Blend `hex` toward `toward` by `amount` (0 keeps hex, 1 gives toward). */
export function mix(hex: string, toward: string, amount: number): string {
  const a = toRgb(hex), b = toRgb(toward);
  return toHex([0, 1, 2].map((i) => a[i] + (b[i] - a[i]) * amount) as RGB);
}

/** Relative luminance (WCAG): 0 for black, 1 for white. */
export function luminance(hex: string): number {
  const lin = (v: number) => { const c = v / 255; return c <= 0.03928 ? c / 12.92 : ((c + 0.055) / 1.055) ** 2.4; };
  const [r, g, b] = toRgb(hex).map(lin);
  return 0.2126 * r + 0.7152 * g + 0.0722 * b;
}

/** WCAG contrast ratio between two colors, from 1 (same) to 21 (black on white). */
export function contrast(a: string, b: string): number {
  const [hi, lo] = [luminance(a), luminance(b)].sort((x, y) => y - x);
  return (hi + 0.05) / (lo + 0.05);
}

/**
 * The accent is also used as text (links, room names, headings) on the dark
 * background, so a very dark pick is lightened just enough to read there
 * (contrast of at least 4.5, the usual bar for normal text).
 */
export function readableAccent(hex: string): string {
  let out = hex;
  for (let step = 1; contrast(out, BG) < 4.5 && step <= 20; step++) out = mix(hex, "#ffffff", step * 0.05);
  return out;
}

/** Every color the theme needs, worked out from the one color someone picked. */
export function themeFor(picked: string | null | undefined): ThemeVars {
  const hex = normalizeHex(picked) ?? DEFAULT_THEME;
  // Flare's own orange keeps its hand-tuned shades.
  if (hex === DEFAULT_THEME) {
    return { primary: DEFAULT_THEME, primaryHover: "#ff9a45", primaryDim: "#9a4a10", focus: "#ffc48a", onPrimary: "#fff" };
  }
  const primary = readableAccent(hex);
  const primaryHover = mix(primary, "#ffffff", 0.22);
  const primaryDim = mix(primary, "#000000", 0.37);
  const focus = mix(primary, "#ffffff", 0.5);
  // White labels (like Flare's orange buttons) when they stand out well enough,
  // dark labels on light picks (gold, lime, teal...). Button labels are bold, so 3:1 is the bar.
  const onPrimary = contrast("#ffffff", primary) >= 3 ? "#fff" : DARK_TEXT;
  return { primary, primaryHover, primaryDim, focus, onPrimary };
}

/** The picker's name for a color: a preset's name, or "Custom". */
export function themeName(picked: string | null | undefined): string {
  const hex = normalizeHex(picked) ?? DEFAULT_THEME;
  return THEME_PRESETS.find((p) => p.hex === hex)?.name ?? "Custom";
}

// The scrollbar's arrow glyphs are little SVG pictures, which can't read CSS
// variables, so they're redrawn in the theme color.
const arrow = (path: string, color: string) =>
  `url("data:image/svg+xml,${encodeURIComponent(`<svg xmlns='http://www.w3.org/2000/svg' width='10' height='10'><path d='${path}' fill='none' stroke='${color}' stroke-width='1.6'/></svg>`)}")`;

/** Put the theme on the page. Safe to call before React renders. */
export function applyTheme(picked: string | null | undefined, root: { style: { setProperty(k: string, v: string): void } } | null =
  typeof document === "undefined" ? null : document.documentElement): ThemeVars {
  const t = themeFor(picked);
  if (root) {
    root.style.setProperty("--primary", t.primary);
    root.style.setProperty("--primary-hover", t.primaryHover);
    root.style.setProperty("--primary-dim", t.primaryDim);
    root.style.setProperty("--focus", t.focus);
    root.style.setProperty("--on-primary", t.onPrimary);
    root.style.setProperty("--arrow-up", arrow("M1 7 5 3 9 7", t.primary));
    root.style.setProperty("--arrow-down", arrow("M1 3 5 7 9 3", t.primary));
  }
  return t;
}
