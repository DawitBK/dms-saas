import { describe, expect, it } from 'vitest';
import { parseInline, parseMarkdownLite } from './markdownLite';

describe('markdownLite', () => {
  it('turns **bold** into bold text and removes the marks', () => {
    expect(parseInline('Name: **Rita Okafor**, engineer')).toEqual([
      { text: 'Name: ', bold: false },
      { text: 'Rita Okafor', bold: true },
      { text: ', engineer', bold: false },
    ]);
  });

  it('leaves a lone or empty marker as written', () => {
    expect(parseInline('a ** b')).toEqual([{ text: 'a ** b', bold: false }]);
    expect(parseInline('a **** b')).toEqual([{ text: 'a **** b', bold: false }]);
  });

  it('reads "- " and "1." lists, grouping consecutive items', () => {
    const blocks = parseMarkdownLite('Duties:\n- **Inspect** the bridge\n- Train the crew\n\n1. First\n2. Second');
    expect(blocks.map((b) => b.kind)).toEqual(['paragraph', 'bullets', 'numbers']);
    expect(blocks[1]).toMatchObject({ kind: 'bullets', items: [[{ text: 'Inspect', bold: true }, { text: ' the bridge', bold: false }], [{ text: 'Train the crew', bold: false }]] });
    expect((blocks[2] as { items: unknown[] }).items).toHaveLength(2);
  });

  it('keeps line breaks inside a paragraph and drops empty paragraphs', () => {
    const blocks = parseMarkdownLite('one\ntwo\n\n\nthree');
    expect(blocks).toHaveLength(2);
    expect((blocks[0] as { lines: unknown[] }).lines).toHaveLength(2);
  });

  it('never produces markup: HTML in the text stays text', () => {
    const [block] = parseMarkdownLite('<img src=x onerror=alert(1)> **<b>hi</b>**');
    expect(JSON.stringify(block)).toContain('<img src=x onerror=alert(1)>');
    expect(block).toMatchObject({ kind: 'paragraph' });
  });

  it('keeps citation numbers such as [2] as plain text', () => {
    expect(parseInline('It says so [2].')).toEqual([{ text: 'It says so [2].', bold: false }]);
  });
});
