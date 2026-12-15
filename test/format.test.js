// Bold and italic in messages (shared/format.js).
import { test } from "node:test";
import assert from "node:assert/strict";
import { parseFormatting, plainText, hasFormatting } from "../shared/format.js";

const p = parseFormatting;

test("bold and italic", () => {
  assert.deepEqual(p("**hi** there"), [{ bold: ["hi"] }, " there"]);
  assert.deepEqual(p("so *very* nice"), ["so ", { italic: ["very"] }, " nice"]);
  assert.deepEqual(p("so _very_ nice"), ["so ", { italic: ["very"] }, " nice"]);
  assert.deepEqual(p("***both***"), [{ italic: [{ bold: ["both"] }] }]);
  assert.deepEqual(p("**bold _and italic_ inside**"), [{ bold: ["bold ", { italic: ["and italic"] }, " inside"] }]);
  assert.deepEqual(p("(*aside*)"), ["(", { italic: ["aside"] }, ")"]);
  assert.deepEqual(p("**Done!**"), [{ bold: ["Done!"] }]);
  assert.deepEqual(p("line one\n**line two**"), ["line one\n", { bold: ["line two"] }]);
});

test("text that isn't formatting stays as typed", () => {
  for (const s of ["2*3*4", "snake_case_name", "foo**bar**", "a * b * c", "** **", "****", "*unclosed", "_", "price: 5*"]) {
    assert.equal(plainText(s), s, s);
    assert.equal(hasFormatting(s), false, s);
  }
});

test("a backslash shows a marker as typed", () => {
  assert.deepEqual(p("\\*not italic\\*"), ["*not italic*"]);
  assert.deepEqual(p("C:\\Users"), ["C:\\Users"]);
});

test("links stay whole, even with underscores or stars in them", () => {
  assert.deepEqual(p("see https://example.com/a_b_c_d"), ["see ", { link: "https://example.com/a_b_c_d" }]);
  assert.deepEqual(p("**https://example.com/a_b**"), [{ bold: [{ link: "https://example.com/a_b" }] }]);
  assert.deepEqual(p("_see https://example.com/x_y now_"), [{ italic: ["see ", { link: "https://example.com/x_y" }, " now"] }]);
});

test("markers that cross don't break the tree", () => {
  assert.equal(plainText("**a *b** c*"), "a b c");
  assert.equal(plainText("*a **b* c**"), "a b c");
});

test("plain text for notifications drops the marks", () => {
  assert.equal(plainText("**Build** passed, _finally_"), "Build passed, finally");
  assert.equal(plainText("emoji 🎉 **ok**"), "emoji 🎉 ok");
});

test("fenced code blocks", () => {
  assert.deepEqual(p("```rust\nfn main() {}\n```"), [{ code: "fn main() {}", lang: "rust" }]);
  assert.deepEqual(p("look:\n```cs\nvar x = 1;\nx++;\n```\n**nice**"), [
    "look:",
    { code: "var x = 1;\nx++;", lang: "cs" },
    { bold: ["nice"] },
  ]);
  // No language, and the one-line form.
  assert.deepEqual(p("```\nplain\n```"), [{ code: "plain", lang: null }]);
  assert.deepEqual(p("```console.log(1)```"), [{ code: "console.log(1)", lang: null }]);
  assert.deepEqual(p("try ```x = 1```"), ["try ", { code: "x = 1", lang: null }]);
  // Two blocks, and text between them.
  assert.deepEqual(p("```py\na\n```\nthen\n```ts\nb\n```"), [{ code: "a", lang: "py" }, "then", { code: "b", lang: "ts" }]);
});

test("nothing inside a code block is formatted", () => {
  assert.deepEqual(p("```py\nx = 2*3*4  # **not bold** https://example.com\n```"), [
    { code: "x = 2*3*4  # **not bold** https://example.com", lang: "py" },
  ]);
  assert.deepEqual(p("```html\n<script>alert(1)</script>\n```"), [{ code: "<script>alert(1)</script>", lang: "html" }]);
});

test("backticks that don't make a block stay as typed", () => {
  for (const s of ["try ```this", "a```b```", "``` ```", "``````", "```", "```\n", "``inline``", "`one`"]) {
    assert.equal(plainText(s), s, s);
    assert.equal(hasFormatting(s), false, s);
  }
});

test("a block with no closing fence runs to the end of the message", () => {
  assert.deepEqual(p("```cs\nvar temp = \"test\";"), [{ code: 'var temp = "test";', lang: "cs" }]);
  assert.deepEqual(p("look:\n```py\nx = 1\ny = 2\n"), ["look:", { code: "x = 1\ny = 2", lang: "py" }]);
  assert.deepEqual(p("```\nno language"), [{ code: "no language", lang: null }]);
});

test("plain text keeps a code block's lines without the fences", () => {
  assert.equal(plainText("fixed:\n```rust\nlet x = 1;\n```\nok"), "fixed:\nlet x = 1;\nok");
  assert.equal(plainText("```js\nfoo()\n```"), "foo()");
  assert.equal(hasFormatting("```js\nfoo()\n```"), true);
});
