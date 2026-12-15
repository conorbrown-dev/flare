// Syntax highlighting for code blocks in messages: C#, TypeScript, JavaScript/JSX/TSX, Rust and Python.
// Shared like format.js so it can be tested with plain Node.
//
// highlight() splits code into tokens ({ type, text }). It never builds HTML: the browser
// turns each token into a React <span>, so code in a message can't inject markup.
// It's a small tokenizer, not a compiler: it aims to color everyday chat snippets well and
// to fall back to plain text (never to lose or reorder characters) when it's unsure.
//
// Token types: keyword, string, number, comment, type, func, literal (true/null/None...),
// meta (decorators, Rust attributes and macros, C# preprocessor lines), tag and attr (JSX),
// or null for plain text.

const LANGS = {
  csharp: { label: "C#", aliases: ["cs", "c#", "csharp", "dotnet"] },
  typescript: { label: "TypeScript", aliases: ["ts", "typescript", "mts", "cts"] },
  tsx: { label: "TSX", aliases: ["tsx"] },
  jsx: { label: "JSX", aliases: ["jsx"] },
  javascript: { label: "JavaScript", aliases: ["js", "javascript", "mjs", "cjs", "node"] },
  rust: { label: "Rust", aliases: ["rs", "rust"] },
  python: { label: "Python", aliases: ["py", "python", "python3", "py3"] },
};

const ALIAS = new Map();
for (const [id, l] of Object.entries(LANGS)) for (const a of l.aliases) ALIAS.set(a, id);

/** The language id for a code block's tag ("cs", "C#", "py"...), or null if it isn't one we color. */
export function resolveLanguage(tag) {
  if (typeof tag !== "string") return null;
  return ALIAS.get(tag.trim().toLowerCase()) ?? null;
}

/** A display name for a language id ("C#", "Rust"...). */
export function languageLabel(id) {
  return LANGS[id]?.label ?? null;
}

const words = (s) => new Set(s.split(/\s+/).filter(Boolean));

// ---------- Language definitions ----------

const JS_KEYWORDS = words(`
  async await break case catch class const continue debugger default delete do else export extends
  finally for from function get if import in instanceof let new of return set static super switch
  this throw try typeof var void while with yield as`);
const TS_KEYWORDS = words(`${[...JS_KEYWORDS].join(" ")}
  abstract declare enum implements interface keyof namespace private protected public readonly
  satisfies type infer is asserts override module unique`);
const JS_LITERALS = words("true false null undefined NaN Infinity");
const TS_TYPES = words("string number boolean any unknown never void object bigint symbol");

const CS_KEYWORDS = words(`
  abstract as async await base break case catch checked class const continue default delegate do else
  enum event explicit extern finally fixed for foreach goto if implicit in interface internal is lock
  namespace new operator out override params private protected public readonly ref return sealed
  sizeof stackalloc static struct switch this throw try typeof unchecked unsafe using virtual volatile
  while var get set init yield record required when where with and or not from select orderby
  ascending descending nameof partial`);
const CS_TYPES = words(`
  bool byte sbyte char decimal double float int uint long ulong short ushort object string void
  dynamic nint nuint`);
const CS_LITERALS = words("true false null default");

const RUST_KEYWORDS = words(`
  as async await break const continue crate dyn else enum extern fn for if impl in let loop match mod
  move mut pub ref return self static struct super trait type unsafe use where while yield macro_rules
  union`);
const RUST_TYPES = words(`
  i8 i16 i32 i64 i128 isize u8 u16 u32 u64 u128 usize f32 f64 bool char str String Self Vec Option
  Result Box`);
const RUST_LITERALS = words("true false None Some Ok Err");

const PY_KEYWORDS = words(`
  and as assert async await break class continue def del elif else except finally for from global if
  import in is lambda nonlocal not or pass raise return try while with yield match case self cls`);
const PY_TYPES = words("int float str bool bytes list dict set tuple object complex frozenset bytearray type");
const PY_LITERALS = words("True False None NotImplemented Ellipsis");

// Each rule is a sticky regex (tried at the current position) and the token type it makes.
// Rules are tried in order; the first match wins. `lineStart` rules only match at the start
// of a line (after indentation).
const LINE_COMMENT = { re: /\/\/[^\n]*/y, type: "comment" };
const BLOCK_COMMENT = { re: /\/\*[\s\S]*?(?:\*\/|$)/y, type: "comment" };
const NUMBER = {
  re: /(?:0[xX][\da-fA-F_]+|0[bB][01_]+|0[oO][0-7_]+|(?:\d[\d_]*(?:\.\d[\d_]*)?|\.\d[\d_]*)(?:[eE][+-]?\d+)?)[a-zA-Z_\d]*/y,
  type: "number",
};
const DQ_LINE = { re: /"(?:\\.|[^"\\\n])*"?/y, type: "string" };
const SQ_LINE = { re: /'(?:\\.|[^'\\\n])*'?/y, type: "string" };

const JS_RULES = [
  LINE_COMMENT,
  BLOCK_COMMENT,
  { re: /`(?:\\[\s\S]|[^`\\])*`?/y, type: "string" },
  DQ_LINE,
  SQ_LINE,
  { re: /@[A-Za-z_$][\w$]*/y, type: "meta" }, // decorators
  NUMBER,
];

const CS_RULES = [
  LINE_COMMENT,
  BLOCK_COMMENT,
  { re: /#[ \t]*[a-z]+[^\n]*/y, type: "meta", lineStart: true }, // #region, #if DEBUG ...
  { re: /\$*"""[\s\S]*?(?:"""|$)/y, type: "string" }, // raw string literals (C# 11)
  { re: /(?:\$@|@\$|@)"(?:""|[^"])*"?/y, type: "string" }, // verbatim strings
  { re: /\$?"(?:\\.|[^"\\\n])*"?/y, type: "string" }, // regular and interpolated strings
  { re: /'(?:\\.|[^'\\\n])+'/y, type: "string" }, // chars
  NUMBER,
];

const RUST_RULES = [
  LINE_COMMENT,
  BLOCK_COMMENT,
  { re: /#!?\[[^\n]*?\]/y, type: "meta" }, // #[derive(...)], #![allow(...)]
  { re: /b?r(#*)"[\s\S]*?(?:"\1|$)/y, type: "string" }, // raw strings r"..", r#".."#
  { re: /b?"(?:\\[\s\S]|[^"\\])*"?/y, type: "string" }, // strings may span lines
  { re: /b?'(?:\\(?:x[\da-fA-F]{2}|u\{[\da-fA-F]+\}|.)|[^'\\\n])'/y, type: "string" }, // chars
  { re: /'[A-Za-z_]\w*/y, type: "meta" }, // lifetimes: 'a, 'static
  { re: /[A-Za-z_]\w*!(?=[\s([{])/y, type: "meta" }, // macros: println!(...), vec![...]
  NUMBER,
];

const PY_STRING_PREFIX = "(?:[rRbBuUfF]|[rR][bBfF]|[bBfF][rR])?";
const PY_RULES = [
  { re: /#[^\n]*/y, type: "comment" },
  { re: new RegExp(`${PY_STRING_PREFIX}(?:"""[\\s\\S]*?(?:"""|$)|'''[\\s\\S]*?(?:'''|$))`, "y"), type: "string" },
  { re: new RegExp(`${PY_STRING_PREFIX}(?:"(?:\\\\.|[^"\\\\\\n])*"?|'(?:\\\\.|[^'\\\\\\n])*'?)`, "y"), type: "string" },
  { re: /@[A-Za-z_][\w.]*/y, type: "meta", lineStart: true }, // decorators
  NUMBER,
];

const SPECS = {
  csharp: { rules: CS_RULES, keywords: CS_KEYWORDS, types: CS_TYPES, literals: CS_LITERALS, ident: /@?[A-Za-z_]\w*/y },
  typescript: { rules: JS_RULES, keywords: TS_KEYWORDS, types: TS_TYPES, literals: JS_LITERALS, ident: /[A-Za-z_$][\w$]*/y },
  tsx: { rules: JS_RULES, keywords: TS_KEYWORDS, types: TS_TYPES, literals: JS_LITERALS, ident: /[A-Za-z_$][\w$]*/y, jsx: true },
  jsx: { rules: JS_RULES, keywords: JS_KEYWORDS, types: new Set(), literals: JS_LITERALS, ident: /[A-Za-z_$][\w$]*/y, jsx: true },
  javascript: { rules: JS_RULES, keywords: JS_KEYWORDS, types: new Set(), literals: JS_LITERALS, ident: /[A-Za-z_$][\w$]*/y, jsx: true },
  rust: { rules: RUST_RULES, keywords: RUST_KEYWORDS, types: RUST_TYPES, literals: RUST_LITERALS, ident: /[A-Za-z_]\w*/y },
  python: { rules: PY_RULES, keywords: PY_KEYWORDS, types: PY_TYPES, literals: PY_LITERALS, ident: /[A-Za-z_]\w*/y },
};

// ---------- Tokenizer ----------

function matchAt(re, src, pos) {
  re.lastIndex = pos;
  const m = re.exec(src);
  return m && m[0].length > 0 ? m[0] : null;
}

/** True when only spaces or tabs sit between the start of the line and pos. */
function atLineStart(src, pos) {
  for (let i = pos - 1; i >= 0; i--) {
    const c = src[i];
    if (c === "\n") return true;
    if (c !== " " && c !== "\t") return false;
  }
  return true;
}

/** The last character before pos that isn't whitespace ("" at the start). */
function prevSignificant(src, pos) {
  for (let i = pos - 1; i >= 0; i--) if (!/\s/.test(src[i])) return src[i];
  return "";
}

/** The word that ends just before pos, skipping whitespace ("return", "=>" isn't a word...). */
function prevWord(src, pos) {
  let i = pos - 1;
  while (i >= 0 && /\s/.test(src[i])) i--;
  let j = i;
  while (j >= 0 && /[\w$]/.test(src[j])) j--;
  return src.slice(j + 1, i + 1);
}

/** Where a JSX element may start: after these characters, or at the start, or after `return`. */
const JSX_BEFORE = new Set(["", "(", "=", ",", ":", "?", "&", "|", "{", "}", "[", ";", ">", "!"]);

/**
 * Splits code into [{ type, text }] tokens. Joining every token's text gives back the code
 * exactly. An unknown language gives one plain token.
 */
export function highlight(code, lang) {
  const src = String(code ?? "");
  const id = resolveLanguage(lang) ?? (LANGS[lang] ? lang : null);
  const spec = id && SPECS[id];
  if (!spec) return src ? [{ type: null, text: src }] : [];

  const out = [];
  const push = (type, text) => {
    const last = out[out.length - 1];
    if (last && last.type === type) last.text += text;
    else out.push({ type, text });
  };

  // JSX needs a little state: inside a tag (<div className="x">), in an element's children
  // (text between tags) or in code (the default, also inside { } in a tag or children).
  // Each frame is { mode: "code" | "tag" | "children", depth, closing }.
  const stack = [{ mode: "code", depth: 0 }];
  const top = () => stack[stack.length - 1];

  let pos = 0;
  const n = src.length;

  const startTag = () => {
    // At "<": emits "<", "</" or "<Name" and enters the tag.
    const m = matchAt(/<\/?([A-Za-z_$][\w$.:-]*)?/y, src, pos);
    const closing = m.startsWith("</");
    push("tag", m);
    pos += m.length;
    stack.push({ mode: "tag", closing });
  };

  while (pos < n) {
    const frame = top();
    const ch = src[pos];

    if (frame.mode === "tag") {
      let m;
      if ((m = matchAt(/\s+/y, src, pos))) { push(null, m); pos += m.length; continue; }
      if (src.startsWith("/>", pos)) {
        push("tag", "/>"); pos += 2; stack.pop(); continue;
      }
      if (ch === ">") {
        push("tag", ">"); pos += 1;
        stack.pop();
        if (frame.closing) {
          // </div> ends the children it closes.
          if (top().mode === "children" && stack.length > 1) stack.pop();
        } else {
          stack.push({ mode: "children" });
        }
        continue;
      }
      if (ch === "{") { push(null, "{"); pos += 1; stack.push({ mode: "code", depth: 0 }); continue; }
      if ((m = matchAt(/"[^"]*"?|'[^']*'?/y, src, pos))) { push("string", m); pos += m.length; continue; }
      if ((m = matchAt(/[A-Za-z_$][\w$.:-]*/y, src, pos))) { push("attr", m); pos += m.length; continue; }
      push(null, ch); pos += 1; continue;
    }

    if (frame.mode === "children") {
      if (ch === "<") { startTag(); continue; }
      if (ch === "{") { push(null, "{"); pos += 1; stack.push({ mode: "code", depth: 0 }); continue; }
      const m = matchAt(/[^<{]+/y, src, pos);
      push(null, m); pos += m.length; continue;
    }

    // Code.
    if (spec.jsx && ch === "<" && /[A-Za-z_$/>]/.test(src[pos + 1] ?? "")) {
      const before = prevSignificant(src, pos);
      if (JSX_BEFORE.has(before) || prevWord(src, pos) === "return") { startTag(); continue; }
    }
    if (spec.jsx && stack.length > 1) {
      // Inside { } of a tag or children: track braces so the matching } returns there.
      if (ch === "{") { frame.depth++; push(null, ch); pos++; continue; }
      if (ch === "}") {
        if (frame.depth === 0) { stack.pop(); push(null, ch); pos++; continue; }
        frame.depth--; push(null, ch); pos++; continue;
      }
    }

    let matched = false;
    for (const rule of spec.rules) {
      if (rule.lineStart && !atLineStart(src, pos)) continue;
      const m = matchAt(rule.re, src, pos);
      if (m) {
        // A number rule must not start in the middle of a word (x1, u8...).
        if (rule.type === "number" && pos > 0 && /[\w$]/.test(src[pos - 1])) break;
        push(rule.type, m);
        pos += m.length;
        matched = true;
        break;
      }
    }
    if (matched) continue;

    const word = matchAt(spec.ident, src, pos);
    if (word) {
      const bare = word.startsWith("@") ? word.slice(1) : word;
      let type = null;
      const after = src.slice(pos + word.length);
      const prev = prevSignificant(src, pos);
      if (prev === ".") {
        // obj.method(), obj.field: a member is never a keyword.
        type = /^\s*(?:<[\w\s,<>\[\]]*>)?\s*\(/.test(after) ? "func" : null;
      } else if (spec.literals.has(bare)) type = "literal";
      else if (spec.keywords.has(bare)) type = "keyword";
      else if (spec.types.has(bare)) type = "type";
      else if (/^\s*\(/.test(after) || (id !== "python" && /^\s*<[\w\s,<>\[\]?]*>\s*\(/.test(after))) type = "func";
      else if (/^[A-Z]/.test(bare)) type = "type";
      push(type, word);
      pos += word.length;
      continue;
    }

    // Anything else (operators, punctuation, spaces, other scripts) is plain.
    const m = matchAt(/\s+|[^\sA-Za-z0-9_$@"'`#/<{}.]+|[\s\S]/y, src, pos);
    push(null, m);
    pos += m.length;
  }
  return out;
}
