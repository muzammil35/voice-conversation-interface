const SENTENCE_BOUNDARY = /(?<=[.!?])\s+/;
/** Force-flush an unpunctuated buffer past this length so a reply with no
 * sentence terminators still starts speaking instead of buffering forever. */
export const MAX_BUFFER_CHARS = 200;

export function extractSentences(buffer: string): { sentences: string[]; remainder: string } {
  if (!buffer) return { sentences: [], remainder: "" };

  const endsWithTerminator = /[.!?]\s*$/.test(buffer);
  const parts = buffer.split(SENTENCE_BOUNDARY).filter((p) => p.trim().length > 0);

  if (endsWithTerminator) {
    return { sentences: parts, remainder: "" };
  }

  const remainder = parts.pop() ?? "";
  if (remainder.length > MAX_BUFFER_CHARS) {
    return { sentences: [...parts, remainder], remainder: "" };
  }
  return { sentences: parts, remainder };
}
