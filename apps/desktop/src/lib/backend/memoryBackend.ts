import type { CommandId } from '@/features/commands/commands';
import {
  createMemoryLanAdapterWithController,
  type MemoryLanCommandName,
  type MemoryLanPeerBook,
  type MemoryLanPeerBookmark,
  type MemoryLanPeerOptions,
  type MemoryLanPeerStats,
  type MemoryLanStepPhase,
  type MemoryLanTestController,
} from '@/lib/backend/memoryLanPeer';
import { DEFAULT_CHUNK_BYTES, streamUtf8Lossy } from '@/lib/backend/memoryTextStream';
import { TxtTextModel } from '@/features/reader/txt/textModel';
import type { StudyBackend } from '@/lib/backend/types';

export type {
  MemoryLanCommandName,
  MemoryLanPeerBook,
  MemoryLanPeerBookmark,
  MemoryLanPeerOptions,
  MemoryLanPeerStats,
  MemoryLanStepPhase,
  MemoryLanTestController,
};
import { formatForPath } from '@/lib/documentFormats';
import { formatNotebookMarkdown } from '@/lib/markdownExport';
import { MAX_LOCATION_LABEL_CHARS } from '@/lib/sourceAttribution';
import sampleEpubUrl from '../../../../../fixtures/documents/sample.epub?url&no-inline';
import sampleCodeEpubUrl from '../../../../../fixtures/documents/sample-code.epub?url&no-inline';
import sampleSharedXhtmlEpubUrl from '../../../../../fixtures/documents/sample-shared-xhtml.epub?url&no-inline';
import sampleLabelsPdfUrl from '../../../../../fixtures/documents/sample-labels.pdf?url&no-inline';
import samplePdfUrl from '../../../../../fixtures/documents/sample.pdf?url&no-inline';
import sampleUnevenEpubUrl from '../../../../../fixtures/documents/sample-uneven.epub?url&no-inline';
import sampleFootnotesEpubUrl from '../../../../../fixtures/documents/sample-footnotes.epub?url&no-inline';
import sampleFootnotesPdfUrl from '../../../../../fixtures/documents/sample-footnotes.pdf?url&no-inline';
import sampleProtectedPdfUrl from '../../../../../fixtures/documents/sample-protected.pdf?url&no-inline';
import sampleRtlEpubUrl from '../../../../../fixtures/documents/sample-rtl.epub?url&no-inline';
import sampleVerticalEpubUrl from '../../../../../fixtures/documents/sample-vertical.epub?url&no-inline';
import sampleRtlTxtUrl from '../../../../../fixtures/documents/sample-rtl.txt?url&no-inline';
import sampleBilingualEpubUrl from '../../../../../fixtures/documents/sample-bilingual.epub?url&no-inline';
import sampleAnthologyEpubUrl from '../../../../../fixtures/documents/sample-anthology.epub?url&no-inline';
import sampleChaptersTxtUrl from '../../../../../fixtures/documents/sample-chapters.txt?url&no-inline';
import sampleTxtUrl from '../../../../../fixtures/documents/sample.txt?url&no-inline';

import {
  type AnchorLocation,
  type Annotation,
  type AnnotationStyle,
  type Bookmark,
  bookmarkLocationKey,
  DEFAULT_READING_PREFERENCES,
  DEFAULT_WORKSPACE_PANE_LAYOUT,
  defaultBookmarkLabel,
  type DeletedCard,
  type DeletedEdge,
  type DeleteManagedCopyResult,
  type DocumentFormat,
  type DroppedDocumentError,
  type IpcError,
  MAX_WHEEL_SENSITIVITY,
  MIN_WHEEL_SENSITIVITY,
  type MindMapEdge,
  type MindMapNode,
  type NoteCard,
  DEFAULT_PDF_LAYOUT,
  type PdfDisplayMode,
  type PdfLayout,
  type PdfZoomMode,
  type ReadingPreferences,
  type RestoredCard,
  type RestoredEdge,
  type SourceSpan,
  type StudyDocument,
  type StudyNotebook,
  type TextWindowRow,
  type WorkspacePaneLayout,
  type WorkspaceSession,
} from '@/types/domain';

/** A file the fake picker can offer, or a loader for one. */
export type MemoryFile = Uint8Array | (() => Promise<Uint8Array>);

/** The PNG signature, in base64. */
const PNG_BASE64_PREFIX = 'iVBORw0KGgo';
const MAX_DISPLAY_TITLE_CHARS = 512;
const CARD_TITLE_MAX_CHARS = 80;

function isControlOrBidiChar(ch: string): boolean {
  const code = ch.codePointAt(0) ?? 0;
  return (
    code <= 0x001f ||
    (code >= 0x007f && code <= 0x009f) ||
    code === 0x200e ||
    code === 0x200f ||
    (code >= 0x202a && code <= 0x202e) ||
    (code >= 0x2066 && code <= 0x2069)
  );
}

function truncateChars(text: string, maxChars: number): string {
  const chars = Array.from(text);
  if (chars.length <= maxChars) return text;
  return `${chars.slice(0, maxChars - 1).join('')}…`;
}

function sanitizeSingleLine(raw: string | null | undefined, maxChars: number): string | null {
  if (raw == null) return null;
  for (const line of raw.split(/\r?\n/)) {
    const cleaned = Array.from(line)
      .filter((ch) => !isControlOrBidiChar(ch))
      .join('');
    const trimmed = cleaned.trim();
    if (!trimmed) continue;
    return truncateChars(trimmed, maxChars);
  }
  return null;
}

function sanitizeDisplayTitle(raw: string | null): string | null {
  return sanitizeSingleLine(raw, MAX_DISPLAY_TITLE_CHARS);
}

function sanitizeLocationLabel(raw: string | null | undefined): string | null {
  return sanitizeSingleLine(raw, MAX_LOCATION_LABEL_CHARS);
}

const TITLE_WORD_CHAR_RE = /[\p{L}\p{N}]/u;

function isTitleWordChar(ch: string): boolean {
  return TITLE_WORD_CHAR_RE.test(ch);
}

function isLineEndHyphen(ch: string): boolean {
  return ch === '-' || ch === '\u2010';
}

/**
 * Mirrors core's `extract_excerpt_title_passage` (#235): folds the first
 * paragraph of an excerpt into a single line, joins line-end hyphens between
 * word characters, collapses inline whitespace, and stops at blank lines.
 */
function extractExcerptTitlePassage(text: string, maxChars?: number): string | null {
  const parts: string[] = [];
  let charCount = 0;
  let prevSoftJoin = false;
  let prevHardJoin = false;
  // Once we have `maxChars + 2` code points, even a trailing hard-hyphen pop on
  // the next line cannot affect the first `maxChars + 1` code points that
  // determine truncation.
  const stopAfterChars = maxChars !== undefined ? maxChars + 2 : Number.POSITIVE_INFINITY;

  for (const rawLine of text.split(/\r?\n/)) {
    const trimmed = rawLine.trim();
    if (!trimmed) {
      if (parts.length > 0) break;
      continue;
    }

    const trimmedChars = Array.from(trimmed);
    let softEnd = trimmedChars.length;
    while (softEnd > 0 && trimmedChars[softEnd - 1] === '\u00ad') {
      softEnd -= 1;
    }
    const nextSoftJoin =
      softEnd < trimmedChars.length &&
      softEnd > 0 &&
      isTitleWordChar(trimmedChars[softEnd - 1] as string);

    const cleaned = trimmed.replaceAll('\u00ad', '').replace(/\s+/gu, ' ').trim();
    if (!cleaned) {
      if (parts.length > 0) break;
      continue;
    }

    const cleanedChars = Array.from(cleaned);
    const firstChar = cleanedChars[0];
    const startsWithWord = firstChar !== undefined && isTitleWordChar(firstChar);

    if (parts.length === 0) {
      parts.push(cleaned);
      charCount += cleanedChars.length;
    } else if (prevSoftJoin && startsWithWord) {
      parts.push(cleaned);
      charCount += cleanedChars.length;
    } else if (prevHardJoin && startsWithWord) {
      // Line-end hyphens (`-`, U+2010) are single BMP code units, so trimming the
      // last fragment avoids copying previously accumulated text.
      const lastIndex = parts.length - 1;
      parts[lastIndex] = (parts[lastIndex] as string).slice(0, -1);
      parts.push(cleaned);
      charCount += cleanedChars.length - 1;
    } else {
      parts.push(' ', cleaned);
      charCount += 1 + cleanedChars.length;
    }

    if (charCount >= stopAfterChars) break;

    prevSoftJoin = nextSoftJoin;
    prevHardJoin =
      !nextSoftJoin &&
      cleanedChars.length >= 2 &&
      isLineEndHyphen(cleanedChars[cleanedChars.length - 1] as string) &&
      isTitleWordChar(cleanedChars[cleanedChars.length - 2] as string);
  }

  return parts.length > 0 ? parts.join('') : null;
}

function truncateTitleAtWordBoundary(text: string, maxChars: number): string {
  if (maxChars <= 0) return '';
  const chars = Array.from(text);
  if (chars.length <= maxChars) return text;
  if (maxChars === 1) return '…';
  const limit = maxChars - 1;
  let end: number;
  if (chars[limit] === ' ') {
    end = limit;
  } else {
    let lastSpace = -1;
    for (let index = limit - 1; index >= 0; index -= 1) {
      if (chars[index] === ' ') {
        lastSpace = index;
        break;
      }
    }
    end = lastSpace >= Math.floor(maxChars / 2) ? lastSpace : limit;
  }
  while (end > 0 && chars[end - 1] === ' ') {
    end -= 1;
  }
  return `${chars.slice(0, end).join('')}…`;
}

export function defaultCardTitle(excerptText: string | null, locationLabel: string | null): string {
  const passage =
    excerptText !== null ? extractExcerptTitlePassage(excerptText, CARD_TITLE_MAX_CHARS) : null;
  if (passage !== null) return truncateTitleAtWordBoundary(passage, CARD_TITLE_MAX_CHARS);
  return locationLabel
    ? truncateChars(`Figure · ${locationLabel}`, CARD_TITLE_MAX_CHARS)
    : 'Image excerpt';
}

export function defaultCardTitleForAnnotation(annotation: Annotation): string {
  const passage =
    annotation.excerptText !== null
      ? extractExcerptTitlePassage(annotation.excerptText, CARD_TITLE_MAX_CHARS)
      : null;
  if (passage !== null) return truncateTitleAtWordBoundary(passage, CARD_TITLE_MAX_CHARS);
  if (annotation.excerptImagePath !== null) {
    return defaultCardTitle(null, annotation.locationLabel ?? null);
  }
  const firstNoteLine = annotation.note
    ?.split(/\r?\n/)
    .map((line) => line.trim())
    .find((line) => line.length > 0);
  if (firstNoteLine) return truncateChars(firstNoteLine, CARD_TITLE_MAX_CHARS);
  return 'Note';
}

function hashBytes(bytes: Uint8Array): string {
  let h1 = 0x811c9dc5;
  let h2 = 0xcbf29ce4;
  for (const byte of bytes) {
    h1 = Math.imul(h1 ^ byte, 0x01000193);
    h2 = Math.imul(h2 ^ byte, 0x01000193);
  }
  const hex1 = (h1 >>> 0).toString(16).padStart(8, '0');
  const hex2 = (h2 >>> 0).toString(16).padStart(8, '0');
  const lenHex = bytes.byteLength.toString(16).padStart(8, '0');
  return `memory:${lenHex}:${hex1}${hex2}`;
}

const encodePreview = (text: string) => new TextEncoder().encode(text);

const fetchBytes = (url: string) => async () =>
  new Uint8Array(await (await fetch(url)).arrayBuffer());

const PREVIEW_LIBRARY: Record<string, MemoryFile> = {
  '/preview/sample.txt': fetchBytes(sampleTxtUrl),
  '/preview/sample.pdf': fetchBytes(samplePdfUrl),
  '/preview/sample.epub': fetchBytes(sampleEpubUrl),
  '/preview/sample.md': encodePreview(
    '# Markdown sample\n\nMarkdown opens as plain text until the Markdown reader arrives.\n',
  ),
  // Last, so earlier picks are unchanged: printed page labels, and a second PDF.
  '/preview/sample-labels.pdf': fetchBytes(sampleLabelsPdfUrl),
  // An EPUB whose ten short front-matter files would skew progress by file (#52).
  '/preview/sample-uneven.epub': fetchBytes(sampleUnevenEpubUrl),
  // A text file with English and Chinese chapter headings, and a contents list (#52).
  '/preview/sample-chapters.txt': fetchBytes(sampleChaptersTxtUrl),
  // Footnote references in both formats, for the note card beside a link (#49).
  '/preview/sample-footnotes.epub': fetchBytes(sampleFootnotesEpubUrl),
  '/preview/sample-footnotes.pdf': fetchBytes(sampleFootnotesPdfUrl),
  // Synthetic code blocks across plain, Pandoc, and multi-page listings (#104).
  '/preview/sample-code.epub': fetchBytes(sampleCodeEpubUrl),
  // Two chapters sharing a single XHTML file via `#fragment` TOC entries (#125).
  '/preview/sample-shared-xhtml.epub': fetchBytes(sampleSharedXhtmlEpubUrl),
  // Password-protected PDF ("synapse-secret") for the in-tab unlock prompt (#201).
  '/preview/sample-protected.pdf': fetchBytes(sampleProtectedPdfUrl),
  // Right-to-left Arabic EPUB, vertical-rl Japanese EPUB, and mixed RTL/LTR TXT (#249).
  '/preview/sample-rtl.epub': fetchBytes(sampleRtlEpubUrl),
  '/preview/sample-vertical.epub': fetchBytes(sampleVerticalEpubUrl),
  '/preview/sample-rtl.txt': fetchBytes(sampleRtlTxtUrl),
  // Stacked bilingual EPUB 3 (en + zh-Hans) for muted translation and visibility toggle (#271).
  '/preview/sample-bilingual.epub': fetchBytes(sampleBilingualEpubUrl),
  // Bilingual anthology EPUB 3 (en + fr) with paired and unpaired foreign chapters (#279).
  '/preview/sample-anthology.epub': fetchBytes(sampleAnthologyEpubUrl),
};

export interface MemoryBackendOptions {
  /** Files by path. The picker offers them in order, then starts over. */
  library?: Record<string, MemoryFile>;
  /** Text stream chunk size, so tests can vary where chunks split. */
  chunkBytes?: number;
  /** Threshold above which `openTextWindowSession` activates windowed TXT mode. */
  largeTextThresholdBytes?: number;
  /** Optional deterministic fake LAN peer configuration for tests and `pnpm dev:web`. */
  lanPeer?: MemoryLanPeerOptions;
  /**
   * Optional hook invoked when `exportNotebookMarkdown` runs in the memory backend.
   * Return `false` to simulate cancelling the native save panel (#187).
   */
  onExportMarkdown?: (markdown: string, notebookTitle: string) => boolean | void;
}

const fail = (code: string, message: string): IpcError => ({ code, message });

const ANNOTATION_STYLES: readonly string[] = ['highlight', 'underline'] satisfies AnnotationStyle[];

/** Core rejects an unknown style while deserializing the request. */
function checkAnnotationStyle(style: string): void {
  if (!ANNOTATION_STYLES.includes(style)) throw fail('json', `unknown annotation style: ${style}`);
}
const PDF_DISPLAY_MODES: readonly string[] = [
  'continuous',
  'single',
  'two-page',
] satisfies PdfDisplayMode[];
const PDF_ZOOM_MODES: readonly string[] = [
  'fit-width',
  'fit-page',
  'actual-size',
  'custom',
] satisfies PdfZoomMode[];

const now = () => new Date().toISOString();

export interface MemoryHostStats {
  pickDocumentCount: number;
  updateCursorCount: number;
  bookmarkMutationCount: number;
  pendingCursorWrite: boolean;
}

export type MemoryMenuItemStateMap = Record<string, { enabled: boolean; title?: string }>;

export interface MemoryNodeLayoutWrite {
  nodeId: string;
  posX: number;
  posY: number;
  isCollapsed: boolean;
}

export interface MemoryBackendWithPreview {
  backend: StudyBackend;
  emitMenuCommand(commandId: CommandId): void;
  lan: MemoryLanTestController;
  getMenuItemStates(): MemoryMenuItemStateMap;
  getHostStats(): MemoryHostStats;
  listLocalBookmarks(documentId?: string): Bookmark[];
  getNodeLayoutWrites(): MemoryNodeLayoutWrite[];
  pauseNextNodeLayoutWrite(): void;
  releasePausedNodeLayoutWrite(): void;
  hasPausedNodeLayoutWrite(): boolean;
  triggerBeforeClose(): Promise<void>;
  pauseNextCursorWrite(): void;
  releasePausedCursorWrite(): void;
  setLargeTextThresholdBytes(bytes: number): void;
}

/**
 * Non-persistent backend for tests and `pnpm dev:web`. It mirrors the rules of
 * the Rust layer that the UI can observe (referential checks, content identity)
 * but is not a second source of truth: Rust remains authoritative.
 */
export function createMemoryBackend(options: MemoryBackendOptions = {}): StudyBackend {
  return createMemoryBackendWithPreview(options).backend;
}

export function createMemoryBackendWithPreview({
  library = PREVIEW_LIBRARY,
  chunkBytes = DEFAULT_CHUNK_BYTES,
  largeTextThresholdBytes = 32 * 1024 * 1024,
  lanPeer,
  onExportMarkdown,
}: MemoryBackendOptions = {}): MemoryBackendWithPreview {
  let currentLargeTextThresholdBytes = largeTextThresholdBytes;
  const files: Record<string, MemoryFile> = { ...library };
  const paths = Object.keys(files);
  const documents = new Map<string, StudyDocument>();
  const notebooks = new Map<string, StudyNotebook>();
  const annotations = new Map<string, Annotation>();
  const cards = new Map<string, NoteCard>();
  const nodes = new Map<string, MindMapNode>();
  const edges = new Map<string, MindMapEdge>();
  const captures = new Map<string, string>();
  const textWindowSessions = new Map<
    string,
    {
      filePath: string;
      versionHash: string;
      model: TxtTextModel;
      totalBytes: number;
      hasBom: boolean;
    }
  >();

  const requireWindowSession = async (sessionId: string) => {
    const session = textWindowSessions.get(sessionId);
    if (!session) throw fail('not_found', `text_window_session not found: ${sessionId}`);
    let currentBytes: Uint8Array;
    try {
      currentBytes = await readFile(session.filePath);
    } catch {
      throw fail('source_changed', 'source file is missing or was replaced');
    }
    if (hashBytes(currentBytes) !== session.versionHash) {
      throw fail('source_changed', 'source file changed since text session was indexed');
    }
    return session;
  };
  /** Deleted this session, with the cards that cited them, until restored. */
  const deletedAnnotations = new Map<string, { annotation: Annotation; cardIds: string[] }>();
  /** Deleted cards this session, with nodes, edges, and re-rooted children, until restored. */
  const deletedCards = new Map<
    string,
    {
      card: NoteCard;
      rawAnnotationIds: string[];
      nodes: MindMapNode[];
      edges: MindMapEdge[];
      childParentLinks: Array<[string, string]>;
    }
  >();
  /** Deleted edges this session, along with whether they unnested their target node (#183). */
  const deletedEdges = new Map<string, { edge: MindMapEdge; clearedParent: boolean }>();
  const bookmarks = new Map<string, Bookmark>();
  const deletedBookmarks = new Map<string, Bookmark>();
  const menuListeners = new Set<(commandId: string) => void>();
  const beforeCloseListeners = new Set<() => Promise<void> | void>();
  const nodeLayoutWrites: MemoryNodeLayoutWrite[] = [];
  let readingPreferences: ReadingPreferences = { ...DEFAULT_READING_PREFERENCES };
  /** In save order: a save deletes and re-adds its entry, so the last is the latest. */
  const pdfLayouts = new Map<string, PdfLayout>();
  /** Stashed picker target paths awaiting an explicit duplicate PDF layout choice (#214). */
  const pendingRelinkPaths = new Map<string, string>();
  const sanitizePaneLayout = (layout?: WorkspacePaneLayout): WorkspacePaneLayout => {
    const source = layout ?? DEFAULT_WORKSPACE_PANE_LAYOUT;
    const clamp = (value: number | null, min: number) =>
      value !== null && Number.isFinite(value) && value >= min && value <= 80 ? value : null;
    return {
      mindMapOpen: source.mindMapOpen,
      inspectorOpen: source.inspectorOpen,
      mindMapSize: clamp(source.mindMapSize, 35),
      inspectorSize: clamp(source.inspectorSize, 20),
    };
  };
  let workspaceSession: WorkspaceSession = {
    openDocumentIds: [],
    activeDocumentId: null,
    immersive: false,
    paneLayout: { ...DEFAULT_WORKSPACE_PANE_LAYOUT },
  };
  let picks = 0;
  let clockSeq = 0;
  const monotonicNow = () => {
    clockSeq += 1;
    return new Date(Date.now() + clockSeq).toISOString();
  };

  const validateAnchor = (anchor: AnchorLocation): void => {
    switch (anchor.format) {
      case 'pdf': {
        if (anchor.rects.length === 0) {
          throw fail('invalid_anchor', 'a PDF anchor needs at least one rectangle');
        }
        const inUnit = (v: number) => Number.isFinite(v) && v >= 0 && v <= 1;
        const validRect = (r: { x: number; y: number; width: number; height: number }) =>
          inUnit(r.x) &&
          inUnit(r.y) &&
          r.width > 0 &&
          r.height > 0 &&
          inUnit(r.x + r.width) &&
          inUnit(r.y + r.height);
        if (!anchor.rects.every(validRect)) {
          throw fail(
            'invalid_anchor',
            'PDF rectangles must be non-empty and within the unit square',
          );
        }
        if (anchor.pageSpans !== undefined) {
          if (anchor.pageSpans.length === 0) {
            throw fail('invalid_anchor', 'PDF pageSpans cannot be empty when present');
          }
          if (anchor.pageSpans[0]?.pageIndex !== anchor.pageIndex) {
            throw fail(
              'invalid_anchor',
              "the first PDF pageSpan must match the anchor's primary pageIndex",
            );
          }
          for (const span of anchor.pageSpans) {
            if (span.rects.length === 0 || !span.rects.every(validRect)) {
              throw fail(
                'invalid_anchor',
                'each PDF pageSpan must have valid rectangles within the unit square',
              );
            }
          }
          for (let index = 1; index < anchor.pageSpans.length; index += 1) {
            if (
              (anchor.pageSpans[index - 1]?.pageIndex ?? 0) >=
              (anchor.pageSpans[index]?.pageIndex ?? 0)
            ) {
              throw fail('invalid_anchor', 'PDF pageSpans must be ordered by ascending pageIndex');
            }
          }
        }
        break;
      }
      case 'epub':
        if (!anchor.cfiRange || !anchor.chapterHref) {
          throw fail('invalid_anchor', 'an EPUB anchor needs a CFI range and a chapter href');
        }
        break;
      case 'txt':
        if (anchor.startByteOffset >= anchor.endByteOffset) {
          throw fail('invalid_anchor', 'a TXT anchor must cover at least one byte');
        }
        break;
      case 'md':
        if (!anchor.astNodeId) {
          throw fail('invalid_anchor', 'a Markdown anchor needs an AST node id');
        }
        break;
    }
  };

  const require = <T>(map: Map<string, T>, id: string, entity: string): T => {
    const value = map.get(id);
    if (value === undefined) throw fail('not_found', `${entity} not found: ${id}`);
    return value;
  };

  const requirePdf = (documentId: string): void => {
    const document = require(documents, documentId, 'document');
    if (document.format !== 'pdf') {
      throw fail('invalid_layout', `${documentId} is a ${document.format} document, not a PDF`);
    }
  };

  const inNotebook = <T extends { notebookId: string }>(map: Map<string, T>, notebookId: string) =>
    [...map.values()].filter((value) => value.notebookId === notebookId);

  const parseExtensionFormat = (path: string): { title: string; format: DocumentFormat } => {
    const fileName = path.split('/').pop() ?? path;
    const format = formatForPath(fileName);
    if (!format) {
      const extension = fileName.includes('.')
        ? (fileName.split('.').pop()?.toLowerCase() ?? '')
        : '';
      throw fail('unsupported_format', `unsupported document format: ${extension}`);
    }
    return { title: fileName.replace(/\.[^.]+$/, ''), format };
  };

  const readFile = async (path: string): Promise<Uint8Array> => {
    const file = files[path];
    if (file === undefined) throw fail('io', `no such file: ${path}`);
    return typeof file === 'function' ? file() : file;
  };

  const resolveHash = async (path: string): Promise<string> => {
    try {
      const bytes = await readFile(path);
      return hashBytes(bytes);
    } catch {
      return `memory:${path}`;
    }
  };

  const documentHasUserRecords = (documentId: string): boolean => {
    for (const annotation of annotations.values()) {
      if (annotation.documentId === documentId) return true;
    }
    for (const entry of deletedAnnotations.values()) {
      if (entry.annotation.documentId === documentId) return true;
    }
    for (const bookmark of bookmarks.values()) {
      if (bookmark.documentId === documentId) return true;
    }
    for (const bookmark of deletedBookmarks.values()) {
      if (bookmark.documentId === documentId) return true;
    }
    return false;
  };

  const pdfLayoutsEqual = (a: PdfLayout, b: PdfLayout): boolean =>
    a.displayMode === b.displayMode &&
    a.zoomMode === b.zoomMode &&
    a.scale === b.scale &&
    a.rotation === b.rotation &&
    a.coverPageAlone === b.coverPageAlone;

  const differingDuplicatePdfLayouts = (
    duplicate: StudyDocument,
    existing: StudyDocument,
  ): { originalLayout: PdfLayout; duplicateLayout: PdfLayout } | null => {
    if (duplicate.format !== 'pdf' || existing.format !== 'pdf') return null;
    const dupLayout = pdfLayouts.get(duplicate.id);
    if (!dupLayout) return null;
    const effectiveExisting = pdfLayouts.get(existing.id) ?? { ...DEFAULT_PDF_LAYOUT };
    if (pdfLayoutsEqual(dupLayout, effectiveExisting)) return null;
    return {
      originalLayout: { ...effectiveExisting },
      duplicateLayout: { ...dupLayout },
    };
  };

  const isSameSourceUnrecordedDuplicate = (
    duplicate: StudyDocument,
    existing: StudyDocument,
  ): boolean =>
    duplicate.id !== existing.id &&
    duplicate.format === existing.format &&
    !duplicate.pathDetachedAt &&
    !existing.pathDetachedAt &&
    duplicate.filePath === existing.filePath &&
    !documentHasUserRecords(duplicate.id);

  const registerDocumentWithDetached = async (
    path: string,
  ): Promise<{ document: StudyDocument; detachedDocumentIds: string[] }> => {
    const { title, format } = parseExtensionFormat(path);
    const fileHash = await resolveHash(path);
    // 1. Same content hash: reuse the existing document and track moves/renames,
    //    unless this hash belongs to a legacy same-source empty duplicate sitting
    //    beside an annotated/bookmarked original at the same path (#214).
    const byHash = [...documents.values()].find((document) => document.fileHash === fileHash);
    if (byHash) {
      if (byHash.filePath === path && !byHash.pathDetachedAt) {
        const original = [...documents.values()]
          .filter(
            (document) =>
              document.id !== byHash.id &&
              !document.pathDetachedAt &&
              document.filePath === path &&
              document.format === format &&
              documentHasUserRecords(document.id),
          )
          .sort((a, b) => {
            const createdCmp = a.createdAt.localeCompare(b.createdAt);
            return createdCmp !== 0 ? createdCmp : a.id.localeCompare(b.id);
          })[0];
        if (original && isSameSourceUnrecordedDuplicate(byHash, original)) {
          const touchedOriginal: StudyDocument = {
            ...original,
            lastOpenedAt: monotonicNow(),
            hiddenFromRecentAt: null,
          };
          documents.set(touchedOriginal.id, touchedOriginal);
          return { document: touchedOriginal, detachedDocumentIds: [] };
        }
      }
      const detachedDocumentIds: string[] = [];
      if (byHash.pathDetachedAt) {
        const detachedAt = monotonicNow();
        for (const [id, doc] of documents) {
          if (
            id !== byHash.id &&
            !doc.pathDetachedAt &&
            doc.filePath === path &&
            doc.format === byHash.format
          ) {
            documents.set(id, { ...doc, pathDetachedAt: detachedAt });
            pendingRelinkPaths.delete(id);
            detachedDocumentIds.push(id);
          }
        }
      }
      const touched: StudyDocument = {
        ...byHash,
        filePath: path,
        pathDetachedAt: null,
        lastOpenedAt: monotonicNow(),
        hiddenFromRecentAt: null,
      };
      documents.set(touched.id, touched);
      return { document: touched, detachedDocumentIds };
    }
    // 2. Same path with changed bytes (#214): reuse the existing non-detached
    // document and keep its stored `fileHash` so source verification reports `changed`.
    const byPathCandidates = [...documents.values()]
      .filter(
        (document) =>
          !document.pathDetachedAt && document.filePath === path && document.format === format,
      )
      .sort((a, b) => {
        const aHas = documentHasUserRecords(a.id) ? 1 : 0;
        const bHas = documentHasUserRecords(b.id) ? 1 : 0;
        if (aHas !== bHas) return bHas - aHas;
        const createdCmp = a.createdAt.localeCompare(b.createdAt);
        return createdCmp !== 0 ? createdCmp : a.id.localeCompare(b.id);
      });
    const byPath = byPathCandidates[0];
    if (byPath) {
      const touched: StudyDocument = {
        ...byPath,
        lastOpenedAt: monotonicNow(),
        hiddenFromRecentAt: null,
      };
      documents.set(touched.id, touched);
      return { document: touched, detachedDocumentIds: [] };
    }
    const timestamp = monotonicNow();
    const document: StudyDocument = {
      id: crypto.randomUUID(),
      title,
      filePath: path,
      fileHash,
      format,
      encoding: 'utf-8',
      lastCursorAnchor: null,
      lastOpenedAt: timestamp,
      createdAt: timestamp,
      lastProgress: null,
      hiddenFromRecentAt: null,
      pathDetachedAt: null,
      displayTitle: null,
      isManagedCopy: path.startsWith('/library/'),
    };
    documents.set(document.id, document);
    return { document, detachedDocumentIds: [] };
  };

  const { adapter: lanAdapter, controller: lanController } = createMemoryLanAdapterWithController(
    {
      files,
      documents,
      bookmarks,
      hashBytes,
      readFile,
      monotonicNow,
      fail,
    },
    lanPeer,
  );

  let pickDocumentCount = 0;
  let updateCursorCount = 0;
  let bookmarkMutationCount = 0;
  let pauseCursorNext = false;
  let pendingCursorWaiter: (() => void) | null = null;
  let pauseNodeLayoutNext = false;
  let pendingNodeLayoutWaiter: (() => void) | null = null;
  const menuItemStates: MemoryMenuItemStateMap = {};

  const backend: StudyBackend = {
    kind: 'memory',
    chromeStyle: 'standard',

    async pickDocument() {
      pickDocumentCount += 1;
      const path = paths[picks % paths.length];
      if (path === undefined) return null;
      picks += 1;
      const { document, detachedDocumentIds } = await registerDocumentWithDetached(path);
      return {
        document,
        ...(detachedDocumentIds.length > 0 ? { detachedDocumentIds } : {}),
      };
    },

    async dropFiles(droppedFiles, options) {
      const opened: StudyDocument[] = [];
      const errors: DroppedDocumentError[] = [];
      const detachedDocumentIds: string[] = [];
      for (const [index, file] of droppedFiles.entries()) {
        if (options?.directoryIndices?.has(index)) {
          errors.push({
            fileName: file.name,
            code: 'is_directory',
            message: `directories cannot be opened as documents: ${file.name}`,
          });
          continue;
        }
        const path = `/dropped/${file.name}`;
        try {
          parseExtensionFormat(path);
          const bytes = new Uint8Array(await file.arrayBuffer());
          files[path] = bytes;
          const { document, detachedDocumentIds: detached } =
            await registerDocumentWithDetached(path);
          opened.push(document);
          for (const id of detached) {
            if (!detachedDocumentIds.includes(id)) {
              detachedDocumentIds.push(id);
            }
          }
        } catch (err) {
          const ipcError =
            typeof err === 'object' &&
            err !== null &&
            'code' in err &&
            typeof err.code === 'string' &&
            'message' in err &&
            typeof err.message === 'string'
              ? { code: err.code, message: err.message }
              : {
                  code: 'io',
                  message: err instanceof Error ? err.message : String(err),
                };
          errors.push({
            fileName: file.name,
            code: ipcError.code,
            message: ipcError.message,
          });
        }
      }
      return {
        documents: opened,
        errors,
        ...(detachedDocumentIds.length > 0 ? { detachedDocumentIds } : {}),
      };
    },

    onFileDrop: () => () => undefined,

    listDocuments: async () =>
      [...documents.values()].map((doc) => ({
        ...doc,
        isManagedCopy: doc.isManagedCopy ?? doc.filePath.startsWith('/library/'),
      })),

    async updateDocumentCursor(documentId, anchor, progress) {
      const document = require(documents, documentId, 'document');
      if (progress !== undefined && !(progress >= 0 && progress <= 1)) {
        throw fail(
          'invalid_progress',
          `progress must be a fraction between 0 and 1, got ${progress}`,
        );
      }
      if (pauseCursorNext) {
        pauseCursorNext = false;
        await new Promise<void>((resolve) => {
          pendingCursorWaiter = () => {
            pendingCursorWaiter = null;
            resolve();
          };
        });
      }
      updateCursorCount += 1;
      document.lastCursorAnchor = anchor;
      document.lastProgress = progress ?? null;
    },

    async touchDocumentOpened(documentId) {
      const existing = require(documents, documentId, 'document');
      const updated: StudyDocument = {
        ...existing,
        lastOpenedAt: monotonicNow(),
        hiddenFromRecentAt: null,
      };
      documents.set(documentId, updated);
      return updated;
    },

    async hideDocumentFromRecent(documentId) {
      const existing = require(documents, documentId, 'document');
      const updated: StudyDocument = {
        ...existing,
        hiddenFromRecentAt: monotonicNow(),
        isManagedCopy: existing.isManagedCopy ?? existing.filePath.startsWith('/library/'),
      };
      documents.set(documentId, updated);
      return updated;
    },

    async restoreDocumentToRecent(documentId) {
      const existing = require(documents, documentId, 'document');
      const updated: StudyDocument = {
        ...existing,
        hiddenFromRecentAt: null,
        isManagedCopy: existing.isManagedCopy ?? existing.filePath.startsWith('/library/'),
      };
      documents.set(documentId, updated);
      return updated;
    },

    async deleteManagedDocumentCopy(documentId): Promise<DeleteManagedCopyResult> {
      const existing = require(documents, documentId, 'document');
      const isManaged = existing.isManagedCopy ?? existing.filePath.startsWith('/library/');
      if (!isManaged) {
        throw fail(
          'invalid_graph',
          'only synced copies stored in the managed library can be deleted',
        );
      }
      const liveAnnotations = [...annotations.values()].filter(
        (ann) => ann.documentId === documentId,
      ).length;
      const undoableAnnotations = [...deletedAnnotations.values()].filter(
        (entry) => entry.annotation.documentId === documentId,
      ).length;
      const retainedAnnotations = liveAnnotations + undoableAnnotations;
      const otherRowUsesPath = [...documents.values()].some(
        (doc) => doc.id !== documentId && !doc.pathDetachedAt && doc.filePath === existing.filePath,
      );
      const scrubSession = () => {
        const nextOpen = workspaceSession.openDocumentIds.filter((id) => id !== documentId);
        const nextActive =
          workspaceSession.activeDocumentId &&
          workspaceSession.activeDocumentId !== documentId &&
          nextOpen.includes(workspaceSession.activeDocumentId)
            ? workspaceSession.activeDocumentId
            : (nextOpen.at(-1) ?? null);
        workspaceSession = {
          ...workspaceSession,
          openDocumentIds: nextOpen,
          activeDocumentId: nextActive,
        };
      };
      const removeManagedFile = (): boolean => {
        if (existing.pathDetachedAt || otherRowUsesPath) return false;
        if (!(existing.filePath in files)) return false;
        delete files[existing.filePath];
        return true;
      };

      if (retainedAnnotations === 0) {
        for (const [bmId, bm] of bookmarks) {
          if (bm.documentId === documentId) {
            bookmarks.delete(bmId);
          }
        }
        pdfLayouts.delete(documentId);
        documents.delete(documentId);
        scrubSession();
        const fileDeleted = removeManagedFile();
        return {
          documentId,
          documentDeleted: true,
          fileDeleted,
          preservedAnnotations: 0,
          document: null,
        };
      }

      const updated: StudyDocument = {
        ...existing,
        hiddenFromRecentAt: existing.hiddenFromRecentAt ?? monotonicNow(),
        isManagedCopy: true,
      };
      documents.set(documentId, updated);
      scrubSession();
      const fileDeleted = removeManagedFile();
      return {
        documentId,
        documentDeleted: false,
        fileDeleted,
        preservedAnnotations: retainedAnnotations,
        document: updated,
      };
    },

    async setDocumentDisplayTitle(documentId, displayTitle, expectedFileHash) {
      const existing = require(documents, documentId, 'document');
      if (existing.fileHash !== expectedFileHash) {
        return null;
      }
      const updated: StudyDocument = {
        ...existing,
        displayTitle: sanitizeDisplayTitle(displayTitle),
      };
      documents.set(documentId, updated);
      return updated;
    },

    async setDocumentBilingualSwapped(documentId, swapped) {
      const existing = require(documents, documentId, 'document');
      if (existing.format !== 'epub') {
        throw new Error('bilingual language swap applies to EPUB documents only');
      }
      const updated: StudyDocument = {
        ...existing,
        epubBilingualSwapped: swapped,
      };
      documents.set(documentId, updated);
      return updated;
    },

    async verifyDocumentSource(documentId) {
      const existing = require(documents, documentId, 'document');
      if (existing.pathDetachedAt) {
        return {
          documentId: existing.id,
          state: 'missing',
          currentFileHash: null,
          fileSizeBytes: null,
        };
      }
      const file = files[existing.filePath];
      if (file === undefined) {
        return {
          documentId: existing.id,
          state: 'missing',
          currentFileHash: null,
          fileSizeBytes: null,
        };
      }
      if (typeof file !== 'function') {
        const currentFileHash = hashBytes(file);
        return {
          documentId: existing.id,
          state: currentFileHash === existing.fileHash ? 'ok' : 'changed',
          currentFileHash,
          fileSizeBytes: file.byteLength,
        };
      }
      try {
        const bytes = await file();
        const currentFileHash = hashBytes(bytes);
        return {
          documentId: existing.id,
          state:
            currentFileHash === existing.fileHash ||
            existing.fileHash === `memory:${existing.filePath}`
              ? 'ok'
              : 'changed',
          currentFileHash,
          fileSizeBytes: bytes.byteLength,
        };
      } catch (err) {
        if (err instanceof TypeError) {
          // Relative preview URL in a test runner without an HTTP server: treat the preview loader as intact.
          return {
            documentId: existing.id,
            state: 'ok',
            currentFileHash: existing.fileHash,
            fileSizeBytes: null,
          };
        }
        return {
          documentId: existing.id,
          state: 'missing',
          currentFileHash: null,
          fileSizeBytes: null,
        };
      }
    },

    async relinkDocument(documentId, confirmInPlace = false, duplicateLayoutResolution) {
      const existing = require(documents, documentId, 'document');
      let targetPath: string;
      if (confirmInPlace) {
        if (existing.pathDetachedAt) {
          throw fail(
            'invalid_graph',
            'this document is no longer linked to its previous path — choose Relink file… to locate it',
          );
        }
        targetPath = existing.filePath;
      } else if (duplicateLayoutResolution !== undefined) {
        const stashed = pendingRelinkPaths.get(documentId);
        pendingRelinkPaths.delete(documentId);
        if (stashed === undefined) {
          throw fail(
            'invalid_graph',
            'the file or duplicate copy changed while confirming the layout — please try again',
          );
        }
        targetPath = stashed;
      } else {
        const currentKeys = Object.keys(files);
        const picked = currentKeys[picks % currentKeys.length];
        if (picked === undefined) return null;
        picks += 1;
        targetPath = picked;
      }

      let nextTitle = existing.title;
      if (!confirmInPlace) {
        const parsed = parseExtensionFormat(targetPath);
        if (parsed.format !== existing.format) {
          throw fail(
            'unsupported_format',
            `cannot relink a ${existing.format} document to a ${parsed.format} file`,
          );
        }
        if (targetPath !== existing.filePath) {
          nextTitle = parsed.title;
        }
      }

      const newHash = await resolveHash(targetPath);
      const collision = [...documents.values()].find(
        (doc) => doc.id !== documentId && doc.fileHash === newHash,
      );
      let removedDocumentId: string | null = null;
      let resolvedPdfLayout: PdfLayout | null = null;
      if (collision) {
        const entryName = collision.displayTitle?.trim() || collision.title;
        if (!isSameSourceUnrecordedDuplicate(collision, existing)) {
          const sameSource =
            !collision.pathDetachedAt &&
            !existing.pathDetachedAt &&
            collision.filePath === existing.filePath;
          throw fail(
            'invalid_graph',
            sameSource
              ? `that file is already registered as "${entryName}" in your library with its own highlights, bookmarks, or cards`
              : `that file is already registered as "${entryName}" in your library`,
          );
        }
        const differing = differingDuplicatePdfLayouts(collision, existing);
        if (differing) {
          const snapshotMatches =
            duplicateLayoutResolution !== undefined &&
            duplicateLayoutResolution.originalFileHash === existing.fileHash &&
            duplicateLayoutResolution.targetFileHash === newHash &&
            duplicateLayoutResolution.duplicateDocumentId === collision.id &&
            pdfLayoutsEqual(duplicateLayoutResolution.originalLayout, differing.originalLayout) &&
            pdfLayoutsEqual(duplicateLayoutResolution.duplicateLayout, differing.duplicateLayout);
          if (!snapshotMatches) {
            if (!confirmInPlace) {
              pendingRelinkPaths.set(documentId, targetPath);
            }
            return {
              document: existing,
              contentChanged: false,
              previousFileHash: existing.fileHash,
              layoutConflict: {
                originalFileHash: existing.fileHash,
                targetFileHash: newHash,
                duplicateDocumentId: collision.id,
                duplicateTitle: entryName,
                originalLayout: differing.originalLayout,
                duplicateLayout: differing.duplicateLayout,
              },
            };
          }
          const chosen =
            duplicateLayoutResolution.choice === 'keep-duplicate'
              ? { ...differing.duplicateLayout }
              : { ...differing.originalLayout };
          pdfLayouts.delete(documentId);
          pdfLayouts.set(documentId, chosen);
          resolvedPdfLayout = { ...chosen };
        } else if (duplicateLayoutResolution !== undefined) {
          throw fail(
            'invalid_graph',
            'the file or duplicate copy changed while confirming the layout — please try again',
          );
        }
        documents.delete(collision.id);
        pdfLayouts.delete(collision.id);
        removedDocumentId = collision.id;
      } else if (duplicateLayoutResolution !== undefined) {
        throw fail(
          'invalid_graph',
          'the file or duplicate copy changed while confirming the layout — please try again',
        );
      }
      pendingRelinkPaths.delete(documentId);

      const detachedDocumentIds: string[] = [];
      if (existing.pathDetachedAt) {
        const detachedAt = monotonicNow();
        for (const [id, doc] of documents) {
          if (
            id !== documentId &&
            !doc.pathDetachedAt &&
            doc.filePath === targetPath &&
            doc.format === existing.format
          ) {
            documents.set(id, { ...doc, pathDetachedAt: detachedAt });
            pendingRelinkPaths.delete(id);
            detachedDocumentIds.push(id);
          }
        }
      }

      const contentChanged = newHash !== existing.fileHash;
      const updated: StudyDocument = {
        ...existing,
        title: nextTitle,
        filePath: targetPath,
        fileHash: newHash,
        pathDetachedAt: null,
        lastCursorAnchor: contentChanged ? null : existing.lastCursorAnchor,
        lastProgress: contentChanged ? null : (existing.lastProgress ?? null),
        lastOpenedAt: monotonicNow(),
        hiddenFromRecentAt: null,
        displayTitle: contentChanged ? null : (existing.displayTitle ?? null),
      };
      documents.set(documentId, updated);
      if (contentChanged) {
        // Clear stale location labels for this document, including soft-deleted rows (#125).
        for (const [id, ann] of annotations) {
          if (ann.documentId === documentId) {
            annotations.set(id, { ...ann, locationLabel: null });
          }
        }
        for (const [id, entry] of deletedAnnotations) {
          if (entry.annotation.documentId === documentId) {
            deletedAnnotations.set(id, {
              ...entry,
              annotation: { ...entry.annotation, locationLabel: null },
            });
          }
        }
      }
      return {
        document: updated,
        contentChanged,
        previousFileHash: existing.fileHash,
        ...(removedDocumentId !== null ? { removedDocumentId } : {}),
        ...(resolvedPdfLayout !== null ? { resolvedPdfLayout } : {}),
        ...(detachedDocumentIds.length > 0 ? { detachedDocumentIds } : {}),
      };
    },

    async openAsNewDocument(documentId) {
      const initial = require(documents, documentId, 'document');
      if (initial.pathDetachedAt) {
        throw fail(
          'invalid_graph',
          'this document is no longer linked to its previous path — choose Relink file… to locate it',
        );
      }
      const targetPath = initial.filePath;
      const initialHash = initial.fileHash;
      if (!(targetPath in files)) {
        throw fail('io', `document file is missing: ${targetPath}`);
      }
      let bytes: Uint8Array;
      try {
        bytes = await readFile(targetPath);
      } catch (err) {
        if (
          typeof err === 'object' &&
          err !== null &&
          'code' in err &&
          typeof err.code === 'string' &&
          'message' in err &&
          typeof err.message === 'string'
        ) {
          throw err;
        }
        throw fail('io', err instanceof Error ? err.message : String(err));
      }
      const newHash = hashBytes(bytes);

      // Re-read the latest document record after awaiting file I/O so concurrent
      // metadata updates are never clobbered and racing detaches/relinks are rejected (#234).
      const current = require(documents, documentId, 'document');
      if (current.pathDetachedAt) {
        throw fail(
          'invalid_graph',
          'this document is no longer linked to its previous path — choose Relink file… to locate it',
        );
      }
      if (current.filePath !== targetPath || current.fileHash !== initialHash) {
        throw fail(
          'invalid_graph',
          'the file changed on disk while confirming — please verify and try again',
        );
      }
      if (newHash === current.fileHash) {
        throw fail(
          'invalid_graph',
          'the file on disk matches this document again — no new document is needed',
        );
      }

      // Preserve the registered record's format (never re-infer from a target path
      // whose extension may differ from a symlink name, #227 / #234).
      const format = current.format;
      const fileName = targetPath.split('/').pop() ?? targetPath;
      const title = fileName.replace(/\.[^.]+$/, '') || current.title;

      const existingByHash = [...documents.values()].find(
        (doc) => doc.id !== documentId && doc.fileHash === newHash,
      );
      if (existingByHash && existingByHash.format !== format) {
        throw fail(
          'unsupported_format',
          `cannot open a ${format} file as existing ${existingByHash.format} document`,
        );
      }

      const detachedAt = monotonicNow();
      const detachedDocument: StudyDocument = {
        ...current,
        pathDetachedAt: detachedAt,
      };
      documents.set(documentId, detachedDocument);
      pendingRelinkPaths.delete(documentId);

      const additionalDetachedDocumentIds: string[] = [];
      for (const [id, doc] of documents) {
        if (
          id !== documentId &&
          id !== existingByHash?.id &&
          !doc.pathDetachedAt &&
          doc.filePath === targetPath &&
          doc.format === format
        ) {
          documents.set(id, { ...doc, pathDetachedAt: detachedAt });
          pendingRelinkPaths.delete(id);
          additionalDetachedDocumentIds.push(id);
        }
      }

      let nextDocument: StudyDocument;
      if (existingByHash) {
        nextDocument = {
          ...existingByHash,
          filePath: targetPath,
          pathDetachedAt: null,
          lastOpenedAt: monotonicNow(),
          hiddenFromRecentAt: null,
          isManagedCopy: targetPath.startsWith('/library/'),
        };
        documents.set(nextDocument.id, nextDocument);
      } else {
        const timestamp = monotonicNow();
        nextDocument = {
          id: crypto.randomUUID(),
          title,
          filePath: targetPath,
          fileHash: newHash,
          format,
          encoding: 'utf-8',
          lastCursorAnchor: null,
          lastOpenedAt: timestamp,
          createdAt: timestamp,
          lastProgress: null,
          hiddenFromRecentAt: null,
          pathDetachedAt: null,
          displayTitle: null,
          isManagedCopy: targetPath.startsWith('/library/'),
        };
        documents.set(nextDocument.id, nextDocument);
      }

      return {
        document: nextDocument,
        detachedDocument,
        ...(additionalDetachedDocumentIds.length > 0 ? { additionalDetachedDocumentIds } : {}),
      };
    },

    async getWorkspaceSession() {
      const openDocumentIds = workspaceSession.openDocumentIds.filter((id) => documents.has(id));
      const activeDocumentId =
        workspaceSession.activeDocumentId &&
        openDocumentIds.includes(workspaceSession.activeDocumentId)
          ? workspaceSession.activeDocumentId
          : (openDocumentIds.at(-1) ?? null);
      return {
        openDocumentIds,
        activeDocumentId,
        immersive: workspaceSession.immersive,
        paneLayout: { ...sanitizePaneLayout(workspaceSession.paneLayout) },
      };
    },

    async saveWorkspaceSession(session) {
      const openDocumentIds: string[] = [];
      for (const id of session.openDocumentIds) {
        if (!openDocumentIds.includes(id) && documents.has(id)) {
          openDocumentIds.push(id);
        }
      }
      const activeDocumentId =
        session.activeDocumentId && openDocumentIds.includes(session.activeDocumentId)
          ? session.activeDocumentId
          : (openDocumentIds.at(-1) ?? null);
      const paneLayout = sanitizePaneLayout(session.paneLayout);
      workspaceSession = {
        openDocumentIds,
        activeDocumentId,
        immersive: session.immersive,
        paneLayout,
      };
      return { ...workspaceSession, paneLayout: { ...paneLayout } };
    },

    async createNotebook(title) {
      const notebook: StudyNotebook = {
        id: crypto.randomUUID(),
        title,
        viewport: null,
        createdAt: now(),
      };
      notebooks.set(notebook.id, notebook);
      return notebook;
    },

    listNotebooks: async () => [...notebooks.values()],

    async saveNotebookViewport(notebookId, viewport) {
      require(notebooks, notebookId, 'notebook').viewport = viewport;
    },

    async loadNotebookGraph(notebookId) {
      return {
        notebook: require(notebooks, notebookId, 'notebook'),
        annotations: inNotebook(annotations, notebookId),
        cards: inNotebook(cards, notebookId),
        nodes: inNotebook(nodes, notebookId),
        edges: inNotebook(edges, notebookId),
      };
    },

    async exportNotebookMarkdown(notebookId) {
      const notebook = require(notebooks, notebookId, 'notebook');
      const graph = {
        notebook,
        annotations: inNotebook(annotations, notebookId),
        cards: inNotebook(cards, notebookId),
        nodes: inNotebook(nodes, notebookId),
        edges: inNotebook(edges, notebookId),
      };
      const { markdown, summary } = formatNotebookMarkdown(graph, [...documents.values()]);
      if (onExportMarkdown) {
        const proceed = onExportMarkdown(markdown, notebook.title);
        if (proceed === false) return null;
      }
      return summary;
    },

    async createExcerpt(input) {
      validateAnchor(input.anchor);
      const document = require(documents, input.documentId, 'document');
      require(notebooks, input.notebookId, 'notebook');
      if (document.format !== input.anchor.format) {
        throw fail(
          'invalid_anchor',
          `${input.anchor.format} anchor on a ${document.format} document`,
        );
      }
      if (input.expectedFileHash != null && input.expectedFileHash !== document.fileHash) {
        throw fail('invalid_anchor', 'the document changed since this selection was made');
      }
      if (input.parentNodeId) require(nodes, input.parentNodeId, 'node');
      if (!input.excerptText?.trim() && input.excerptImagePng === null) {
        throw fail('invalid_anchor', 'an excerpt needs text or a captured image');
      }
      if (input.excerptImagePng !== null && !input.excerptImagePng.startsWith(PNG_BASE64_PREFIX)) {
        throw fail('invalid_capture', 'the image is not a PNG');
      }

      const annotationId = crypto.randomUUID();
      if (input.excerptImagePng !== null) captures.set(annotationId, input.excerptImagePng);
      const locationLabel = sanitizeLocationLabel(input.locationLabel);
      const annotation: Annotation = {
        id: annotationId,
        documentId: input.documentId,
        notebookId: input.notebookId,
        anchor: input.anchor,
        excerptText: input.excerptText,
        excerptImagePath: input.excerptImagePng === null ? null : `captures/${annotationId}.png`,
        note: null,
        color: input.color,
        style: 'highlight',
        locationLabel,
        sourceFileHash: document.fileHash,
        createdAt: now(),
      };
      const card: NoteCard = {
        id: crypto.randomUUID(),
        notebookId: input.notebookId,
        title: defaultCardTitle(input.excerptText, locationLabel),
        markdownNotes: '',
        tags: [],
        annotationIds: [annotation.id],
        origin: 'excerpt',
        createdAt: now(),
      };
      const node: MindMapNode = {
        id: crypto.randomUUID(),
        notebookId: input.notebookId,
        cardId: card.id,
        parentNodeId: input.parentNodeId,
        posX: input.posX,
        posY: input.posY,
        isCollapsed: false,
        style: null,
      };
      const edge: MindMapEdge | null = input.parentNodeId
        ? {
            id: crypto.randomUUID(),
            notebookId: input.notebookId,
            sourceNodeId: input.parentNodeId,
            targetNodeId: node.id,
            label: null,
          }
        : null;

      annotations.set(annotation.id, annotation);
      cards.set(card.id, card);
      nodes.set(node.id, node);
      if (edge) edges.set(edge.id, edge);
      return { annotation, card, node, edge };
    },

    async createCard(input) {
      if (!Number.isFinite(input.posX) || !Number.isFinite(input.posY)) {
        throw fail('invalid_graph', 'node position must be finite');
      }
      const title = input.title.trim();
      if (!title) {
        throw fail('invalid_graph', 'card title cannot be empty');
      }
      require(notebooks, input.notebookId, 'notebook');
      if (input.parentNodeId) {
        const parent = require(nodes, input.parentNodeId, 'node');
        if (parent.notebookId !== input.notebookId) {
          throw fail('invalid_graph', `node ${input.parentNodeId} belongs to another notebook`);
        }
      }

      const card: NoteCard = {
        id: crypto.randomUUID(),
        notebookId: input.notebookId,
        title,
        markdownNotes: '',
        tags: [],
        annotationIds: [],
        origin: 'own',
        createdAt: now(),
      };
      const node: MindMapNode = {
        id: crypto.randomUUID(),
        notebookId: input.notebookId,
        cardId: card.id,
        parentNodeId: input.parentNodeId,
        posX: input.posX,
        posY: input.posY,
        isCollapsed: false,
        style: null,
      };
      const edge: MindMapEdge | null = input.parentNodeId
        ? {
            id: crypto.randomUUID(),
            notebookId: input.notebookId,
            sourceNodeId: input.parentNodeId,
            targetNodeId: node.id,
            label: null,
          }
        : null;

      cards.set(card.id, card);
      nodes.set(node.id, node);
      if (edge) edges.set(edge.id, edge);
      return { card, node, edge };
    },

    async createCardForAnnotation(input) {
      if (!Number.isFinite(input.posX) || !Number.isFinite(input.posY)) {
        throw fail('invalid_graph', 'node position must be finite');
      }
      require(notebooks, input.notebookId, 'notebook');
      const annotation = require(annotations, input.annotationId, 'annotation');
      if (annotation.notebookId !== input.notebookId) {
        throw fail('invalid_graph', `annotation ${input.annotationId} belongs to another notebook`);
      }
      for (const existingCard of cards.values()) {
        if (existingCard.annotationIds.includes(annotation.id)) {
          throw fail('invalid_graph', `annotation ${input.annotationId} already backs a card`);
        }
      }
      if (input.parentNodeId) {
        const parent = require(nodes, input.parentNodeId, 'node');
        if (parent.notebookId !== input.notebookId) {
          throw fail('invalid_graph', `node ${input.parentNodeId} belongs to another notebook`);
        }
      }

      const card: NoteCard = {
        id: crypto.randomUUID(),
        notebookId: input.notebookId,
        title: defaultCardTitleForAnnotation(annotation),
        markdownNotes: annotation.note?.trim() ?? '',
        tags: [],
        annotationIds: [annotation.id],
        origin: 'excerpt',
        createdAt: now(),
      };
      const node: MindMapNode = {
        id: crypto.randomUUID(),
        notebookId: input.notebookId,
        cardId: card.id,
        parentNodeId: input.parentNodeId,
        posX: input.posX,
        posY: input.posY,
        isCollapsed: false,
        style: null,
      };
      const edge: MindMapEdge | null = input.parentNodeId
        ? {
            id: crypto.randomUUID(),
            notebookId: input.notebookId,
            sourceNodeId: input.parentNodeId,
            targetNodeId: node.id,
            label: null,
          }
        : null;

      cards.set(card.id, card);
      nodes.set(node.id, node);
      if (edge) edges.set(edge.id, edge);
      return { card, node, edge };
    },

    async createAnnotation(input) {
      validateAnchor(input.anchor);
      const document = require(documents, input.documentId, 'document');
      require(notebooks, input.notebookId, 'notebook');
      if (document.format !== input.anchor.format) {
        throw fail(
          'invalid_anchor',
          `${input.anchor.format} anchor on a ${document.format} document`,
        );
      }
      if (input.expectedFileHash != null && input.expectedFileHash !== document.fileHash) {
        throw fail('invalid_anchor', 'the document changed since this selection was made');
      }
      if (!input.color.trim()) {
        throw fail('invalid_anchor', 'an annotation needs a highlight color');
      }
      checkAnnotationStyle(input.style);
      const trimmedNote = input.note?.trim() || null;
      if (!input.excerptText?.trim() && input.excerptImagePng === null && trimmedNote === null) {
        throw fail(
          'invalid_anchor',
          'an annotation needs selected text, a note, or a captured image',
        );
      }
      if (input.excerptImagePng !== null && !input.excerptImagePng.startsWith(PNG_BASE64_PREFIX)) {
        throw fail('invalid_capture', 'the image is not a PNG');
      }

      const annotationId = crypto.randomUUID();
      if (input.excerptImagePng !== null) captures.set(annotationId, input.excerptImagePng);
      const annotation: Annotation = {
        id: annotationId,
        documentId: input.documentId,
        notebookId: input.notebookId,
        anchor: input.anchor,
        excerptText: input.excerptText,
        excerptImagePath: input.excerptImagePng === null ? null : `captures/${annotationId}.png`,
        note: trimmedNote,
        color: input.color.trim(),
        style: input.style,
        locationLabel: sanitizeLocationLabel(input.locationLabel),
        sourceFileHash: document.fileHash,
        createdAt: now(),
      };
      annotations.set(annotation.id, annotation);
      return annotation;
    },

    async updateAnnotation(annotationId, patch) {
      const existing = require(annotations, annotationId, 'annotation');
      if (patch.color !== null && !patch.color.trim()) {
        throw fail('invalid_anchor', 'an annotation needs a highlight color');
      }
      if (patch.style != null) checkAnnotationStyle(patch.style);
      const updated: Annotation = {
        ...existing,
        note: patch.note !== null ? patch.note.trim() || null : (existing.note ?? null),
        color: patch.color !== null ? patch.color.trim() : existing.color,
        style: patch.style ?? existing.style,
      };
      annotations.set(annotationId, updated);
      return updated;
    },

    async reanchorAnnotation(input) {
      validateAnchor(input.anchor);
      const existing = require(annotations, input.annotationId, 'annotation');
      const document = require(documents, existing.documentId, 'document');
      if (document.format !== input.anchor.format) {
        throw fail(
          'invalid_anchor',
          `${input.anchor.format} anchor on a ${document.format} document`,
        );
      }
      if (input.expectedFileHash !== document.fileHash) {
        throw fail('invalid_anchor', 'the document changed since this selection was made');
      }
      if (input.excerptText != null && input.excerptText.trim() === '') {
        throw fail('invalid_anchor', 're-anchored excerpt text cannot be blank');
      }
      const updated: Annotation = {
        ...existing,
        anchor: input.anchor,
        locationLabel: sanitizeLocationLabel(input.locationLabel),
        sourceFileHash: document.fileHash,
        ...(input.excerptText != null ? { excerptText: input.excerptText } : {}),
      };
      annotations.set(input.annotationId, updated);
      return updated;
    },

    async deleteAnnotation(annotationId) {
      const annotation = require(annotations, annotationId, 'annotation');
      annotations.delete(annotationId);
      const cardIds: string[] = [];
      for (const [cardId, card] of cards) {
        if (card.annotationIds.includes(annotationId)) {
          cardIds.push(cardId);
          cards.set(cardId, {
            ...card,
            annotationIds: card.annotationIds.filter((id) => id !== annotationId),
          });
        }
      }
      // Kept, capture included, so Undo restores exactly what was deleted.
      deletedAnnotations.set(annotationId, { annotation, cardIds: cardIds.sort() });
    },

    async restoreAnnotation(annotationId) {
      const {
        annotation,
        cardIds,
      } = require(deletedAnnotations, annotationId, 'deleted annotation');
      deletedAnnotations.delete(annotationId);
      annotations.set(annotationId, annotation);
      const restoredCards = cardIds.flatMap((cardId) => {
        const card = cards.get(cardId);
        if (!card) return [];
        // Core lists a card's annotations by creation time, then id.
        const annotationIds = [...card.annotationIds, annotationId]
          .flatMap((id) => {
            const linked = annotations.get(id);
            return linked ? [linked] : [];
          })
          .sort(
            (a, b) =>
              a.createdAt.localeCompare(b.createdAt) || (a.id < b.id ? -1 : a.id > b.id ? 1 : 0),
          )
          .map((linked) => linked.id);
        const restored: NoteCard = { ...card, annotationIds };
        cards.set(cardId, restored);
        return [restored];
      });
      return { annotation, cards: restoredCards };
    },

    async updateCard(cardId, patch) {
      const card = require(cards, cardId, 'card');
      const updated: NoteCard = {
        ...card,
        title: patch.title ?? card.title,
        markdownNotes: patch.markdownNotes ?? card.markdownNotes,
        tags: patch.tags ?? card.tags,
      };
      cards.set(cardId, updated);
      return updated;
    },

    async deleteCard(cardId): Promise<DeletedCard> {
      const card = require(cards, cardId, 'card');
      // Capture both active and soft-deleted annotation links so Undo works across both.
      const rawAnnotationIds = new Set(card.annotationIds);
      for (const [annId, deleted] of deletedAnnotations) {
        if (deleted.cardIds.includes(cardId)) rawAnnotationIds.add(annId);
      }

      const cardNodes = [...nodes.values()]
        .filter((node) => node.cardId === cardId)
        .sort((a, b) => (a.id < b.id ? -1 : a.id > b.id ? 1 : 0))
        .map((node) => ({ ...node }));
      const nodeIds = cardNodes.map((node) => node.id);
      const nodeIdSet = new Set(nodeIds);

      const childParentLinks: Array<[string, string]> = [];
      const rerootedChildNodeIds: string[] = [];
      for (const candidate of nodes.values()) {
        if (candidate.parentNodeId !== null && nodeIdSet.has(candidate.parentNodeId)) {
          childParentLinks.push([candidate.id, candidate.parentNodeId]);
          if (!nodeIdSet.has(candidate.id)) {
            rerootedChildNodeIds.push(candidate.id);
          }
        }
      }
      rerootedChildNodeIds.sort();

      const connectedEdges = [...edges.values()]
        .filter((edge) => nodeIdSet.has(edge.sourceNodeId) || nodeIdSet.has(edge.targetNodeId))
        .sort((a, b) => (a.id < b.id ? -1 : a.id > b.id ? 1 : 0))
        .map((edge) => ({ ...edge }));
      const edgeIds = connectedEdges.map((edge) => edge.id);

      deletedCards.set(cardId, {
        card: { ...card, tags: [...card.tags], annotationIds: [...card.annotationIds] },
        rawAnnotationIds: [...rawAnnotationIds].sort(),
        nodes: cardNodes,
        edges: connectedEdges,
        childParentLinks,
      });

      cards.delete(cardId);
      for (const nodeId of nodeIds) nodes.delete(nodeId);
      for (const childId of rerootedChildNodeIds) {
        const child = nodes.get(childId);
        if (child) nodes.set(childId, { ...child, parentNodeId: null });
      }
      for (const edgeId of edgeIds) edges.delete(edgeId);

      return { cardId, nodeIds, edgeIds, rerootedChildNodeIds };
    },

    async restoreCard(cardId): Promise<RestoredCard> {
      const snapshot = require(deletedCards, cardId, 'deleted card');
      require(notebooks, snapshot.card.notebookId, 'notebook');
      deletedCards.delete(cardId);

      const activeAnnotationIds = snapshot.rawAnnotationIds
        .flatMap((id) => {
          const linked = annotations.get(id);
          return linked ? [linked] : [];
        })
        .sort(
          (a, b) =>
            a.createdAt.localeCompare(b.createdAt) || (a.id < b.id ? -1 : a.id > b.id ? 1 : 0),
        )
        .map((linked) => linked.id);
      const restoredCard: NoteCard = {
        ...snapshot.card,
        tags: [...snapshot.card.tags],
        annotationIds: activeAnnotationIds,
      };
      cards.set(cardId, restoredCard);

      // Re-link any still-soft-deleted annotations so undoing them later finds this card.
      for (const annId of snapshot.rawAnnotationIds) {
        const deletedAnn = deletedAnnotations.get(annId);
        if (deletedAnn && !deletedAnn.cardIds.includes(cardId)) {
          deletedAnn.cardIds = [...deletedAnn.cardIds, cardId].sort();
        }
      }

      for (const node of snapshot.nodes) {
        nodes.set(node.id, { ...node, parentNodeId: null });
      }
      const restoredNodes: MindMapNode[] = [];
      for (const node of snapshot.nodes) {
        const parentNodeId =
          node.parentNodeId !== null && nodes.has(node.parentNodeId) ? node.parentNodeId : null;
        const restored = { ...node, parentNodeId };
        nodes.set(node.id, restored);
        restoredNodes.push(restored);
      }

      const reparentedChildren: MindMapNode[] = [];
      for (const [childId, parentId] of snapshot.childParentLinks) {
        const child = nodes.get(childId);
        if (child && child.parentNodeId === null && nodes.has(parentId)) {
          const updated = { ...child, parentNodeId: parentId };
          nodes.set(childId, updated);
          reparentedChildren.push(updated);
        }
      }

      const restoredEdges: MindMapEdge[] = [];
      for (const edge of snapshot.edges) {
        if (!nodes.has(edge.sourceNodeId) || !nodes.has(edge.targetNodeId)) continue;
        const duplicate = [...edges.values()].some(
          (existing) =>
            existing.id === edge.id ||
            (existing.sourceNodeId === edge.sourceNodeId &&
              existing.targetNodeId === edge.targetNodeId),
        );
        if (!duplicate) {
          const copy = { ...edge };
          edges.set(copy.id, copy);
          restoredEdges.push(copy);
        }
      }

      return {
        card: restoredCard,
        nodes: restoredNodes,
        edges: restoredEdges,
        reparentedChildren,
      };
    },

    async updateNodeLayout(nodeId, patch) {
      const target = require(nodes, nodeId, 'node');
      if (pauseNodeLayoutNext) {
        pauseNodeLayoutNext = false;
        await new Promise<void>((resolve) => {
          pendingNodeLayoutWaiter = () => {
            pendingNodeLayoutWaiter = null;
            resolve();
          };
        });
      }
      Object.assign(target, patch);
      nodeLayoutWrites.push({
        nodeId,
        posX: patch.posX,
        posY: patch.posY,
        isCollapsed: patch.isCollapsed,
      });
    },

    async createEdge(notebookId, sourceNodeId, targetNodeId, label) {
      if (sourceNodeId === targetNodeId) {
        throw fail('invalid_graph', 'a node cannot link to itself');
      }
      require(nodes, sourceNodeId, 'node');
      require(nodes, targetNodeId, 'node');
      const duplicate = [...edges.values()].some(
        (edge) => edge.sourceNodeId === sourceNodeId && edge.targetNodeId === targetNodeId,
      );
      if (duplicate) throw fail('database', 'these nodes are already linked');
      const edge: MindMapEdge = {
        id: crypto.randomUUID(),
        notebookId,
        sourceNodeId,
        targetNodeId,
        label,
      };
      edges.set(edge.id, edge);
      return edge;
    },

    async deleteEdge(edgeId): Promise<DeletedEdge> {
      const edge = require(edges, edgeId, 'edge');
      const targetNode = nodes.get(edge.targetNodeId);
      const clearedParent =
        targetNode !== undefined && targetNode.parentNodeId === edge.sourceNodeId;
      if (clearedParent && targetNode) {
        nodes.set(targetNode.id, { ...targetNode, parentNodeId: null });
      }
      deletedEdges.set(edgeId, { edge: { ...edge }, clearedParent });
      edges.delete(edgeId);
      return {
        edgeId: edge.id,
        unnestedNodeId: clearedParent ? edge.targetNodeId : null,
      };
    },

    async restoreEdge(edgeId): Promise<RestoredEdge> {
      const snapshot = require(deletedEdges, edgeId, 'deleted edge');
      require(notebooks, snapshot.edge.notebookId, 'notebook');
      const source = require(nodes, snapshot.edge.sourceNodeId, 'node');
      const target = require(nodes, snapshot.edge.targetNodeId, 'node');
      if (
        source.notebookId !== snapshot.edge.notebookId ||
        target.notebookId !== snapshot.edge.notebookId
      ) {
        throw fail('invalid_graph', 'edge endpoint belongs to another notebook');
      }
      const existingEdge = [...edges.values()].find(
        (existing) =>
          existing.sourceNodeId === snapshot.edge.sourceNodeId &&
          existing.targetNodeId === snapshot.edge.targetNodeId,
      );
      const retainedEdge: MindMapEdge = existingEdge ? { ...existingEdge } : { ...snapshot.edge };
      if (!existingEdge) {
        edges.set(retainedEdge.id, retainedEdge);
      }

      let reparentedNode: MindMapNode | null = null;
      if (snapshot.clearedParent && target.parentNodeId === null) {
        const updated: MindMapNode = { ...target, parentNodeId: snapshot.edge.sourceNodeId };
        nodes.set(updated.id, updated);
        reparentedNode = { ...updated };
      }

      deletedEdges.delete(edgeId);
      return { edge: retainedEdge, reparentedNode };
    },

    async captureUrl(annotationId) {
      require(annotations, annotationId, 'annotation');
      const png = captures.get(annotationId);
      return png === undefined ? null : `data:image/png;base64,${png}`;
    },

    async getReadingPreferences() {
      return { ...readingPreferences };
    },

    async saveReadingPreferences(preferences) {
      if (
        !Number.isInteger(preferences.fontSize) ||
        preferences.fontSize < 75 ||
        preferences.fontSize > 200
      ) {
        throw fail('invalid_preferences', 'fontSize must be between 75 and 200');
      }
      if (
        !Number.isFinite(preferences.lineSpacing) ||
        preferences.lineSpacing < 1.2 ||
        preferences.lineSpacing > 2.4
      ) {
        throw fail('invalid_preferences', 'lineSpacing must be between 1.2 and 2.4');
      }
      if (!['standard', 'wide', 'full'].includes(preferences.pageWidth)) {
        throw fail('invalid_preferences', 'pageWidth must be standard, wide, or full');
      }
      if (!['none', 'slide', 'fade', 'curl', 'stack'].includes(preferences.pageTransition)) {
        throw fail(
          'invalid_preferences',
          'pageTransition must be none, slide, fade, curl, or stack',
        );
      }
      const scrollPageTransition = preferences.scrollPageTransition ?? null;
      if (
        scrollPageTransition !== null &&
        scrollPageTransition !== 'none' &&
        scrollPageTransition !== 'fade'
      ) {
        throw fail('invalid_preferences', 'scrollPageTransition must be none, fade, or null');
      }
      const wheelSensitivity =
        preferences.wheelSensitivity ?? DEFAULT_READING_PREFERENCES.wheelSensitivity;
      if (
        !Number.isInteger(wheelSensitivity) ||
        wheelSensitivity < MIN_WHEEL_SENSITIVITY ||
        wheelSensitivity > MAX_WHEEL_SENSITIVITY
      ) {
        throw fail(
          'invalid_preferences',
          `wheelSensitivity must be between ${MIN_WHEEL_SENSITIVITY} and ${MAX_WHEEL_SENSITIVITY}`,
        );
      }
      const epubBilingualView =
        preferences.epubBilingualView ?? DEFAULT_READING_PREFERENCES.epubBilingualView;
      if (!['both', 'original', 'translation'].includes(epubBilingualView)) {
        throw fail(
          'invalid_preferences',
          'epubBilingualView must be both, original, or translation',
        );
      }
      readingPreferences = {
        ...preferences,
        scrollPageTransition,
        wheelSensitivity,
        epubBilingualView,
      };
      return { ...readingPreferences };
    },

    async getPdfLayout(documentId) {
      requirePdf(documentId);
      const own = pdfLayouts.get(documentId);
      if (own) return { ...own };
      const latest = [...pdfLayouts.values()].at(-1);
      // Display and zoom carry over; rotation and the cover page belong to one file.
      const layout: PdfLayout = latest
        ? {
            ...DEFAULT_PDF_LAYOUT,
            displayMode: latest.displayMode,
            zoomMode: latest.zoomMode,
            scale: latest.scale,
          }
        : { ...DEFAULT_PDF_LAYOUT };
      // Core pins the starting layout on first read, so it stops following later saves.
      pdfLayouts.set(documentId, layout);
      return { ...layout };
    },

    async savePdfLayout(documentId, layout) {
      // Core rejects an unknown mode while deserializing the request.
      if (!PDF_DISPLAY_MODES.includes(layout.displayMode)) {
        throw fail('json', `unknown display mode: ${layout.displayMode}`);
      }
      if (!PDF_ZOOM_MODES.includes(layout.zoomMode)) {
        throw fail('json', `unknown zoom mode: ${layout.zoomMode}`);
      }
      if (!Number.isFinite(layout.scale) || layout.scale < 0.25 || layout.scale > 4) {
        throw fail('invalid_layout', 'scale must be between 0.25 and 4');
      }
      if (![0, 90, 180, 270].includes(layout.rotation)) {
        throw fail('invalid_layout', 'rotation must be 0, 90, 180, or 270');
      }
      requirePdf(documentId);
      const saved: PdfLayout = {
        displayMode: layout.displayMode,
        zoomMode: layout.zoomMode,
        scale: layout.scale,
        rotation: layout.rotation,
        coverPageAlone: layout.coverPageAlone,
      };
      pdfLayouts.delete(documentId);
      pdfLayouts.set(documentId, saved);
      return { ...saved };
    },

    listBookmarks: async () => [...bookmarks.values()],

    async createBookmark(input) {
      validateAnchor(input.anchor);
      const document = require(documents, input.documentId, 'document');
      if (document.format !== input.anchor.format) {
        throw fail(
          'invalid_anchor',
          `${input.anchor.format} anchor on a ${document.format} document`,
        );
      }
      if (input.expectedFileHash != null && input.expectedFileHash !== document.fileHash) {
        throw fail('invalid_anchor', 'the document changed since this selection was made');
      }
      bookmarkMutationCount += 1;
      const firstLine = input.label
        ?.split('\n')
        .map((line) => line.trim())
        .find((line) => line.length > 0);
      const label = firstLine
        ? firstLine.length <= 80
          ? firstLine
          : `${firstLine.slice(0, 79)}…`
        : defaultBookmarkLabel(input.anchor);
      const key = bookmarkLocationKey(input.anchor);
      const existing = [...bookmarks.values()].find(
        (candidate) =>
          candidate.documentId === input.documentId &&
          bookmarkLocationKey(candidate.anchor) === key &&
          (candidate.sourceFileHash ?? '') === document.fileHash,
      );
      if (existing) {
        const updated: Bookmark = {
          ...existing,
          anchor: input.anchor,
          label,
          sourceFileHash: document.fileHash,
        };
        bookmarks.set(updated.id, updated);
        return updated;
      }
      const bookmark: Bookmark = {
        id: crypto.randomUUID(),
        documentId: input.documentId,
        anchor: input.anchor,
        label,
        sourceFileHash: document.fileHash,
        createdAt: now(),
      };
      bookmarks.set(bookmark.id, bookmark);
      return bookmark;
    },

    async deleteBookmark(bookmarkId) {
      const existing = require(bookmarks, bookmarkId, 'bookmark');
      bookmarkMutationCount += 1;
      bookmarks.delete(bookmarkId);
      deletedBookmarks.set(bookmarkId, { ...existing });
    },

    async restoreBookmark(bookmarkId) {
      const snapshot = deletedBookmarks.get(bookmarkId);
      if (!snapshot) throw fail('not_found', `deleted bookmark not found: ${bookmarkId}`);
      const key = bookmarkLocationKey(snapshot.anchor);
      const hashKey = snapshot.sourceFileHash ?? '';
      const hasConflict = [...bookmarks.values()].some(
        (candidate) =>
          candidate.documentId === snapshot.documentId &&
          bookmarkLocationKey(candidate.anchor) === key &&
          (candidate.sourceFileHash ?? '') === hashKey &&
          candidate.id !== snapshot.id,
      );
      if (hasConflict) {
        throw fail(
          'invalid_graph',
          'a bookmark already exists at this location for the same document version',
        );
      }
      bookmarkMutationCount += 1;
      deletedBookmarks.delete(bookmarkId);
      const restored = { ...snapshot };
      bookmarks.set(restored.id, restored);
      return restored;
    },

    // A browser has no native menu, though preview tests can trigger menu choices.
    onMenuCommand(listener) {
      menuListeners.add(listener);
      return () => {
        menuListeners.delete(listener);
      };
    },
    setMenuItemStates: async (states) => {
      for (const entry of states) {
        menuItemStates[entry.id] = {
          enabled: entry.enabled,
          ...(entry.title !== undefined ? { title: entry.title } : {}),
        };
      }
    },
    // The page's Fullscreen API stands in for the window's in the browser preview.
    isFullscreen: async () => globalThis.document?.fullscreenElement != null,
    async setFullscreen(fullscreen) {
      const page = globalThis.document;
      if (!page) return;
      if (fullscreen && !page.fullscreenElement) {
        await page.documentElement.requestFullscreen?.();
      } else if (!fullscreen && page.fullscreenElement) {
        await page.exitFullscreen?.();
      }
    },
    onFullscreenChange(listener) {
      const page = globalThis.document;
      if (!page) return () => undefined;
      const onChange = () => listener(page.fullscreenElement != null);
      page.addEventListener('fullscreenchange', onChange);
      return () => page.removeEventListener('fullscreenchange', onChange);
    },
    onBeforeClose(listener) {
      beforeCloseListeners.add(listener);
      return () => {
        beforeCloseListeners.delete(listener);
      };
    },

    loadDocumentSource: async (document) => {
      const liveDoc = documents.get(document.id);
      if (document.pathDetachedAt || liveDoc?.pathDetachedAt) {
        throw fail('io', `document is detached from its previous path: ${document.filePath}`);
      }
      if (
        liveDoc &&
        (liveDoc.filePath !== document.filePath || liveDoc.fileHash !== document.fileHash)
      ) {
        throw fail('io', `document source changed for ${document.id}`);
      }
      return {
        kind: 'bytes',
        bytes: await readFile(liveDoc ? liveDoc.filePath : document.filePath),
      };
    },

    async readTextStream(documentId, encoding, onChunk, signal) {
      const document = require(documents, documentId, 'document');
      if (document.pathDetachedAt) {
        throw fail('io', `document is detached from its previous path: ${document.filePath}`);
      }
      if (encoding !== null && !/^\s*utf-?8\s*$/i.test(encoding)) {
        throw fail('unsupported_encoding', `unsupported text encoding: ${encoding}`);
      }
      if (signal?.aborted) return 0;
      const bytes = await readFile(document.filePath);
      if (signal?.aborted) return 0;
      return streamUtf8Lossy(bytes, chunkBytes, onChunk, signal);
    },

    async openTextWindowSession(documentId, encoding, signal) {
      const document = require(documents, documentId, 'document');
      if (document.pathDetachedAt) {
        throw fail('io', `document is detached from its previous path: ${document.filePath}`);
      }
      if (signal?.aborted) throw fail('stream_cancelled', 'stream cancelled by consumer');
      const bytes = await readFile(document.filePath);
      if (signal?.aborted) throw fail('stream_cancelled', 'stream cancelled by consumer');
      if (bytes.length <= currentLargeTextThresholdBytes) return null;
      if (encoding !== null && !/^\s*utf-?8\s*$/i.test(encoding)) {
        throw fail('unsupported_encoding', `unsupported text encoding: ${encoding}`);
      }
      const versionHash = hashBytes(bytes);
      if (
        document.fileHash !== versionHash &&
        document.fileHash !== `memory:${document.filePath}`
      ) {
        throw fail('source_changed', 'source file hash does not match registered document');
      }

      const model = new TxtTextModel();
      await streamUtf8Lossy(bytes, chunkBytes, (chunk) => model.append(chunk), signal);
      if (signal?.aborted) throw fail('stream_cancelled', 'stream cancelled by consumer');

      const hasBom =
        bytes.length >= 3 && bytes[0] === 0xef && bytes[1] === 0xbb && bytes[2] === 0xbf;
      const sessionId = `mem-txt-win-${crypto.randomUUID()}`;
      textWindowSessions.set(sessionId, {
        filePath: document.filePath,
        versionHash,
        model,
        totalBytes: bytes.length,
        hasBom,
      });

      const lastRow = Math.max(model.rowCount - 1, 0);
      const lastLine = model.cursorAnchorForRow(lastRow)?.lineIndex ?? 0;
      return {
        sessionId,
        encoding: 'utf-8',
        totalBytes: bytes.length,
        totalRows: model.rowCount,
        totalLines: lastLine + 1,
        hadReplacements: model.hadReplacements,
        headings: model.headings.map((h) => ({
          row: h.row,
          startByte: h.startByte,
          label: h.label,
          level: h.level,
          joined: h.joined,
        })),
      };
    },

    async readTextWindow(sessionId, startRow, rowCount) {
      const session = await requireWindowSession(sessionId);
      const { model, hasBom } = session;
      const clampedStart = Math.max(0, Math.min(startRow, model.rowCount));
      const endRow = Math.min(clampedStart + Math.max(0, rowCount), model.rowCount);
      const rows: TextWindowRow[] = [];
      const encoder = new TextEncoder();

      let curByte =
        clampedStart === 0 ? (hasBom ? 3 : 0) : model.sourceOffsetAt(model.rowStart(clampedStart));
      let curLine =
        clampedStart === 0 ? 0 : (model.cursorAnchorForRow(clampedStart)?.lineIndex ?? 0);

      for (let rowIndex = clampedStart; rowIndex < endRow; rowIndex += 1) {
        const startUnit = model.rowStart(rowIndex);
        const nextRowUnit = model.rowStart(rowIndex + 1);
        const raw = model.slice(startUnit, nextRowUnit);
        const hasNewline = raw.endsWith('\n');
        const text = hasNewline ? raw.slice(0, raw.endsWith('\r\n') ? -2 : -1) : raw;
        const startByteOffset = rowIndex === 0 && hasBom ? 0 : curByte;
        const lineIndex = nextRowUnit > startUnit ? curLine : Math.max(0, curLine - 1);
        const sourceSpans: SourceSpan[] = [];
        let rowHadReplacements = false;
        if (rowIndex === 0 && hasBom) {
          sourceSpans.push({ textOffset: 0, textLen: 0, sourceLen: 3 });
        }
        let endByteOffset: number;
        if (!model.hadReplacements || !text.includes('\uFFFD')) {
          endByteOffset = curByte + encoder.encode(raw).length;
        } else {
          endByteOffset = model.sourceOffsetAt(nextRowUnit);
          let utf8Offset = 0;
          let unitPos = 0;
          while (unitPos < text.length) {
            const cp = text.codePointAt(unitPos) ?? 0;
            const unitLen = cp > 0xffff ? 2 : 1;
            const ch = text.slice(unitPos, unitPos + unitLen);
            const chUtf8 = encoder.encode(ch).length;
            if (ch === '\uFFFD') {
              const b0 = model.sourceOffsetAt(startUnit + unitPos);
              const b1 = model.sourceOffsetAt(startUnit + unitPos + unitLen);
              const srcLen = b1 - b0;
              if (srcLen !== chUtf8) {
                sourceSpans.push({ textOffset: utf8Offset, textLen: chUtf8, sourceLen: srcLen });
                rowHadReplacements = true;
              }
            }
            utf8Offset += chUtf8;
            unitPos += unitLen;
          }
        }
        rows.push({
          rowIndex,
          lineIndex,
          startByteOffset,
          endByteOffset,
          text,
          hadReplacements: rowHadReplacements,
          sourceSpans,
        });
        curByte = endByteOffset;
        if (hasNewline) curLine += 1;
      }
      return { startRow: clampedStart, totalRows: model.rowCount, rows };
    },

    async resolveTextWindowOffset(sessionId, byteOffset) {
      const session = await requireWindowSession(sessionId);
      const { model } = session;
      const clamped = Math.max(0, Math.min(byteOffset, model.loadedBytes));
      const unit = model.unitAtSourceOffset(clamped, 'down') ?? 0;
      const rowIndex = model.rowAtUnit(unit);
      const anchor = model.cursorAnchorForRow(rowIndex);
      return {
        rowIndex,
        lineIndex: anchor?.lineIndex ?? 0,
        startByteOffset: model.sourceOffsetAt(model.rowStart(rowIndex)),
        endByteOffset: model.sourceOffsetAt(model.rowStart(rowIndex + 1)),
      };
    },

    async readTextWindowSlice(sessionId, startByte, endByte) {
      const session = await requireWindowSession(sessionId);
      const { model, totalBytes } = session;
      if (startByte > endByte || endByte > totalBytes) {
        throw fail(
          'invalid_anchor',
          `byte slice ${startByte}..${endByte} is out of bounds (total ${totalBytes})`,
        );
      }
      const requested = endByte - startByte;
      if (requested > 64 * 1024) {
        throw fail(
          'text_slice_limit_exceeded',
          `requested text slice (${requested} bytes) exceeds maximum (${64 * 1024} bytes)`,
        );
      }
      if (requested === 0) return '';
      const startUnit = model.unitAtSourceOffset(startByte, 'down');
      const endUnit = model.unitAtSourceOffset(endByte, 'up');
      if (startUnit === null || endUnit === null || endUnit <= startUnit) return '';
      return model.slice(startUnit, endUnit);
    },

    async searchTextWindow(sessionId, query, options, signal) {
      const session = await requireWindowSession(sessionId);
      if (signal?.aborted) return { matches: [], truncated: false };
      const limit = options.maxMatches ?? 2000;
      const all = session.model.search(query, {
        caseSensitive: options.caseSensitive,
        wholeWord: options.wholeWord,
        matchDiacritics: options.matchDiacritics,
      });
      const truncated = all.length > limit;
      return {
        matches: all.slice(0, limit).map((m) => ({
          id: m.id,
          anchor: m.anchor,
          rowIndex: m.rowIndex,
          lineNumber: m.lineNumber,
          locationLabel: m.locationLabel,
          contextBefore: m.contextBefore,
          matchText: m.matchText,
          contextAfter: m.contextAfter,
        })),
        truncated,
      };
    },

    async closeTextWindowSession(sessionId) {
      return textWindowSessions.delete(sessionId);
    },

    ...lanAdapter,
  };

  return {
    backend,
    emitMenuCommand(commandId: CommandId) {
      for (const listener of [...menuListeners]) {
        listener(commandId);
      }
    },
    lan: lanController,
    getMenuItemStates() {
      const copy: MemoryMenuItemStateMap = {};
      for (const [id, state] of Object.entries(menuItemStates)) {
        copy[id] = { ...state };
      }
      return copy;
    },
    getHostStats() {
      return {
        pickDocumentCount,
        updateCursorCount,
        bookmarkMutationCount,
        pendingCursorWrite: pendingCursorWaiter !== null,
      };
    },
    listLocalBookmarks(documentId) {
      const entries = [...bookmarks.values()];
      return (documentId ? entries.filter((b) => b.documentId === documentId) : entries).map(
        (b) => ({
          ...b,
          anchor: { ...b.anchor },
        }),
      );
    },
    getNodeLayoutWrites() {
      return nodeLayoutWrites.map((entry) => ({ ...entry }));
    },
    pauseNextNodeLayoutWrite() {
      pauseNodeLayoutNext = true;
    },
    releasePausedNodeLayoutWrite() {
      pendingNodeLayoutWaiter?.();
    },
    hasPausedNodeLayoutWrite() {
      return pendingNodeLayoutWaiter !== null;
    },
    async triggerBeforeClose() {
      await Promise.all([...beforeCloseListeners].map((listener) => listener()));
    },
    pauseNextCursorWrite() {
      pauseCursorNext = true;
    },
    releasePausedCursorWrite() {
      pendingCursorWaiter?.();
    },
    setLargeTextThresholdBytes(bytes: number) {
      currentLargeTextThresholdBytes = bytes;
    },
  };
}
