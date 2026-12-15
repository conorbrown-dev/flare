// The app theme color picker (src/lib/theme.ts, loaded with Node's type stripping).
import { test } from "node:test";
import assert from "node:assert/strict";
import { applyTheme, contrast, DEFAULT_THEME, normalizeHex, roomFromPath, THEME_PRESETS, themeFor, themeName } from "../src/lib/theme.ts";

const BG = "#121315";

test("no pick, or a broken one, keeps Flare's own orange exactly", () => {
  const orange = { primary: "#f57c1f", primaryHover: "#ff9a45", primaryDim: "#9a4a10", focus: "#ffc48a", onPrimary: "#fff" };
  assert.deepEqual(themeFor(null), orange);
  assert.deepEqual(themeFor("not a color"), orange);
  assert.deepEqual(themeFor("#F57C1F"), orange);
  assert.equal(themeName(null), "Orange");
});

test("hex colors are tidied up", () => {
  assert.equal(normalizeHex("#ABC"), "#aabbcc");
  assert.equal(normalizeHex("12ab3C"), "#12ab3c");
  assert.equal(normalizeHex("#12345"), null);
  assert.equal(normalizeHex("red"), null);
  assert.equal(normalizeHex(undefined), null);
});

test("every preset reads well as text on the dark background and on its own buttons", () => {
  for (const p of THEME_PRESETS) {
    const t = themeFor(p.hex);
    assert.ok(contrast(t.primary, BG) >= 4.5, `${p.name} text on background`);
    if (p.hex === DEFAULT_THEME) continue; // Flare's orange keeps its original white labels
    assert.ok(contrast(t.onPrimary, t.primary) >= 3, `${p.name} button label`);
  }
});

test("light picks get dark button text, darker picks get white", () => {
  assert.equal(themeFor("#f2c230").onPrimary, "#121315"); // gold
  assert.equal(themeFor("#8cc43c").onPrimary, "#121315"); // lime
  assert.equal(themeFor("#14b8a6").onPrimary, "#121315"); // teal
  assert.equal(themeFor("#2f86eb").onPrimary, "#fff"); // blue
  assert.equal(themeFor("#6d6bf5").onPrimary, "#fff"); // indigo
  assert.equal(themeFor("#e8443a").onPrimary, "#fff"); // red
});

test("a very dark custom pick is lightened just enough to stay readable", () => {
  const navy = "#0b1a4a";
  assert.ok(contrast(navy, BG) < 4.5);
  const t = themeFor(navy);
  assert.notEqual(t.primary, navy);
  assert.ok(contrast(t.primary, BG) >= 4.5);
  assert.ok(contrast(t.primary, BG) < 6, "not washed out to near white");
  assert.equal(themeName(navy), "Custom");
});

test("the hover shade is lighter and the dim shade darker than the theme color", () => {
  const t = themeFor("#2f86eb");
  const lum = (h) => parseInt(h.slice(1, 3), 16) + parseInt(h.slice(3, 5), 16) + parseInt(h.slice(5, 7), 16);
  assert.ok(lum(t.primaryHover) > lum(t.primary));
  assert.ok(lum(t.primaryDim) < lum(t.primary));
});

test("applying the theme sets the page's colors, including the scrollbar arrows", () => {
  const set = {};
  applyTheme("#2f86eb", { style: { setProperty: (k, v) => { set[k] = v; } } });
  assert.equal(set["--primary"], "#2f86eb");
  assert.ok(set["--primary-hover"] && set["--primary-dim"] && set["--focus"] && set["--on-primary"]);
  assert.match(set["--arrow-up"], /^url\("data:image\/svg\+xml,/);
  assert.ok(decodeURIComponent(set["--arrow-down"]).includes("stroke='#2f86eb'"));
});

test("each room's address names the room whose theme color to use", () => {
  assert.equal(roomFromPath("/games"), "games");
  assert.equal(roomFromPath("/Games/raid-night/"), "games");
  assert.equal(roomFromPath("/"), "");
  assert.equal(roomFromPath(""), "");
  assert.equal(roomFromPath("/%E0%A4%A"), "%e0%a4%a"); // a broken address doesn't throw
});
