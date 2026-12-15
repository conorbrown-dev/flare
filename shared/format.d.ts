// Types for shared/format.js (plain JavaScript so the server can use it too).
export type FormatNode =
  | string
  | { link: string }
  | { bold: FormatNode[] }
  | { italic: FormatNode[] }
  | { code: string; lang: string | null };
export type CodePart = { text: string } | { code: string; lang: string | null };
export function splitCodeBlocks(text: string): CodePart[];
export const URL_RE: RegExp;
export function parseFormatting(text: string): FormatNode[];
export function hasFormatting(text: string): boolean;
export function plainText(text: string): string;
