/**
 * Shared single-line cleanup for labels, metadata, and handoff snippets without
 * splitting UTF-16 surrogate pairs.
 */
import { sanitizeText } from "./util.ts";

/** Whether index falls between the two halves of a surrogate pair. */
function splitsPair(text: string, index: number): boolean {
  if (index <= 0 || index >= text.length) return false;
  const before = text.charCodeAt(index - 1);
  const after = text.charCodeAt(index);
  return before >= 0xd800 && before <= 0xdbff && after >= 0xdc00 && after <= 0xdfff;
}

/** Cut text to at most limit code units without splitting a character. */
function capText(text: string, limit: number): string {
  if (text.length <= limit) return text;
  const end = Math.max(0, limit);
  return text.slice(0, splitsPair(text, end) ? end - 1 : end);
}

/** One bounded, single-line value: control characters and line breaks become spaces. */
export function cleanText(value: string | undefined, limit: number): string | undefined {
  if (!value) return undefined;
  const cleaned = sanitizeText(value)
    .replace(/[\p{Cc}\u2028\u2029]+/gu, " ")
    .replace(/\s+/g, " ")
    .trim();
  if (!cleaned) return undefined;
  if (cleaned.length <= limit) return cleaned;
  return `${capText(cleaned, Math.max(0, limit - 1))}…`;
}
