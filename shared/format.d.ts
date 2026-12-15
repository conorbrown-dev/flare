// Types for shared/format.js (plain JavaScript so the server can use it too).
export type FormatNode = string | { link: string } | { bold: FormatNode[] } | { italic: FormatNode[] };
export const URL_RE: RegExp;
export function parseFormatting(text: string): FormatNode[];
export function hasFormatting(text: string): boolean;
export function plainText(text: string): string;
