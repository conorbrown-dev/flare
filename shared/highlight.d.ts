// Types for shared/highlight.js (plain JavaScript so it can be tested with Node).
export type TokenType = "keyword" | "string" | "number" | "comment" | "type" | "func" | "literal" | "meta" | "tag" | "attr";
export type Token = { type: TokenType | null; text: string };
export function resolveLanguage(tag: string | null | undefined): string | null;
export function languageLabel(id: string | null | undefined): string | null;
export function highlight(code: string, lang: string | null | undefined): Token[];
