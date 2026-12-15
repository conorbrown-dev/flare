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
