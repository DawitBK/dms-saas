/**
 * Split a document's text into passages small enough to embed and to quote. Cuts prefer a paragraph, then a sentence end (including the
 * Ethiopic full stop), then a space. Consecutive passages overlap so a sentence on a boundary is findable from either side.
 */
export const CHUNK_SIZE = 1200;
export const CHUNK_OVERLAP = 200;
/** A hard ceiling per document, so one enormous file cannot fill the index. 800 passages is about 800,000 characters. */
export const MAX_CHUNKS = 800;

const BREAKS = [/\n\s*\n/g, /[.!?።]\s+|\n/g, /\s+/g];

export function chunkText(raw: string, size = CHUNK_SIZE, overlap = CHUNK_OVERLAP): string[] {
  const text = raw.replace(/\u0000/g, '').replace(/\r\n?/g, '\n').replace(/[ \t]+/g, ' ').replace(/\n{3,}/g, '\n\n').trim();
  const out: string[] = [];
  let start = 0;
  while (start < text.length && out.length < MAX_CHUNKS) {
    let end = Math.min(start + size, text.length);
    if (end < text.length) {
      // Look for the best break in the second half of the window.
      const window = text.slice(start + Math.floor(size / 2), end);
      for (const pattern of BREAKS) {
        const matches = [...window.matchAll(pattern)];
        const last = matches[matches.length - 1];
        if (last) {
          end = start + Math.floor(size / 2) + last.index + last[0].length;
          break;
        }
      }
    }
    const piece = text.slice(start, end).trim();
    if (piece) out.push(piece);
    if (end >= text.length) break;
    // Start the next passage a little before this one ended, on a word boundary.
    let next = Math.max(end - overlap, start + 1);
    const space = text.indexOf(' ', next);
    if (space !== -1 && space < end) next = space + 1;
    start = next;
  }
  return out;
}
