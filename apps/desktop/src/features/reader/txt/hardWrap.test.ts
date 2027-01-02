import { describe, expect, it } from 'vitest';

import {
  blockIndexForRow,
  buildTxtDisplayBlocks,
  detectHardWrappedText,
  joinerTextBetween,
  rangeCoveringBreak,
} from '@/features/reader/txt/hardWrap';
import {
  domBoundaryAtUnit,
  UNIT_ATTRIBUTE,
  UNIT_END_ATTRIBUTE,
  unitAtBoundary,
} from '@/features/reader/txt/selectionMapping';
import { documentFixture } from '@/test/fixtures';

function wrapAt(paragraph: string, width: number): string[] {
  const words = paragraph.split(/\s+/);
  const lines: string[] = [];
  let current = '';
  for (const word of words) {
    if (!current) {
      current = word;
    } else if (current.length + 1 + word.length <= width) {
      current += ` ${word}`;
    } else {
      lines.push(current);
      current = word;
    }
  }
  if (current) lines.push(current);
  return lines;
}

const SAMPLE_PARAGRAPHS = [
  'It is a truth universally acknowledged, that a single man in possession of a good fortune, must be in want of a wife. However little known the feelings or views of such a man may be on his first entering a neighbourhood, this truth is so well fixed in the minds of the surrounding families, that he is considered the rightful property of some one or other of their daughters.',
  'My dear Mr. Bennet, said his lady to him one day, have you heard that Netherfield Park is let at last? Mr. Bennet replied that he had not. But it is, returned she, for Mrs. Long has just been here, and she told me all about it.',
  'Why, my dear, you must know, Mrs. Long says that Netherfield is taken by a young man of large fortune from the north of England; that he came down on Monday in a chaise and four to see the place, and was so much delighted with it that he agreed with Mr. Morris immediately.',
];

function makeGutenbergLines(width = 70): string[] {
  const lines: string[] = ['CHAPTER I', ''];
  for (let repeat = 0; repeat < 3; repeat += 1) {
    for (const para of SAMPLE_PARAGRAPHS) {
      lines.push(...wrapAt(para, width), '');
    }
  }
  return lines;
}

describe('hardWrap (#259)', () => {
  describe('detectHardWrappedText', () => {
    it('detects Gutenberg-style 70-character hard-wrapped prose', () => {
      const lines = makeGutenbergLines(70);
      const result = detectHardWrappedText(lines.length, (row) => lines[row] ?? '');
      expect(result.isHardWrapped).toBe(true);
      expect(result.wrapColumn).toBeGreaterThanOrEqual(65);
      expect(result.wrapColumn).toBeLessThanOrEqual(72);
    });

    it('detects hard-wrapped prose separated by first-line indents without blank lines', () => {
      const lines: string[] = [];
      for (let repeat = 0; repeat < 3; repeat += 1) {
        for (const para of SAMPLE_PARAGRAPHS) {
          const wrapped = wrapAt(`  ${para}`, 70);
          wrapped[0] = `  ${wrapped[0]}`;
          lines.push(...wrapped);
        }
      }
      const result = detectHardWrappedText(lines.length, (row) => lines[row] ?? '');
      expect(result.isHardWrapped).toBe(true);
    });

    it('does not trigger on one-paragraph-per-line English prose', () => {
      const lines = [
        ...SAMPLE_PARAGRAPHS,
        ...SAMPLE_PARAGRAPHS,
        ...SAMPLE_PARAGRAPHS,
        ...SAMPLE_PARAGRAPHS,
      ];
      const result = detectHardWrappedText(lines.length, (row) => lines[row] ?? '');
      expect(result.isHardWrapped).toBe(false);
    });

    it('does not trigger on CJK one-paragraph-per-line novels', () => {
      const lines = Array.from(
        { length: 20 },
        (_, i) =>
          `\u3000\u3000第${i + 1}段：清晨的微风拂过湖面，远山笼罩在淡青色的薄雾之中，岸边垂柳轻轻摇曳，水面泛起细碎的银光。`,
      );
      const result = detectHardWrappedText(lines.length, (row) => lines[row] ?? '');
      expect(result.isHardWrapped).toBe(false);
    });

    it('does not trigger on or merge 60-66 char Chinese paragraphs lacking spaces and terminal punctuation', () => {
      const base =
        '清晨的微风拂过静谧的湖面远山笼罩在淡青色的薄雾之中岸边垂柳轻轻摇曳水面泛起细碎的银光行船缓缓驶过古桥留下长长的水纹';
      const lines = Array.from({ length: 16 }, (_, i) => {
        const suffix = `第${String(i + 1).padStart(2, '0')}节记录`;
        // 60..66 chars per paragraph, no spaces, no trailing sentence punctuation.
        return `${base.slice(0, 54 + (i % 7))}${suffix}`;
      });
      for (const line of lines) {
        expect(line.length).toBeGreaterThanOrEqual(60);
        expect(line.length).toBeLessThanOrEqual(66);
      }

      const analysis = detectHardWrappedText(lines.length, (row) => lines[row] ?? '');
      expect(analysis.isHardWrapped).toBe(false);

      const blocks = buildTxtDisplayBlocks(0, lines.length, (row) => lines[row] ?? '', {
        wrapColumn: 66,
      });
      expect(blocks).toHaveLength(16);
    });

    it('does not merge unspaced 60-66 char Latin token lines', () => {
      const lines = Array.from(
        { length: 16 },
        (_, i) =>
          `record_${String(i + 1).padStart(2, '0')}_${'abcdefghij'.repeat(5)}${'xyz'.slice(0, i % 4)}`,
      );
      expect(detectHardWrappedText(lines.length, (row) => lines[row] ?? '').isHardWrapped).toBe(
        false,
      );
      expect(
        buildTxtDisplayBlocks(0, lines.length, (row) => lines[row] ?? '', { wrapColumn: 66 }),
      ).toHaveLength(16);
    });

    it('does not trigger on verse or short lines', () => {
      const lines = [
        'Shall I compare thee to a summer’s day?',
        'Thou art more lovely and more temperate:',
        'Rough winds do shake the darling buds of May,',
        'And summer’s lease hath all too short a date;',
        'Sometime too hot the eye of heaven shines,',
        'And often is his gold complexion dimm’d;',
        'And every fair from fair sometime declines,',
        'By chance or nature’s changing course untrimm’d;',
        'But thy eternal summer shall not fade,',
        'Nor lose possession of that fair thou ow’st;',
        'Nor shall death brag thou wander’st in his shade,',
        'When in eternal lines to time thou grow’st:',
      ];
      const result = detectHardWrappedText(lines.length, (row) => lines[row] ?? '');
      expect(result.isHardWrapped).toBe(false);
    });

    it('does not trigger on existing repo fixtures sample.txt and sample-chapters.txt', () => {
      for (const name of ['sample.txt', 'sample-chapters.txt']) {
        const text = new TextDecoder().decode(documentFixture(name));
        const lines = text.split(/\r?\n/);
        const result = detectHardWrappedText(lines.length, (row) => lines[row] ?? '');
        expect(result.isHardWrapped, name).toBe(false);
      }
    });
  });

  describe('buildTxtDisplayBlocks', () => {
    it('joins wrapped paragraph lines while preserving headings, verse, indented lines, lists, and tables', () => {
      const lines = [
        'CHAPTER I', // 0: heading
        '', // 1: blank
        'It is a truth universally acknowledged, that a single man in', // 2: prose
        'possession of a good fortune, must be in want of a wife. However', // 3: prose
        'little known the feelings or views of such a man may be.', // 4: prose end
        '', // 5: blank
        '    Whose woods these are I think I know.', // 6: indented verse
        '    His house is in the village though;', // 7: indented verse
        '', // 8: blank
        'A short unindented verse line,', // 9: short verse
        'Followed by another short line.', // 10: short verse
        '', // 11: blank
        '| Name       | Value | Notes       |', // 12: table
        '| ---------- | ----- | ----------- |', // 13: table
        '| Alpha      | 100   | First entry |', // 14: table
        '', // 15: blank
        '- First item in a plain list that runs fairly close to the margin', // 16: list
        '- Second item in a plain list', // 17: list
      ];

      const blocks = buildTxtDisplayBlocks(0, lines.length, (row) => lines[row] ?? '', {
        wrapColumn: 70,
        headingRows: new Set([0]),
      });

      // Prose rows 2..4 are joined into a single block.
      expect(blocks).toContainEqual({ startRow: 2, endRow: 4 });
      // Heading, verse, table, and list items keep their own line breaks.
      expect(blocks).toContainEqual({ startRow: 0, endRow: 0 });
      expect(blocks).toContainEqual({ startRow: 6, endRow: 6 });
      expect(blocks).toContainEqual({ startRow: 7, endRow: 7 });
      expect(blocks).toContainEqual({ startRow: 9, endRow: 9 });
      expect(blocks).toContainEqual({ startRow: 10, endRow: 10 });
      expect(blocks).toContainEqual({ startRow: 12, endRow: 12 });
      expect(blocks).toContainEqual({ startRow: 13, endRow: 13 });
      expect(blocks).toContainEqual({ startRow: 14, endRow: 14 });
      expect(blocks).toContainEqual({ startRow: 16, endRow: 16 });
      expect(blocks).toContainEqual({ startRow: 17, endRow: 17 });

      // Binary search maps every row to its containing block.
      for (const [blockIdx, block] of blocks.entries()) {
        for (let r = block.startRow; r <= block.endRow; r += 1) {
          expect(blockIndexForRow(blocks, r)).toBe(blockIdx);
        }
      }
    });
  });

  describe('joinerTextBetween and rangeCoveringBreak', () => {
    it('inserts a space for Latin prose and avoids double spaces or CJK gaps', () => {
      expect(joinerTextBetween('hello', 'world')).toBe(' ');
      expect(joinerTextBetween('hello ', 'world')).toBe('');
      expect(joinerTextBetween('中文行尾', '继续文字')).toBe('');
    });

    it('detects highlights spanning across a joined break without bleeding past row-end highlights', () => {
      const across = {
        annotationId: 'a1',
        color: '#fde047',
        style: 'highlight' as const,
        startUnit: 5,
        endUnit: 25,
      };
      const endsAtBreak = {
        annotationId: 'a2',
        color: '#86efac',
        style: 'highlight' as const,
        startUnit: 0,
        endUnit: 10,
      };
      expect(rangeCoveringBreak(10, [endsAtBreak])).toBeNull();
      expect(rangeCoveringBreak(10, [endsAtBreak, across])?.annotationId).toBe('a1');
    });
  });

  describe('selectionMapping with joiner spans (CRLF & LF)', () => {
    it('maps boundaries across CRLF joiners to exact model units and back', () => {
      // Simulate "Hello\r\nWorld": units 0..5 = "Hello", 5..7 = "\r\n", 7..12 = "World".
      const root = document.createElement('div');
      const s1 = document.createElement('span');
      s1.setAttribute(UNIT_ATTRIBUTE, '0');
      s1.textContent = 'Hello';
      const join = document.createElement('span');
      join.setAttribute(UNIT_ATTRIBUTE, '5');
      join.setAttribute(UNIT_END_ATTRIBUTE, '7');
      join.textContent = ' ';
      const s2 = document.createElement('span');
      s2.setAttribute(UNIT_ATTRIBUTE, '7');
      s2.textContent = 'World';
      root.append(s1, join, s2);

      expect(unitAtBoundary(join.firstChild!, 0)).toBe(5);
      expect(unitAtBoundary(join.firstChild!, 1)).toBe(7);
      expect(unitAtBoundary(s2.firstChild!, 3)).toBe(10);

      const atStart = domBoundaryAtUnit(root, 2);
      expect(atStart).toEqual({ node: s1.firstChild, offset: 2 });
      const atNextRow = domBoundaryAtUnit(root, 7);
      expect(unitAtBoundary(atNextRow!.node, atNextRow!.offset)).toBe(7);
      const atEnd = domBoundaryAtUnit(root, 12);
      expect(atEnd).toEqual({ node: s2.firstChild, offset: 5 });
    });
  });
});
