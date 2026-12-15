import { memo } from "react";
import { highlight, languageLabel, resolveLanguage } from "../../shared/highlight.js";

/**
 * A ``` fenced code block in a message, colored by language (C#, TypeScript, JSX/TSX,
 * JavaScript, Rust, Python). Each token is a React <span>, so code can never inject HTML.
 */
export const CodeBlock = memo(function CodeBlock({ code, lang }: { code: string; lang: string | null }) {
  const id = resolveLanguage(lang);
  const label = (id && languageLabel(id)) || lang;
  const tokens = highlight(code, id);
  return (
    <pre className="code-block" data-lang={id ?? undefined}>
      {label && <span className="code-lang">{label}</span>}
      <code>
        {tokens.map((t, i) => (t.type ? <span key={i} className={`tok-${t.type}`}>{t.text}</span> : t.text))}
      </code>
    </pre>
  );
});
