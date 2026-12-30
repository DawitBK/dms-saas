/**
 * The small part of Markdown that the AI Assistant and "Answer from these" write: paragraphs, **bold**, "- " lists and "1." lists.
 * It returns plain data, never HTML, so nothing a model or a document says can become markup: the component draws it with React elements.
 */
export type Inline = { text: string; bold: boolean };
export type Block =
  | { kind: 'paragraph'; lines: Inline[][] }
  | { kind: 'bullets'; items: Inline[][] }
  | { kind: 'numbers'; items: Inline[][] };

/** Splits one line on **bold** markers. An opening marker with no closing one stays as written. */
export function parseInline(line: string): Inline[] {
  const out: Inline[] = [];
  let rest = line;
  while (rest.length) {
    const open = rest.indexOf('**');
    const close = open === -1 ? -1 : rest.indexOf('**', open + 2);
    if (open === -1 || close === -1 || close === open + 2) {
      out.push({ text: rest, bold: false });
      break;
    }
    if (open > 0) out.push({ text: rest.slice(0, open), bold: false });
    out.push({ text: rest.slice(open + 2, close), bold: true });
    rest = rest.slice(close + 2);
  }
  return out;
}

const BULLET = /^\s*[-*•]\s+(.*)$/;
const NUMBER = /^\s*\d+[.)]\s+(.*)$/;

export function parseMarkdownLite(source: string): Block[] {
  const blocks: Block[] = [];
  for (const raw of source.replace(/\r\n/g, '\n').split('\n')) {
    const line = raw.trimEnd();
    if (!line.trim()) {
      blocks.push({ kind: 'paragraph', lines: [] }); // a blank line ends the current paragraph
      continue;
    }
    const bullet = BULLET.exec(line);
    const number = bullet ? null : NUMBER.exec(line);
    const last = blocks[blocks.length - 1];
    if (bullet || number) {
      const kind = bullet ? 'bullets' : 'numbers';
      const item = parseInline((bullet ?? number)![1]!);
      if (last && last.kind === kind) last.items.push(item);
      else blocks.push({ kind, items: [item] });
    } else if (last && last.kind === 'paragraph' && last.lines.length) {
      last.lines.push(parseInline(line));
    } else if (last && last.kind === 'paragraph') {
      last.lines.push(parseInline(line));
    } else {
      blocks.push({ kind: 'paragraph', lines: [parseInline(line)] });
    }
  }
  return blocks.filter((b) => b.kind !== 'paragraph' || b.lines.length > 0);
}
