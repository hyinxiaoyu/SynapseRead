import { describe, expect, it } from 'vitest';

import { WINDOW_ROW_UNIT_SLOT, WindowedTxtModel } from '@/features/reader/txt/windowedTextModel';
import type { TextWindowSessionInfo } from '@/types/domain';

describe('WindowedTxtModel', () => {
  const info: TextWindowSessionInfo = {
    sessionId: 'sess-1',
    encoding: 'utf-8',
    totalBytes: 200,
    totalRows: 5000,
    totalLines: 5000,
    hadReplacements: true,
    headings: [],
  };

  it('maps synthetic row units, BOM, and malformed UTF-8 spans to exact source bytes (ADR 0002)', () => {
    const model = new WindowedTxtModel(info, 0, [
      {
        rowIndex: 0,
        lineIndex: 0,
        startByteOffset: 0,
        endByteOffset: 10,
        text: 'hello!',
        hadReplacements: false,
        sourceSpans: [{ textOffset: 0, textLen: 0, sourceLen: 3 }], // UTF-8 BOM
      },
      {
        rowIndex: 1,
        lineIndex: 1,
        startByteOffset: 10,
        endByteOffset: 19,
        text: 'ok \u{FFFD} end',
        hadReplacements: true,
        sourceSpans: [{ textOffset: 3, textLen: 3, sourceLen: 1 }], // 1 invalid byte -> 3 UTF-8 bytes
      },
    ]);

    expect(model.rowStart(0)).toBe(0);
    expect(model.rowStart(1)).toBe(WINDOW_ROW_UNIT_SLOT);
    expect(model.rowAtUnit(WINDOW_ROW_UNIT_SLOT + 4)).toBe(1);

    // Selection on row 0 after BOM starts at byte 3.
    const sel0 = model.selectionFor(0, 5);
    expect(sel0).toEqual({
      text: 'hello',
      anchor: { format: 'txt', startByteOffset: 3, endByteOffset: 8, lineIndex: 0 },
    });

    // Selection across the invalid byte on row 1 accounts for the -2 byte delta.
    const sel1 = model.selectionFor(WINDOW_ROW_UNIT_SLOT + 3, WINDOW_ROW_UNIT_SLOT + 8);
    expect(sel1).toEqual({
      text: '\u{FFFD} end',
      anchor: { format: 'txt', startByteOffset: 13, endByteOffset: 18, lineIndex: 1 },
    });

    // Triple-click ending at start of row 1 maps back to row 0's text end.
    const triple = model.selectionFor(0, WINDOW_ROW_UNIT_SLOT);
    expect(triple).toEqual({
      text: 'hello!',
      anchor: { format: 'txt', startByteOffset: 3, endByteOffset: 9, lineIndex: 0 },
    });
  });

  it('returns ranges only for anchors overlapping the active window', () => {
    const model = new WindowedTxtModel(info, 1000, [
      {
        rowIndex: 1000,
        lineIndex: 1000,
        startByteOffset: 5000,
        endByteOffset: 5020,
        text: 'row one thousand',
        hadReplacements: false,
        sourceSpans: [],
      },
      {
        rowIndex: 1001,
        lineIndex: 1001,
        startByteOffset: 5020,
        endByteOffset: 5040,
        text: 'row one thousand one',
        hadReplacements: false,
        sourceSpans: [],
      },
    ]);

    // Off-window anchor returns null without throwing.
    expect(
      model.rangeFor({ format: 'txt', startByteOffset: 100, endByteOffset: 120, lineIndex: 2 }),
    ).toBeNull();
    expect(
      model.rangeFor({
        format: 'txt',
        startByteOffset: 9000,
        endByteOffset: 9020,
        lineIndex: 2000,
      }),
    ).toBeNull();

    // In-window anchor maps to synthetic unit offsets.
    expect(
      model.rangeFor({
        format: 'txt',
        startByteOffset: 5024,
        endByteOffset: 5032,
        lineIndex: 1001,
      }),
    ).toEqual({
      startUnit: 1001 * WINDOW_ROW_UNIT_SLOT + 4,
      endUnit: 1001 * WINDOW_ROW_UNIT_SLOT + 12,
    });
  });

  it('distinguishes clipped painting rangeFor from fullRangeFor across window boundaries and joins virtual splits without newlines', () => {
    const model = new WindowedTxtModel(info, 1, [
      {
        rowIndex: 1,
        lineIndex: 1,
        startByteOffset: 10,
        endByteOffset: 16,
        text: 'world',
        hadReplacements: false,
        sourceSpans: [],
      },
      {
        rowIndex: 2,
        lineIndex: 2,
        startByteOffset: 16,
        endByteOffset: 22,
        text: 'part1',
        hadReplacements: false,
        sourceSpans: [],
      },
      {
        rowIndex: 3,
        lineIndex: 2, // Same lineIndex: virtual split of one long line.
        startByteOffset: 22,
        endByteOffset: 28,
        text: 'part2',
        hadReplacements: false,
        sourceSpans: [],
      },
    ]);

    const crossBoundary = {
      format: 'txt' as const,
      startByteOffset: 4, // Starts in row 0 ("Hello\n") before this window.
      endByteOffset: 15, // Ends inside row 1 ("world").
      lineIndex: 0,
    };
    // Painting still clips to the visible portion in the window.
    expect(model.rangeFor(crossBoundary)).toEqual({
      startUnit: WINDOW_ROW_UNIT_SLOT,
      endUnit: WINDOW_ROW_UNIT_SLOT + 5,
    });
    // Verification requires full coverage, so coversAnchor/fullRangeFor return false/null.
    expect(model.coversAnchor(crossBoundary)).toBe(false);
    expect(model.fullRangeFor(crossBoundary)).toBeNull();

    // Virtual split rows share lineIndex so slice joins them with '' instead of '\n'.
    expect(model.slice(2 * WINDOW_ROW_UNIT_SLOT + 1, 3 * WINDOW_ROW_UNIT_SLOT + 4)).toBe(
      'art1part',
    );
  });
});
