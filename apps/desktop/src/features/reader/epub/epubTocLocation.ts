import { BILINGUAL_ATTR, type BilingualVisibility, findHiddenBilingualAncestor } from './bilingual';
import {
  BilingualBreakdownAccumulator,
  diffBilingualBreakdowns,
  forEachReadableText,
  type SectionBilingualBreakdown,
  TextCounter,
} from './textWeights';

export interface EpubTocItem {
  id: string;
  label: string;
  href: string;
  children: readonly EpubTocItem[];
}

const cleanChapterPath = (href: string): string =>
  (href.split('#')[0] ?? '').replace(/^(\.\/|\/)+/, '');

/** Whether two hrefs name the same chapter file, ignoring fragments and relative prefixes. */
export function sameChapter(a: string, b: string): boolean {
  const left = cleanChapterPath(a);
  const right = cleanChapterPath(b);
  return (
    left !== '' &&
    right !== '' &&
    (left === right || left.endsWith(`/${right}`) || right.endsWith(`/${left}`))
  );
}

export function flattenToc(items: readonly EpubTocItem[]): EpubTocItem[] {
  return items.flatMap((item) => [item, ...flattenToc(item.children)]);
}

const CN_NUM = '[一二三四五六七八九十百千万〇零\\d]+';
const CONTAINER_LABEL_RE = new RegExp(
  `^(?:part|volume|vol\\.?|book|act)\\b|第\\s*${CN_NUM}\\s*[卷部篇册辑]|^(?:卷|部|篇)\\s*${CN_NUM}`,
  'i',
);
const CHAPTER_LABEL_RE = new RegExp(
  `^(?:chapter|ch\\.?|chap\\.?)\\b|第\\s*${CN_NUM}\\s*[章回话幕]|^(?:章|回)\\s*${CN_NUM}`,
  'i',
);
const SUBSECTION_LABEL_RE = new RegExp(
  `^(?:section|sec\\.?|subsection|subsec\\.?|§)\\b|^\\d+\\.\\d+(?:\\.\\d+)*\\b|第\\s*${CN_NUM}(?:\\.\\d+)*\\s*小?节|^小?节\\s*${CN_NUM}(?:\\.\\d+)*`,
  'i',
);

function hasLinkedDescendants(item: EpubTocItem): boolean {
  return flattenToc(item.children).some((child) => child.href.trim().length > 0);
}

function hasCrossFileDescendant(item: EpubTocItem): boolean {
  if (item.href.trim().length === 0) return false;
  return flattenToc(item.children).some(
    (child) => child.href.trim().length > 0 && !sameChapter(child.href, item.href),
  );
}

function hasSameFileDescendant(item: EpubTocItem): boolean {
  if (item.href.trim().length === 0) return false;
  return flattenToc(item.children).some(
    (child) => child.href.trim().length > 0 && sameChapter(child.href, item.href),
  );
}

function hasGrandchildren(item: EpubTocItem): boolean {
  return item.children.some((child) => hasLinkedDescendants(child));
}

function sameTocTarget(a: string, b: string): boolean {
  return sameChapter(a, b) && (extractFragment(a) ?? '') === (extractFragment(b) ?? '');
}

/**
 * Only unlinked headings and cross-file wrappers prove a sibling level is a
 * part/volume tier. Deeply nested same-file sections (`Chapter 1 -> 1.1 -> 1.1.1`)
 * must not be treated as a volume tier for unrelated sibling chapters.
 */
function isStructuralContainer(item: EpubTocItem): boolean {
  return (
    (item.href.trim().length === 0 && hasLinkedDescendants(item)) || hasCrossFileDescendant(item)
  );
}

export interface CollectChapterTocOptions {
  /** Total spine files in the book, used to detect a single-file root wrapper. */
  spineCount?: number;
  /** Parent TOC item ids known to have non-heading prose before their first child in the same file. */
  proseBeforeFirstChildIds?: ReadonlySet<string>;
  /** Parent TOC item ids whose spine file has been DOM-indexed. */
  indexedParentIds?: ReadonlySet<string>;
}

/**
 * Chapter-level entries in the TOC.
 *
 * Unwraps grouping containers — both unlinked (`href: ""`) and clickable volume/part
 * containers whose children are chapters (including chapters sharing one XHTML file) —
 * while keeping subsections nested inside a chapter (even multi-level textbook sections
 * such as `Chapter 1 -> Section 1.1 -> Subsection 1.1.1` alongside `Section 1.2`)
 * subordinate to that chapter.
 */
export function collectChapterTocItems(
  items: readonly EpubTocItem[],
  options: CollectChapterTocOptions = {},
): EpubTocItem[] {
  const { spineCount, proseBeforeFirstChildIds, indexedParentIds } = options;
  const result: EpubTocItem[] = [];

  const walk = (nodes: readonly EpubTocItem[], isRoot: boolean) => {
    const siblingIsContainer = nodes.some(isStructuralContainer);
    for (const item of nodes) {
      const hasHref = item.href.trim().length > 0;
      if (!hasHref) {
        if (item.children.length > 0) walk(item.children, false);
        continue;
      }
      if (!hasLinkedDescendants(item)) {
        result.push(item);
        continue;
      }
      if (hasCrossFileDescendant(item)) {
        // Keep the volume/part cover page for its own spine file when none of its
        // descendants share that file, then collect chapter entries from its children.
        if (!hasSameFileDescendant(item)) result.push(item);
        walk(item.children, false);
        continue;
      }

      // All linked descendants point into the same spine file as `item`.
      const childrenInFile = item.children.filter(
        (child) => child.href.trim().length > 0 && sameChapter(child.href, item.href),
      );
      if (childrenInFile.length < 2) {
        // A single nested branch in the same file (e.g. Chapter 1 -> Section 1.1 -> 1.1.1)
        // stays inside its parent chapter rather than splitting the file.
        result.push(item);
        continue;
      }

      const firstChild = childrenInFile[0];
      const parentLabel = item.label.trim();
      const parentIsContainer = CONTAINER_LABEL_RE.test(parentLabel);
      const parentIsChapter = CHAPTER_LABEL_RE.test(parentLabel);
      const childrenLookLikeSubsections = childrenInFile.every((child) =>
        SUBSECTION_LABEL_RE.test(child.label.trim()),
      );
      const childrenLookLikeChapters = childrenInFile.every((child) =>
        CHAPTER_LABEL_RE.test(child.label.trim()),
      );

      // Same-file chapter/subsection evidence takes precedence over depth (`hasGrandchildren`)
      // and sibling heuristics so nested textbook sections never promote into chapter stops.
      let unwrap = false;
      if (firstChild !== undefined && sameTocTarget(item.href, firstChild.href)) {
        unwrap = true;
      } else if (childrenLookLikeSubsections && !parentIsContainer) {
        unwrap = false;
      } else if (parentIsContainer || childrenLookLikeChapters) {
        unwrap = true;
      } else if (parentIsChapter) {
        unwrap = false;
      } else if (proseBeforeFirstChildIds?.has(item.id)) {
        unwrap = false;
      } else if (
        hasGrandchildren(item) ||
        siblingIsContainer ||
        indexedParentIds?.has(item.id) ||
        (isRoot && nodes.length === 1 && spineCount === 1)
      ) {
        unwrap = true;
      }

      if (unwrap) {
        walk(item.children, false);
      } else {
        result.push(item);
      }
    }
  };

  walk(items, true);
  return result;
}

export function extractFragment(href: string): string | null {
  const hashIndex = href.indexOf('#');
  if (hashIndex === -1) return null;
  const raw = href.slice(hashIndex + 1).trim();
  return raw.length > 0 ? raw : null;
}

function safeDecodeUriComponent(value: string): string {
  try {
    return decodeURIComponent(value);
  } catch {
    return value;
  }
}

export function findFragmentTarget(doc: Document, rawFragment: string): Element | null {
  const decoded = safeDecodeUriComponent(rawFragment);
  const byId =
    doc.getElementById(decoded) ??
    (decoded !== rawFragment ? doc.getElementById(rawFragment) : null);
  if (byId) return byId;
  for (const element of doc.querySelectorAll('[name]')) {
    const name = element.getAttribute('name');
    if (name === decoded || name === rawFragment) return element;
  }
  return null;
}

export function createTargetStartRange(doc: Document, target: Element): Range {
  const range = doc.createRange();
  if (target.parentNode && target !== doc.documentElement) {
    range.selectNode(target);
  } else {
    range.selectNodeContents(target);
  }
  return range;
}

function uniqueFileLevelEntry(entries: readonly EpubTocItem[]): EpubTocItem | null {
  const labels = new Set<string>();
  let chosen: EpubTocItem | null = null;
  for (const entry of entries) {
    if (extractFragment(entry.href) !== null) continue;
    const trimmed = entry.label.trim();
    if (trimmed.length > 0) {
      labels.add(trimmed);
      chosen ??= entry;
    }
  }
  if (labels.size !== 1) return null;
  return chosen;
}

function firstFileLevelEntry(entries: readonly EpubTocItem[]): EpubTocItem | null {
  for (const entry of entries) {
    if (extractFragment(entry.href) === null && entry.label.trim().length > 0) {
      return entry;
    }
  }
  return null;
}

interface ResolvedDomTocEntry {
  item: EpubTocItem;
  order: number;
  /** `null` represents a file-level TOC entry at document start. */
  range: Range | null;
}

function resolveFileDomTocEntries(
  toc: readonly EpubTocItem[],
  chapterHref: string,
  liveDoc: Document,
  failClosed: boolean,
): { entries: ResolvedDomTocEntry[]; failedClosed: boolean; matches: EpubTocItem[] } {
  const matches = flattenToc(toc).filter(
    (item) => sameChapter(item.href, chapterHref) && item.label.trim().length > 0,
  );
  if (matches.length === 0) {
    return { entries: [], failedClosed: false, matches };
  }

  const startToStart = liveDoc.defaultView?.Range?.START_TO_START ?? 0;
  const resolved: ResolvedDomTocEntry[] = [];
  for (let index = 0; index < matches.length; index += 1) {
    const item = matches[index];
    if (!item) continue;
    const fragment = extractFragment(item.href);
    if (fragment === null) {
      resolved.push({ item, order: index, range: null });
      continue;
    }
    const target = findFragmentTarget(liveDoc, fragment);
    if (!target) {
      if (failClosed) {
        return { entries: [], failedClosed: true, matches };
      }
      continue;
    }
    resolved.push({
      item,
      order: index,
      range: createTargetStartRange(liveDoc, target),
    });
  }

  resolved.sort((a, b) => {
    if (a.range === null && b.range === null) return a.order - b.order;
    if (a.range === null) return -1;
    if (b.range === null) return 1;
    try {
      const cmp = a.range.compareBoundaryPoints(startToStart, b.range);
      return cmp !== 0 ? cmp : a.order - b.order;
    } catch {
      return a.order - b.order;
    }
  });

  return { entries: resolved, failedClosed: false, matches };
}

export interface ResolveEpubPositionTocEntryOptions {
  toc: readonly EpubTocItem[];
  chapterHref: string;
  document: Document | null;
  positionRange: Range | null;
  /**
   * When true, fail closed to a unique file-level entry if any `#fragment` target
   * in this file cannot be found in the DOM (used by #125 excerpt attribution).
   * When false, ignore missing fragment targets so valid sibling entries still resolve.
   */
  failClosed?: boolean;
}

/**
 * Resolves the active TOC entry (at any depth) for a DOM position inside `chapterHref`.
 *
 * Returns:
 * - `undefined` when the TOC has no entries pointing to `chapterHref`.
 * - `EpubTocItem` for the last entry (in DOM order, breaking ties by TOC order) whose
 *   target sits at or before `positionRange`.
 * - `null` when the file has fragment-targeted entries and either `positionRange` lies
 *   before the first fragment (with no file-level entry) or fragment resolution failed.
 */
export function resolveEpubPositionTocEntry({
  toc,
  chapterHref,
  document,
  positionRange,
  failClosed = false,
}: ResolveEpubPositionTocEntryOptions): EpubTocItem | null | undefined {
  const matches = flattenToc(toc).filter(
    (item) => sameChapter(item.href, chapterHref) && item.label.trim().length > 0,
  );
  if (matches.length === 0) return undefined;

  const hasFragments = matches.some((item) => extractFragment(item.href) !== null);
  if (!hasFragments) {
    return failClosed ? uniqueFileLevelEntry(matches) : firstFileLevelEntry(matches);
  }

  const liveDoc =
    document && positionRange && positionRange.startContainer.ownerDocument === document
      ? document
      : null;
  if (!liveDoc || !positionRange) {
    return failClosed ? uniqueFileLevelEntry(matches) : firstFileLevelEntry(matches);
  }

  const { entries, failedClosed } = resolveFileDomTocEntries(toc, chapterHref, liveDoc, failClosed);
  if (failedClosed) {
    return uniqueFileLevelEntry(matches);
  }

  const startToStart = liveDoc.defaultView?.Range?.START_TO_START ?? 0;
  let chosen: EpubTocItem | null = null;
  for (const entry of entries) {
    if (entry.range === null) {
      chosen = entry.item;
      continue;
    }
    try {
      if (entry.range.compareBoundaryPoints(startToStart, positionRange) <= 0) {
        chosen = entry.item;
      } else {
        break;
      }
    } catch {
      return failClosed ? uniqueFileLevelEntry(matches) : firstFileLevelEntry(matches);
    }
  }
  return chosen;
}

export interface ResolveEpubSelectionChapterLabelOptions {
  toc: readonly EpubTocItem[];
  chapterHref: string;
  document: Document | null;
  selectionRange: Range | null;
}

/**
 * Resolves the chapter/section label for a selection inside `chapterHref` (#125).
 *
 * Returns:
 * - `undefined` when the TOC has no entries pointing to `chapterHref` (callers may
 *   fall back to spine-level chapter titles or `Chapter N`).
 * - `string` when the selection maps to a confirmed TOC entry (using DOM order against
 *   `#fragment` targets when multiple chapters or sections share one XHTML file).
 * - `null` when the file has fragment-targeted TOC entries that cannot be safely resolved
 *   and no unique confirmable file-level entry exists (callers fall back to book title only).
 */
export function resolveEpubSelectionChapterLabel({
  toc,
  chapterHref,
  document,
  selectionRange,
}: ResolveEpubSelectionChapterLabelOptions): string | null | undefined {
  const entry = resolveEpubPositionTocEntry({
    toc,
    chapterHref,
    document,
    positionRange: selectionRange,
    failClosed: true,
  });
  if (entry === undefined) return undefined;
  return entry ? entry.label.trim() : null;
}

/**
 * Fallback resolver used by `EpubViewer` when the engine did not supply `chapterLabel`.
 * Preserves the fail-closed rule for shared XHTML files with `#fragment` entries.
 */
export function resolveEpubFallbackChapterLabel(
  toc: readonly EpubTocItem[],
  chapterHref: string,
  spineIndex: number,
  spineTitles: readonly (string | null)[],
): string | null {
  const fromToc = resolveEpubSelectionChapterLabel({
    toc,
    chapterHref,
    document: null,
    selectionRange: null,
  });
  if (fromToc !== undefined) return fromToc;
  return spineIndex >= 0 ? spineTitles[spineIndex]?.trim() || `Chapter ${spineIndex + 1}` : null;
}

/**
 * Builds a fast per-match TOC label lookup for a single spine document so search
 * walks TOC targets once instead of re-querying the DOM per hit (#256).
 */
export function createSearchTocLabelResolver(
  toc: readonly EpubTocItem[],
  chapterHref: string,
  chapterDoc: Document,
): (range: Range) => string | null | undefined {
  const { entries, matches } = resolveFileDomTocEntries(toc, chapterHref, chapterDoc, false);
  if (matches.length === 0) return () => undefined;
  const fallback = firstFileLevelEntry(matches)?.label.trim() ?? null;
  if (entries.length === 0) return () => fallback;

  const startToStart = chapterDoc.defaultView?.Range?.START_TO_START ?? 0;
  return (range: Range) => {
    let chosen: string | null = null;
    for (const entry of entries) {
      if (entry.range === null) {
        chosen = entry.item.label.trim();
        continue;
      }
      try {
        if (entry.range.compareBoundaryPoints(startToStart, range) <= 0) {
          chosen = entry.item.label.trim();
        } else {
          break;
        }
      } catch {
        return fallback;
      }
    }
    return chosen ?? fallback;
  };
}

/** One TOC entry resolved inside its spine file, in DOM order (#256). Pure metadata only — no DOM references. */
export interface ResolvedSpineTocEntry {
  readonly item: EpubTocItem;
  /** True when this entry is a chapter-level TOC item (from `collectChapterTocItems`). */
  readonly isChapterLevel: boolean;
  /** Preorder index in `flattenToc(toc)`. */
  readonly tocOrder: number;
  readonly fragment: string | null;
  /** CFI of the fragment target element, or `null` for a file-level entry at doc start. */
  readonly startCfi: string | null;
  /** Counted characters from the start of the spine file before this entry's target. */
  readonly countedOffset: number;
  /** CJK characters from the start of the spine file before this entry's target. */
  readonly cjkOffset: number;
  /** Primary-only counted characters before this entry's target when bilingual (#284). */
  readonly primaryCountedOffset?: number;
  /** Primary-only CJK characters before this entry's target when bilingual (#284). */
  readonly primaryCjkOffset?: number;
  /** Cumulative per-language/per-pair breakdown before this entry's target (#286). */
  readonly bilingualBreakdownOffset?: SectionBilingualBreakdown;
}

/**
 * Document-bound DOM boundary points for one TOC entry.
 * Must only be stored in a `WeakMap<Document, ...>` keyed by the rendered document so
 * unloaded chapters are never retained by book-wide indexes (#256).
 */
export interface SpineTocDomBoundary {
  readonly targetElement: Element | null;
  readonly firstPointInOrAfter: TextPoint | null;
  readonly lastPointBefore: TextPoint | null;
}

export interface SpineDomBoundaryCache {
  readonly byTocId: ReadonlyMap<string, SpineTocDomBoundary>;
  readonly byFragment: ReadonlyMap<string, SpineTocDomBoundary>;
}

export interface IndexedSpineToc {
  readonly entries: readonly ResolvedSpineTocEntry[];
  readonly totalChars: number;
  readonly totalCjk: number;
  /** Primary-only counts when this chapter contains marked secondary translations (#284). */
  readonly primaryChars?: number;
  readonly primaryCjk?: number;
  /** Exact per-language/per-pair breakdown when this chapter is bilingual (#286). */
  readonly bilingualBreakdown?: SectionBilingualBreakdown;
  /** Parent TOC item ids in this file that have non-heading body prose before their first child. */
  readonly proseBeforeFirstChildIds: ReadonlySet<string>;
  /** Parent TOC item ids in this file with 2+ same-file children that were DOM-checked. */
  readonly indexedParentIds: ReadonlySet<string>;
}

function isInsideHeading(node: Node): boolean {
  const element = node.nodeType === 1 ? (node as Element) : node.parentElement;
  return Boolean(element?.closest('h1, h2, h3, h4, h5, h6, header'));
}

function hasNonHeadingProseBetween(
  doc: Document,
  startRange: Range | null,
  endRange: Range,
): boolean {
  const startToStart = doc.defaultView?.Range?.START_TO_START ?? 0;
  const nodeRange = doc.createRange();
  let found = false;

  forEachReadableText(doc, (node) => {
    if (found) return;
    if (!/\S/.test(node.data) || isInsideHeading(node)) return;
    nodeRange.setStart(node, 0);
    nodeRange.setEnd(node, 0);
    try {
      if (startRange && startRange.compareBoundaryPoints(startToStart, nodeRange) > 0) return;
      if (nodeRange.compareBoundaryPoints(startToStart, endRange) < 0) {
        found = true;
      }
    } catch {
      // Ignore detached nodes.
    }
  });
  return found;
}

/**
 * Resolves all TOC entries pointing into `chapterHref` in a single text-counter walk,
 * returning both the pure DOM-free `index` (safe to retain book-wide) and document-scoped
 * DOM `boundaries` (to be kept only in a `WeakMap<Document, SpineDomBoundaryCache>`).
 */
export function indexSpineTocWithDomBoundaries(
  toc: readonly EpubTocItem[],
  chapterHref: string,
  chapterDoc: Document,
  cfiFromElement?: (element: Element) => string | null,
): { readonly index: IndexedSpineToc; readonly boundaries: SpineDomBoundaryCache } {
  const flat = flattenToc(toc);
  const startToStart = chapterDoc.defaultView?.Range?.START_TO_START ?? 0;

  interface PendingEntry {
    item: EpubTocItem;
    tocOrder: number;
    fragment: string | null;
    targetElement: Element | null;
    firstPointInOrAfter: TextPoint | null;
    lastPointBefore: TextPoint | null;
    startCfi: string | null;
    range: Range | null;
    countedOffset: number;
    cjkOffset: number;
    primaryCountedOffset: number;
    primaryCjkOffset: number;
    bilingualBreakdownOffset?: SectionBilingualBreakdown;
  }

  const pending: PendingEntry[] = [];
  const rangeById = new Map<string, Range | null>();
  for (let tocOrder = 0; tocOrder < flat.length; tocOrder += 1) {
    const item = flat[tocOrder];
    if (!item || !sameChapter(item.href, chapterHref) || item.label.trim().length === 0) continue;
    const fragment = extractFragment(item.href);
    if (fragment === null) {
      rangeById.set(item.id, null);
      pending.push({
        item,
        tocOrder,
        fragment: null,
        targetElement: null,
        firstPointInOrAfter: null,
        lastPointBefore: null,
        startCfi: null,
        range: null,
        countedOffset: 0,
        cjkOffset: 0,
        primaryCountedOffset: 0,
        primaryCjkOffset: 0,
      });
      continue;
    }
    const target = findFragmentTarget(chapterDoc, fragment);
    if (!target) continue;
    let startCfi: string | null = null;
    if (cfiFromElement) {
      try {
        startCfi = cfiFromElement(target);
      } catch {
        startCfi = null;
      }
    }
    const range = createTargetStartRange(chapterDoc, target);
    rangeById.set(item.id, range);
    pending.push({
      item,
      tocOrder,
      fragment,
      targetElement: target,
      firstPointInOrAfter: null,
      lastPointBefore: null,
      startCfi,
      range,
      countedOffset: 0,
      cjkOffset: 0,
      primaryCountedOffset: 0,
      primaryCjkOffset: 0,
    });
  }

  const proseBeforeFirstChildIds = new Set<string>();
  const indexedParentIds = new Set<string>();
  for (const item of flat) {
    if (!sameChapter(item.href, chapterHref) || item.children.length < 2) continue;
    const sameFileChildRanges: Range[] = [];
    for (const child of item.children) {
      if (!sameChapter(child.href, chapterHref)) continue;
      const childRange = rangeById.get(child.id);
      if (childRange) sameFileChildRanges.push(childRange);
    }
    if (sameFileChildRanges.length < 2) continue;
    sameFileChildRanges.sort((a, b) => {
      try {
        return a.compareBoundaryPoints(startToStart, b);
      } catch {
        return 0;
      }
    });
    const firstChildRange = sameFileChildRanges[0];
    if (!firstChildRange) continue;
    indexedParentIds.add(item.id);
    const parentRange = rangeById.get(item.id) ?? null;
    if (hasNonHeadingProseBetween(chapterDoc, parentRange, firstChildRange)) {
      proseBeforeFirstChildIds.add(item.id);
    }
  }

  const chapterLevelIds = new Set(
    collectChapterTocItems(toc, { proseBeforeFirstChildIds, indexedParentIds }).map(
      (item) => item.id,
    ),
  );

  pending.sort((a, b) => {
    if (a.range === null && b.range === null) return a.tocOrder - b.tocOrder;
    if (a.range === null) return -1;
    if (b.range === null) return 1;
    try {
      const cmp = a.range.compareBoundaryPoints(startToStart, b.range);
      return cmp !== 0 ? cmp : a.tocOrder - b.tocOrder;
    } catch {
      return a.tocOrder - b.tocOrder;
    }
  });

  const fragmentEntries = pending.filter((entry) => entry.range !== null);
  const counter = new TextCounter();
  const primaryCounter = new TextCounter();
  const hasSecondary = chapterDoc.body?.querySelector(`[${BILINGUAL_ATTR}="secondary"]`) !== null;
  const breakdownAcc = hasSecondary ? new BilingualBreakdownAccumulator() : null;
  const nodeRange = chapterDoc.createRange();
  let cursor = 0;
  let lastReadablePoint: TextPoint | null = null;
  let firstDocumentPoint: TextPoint | null = null;
  const awaitingFirstPoint: PendingEntry[] = [];

  forEachReadableText(chapterDoc, (node) => {
    if (cursor < fragmentEntries.length) {
      nodeRange.setStart(node, 0);
      nodeRange.setEnd(node, 0);
      while (cursor < fragmentEntries.length) {
        const entry = fragmentEntries[cursor];
        if (!entry?.range) {
          cursor += 1;
          continue;
        }
        try {
          if (entry.range.compareBoundaryPoints(startToStart, nodeRange) <= 0) {
            entry.countedOffset = counter.characters;
            entry.cjkOffset = counter.cjk;
            entry.primaryCountedOffset = primaryCounter.characters;
            entry.primaryCjkOffset = primaryCounter.cjk;
            if (breakdownAcc) entry.bilingualBreakdownOffset = breakdownAcc.snapshot();
            entry.lastPointBefore = lastReadablePoint;
            awaitingFirstPoint.push(entry);
            cursor += 1;
          } else {
            break;
          }
        } catch {
          entry.countedOffset = counter.characters;
          entry.cjkOffset = counter.cjk;
          entry.primaryCountedOffset = primaryCounter.characters;
          entry.primaryCjkOffset = primaryCounter.cjk;
          if (breakdownAcc) entry.bilingualBreakdownOffset = breakdownAcc.snapshot();
          entry.lastPointBefore = lastReadablePoint;
          awaitingFirstPoint.push(entry);
          cursor += 1;
        }
      }
    }
    const firstMatch = /\S/.exec(node.data);
    if (firstMatch) {
      const point: TextPoint = { node, offset: firstMatch.index };
      firstDocumentPoint ??= point;
      if (awaitingFirstPoint.length > 0) {
        for (const entry of awaitingFirstPoint) entry.firstPointInOrAfter = point;
        awaitingFirstPoint.length = 0;
      }
    }
    const trimmedEnd = node.data.search(/\s*$/);
    if (trimmedEnd > 0) {
      lastReadablePoint = { node, offset: trimmedEnd - 1 };
    }
    counter.add(node.data);
    if (hasSecondary && node.parentElement?.closest(`[${BILINGUAL_ATTR}="secondary"]`) === null) {
      primaryCounter.add(node.data);
    }
    if (breakdownAcc) {
      breakdownAcc.add(node.parentElement, node.data);
    }
  });

  while (cursor < fragmentEntries.length) {
    const entry = fragmentEntries[cursor];
    if (entry) {
      entry.countedOffset = counter.characters;
      entry.cjkOffset = counter.cjk;
      entry.primaryCountedOffset = primaryCounter.characters;
      entry.primaryCjkOffset = primaryCounter.cjk;
      if (breakdownAcc) entry.bilingualBreakdownOffset = breakdownAcc.snapshot();
      entry.lastPointBefore = lastReadablePoint;
    }
    cursor += 1;
  }

  const byTocId = new Map<string, SpineTocDomBoundary>();
  const byFragment = new Map<string, SpineTocDomBoundary>();
  const entries: ResolvedSpineTocEntry[] = [];
  for (const entry of pending) {
    entries.push({
      item: entry.item,
      isChapterLevel: chapterLevelIds.has(entry.item.id),
      tocOrder: entry.tocOrder,
      fragment: entry.fragment,
      startCfi: entry.startCfi,
      countedOffset: entry.countedOffset,
      cjkOffset: entry.cjkOffset,
      ...(hasSecondary
        ? {
            primaryCountedOffset: entry.primaryCountedOffset,
            primaryCjkOffset: entry.primaryCjkOffset,
            ...(entry.bilingualBreakdownOffset !== undefined
              ? { bilingualBreakdownOffset: entry.bilingualBreakdownOffset }
              : {}),
          }
        : {}),
    });
    const boundary: SpineTocDomBoundary = {
      targetElement: entry.targetElement,
      firstPointInOrAfter: entry.range === null ? firstDocumentPoint : entry.firstPointInOrAfter,
      lastPointBefore: entry.lastPointBefore,
    };
    byTocId.set(entry.item.id, boundary);
    if (entry.fragment !== null && !byFragment.has(entry.fragment)) {
      byFragment.set(entry.fragment, boundary);
    }
  }

  const total = counter.result();
  const primaryTotal = hasSecondary ? primaryCounter.result() : null;
  const bilingualBreakdown = breakdownAcc ? breakdownAcc.snapshot() : undefined;
  return {
    index: {
      entries,
      totalChars: total.characters,
      totalCjk: total.cjk,
      ...(primaryTotal !== null
        ? { primaryChars: primaryTotal.characters, primaryCjk: primaryTotal.cjk }
        : {}),
      ...(bilingualBreakdown !== undefined ? { bilingualBreakdown } : {}),
      proseBeforeFirstChildIds,
      indexedParentIds,
    },
    boundaries: { byTocId, byFragment },
  };
}

/**
 * Resolves all TOC entries pointing into `chapterHref` in a single text-counter walk,
 * returning pure DOM-free metadata (positions, counted character offsets, and optional CFIs).
 */
export function indexSpineTocEntries(
  toc: readonly EpubTocItem[],
  chapterHref: string,
  chapterDoc: Document,
  cfiFromElement?: (element: Element) => string | null,
): IndexedSpineToc {
  return indexSpineTocWithDomBoundaries(toc, chapterHref, chapterDoc, cfiFromElement).index;
}

/**
 * Resolves the active TOC entry for `cfi` using cached per-spine TOC entries.
 * Returns `undefined` when no entries were indexed for the file, or `null` when `cfi`
 * sits before the first fragment entry with no file-level entry.
 */
export function resolveTocEntryByCfi(
  entries: readonly ResolvedSpineTocEntry[],
  cfi: string,
  compareCfi: (one: string, two: string) => number,
): EpubTocItem | null | undefined {
  if (entries.length === 0) return undefined;
  let chosen: EpubTocItem | null = null;
  for (const entry of entries) {
    if (entry.startCfi === null) {
      chosen = entry.item;
      continue;
    }
    try {
      if (compareCfi(entry.startCfi, cfi) <= 0) {
        chosen = entry.item;
      } else {
        break;
      }
    } catch {
      continue;
    }
  }
  return chosen;
}

/** A logical chapter in book order: one per spine file, or split when multiple chapters share a file (#256). */
export interface EpubLogicalChapter {
  readonly index: number;
  readonly spineIndex: number;
  readonly spineHref: string;
  /** Target passed to `display()` (e.g. `OEBPS/text.xhtml#ch3` or `OEBPS/chapter2.xhtml`). */
  readonly targetHref: string;
  /** TOC item id when this chapter corresponds to a TOC entry. */
  readonly tocId: string | null;
  readonly label: string;
  /** True when this chapter shares its spine file with at least one other logical chapter. */
  readonly isSplitSpine: boolean;
  /** 0-based index among logical chapters sharing `spineIndex`. */
  readonly subIndex: number;
  /** Total logical chapters sharing `spineIndex`. */
  readonly subCount: number;
  readonly startFragment: string | null;
  readonly nextChapterFragment: string | null;
  readonly startCfi: string | null;
  readonly nextChapterStartCfi: string | null;
  readonly startCharOffset: number;
  readonly endCharOffset: number | null;
  readonly startCjkOffset: number;
  readonly endCjkOffset: number | null;
  readonly primaryStartCharOffset?: number;
  readonly primaryEndCharOffset?: number | null;
  readonly primaryStartCjkOffset?: number;
  readonly primaryEndCjkOffset?: number | null;
  /** Exact per-language/per-pair breakdown for this split-spine chapter when bilingual (#286). */
  readonly bilingualBreakdown?: SectionBilingualBreakdown;
  readonly spineTotalChars: number | null;
  readonly spineTotalCjk: number | null;
}

/**
 * Builds the book's logical chapter sequence.
 *
 * - A spine file with 2+ chapter-level TOC entries is split into one logical chapter
 *   per entry (in DOM order once indexed, or TOC order beforehand).
 * - A spine file with 0 or 1 chapter-level TOC entry remains one logical chapter,
 *   preserving existing behavior for one-chapter-per-file books, front matter, and
 *   books without Contents.
 */
export function buildLogicalChapters(
  spineHrefs: readonly string[],
  toc: readonly EpubTocItem[],
  indexedBySpine: ReadonlyMap<number, IndexedSpineToc>,
): EpubLogicalChapter[] {
  const proseBeforeFirstChildIds = new Set<string>();
  const indexedParentIds = new Set<string>();
  for (const indexed of indexedBySpine.values()) {
    for (const id of indexed.proseBeforeFirstChildIds) proseBeforeFirstChildIds.add(id);
    for (const id of indexed.indexedParentIds) indexedParentIds.add(id);
  }
  const chapterItems = collectChapterTocItems(toc, {
    spineCount: spineHrefs.length,
    proseBeforeFirstChildIds,
    indexedParentIds,
  });
  const chapterItemIds = new Set(chapterItems.map((item) => item.id));
  const flatItems = flattenToc(toc);
  const chapters: EpubLogicalChapter[] = [];
  let inheritedTitle: string | null = null;

  for (let spineIndex = 0; spineIndex < spineHrefs.length; spineIndex += 1) {
    const spineHref = spineHrefs[spineIndex];
    if (spineHref === undefined) continue;
    const indexed = indexedBySpine.get(spineIndex);

    if (indexed) {
      const chapterEntries = indexed.entries.filter((entry) => chapterItemIds.has(entry.item.id));
      if (chapterEntries.length >= 2) {
        const subCount = chapterEntries.length;
        for (let subIndex = 0; subIndex < subCount; subIndex += 1) {
          const entry = chapterEntries[subIndex];
          if (!entry) continue;
          const nextEntry = chapterEntries[subIndex + 1];
          const label = entry.item.label.trim() || `Chapter ${chapters.length + 1}`;
          inheritedTitle = label;
          chapters.push({
            index: chapters.length,
            spineIndex,
            spineHref,
            targetHref: entry.fragment !== null ? `${spineHref}#${entry.fragment}` : spineHref,
            tocId: entry.item.id,
            label,
            isSplitSpine: true,
            subIndex,
            subCount,
            startFragment: entry.fragment,
            nextChapterFragment: nextEntry?.fragment ?? null,
            startCfi: entry.startCfi,
            nextChapterStartCfi: nextEntry?.startCfi ?? null,
            startCharOffset: entry.countedOffset,
            endCharOffset: nextEntry ? nextEntry.countedOffset : indexed.totalChars,
            startCjkOffset: entry.cjkOffset,
            endCjkOffset: nextEntry ? nextEntry.cjkOffset : indexed.totalCjk,
            ...(indexed.primaryChars !== undefined && indexed.primaryCjk !== undefined
              ? {
                  primaryStartCharOffset: entry.primaryCountedOffset ?? 0,
                  primaryEndCharOffset: nextEntry
                    ? (nextEntry.primaryCountedOffset ?? 0)
                    : indexed.primaryChars,
                  primaryStartCjkOffset: entry.primaryCjkOffset ?? 0,
                  primaryEndCjkOffset: nextEntry
                    ? (nextEntry.primaryCjkOffset ?? 0)
                    : indexed.primaryCjk,
                }
              : {}),
            ...(indexed.bilingualBreakdown !== undefined
              ? {
                  bilingualBreakdown: diffBilingualBreakdowns(
                    nextEntry?.bilingualBreakdownOffset ?? indexed.bilingualBreakdown,
                    entry.bilingualBreakdownOffset,
                  ),
                }
              : {}),
            spineTotalChars: indexed.totalChars,
            spineTotalCjk: indexed.totalCjk,
          });
        }
        continue;
      }
      const single = chapterEntries[0] ?? indexed.entries[0];
      const label = single?.item.label.trim() || inheritedTitle || `Chapter ${chapters.length + 1}`;
      if (single?.item.label.trim()) inheritedTitle = single.item.label.trim();
      chapters.push({
        index: chapters.length,
        spineIndex,
        spineHref,
        targetHref: spineHref,
        tocId: single?.item.id ?? null,
        label,
        isSplitSpine: false,
        subIndex: 0,
        subCount: 1,
        startFragment: null,
        nextChapterFragment: null,
        startCfi: null,
        nextChapterStartCfi: null,
        startCharOffset: 0,
        endCharOffset: null,
        startCjkOffset: 0,
        endCjkOffset: null,
        spineTotalChars: indexed.totalChars,
        spineTotalCjk: indexed.totalCjk,
      });
      continue;
    }

    const matchingTop = chapterItems.filter(
      (item) => sameChapter(item.href, spineHref) && item.label.trim().length > 0,
    );
    if (matchingTop.length >= 2) {
      const subCount = matchingTop.length;
      for (let subIndex = 0; subIndex < subCount; subIndex += 1) {
        const item = matchingTop[subIndex];
        if (!item) continue;
        const nextItem = matchingTop[subIndex + 1];
        const startFragment = extractFragment(item.href);
        const nextFragment = nextItem ? extractFragment(nextItem.href) : null;
        const label = item.label.trim();
        inheritedTitle = label;
        chapters.push({
          index: chapters.length,
          spineIndex,
          spineHref,
          targetHref: startFragment !== null ? `${spineHref}#${startFragment}` : spineHref,
          tocId: item.id,
          label,
          isSplitSpine: true,
          subIndex,
          subCount,
          startFragment,
          nextChapterFragment: nextFragment,
          startCfi: null,
          nextChapterStartCfi: null,
          startCharOffset: 0,
          endCharOffset: null,
          startCjkOffset: 0,
          endCjkOffset: null,
          spineTotalChars: null,
          spineTotalCjk: null,
        });
      }
      continue;
    }

    const single =
      matchingTop[0] ??
      flatItems.find((item) => sameChapter(item.href, spineHref) && item.label.trim().length > 0);
    const label = single?.label.trim() || inheritedTitle || `Chapter ${chapters.length + 1}`;
    if (single?.label.trim()) inheritedTitle = single.label.trim();
    chapters.push({
      index: chapters.length,
      spineIndex,
      spineHref,
      targetHref: spineHref,
      tocId: single?.id ?? null,
      label,
      isSplitSpine: false,
      subIndex: 0,
      subCount: 1,
      startFragment: null,
      nextChapterFragment: null,
      startCfi: null,
      nextChapterStartCfi: null,
      startCharOffset: 0,
      endCharOffset: null,
      startCjkOffset: 0,
      endCjkOffset: null,
      spineTotalChars: null,
      spineTotalCjk: null,
    });
  }

  return chapters;
}

/** Finds the active logical chapter for a position inside `spineIndex`. */
export function findLogicalChapterForPosition(
  chapters: readonly EpubLogicalChapter[],
  spineIndex: number,
  options: {
    cfi?: string | undefined;
    compareCfi?: ((one: string, two: string) => number) | undefined;
    document?: Document | null | undefined;
    positionRange?: Range | null | undefined;
  } = {},
): EpubLogicalChapter | null {
  const inSpine = chapters.filter((chapter) => chapter.spineIndex === spineIndex);
  if (inSpine.length === 0) return null;
  if (inSpine.length === 1) return inSpine[0] ?? null;

  const { document: doc, positionRange, cfi, compareCfi } = options;
  if (doc && positionRange && positionRange.startContainer.ownerDocument === doc) {
    const startToStart = doc.defaultView?.Range?.START_TO_START ?? 0;
    let chosen: EpubLogicalChapter | null = null;
    for (const chapter of inSpine) {
      if (chapter.startFragment === null) {
        chosen = chapter;
        continue;
      }
      const target = findFragmentTarget(doc, chapter.startFragment);
      if (!target) continue;
      const targetRange = createTargetStartRange(doc, target);
      try {
        if (targetRange.compareBoundaryPoints(startToStart, positionRange) <= 0) {
          chosen = chapter;
        } else {
          break;
        }
      } catch {
        continue;
      }
    }
    if (chosen) return chosen;
  }

  if (cfi && compareCfi) {
    let chosen: EpubLogicalChapter | null = null;
    for (const chapter of inSpine) {
      if (chapter.startCfi === null) {
        chosen = chapter;
        continue;
      }
      try {
        if (compareCfi(chapter.startCfi, cfi) <= 0) {
          chosen = chapter;
        } else {
          break;
        }
      } catch {
        continue;
      }
    }
    if (chosen) return chosen;
  }

  return inSpine[0] ?? null;
}

/** Finds the logical chapter covering a `within` (`0..1`) fraction of `spineIndex`. */
export function findLogicalChapterForSpineFraction(
  chapters: readonly EpubLogicalChapter[],
  spineIndex: number,
  within: number,
): EpubLogicalChapter | null {
  const inSpine = chapters.filter((chapter) => chapter.spineIndex === spineIndex);
  if (inSpine.length === 0) return null;
  if (inSpine.length === 1) return inSpine[0] ?? null;

  const clamped = Math.min(Math.max(within, 0), 1);
  const first = inSpine[0];
  if (first && first.spineTotalChars !== null && first.spineTotalChars > 0) {
    const targetChar = clamped * first.spineTotalChars;
    let chosen = first;
    for (const chapter of inSpine) {
      if (chapter.startCharOffset <= targetChar) chosen = chapter;
      else break;
    }
    return chosen;
  }

  const index = Math.min(Math.floor(clamped * inSpine.length), inSpine.length - 1);
  return inSpine[index] ?? first ?? null;
}

export interface TextPoint {
  readonly node: Text;
  readonly offset: number;
}

/**
 * First non-whitespace readable character at or after `target` in `doc`.
 * Used to locate where a fragment-anchored chapter visually begins in multi-column layout.
 */
export function findFirstReadablePointInOrAfter(doc: Document, target: Element): TextPoint | null {
  const targetRange = createTargetStartRange(doc, target);
  const startToStart = doc.defaultView?.Range?.START_TO_START ?? 0;
  const nodeRange = doc.createRange();
  let found: TextPoint | null = null;

  forEachReadableText(doc, (node) => {
    if (found) return;
    const match = /\S/.exec(node.data);
    if (!match) return;
    nodeRange.setStart(node, match.index);
    nodeRange.setEnd(node, match.index + 1);
    try {
      if (targetRange.compareBoundaryPoints(startToStart, nodeRange) <= 0) {
        found = { node, offset: match.index };
      }
    } catch {
      // Ignore detached nodes.
    }
  });
  return found;
}

/**
 * Last non-whitespace readable character strictly before `boundary` in `doc`.
 * Used for `End` (`go.chapterEnd`) and for locating the last page of a chapter
 * before the next chapter begins in the same XHTML file (#256).
 */
export function findLastReadablePointBefore(
  doc: Document,
  boundary: Element,
  options?: {
    skipHiddenBilingual?: boolean;
    hiddenBilingualVisibility?: BilingualVisibility;
  },
): TextPoint | null {
  const boundaryRange = createTargetStartRange(doc, boundary);
  const startToStart = doc.defaultView?.Range?.START_TO_START ?? 0;
  const nodeRange = doc.createRange();
  const hiddenVisibility =
    options?.hiddenBilingualVisibility ??
    (options?.skipHiddenBilingual ? { view: 'original' as const } : undefined);
  let last: TextPoint | null = null;
  let pastBoundary = false;

  forEachReadableText(doc, (node) => {
    if (pastBoundary) return;
    if (
      hiddenVisibility &&
      findHiddenBilingualAncestor(node.parentElement, hiddenVisibility, { ignoreReveal: true }) !==
        null
    ) {
      return;
    }
    const trimmedEnd = node.data.search(/\s*$/);
    if (trimmedEnd <= 0) return;
    const lastIndex = trimmedEnd - 1;
    nodeRange.setStart(node, lastIndex);
    nodeRange.setEnd(node, lastIndex + 1);
    try {
      if (nodeRange.compareBoundaryPoints(startToStart, boundaryRange) < 0) {
        last = { node, offset: lastIndex };
      } else {
        pastBoundary = true;
      }
    } catch {
      // Ignore detached nodes.
    }
  });
  return last;
}

/** Counted character offset of `positionRange`'s start inside `doc`. */
export function countedOffsetAtRange(doc: Document, positionRange: Range): number {
  const startToStart = doc.defaultView?.Range?.START_TO_START ?? 0;
  const counter = new TextCounter();
  const nodeRange = doc.createRange();
  let done = false;

  forEachReadableText(doc, (node) => {
    if (done) return;
    if (node === positionRange.startContainer) {
      const limit = Math.min(Math.max(positionRange.startOffset, 0), node.data.length);
      for (let i = 0; i < limit; i += 1) counter.step(node.data.charCodeAt(i));
      done = true;
      return;
    }
    nodeRange.setStart(node, 0);
    nodeRange.setEnd(node, 0);
    try {
      if (nodeRange.compareBoundaryPoints(startToStart, positionRange) >= 0) {
        done = true;
        return;
      }
    } catch {
      return;
    }
    counter.add(node.data);
  });

  return counter.characters;
}
