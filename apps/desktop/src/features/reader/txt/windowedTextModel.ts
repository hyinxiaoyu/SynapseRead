import { asTxtAnchor, type RowSource } from '@/features/reader/txt/rowSegments';
import type { TxtHeading, TxtTextModel } from '@/features/reader/txt/textModel';
import type { SourceSpan, TextWindowRow, TextWindowSessionInfo, TxtAnchor } from '@/types/domain';

/**
 * Stride between synthetic UTF-16 row units in windowed TXT mode.
 * Exceeds `MAX_ROW_UNITS` (4096) so adjacent rows never collide while keeping
 * multi-billion-row offsets safely inside `Number.MAX_SAFE_INTEGER`.
 */
export const WINDOW_ROW_UNIT_SLOT = 8192;

/** Number of rows retained in the active sliding window (~1-2 MB in RAM). */
export const TXT_WINDOW_SIZE = 4000;

/** Slide the active window when the viewport enters this margin from an edge. */
export const TXT_WINDOW_EDGE_MARGIN = 400;

/** How many rows the window advances/retreats when crossing an edge margin. */
export const TXT_WINDOW_STEP = 1500;

const isHighSurrogate = (code: number) => code >= 0xd800 && code <= 0xdbff;
const isLowSurrogate = (code: number) => code >= 0xdc00 && code <= 0xdfff;
const isLineBreak = (code: number) => code === 0x0a || code === 0x0d;

function codePointAt(text: string, index: number): { utf8: number; units: number } {
  const code = text.charCodeAt(index);
  if (code < 0x80) return { utf8: 1, units: 1 };
  if (code < 0x800) return { utf8: 2, units: 1 };
  if (isHighSurrogate(code)) return { utf8: 4, units: 2 };
  return { utf8: 3, units: 1 };
}

function spanAdjustment(spans: readonly SourceSpan[], decoded: number): number {
  let adjustment = 0;
  for (const span of spans) {
    if (span.textOffset + span.textLen > decoded) break;
    adjustment += span.sourceLen - span.textLen;
  }
  return adjustment;
}

function sourceOffsetInRow(row: TextWindowRow, offsetInRow: number): number {
  const clamped = Math.min(Math.max(0, offsetInRow), row.text.length);
  let decoded = 0;
  for (let index = 0; index < clamped;) {
    const point = codePointAt(row.text, index);
    decoded += point.utf8;
    index += point.units;
  }
  return row.startByteOffset + decoded + spanAdjustment(row.sourceSpans, decoded);
}

function unitInRowAtByte(row: TextWindowRow, byte: number, rounding: 'down' | 'up'): number {
  if (byte <= row.startByteOffset) {
    // A BOM at byte 0 precedes text offset 0; position at 0.
    return 0;
  }
  if (byte >= row.endByteOffset) return row.text.length;

  let index = 0;
  let decoded = 0;
  let previous = 0;
  while (index < row.text.length) {
    const offset = row.startByteOffset + decoded + spanAdjustment(row.sourceSpans, decoded);
    if (offset === byte) return index;
    if (offset > byte) return rounding === 'down' ? previous : index;
    previous = index;
    const point = codePointAt(row.text, index);
    decoded += point.utf8;
    index += point.units;
  }
  const endOffset = row.startByteOffset + decoded + spanAdjustment(row.sourceSpans, decoded);
  if (byte <= endOffset) return rounding === 'down' ? previous : index;
  return row.text.length;
}

/** Shared read-only text model union used by `TxtViewer` across stream and windowed modes. */
export type TxtReaderModel = TxtTextModel | WindowedTxtModel;

export interface TxtReaderModelBase extends RowSource {
  readonly kind: 'stream' | 'windowed';
  readonly complete: boolean;
  readonly hadReplacements: boolean;
  readonly loadedBytes: number;
  readonly rowCount: number;
  readonly headings: readonly TxtHeading[];
  rowAtSourceOffset(byte: number): number | null;
  unitAtSourceOffset(byte: number, rounding: 'down' | 'up'): number | null;
  sourceOffsetAt(unit: number): number | null;
  slice(startUnit: number, endUnit: number): string;
  selectionFor(startUnit: number, endUnit: number): { anchor: TxtAnchor; text: string } | null;
  rangeFor(anchor: TxtAnchor): { startUnit: number; endUnit: number } | null;
  cursorAnchorForRow(row: number): TxtAnchor | null;
}

/**
 * Sliding-window TXT model backed by Rust sparse row checkpoints (`text_window.rs`).
 * Keeps only `rows` (up to ~4,000 rows) in memory so multi-GB files remain bounded.
 */
export class WindowedTxtModel implements TxtReaderModelBase {
  readonly kind = 'windowed' as const;
  readonly complete = true;
  readonly hadReplacements: boolean;
  readonly loadedBytes: number;
  readonly rowCount: number;
  readonly headings: readonly TxtHeading[];
  readonly sessionId: string;
  readonly windowStartRow: number;
  readonly rows: readonly TextWindowRow[];
  readonly windowStartByte: number;
  readonly windowEndByte: number;

  constructor(info: TextWindowSessionInfo, windowStartRow: number, rows: readonly TextWindowRow[]) {
    this.sessionId = info.sessionId;
    this.hadReplacements = info.hadReplacements;
    this.loadedBytes = info.totalBytes;
    this.rowCount = info.totalRows;
    this.headings = info.headings;
    this.windowStartRow = windowStartRow;
    this.rows = rows;
    this.windowStartByte = rows[0]?.startByteOffset ?? 0;
    this.windowEndByte = rows[rows.length - 1]?.endByteOffset ?? 0;
  }

  get windowLength(): number {
    return this.rows.length;
  }

  rowByIndex(globalRow: number): TextWindowRow | null {
    const local = globalRow - this.windowStartRow;
    if (local < 0 || local >= this.rows.length) return null;
    return this.rows[local] ?? null;
  }

  rowStart(row: number): number {
    return row * WINDOW_ROW_UNIT_SLOT;
  }

  rowText(row: number): string {
    return this.rowByIndex(row)?.text ?? '';
  }

  rowAtUnit(unit: number): number {
    if (unit <= 0 || this.rowCount <= 1) return 0;
    return Math.min(Math.floor(unit / WINDOW_ROW_UNIT_SLOT), this.rowCount - 1);
  }

  private findRowByByte(byte: number): TextWindowRow | null {
    if (this.rows.length === 0) return null;
    if (byte < this.windowStartByte || byte > this.windowEndByte) return null;
    if (byte === this.windowEndByte) return this.rows[this.rows.length - 1] ?? null;

    let low = 0;
    let high = this.rows.length - 1;
    while (low <= high) {
      const mid = (low + high) >> 1;
      const row = this.rows[mid] as TextWindowRow;
      if (byte < row.startByteOffset) high = mid - 1;
      else if (byte >= row.endByteOffset) low = mid + 1;
      else return row;
    }
    return null;
  }

  rowAtSourceOffset(byte: number): number | null {
    return this.findRowByByte(byte)?.rowIndex ?? null;
  }

  unitAtSourceOffset(byte: number, rounding: 'down' | 'up'): number | null {
    const row = this.findRowByByte(byte);
    if (!row) return null;
    return this.rowStart(row.rowIndex) + unitInRowAtByte(row, byte, rounding);
  }

  sourceOffsetAt(unit: number): number | null {
    const row = this.rowByIndex(this.rowAtUnit(unit));
    if (!row) return null;
    return sourceOffsetInRow(row, unit - this.rowStart(row.rowIndex));
  }

  private codeAt(unit: number): number {
    const row = this.rowByIndex(this.rowAtUnit(unit));
    if (!row) return Number.NaN;
    const offset = unit - this.rowStart(row.rowIndex);
    if (offset < 0 || offset >= row.text.length) return Number.NaN;
    return row.text.charCodeAt(offset);
  }

  slice(startUnit: number, endUnit: number): string {
    if (endUnit <= startUnit) return '';
    const startRow = this.rowAtUnit(startUnit);
    const endRow = this.rowAtUnit(endUnit);
    let result = '';
    let prevRow: TextWindowRow | null = null;
    for (let r = startRow; r <= endRow; r += 1) {
      const row = this.rowByIndex(r);
      if (!row) continue;
      const rBase = this.rowStart(r);
      const from = r === startRow ? Math.max(0, Math.min(startUnit - rBase, row.text.length)) : 0;
      const to =
        r === endRow ? Math.max(from, Math.min(endUnit - rBase, row.text.length)) : row.text.length;
      if (prevRow !== null) {
        result += prevRow.lineIndex === row.lineIndex ? '' : '\n';
      }
      result += row.text.slice(from, to);
      prevRow = row;
    }
    return result;
  }

  selectionFor(startUnit: number, endUnit: number): { anchor: TxtAnchor; text: string } | null {
    let start = startUnit;
    let end = endUnit;
    // A triple-click often places the end boundary at the start of the next row.
    if (end > start && end % WINDOW_ROW_UNIT_SLOT === 0) {
      const prevRow = this.rowAtUnit(end) - 1;
      const prev = this.rowByIndex(prevRow);
      if (prev && prevRow >= this.rowAtUnit(start)) {
        end = this.rowStart(prevRow) + prev.text.length;
      }
    }
    if (isLowSurrogate(this.codeAt(start))) start -= 1;
    if (isLowSurrogate(this.codeAt(end))) end += 1;
    while (start < end && isLineBreak(this.codeAt(start))) start += 1;
    while (end > start && isLineBreak(this.codeAt(end - 1))) end -= 1;

    const text = this.slice(start, end);
    if (text.trim() === '') return null;

    const startRow = this.rowByIndex(this.rowAtUnit(start));
    const endRow = this.rowByIndex(this.rowAtUnit(end));
    if (!startRow || !endRow) return null;

    const startByteOffset = sourceOffsetInRow(startRow, start - this.rowStart(startRow.rowIndex));
    const endByteOffset = sourceOffsetInRow(endRow, end - this.rowStart(endRow.rowIndex));
    if (endByteOffset <= startByteOffset) return null;

    return {
      anchor: {
        format: 'txt',
        startByteOffset,
        endByteOffset,
        lineIndex: startRow.lineIndex,
      },
      text,
    };
  }

  coversAnchor(anchor: TxtAnchor): boolean {
    if (this.rows.length === 0) return false;
    return (
      anchor.startByteOffset >= this.windowStartByte && anchor.endByteOffset <= this.windowEndByte
    );
  }

  fullRangeFor(anchor: TxtAnchor): { startUnit: number; endUnit: number } | null {
    return this.coversAnchor(anchor) ? this.rangeFor(anchor) : null;
  }

  rangeFor(anchor: TxtAnchor): { startUnit: number; endUnit: number } | null {
    if (this.rows.length === 0) return null;
    if (
      anchor.endByteOffset <= this.windowStartByte ||
      anchor.startByteOffset >= this.windowEndByte
    ) {
      return null;
    }
    const clampedStart = Math.max(anchor.startByteOffset, this.windowStartByte);
    const clampedEnd = Math.min(anchor.endByteOffset, this.windowEndByte);
    const startUnit = this.unitAtSourceOffset(clampedStart, 'down');
    const endUnit = this.unitAtSourceOffset(clampedEnd, 'up');
    if (startUnit === null || endUnit === null || startUnit > endUnit) return null;
    return { startUnit, endUnit };
  }

  cursorAnchorForRow(row: number): TxtAnchor | null {
    for (let candidate = row; candidate >= this.windowStartRow; candidate -= 1) {
      const entry = this.rowByIndex(candidate);
      if (!entry) continue;
      if (entry.endByteOffset > entry.startByteOffset) {
        return {
          format: 'txt',
          startByteOffset: entry.startByteOffset,
          endByteOffset: entry.endByteOffset,
          lineIndex: entry.lineIndex,
        };
      }
    }
    return null;
  }
}

export { asTxtAnchor };
