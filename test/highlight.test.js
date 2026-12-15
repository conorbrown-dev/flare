// Syntax highlighting for code blocks (shared/highlight.js).
import { test } from "node:test";
import assert from "node:assert/strict";
import { highlight, resolveLanguage, languageLabel } from "../shared/highlight.js";

/** The colored tokens as "type:text", plain text left out. */
const colored = (code, lang) => highlight(code, lang).filter((t) => t.type).map((t) => `${t.type}:${t.text}`);
const has = (code, lang, ...expected) => {
  const got = colored(code, lang);
  for (const e of expected) assert.ok(got.includes(e), `${lang}: expected ${e} in ${JSON.stringify(got)}`);
};

test("language tags", () => {
  for (const [tag, id] of [["cs", "csharp"], ["C#", "csharp"], ["csharp", "csharp"], ["ts", "typescript"], ["TypeScript", "typescript"],
    ["rs", "rust"], ["rust", "rust"], ["jsx", "jsx"], ["tsx", "tsx"], ["js", "javascript"], ["py", "python"], ["python", "python"]]) {
    assert.equal(resolveLanguage(tag), id, tag);
  }
  assert.equal(resolveLanguage("cobol"), null);
  assert.equal(resolveLanguage(null), null);
  assert.equal(languageLabel("csharp"), "C#");
});

test("tokens always add back up to the exact code", () => {
  const samples = [
    ["cs", 'public async Task<int> Get(string n) { var s = $"hi {n}"; /* x */ return @"C:\\d".Length; }\n#region R'],
    ["ts", "interface U { a?: number }\nconst f = <T,>(x: T) => `v=${x}`; // c\nlet r = /a\"b/g;"],
    ["rust", "#[derive(Debug)]\nfn main<'a>(x: &'a str) { let r = r#\"raw \"q\"\"#; println!(\"{}\", 'c'); }"],
    ["jsx", "const A = () => (<div className=\"x\" on={() => f({a: 1})}>hi {n} <B /><>f</></div>);\nlet y = a < b;"],
    ["py", "@dec\ndef f(a: int = 3) -> None:\n    '''doc'''\n    return f\"{a}\"  # c"],
    ["tsx", "const el = <Foo<string> bar={1} />; // odd but must not lose text"],
    ["cs", "\"unterminated\n'x"],
    ["rust", "/* unterminated"],
  ];
  for (const [lang, code] of samples) assert.equal(highlight(code, lang).map((t) => t.text).join(""), code, lang);
  assert.deepEqual(highlight("plain <b>", "cobol"), [{ type: null, text: "plain <b>" }]);
  assert.deepEqual(highlight("", "rust"), []);
});

test("C#", () => {
  has('public async Task<int> GetAsync(string name) { var s = $"hi {name}"; // done\n return 42; }', "cs",
    "keyword:public", "keyword:async", "type:Task", "type:int", "func:GetAsync", "type:string", "keyword:var",
    'string:$"hi {name}"', "comment:// done", "keyword:return", "number:42");
  has('#region Setup\nvar p = @"C:\\dir"; char c = \'a\'; bool ok = true;', "csharp",
    "meta:#region Setup", 'string:@"C:\\dir"', "string:'a'", "literal:true", "type:bool");
});

test("TypeScript", () => {
  has("interface User { name: string }\nexport const greet = (u: User): string => `hi ${u.name}`;", "ts",
    "keyword:interface", "type:User", "type:string", "keyword:export", "keyword:const", "string:`hi ${u.name}`");
  // A member is never a keyword.
  assert.ok(!colored("obj.type = 1", "ts").includes("keyword:type"));
  // TypeScript generics aren't JSX tags.
  assert.ok(!colored("const x = useState<string>('');", "ts").some((t) => t.startsWith("tag:")));
});

test("Rust", () => {
  has("#[derive(Debug)]\nfn main() { let s: &'static str = \"hi\"; println!(\"{}\", s); let v: Vec<u8> = vec![1u8, 0xff]; }", "rust",
    "meta:#[derive(Debug)]", "keyword:fn", "func:main", "keyword:let", "meta:'static", "type:str", 'string:"hi"',
    "meta:println!", "type:Vec", "type:u8", "meta:vec!", "number:1u8", "number:0xff");
  has("let c = 'x'; let r = r#\"a \"b\"\"#;", "rust", "string:'x'", 'string:r#"a "b""#');
});

test("JSX", () => {
  const code = "function App() {\n  return (\n    <div className=\"app\" onClick={() => go(1)}>\n      Hello {name} if for\n      <Button big />\n    </div>\n  );\n}\nconst y = a < b;";
  has(code, "jsx", "keyword:function", "func:App", "keyword:return", "tag:<div", "attr:className", 'string:"app"',
    "attr:onClick", "func:go", "number:1", "tag:<Button", "attr:big", "tag:/>", "tag:</div>", "keyword:const");
  // Words in an element's text aren't keywords; code after the element is code again.
  const got = colored(code, "jsx");
  assert.ok(!got.includes("keyword:if") && !got.includes("keyword:for"));
  assert.ok(!got.some((t) => t === "tag:<" || t === "tag:< b"));
});

test("Python", () => {
  has('@app.route("/x")\ndef f(a: int = 3) -> None:\n    """doc"""\n    s = f"{a}"  # note\n    return print(True)', "py",
    "meta:@app.route", "keyword:def", "func:f", "type:int", "number:3", "literal:None", 'string:"""doc"""',
    'string:f"{a}"', "comment:# note", "keyword:return", "func:print", "literal:True");
  // @ in the middle of a line is matrix multiplication, not a decorator.
  assert.ok(!colored("c = a @ b", "py").some((t) => t.startsWith("meta:")));
});
