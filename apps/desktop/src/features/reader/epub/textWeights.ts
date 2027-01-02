/**
 * How much text each spine section holds, and the book positions that follow.
 *
 * epub.js knows a book only as a list of files, so a reader that treats each one
 * as an equal share puts Chapter 1 of a book with ten short front-matter files
 * at 25% (#52). Weighting each file by its characters makes the percentage, the
 * scrubber, and the chapter ticks say how much of the text lies behind the reader.
 *
 * Nothing here touches epub.js: the engine measures a section, this module turns
 * the measurements into positions.
 */

import {
  BILINGUAL_ATTR,
  BILINGUAL_LANG_ATTR,
  BILINGUAL_PAIRED_LANGS_ATTR,
  BILINGUAL_REVEALED_ATTR,
  BILINGUAL_SHARED_BLOCK_ATTR,
  type BilingualVisibility,
  findHiddenBilingualAncestor,
  normalizeEnabledSecondaryLanguages,
} from './bilingual';
import type { EpubBilingualView } from '@/types/domain';

export interface TextCountPair {
  readonly characters: number;
  readonly cjk: number;
}

/**
 * Exact per-language / per-pair text breakdown for a bilingual or multi-language
 * chapter so "minutes left" reflects only the text actually visible under the
 * active view (`both` / `original` / `translation`) and selected languages (#286).
 */
export interface SectionBilingualBreakdown {
  /** Text that is neither secondary nor paired primary (always visible in every view). */
  readonly unpaired: TextCountPair;
  /** Paired primary text grouped by sorted space-separated paired secondary language keys. */
  readonly pairedPrimary: Readonly<Record<string, TextCountPair>>;
  /** Secondary text grouped by normalized language key (`zh`, `ja`, ...). */
  readonly secondary: Readonly<Record<string, TextCountPair>>;
}

/** One section's readable text, with whitespace runs counted once. */
export interface SectionTextCount {
  characters: number;
  /**
   * Han, kana and Hangul characters, which are read far fewer per minute than
   * alphabetic ones.
   */
  cjk: number;
  /**
   * Optional primary-only counts for bilingual chapters when translations are
   * hidden (#284). Omitted for monolingual chapters.
   */
  primaryCharacters?: number;
  primaryCjk?: number;
  /** Optional exact per-language/per-pair breakdown for bilingual/trilingual chapters (#286). */
  bilingualBreakdown?: SectionBilingualBreakdown;
}

/** Cached book-level bilingual detection summary stored alongside text weights (#277). */
export interface CachedBilingualSummary {
  readonly isBilingual: boolean;
  readonly primary: string | null;
  readonly secondary: readonly string[];
  readonly matchLevel: 'primary' | 'script' | 'region';
}

export interface TextWeights {
  readonly sections: readonly SectionTextCount[];
  /** Where each section starts, in characters from the start of the book. */
  readonly starts: readonly number[];
  readonly total: number;
  readonly bilingual?: CachedBilingualSummary;
}

const CJK = /[\p{Script=Han}\p{Script=Hiragana}\p{Script=Katakana}\p{Script=Hangul}]/gu;

/** The UTF-16 units `/\s/` matches; all are single units, so a unit loop suffices. */
function isSpace(code: number): boolean {
  return (
    (code >= 0x09 && code <= 0x0d) ||
    code === 0x20 ||
    code === 0xa0 ||
    code === 0x1680 ||
    (code >= 0x2000 && code <= 0x200a) ||
    code === 0x2028 ||
    code === 0x2029 ||
    code === 0x202f ||
    code === 0x205f ||
    code === 0x3000 ||
    code === 0xfeff
  );
}

const NON_READABLE_SELECTOR = 'head, style, script, noscript, title, rt, rp, rtc';
const NON_RENDERED_ANCESTOR_SELECTOR = 'head, style, script, noscript, template, [hidden]';
const RUBY_ANNOTATION_SELECTOR = 'rt, rp, rtc';
const BLOCK_BOUNDARY_TAGS = new Set([
  'address',
  'article',
  'aside',
  'blockquote',
  'dd',
  'details',
  'div',
  'dl',
  'dt',
  'figcaption',
  'figure',
  'footer',
  'h1',
  'h2',
  'h3',
  'h4',
  'h5',
  'h6',
  'header',
  'hr',
  'li',
  'main',
  'nav',
  'ol',
  'p',
  'pre',
  'section',
  'table',
  'tr',
  'ul',
]);

function elementFromNode(node: Node): Element | null {
  return node.nodeType === Node.ELEMENT_NODE ? (node as Element) : node.parentElement;
}

/**
 * Whether `element` sits inside non-readable markup (`head`, `style`, `script`,
 * `noscript`, `title`) or ruby reading annotations (`rt`, `rp`, `rtc`, #260).
 */
export function isNonReadableTextElement(element: Element | null): boolean {
  if (!element) return false;
  const tag = element.localName.toLowerCase();
  if (
    tag === 'head' ||
    tag === 'style' ||
    tag === 'script' ||
    tag === 'noscript' ||
    tag === 'title' ||
    tag === 'rt' ||
    tag === 'rp' ||
    tag === 'rtc'
  ) {
    return true;
  }
  return element.closest(NON_READABLE_SELECTOR) !== null;
}

/**
 * Visits each text node a reader sees, in document order.
 * Shared with `epubEngine.ts` so section measurements, `collectText`, and Find
 * walk the exact same nodes under `TEXT_WEIGHT_RULES_VERSION`.
 */
export function forEachReadableText(chapterDoc: Document, visit: (node: Text) => void): void {
  const root = chapterDoc.body ?? chapterDoc.documentElement;
  if (!root) return;
  const walker = chapterDoc.createTreeWalker(root, NodeFilter.SHOW_TEXT);
  for (let current = walker.nextNode(); current; current = walker.nextNode()) {
    const textNode = current as Text;
    if (isNonReadableTextElement(textNode.parentElement)) {
      continue;
    }
    if (textNode.data) visit(textNode);
  }
}

/**
 * Whether `range` touches any ruby annotation element (`rt`, `rp`, `rtc`).
 * When false, live selections can use `Selection.toString()` unchanged.
 */
export function rangeIntersectsRubyAnnotation(range: Range): boolean {
  if (range.collapsed) return false;
  const startEl = elementFromNode(range.startContainer);
  if (startEl?.closest(RUBY_ANNOTATION_SELECTOR) !== null && startEl !== null) return true;
  const endEl = elementFromNode(range.endContainer);
  if (endEl?.closest(RUBY_ANNOTATION_SELECTOR) !== null && endEl !== null) return true;
  const ancestor = range.commonAncestorContainer;
  if (ancestor.nodeType === Node.ELEMENT_NODE || ancestor.nodeType === Node.DOCUMENT_NODE) {
    const candidates = (ancestor as ParentNode).querySelectorAll(RUBY_ANNOTATION_SELECTOR);
    for (const candidate of candidates) {
      try {
        if (range.intersectsNode(candidate)) return true;
      } catch {
        // Ignore cross-document fallback failures.
      }
    }
  }
  return false;
}

function nearestBlockAncestor(element: Element | null): Element | null {
  for (let current = element; current; current = current.parentElement) {
    if (BLOCK_BOUNDARY_TAGS.has(current.localName.toLowerCase())) return current;
  }
  return null;
}

function isHiddenBilingualElement(
  element: Element | null,
  visibility?: BilingualVisibility,
): boolean {
  if (!element) return false;
  if (visibility) {
    return findHiddenBilingualAncestor(element, visibility) !== null;
  }
  const secondary = element.closest(`[${BILINGUAL_ATTR}="secondary"]`);
  return secondary !== null && secondary.getAttribute(BILINGUAL_REVEALED_ATTR) !== 'true';
}

/**
 * True when `el` sits inside a non-rendered subtree (`[hidden]`, `display: none`,
 * `content-visibility: hidden`, closed `<details>`, or metadata tags) whose
 * descendants can never paint regardless of their own styles.
 */
export function isSubtreeUnrendered(
  el: Element,
  chapterDoc: Document,
  options?: { ignoreHiddenBilingual?: boolean },
): boolean {
  if (el.closest(NON_RENDERED_ANCESTOR_SELECTOR) !== null) return true;
  const closedDetails = el.closest('details:not([open])');
  if (closedDetails !== null) {
    const summary = el.closest('summary');
    if (summary === null || summary.parentElement !== closedDetails) return true;
  }
  const ignoreHiddenBilingual = options?.ignoreHiddenBilingual === true;
  const view = chapterDoc.defaultView;
  for (let cur: Element | null = el; cur; cur = cur.parentElement) {
    const inline = (cur as HTMLElement).style;
    const inlineDisplay = inline?.display?.trim().toLowerCase();
    const inlineContentVis = inline?.getPropertyValue?.('content-visibility')?.trim().toLowerCase();
    if (inlineDisplay === 'none' || inlineContentVis === 'hidden') return true;
    if (view) {
      const style = view.getComputedStyle(cur);
      const hiddenByBilingualToggle =
        ignoreHiddenBilingual &&
        (cur.getAttribute(BILINGUAL_ATTR) === 'secondary' ||
          cur.hasAttribute(BILINGUAL_PAIRED_LANGS_ATTR) ||
          cur.hasAttribute(BILINGUAL_SHARED_BLOCK_ATTR)) &&
        cur.getAttribute(BILINGUAL_REVEALED_ATTR) !== 'true';
      if (
        (style.display === 'none' && !hiddenByBilingualToggle) ||
        style.getPropertyValue('content-visibility') === 'hidden'
      ) {
        return true;
      }
    }
    if (cur === chapterDoc.body || cur === chapterDoc.documentElement) break;
  }
  return false;
}

/**
 * True when `el` is actually rendered and visible (not hidden by `[hidden]`,
 * `display: none`, `content-visibility: hidden`, `visibility: hidden`/`collapse`,
 * or a closed `<details>`).
 */
export function isElementRenderedVisible(
  el: Element,
  chapterDoc: Document,
  options?: { ignoreHiddenBilingual?: boolean },
): boolean {
  if (isSubtreeUnrendered(el, chapterDoc, options)) return false;
  const ignoreHiddenBilingual = options?.ignoreHiddenBilingual === true;
  const view = chapterDoc.defaultView;
  if (view) {
    const vis = view.getComputedStyle(el).visibility;
    if (vis !== 'hidden' && vis !== 'collapse') return true;
    if (
      ignoreHiddenBilingual &&
      el.closest(`[${BILINGUAL_SHARED_BLOCK_ATTR}]:not([${BILINGUAL_REVEALED_ATTR}="true"])`) !==
        null
    ) {
      return true;
    }
    return false;
  }
  // Detached/JSDOM fallback when `defaultView` is unavailable: resolve inherited
  // inline `visibility` from `el` up to `body`.
  for (let cur: Element | null = el; cur; cur = cur.parentElement) {
    const vis = (cur as HTMLElement).style?.visibility?.trim().toLowerCase();
    if (vis) return vis !== 'hidden' && vis !== 'collapse';
    if (cur === chapterDoc.body || cur === chapterDoc.documentElement) break;
  }
  return true;
}

/**
 * Extracts plain readable text covered by `range`, excluding ruby annotations
 * (`rt`, `rp`, `rtc`), non-readable elements (`style`, `script`, etc.), and
 * hidden/non-rendered elements (`[hidden]`, `display: none`, `visibility: hidden`)
 * while preserving block and `<br>` line breaks (#260).
 */
export function extractReadableRangeText(
  range: Range,
  options?: {
    skipHiddenBilingual?: boolean;
    hiddenBilingualVisibility?: BilingualVisibility;
    ignoreHiddenBilingual?: boolean;
  },
): string {
  if (range.collapsed) return '';
  const hiddenVisibility =
    options?.hiddenBilingualVisibility ??
    (options?.skipHiddenBilingual ? { view: 'original' as const } : undefined);
  const visibilityOptions =
    options?.ignoreHiddenBilingual === true ? { ignoreHiddenBilingual: true } : undefined;

  if (
    range.startContainer === range.endContainer &&
    range.startContainer.nodeType === Node.TEXT_NODE
  ) {
    const textNode = range.startContainer as Text;
    const parent = textNode.parentElement;
    const doc = textNode.ownerDocument;
    if (
      isNonReadableTextElement(parent) ||
      (parent !== null &&
        doc !== null &&
        !isElementRenderedVisible(parent, doc, visibilityOptions)) ||
      (hiddenVisibility !== undefined && isHiddenBilingualElement(parent, hiddenVisibility))
    ) {
      return '';
    }
    const raw = textNode.data.slice(range.startOffset, range.endOffset);
    const inPre = parent?.closest('pre') !== null;
    return (inPre ? raw : raw.replace(/[ \t\r\n]+/g, ' ')).trim();
  }

  const ancestor = range.commonAncestorContainer;
  const doc =
    ancestor.nodeType === Node.DOCUMENT_NODE ? (ancestor as Document) : ancestor.ownerDocument;
  if (!doc) return '';

  const walker = doc.createTreeWalker(ancestor, NodeFilter.SHOW_TEXT | NodeFilter.SHOW_ELEMENT);
  const lines: string[] = [];
  let currentLine = '';
  let currentLineIsPre = false;
  let lastBlock: Element | null = null;
  let hasContent = false;

  const flushLine = () => {
    const finalized = currentLineIsPre
      ? currentLine
      : currentLine.replace(/[ \t\r\n]+/g, ' ').trim();
    if (finalized !== '' || lines.length > 0) {
      lines.push(finalized);
    }
    currentLine = '';
    currentLineIsPre = false;
  };

  for (let node = walker.nextNode(); node; node = walker.nextNode()) {
    if (node.nodeType === Node.ELEMENT_NODE) {
      const element = node as Element;
      if (element.localName.toLowerCase() === 'br') {
        if (
          isNonReadableTextElement(element) ||
          !isElementRenderedVisible(element, doc, visibilityOptions) ||
          (hiddenVisibility !== undefined && isHiddenBilingualElement(element, hiddenVisibility))
        ) {
          continue;
        }
        try {
          if (range.intersectsNode(element) && hasContent) {
            flushLine();
          }
        } catch {
          // Ignore nodes outside range comparison.
        }
      }
      continue;
    }

    const textNode = node as Text;
    if (!textNode.data) continue;
    const parent = textNode.parentElement;
    if (isNonReadableTextElement(parent)) continue;
    if (parent !== null && !isElementRenderedVisible(parent, doc, visibilityOptions)) continue;
    if (hiddenVisibility !== undefined && isHiddenBilingualElement(parent, hiddenVisibility))
      continue;

    let start = 0;
    let end = textNode.data.length;
    if (textNode === range.startContainer) {
      start = range.startOffset;
    } else {
      try {
        if (range.comparePoint(textNode, 0) < 0) continue;
      } catch {
        continue;
      }
    }
    if (textNode === range.endContainer) {
      end = range.endOffset;
    } else {
      try {
        if (range.comparePoint(textNode, textNode.data.length) > 0) break;
      } catch {
        continue;
      }
    }
    if (start >= end) continue;

    const slice = textNode.data.slice(start, end);
    const inPre = parent?.closest('pre') !== null;
    if (!inPre && /^[ \t\r\n]+$/.test(slice) && !hasContent) continue;

    const block = nearestBlockAncestor(parent);
    if (hasContent && block !== lastBlock && (currentLine.trim() !== '' || currentLineIsPre)) {
      flushLine();
    }
    lastBlock = block;
    if (inPre) currentLineIsPre = true;
    currentLine += slice;
    if (inPre || !/^[ \t\r\n]+$/.test(slice)) {
      hasContent = true;
    }
  }

  if (currentLine !== '') {
    const finalized = currentLineIsPre
      ? currentLine
      : currentLine.replace(/[ \t\r\n]+/g, ' ').trim();
    if (finalized !== '') lines.push(finalized);
  }
  while (lines.length > 0 && lines.at(-1) === '') lines.pop();
  return lines.join('\n').trim();
}

/**
 * Counts text as a reader reads it, fed one stretch at a time: whitespace runs
 * count once, and none at either end. Measuring a chapter feeds it each text node
 * as it walks the tree, so it never builds the chapter's text.
 *
 * This is the one place "position in a chapter" is defined. Weights, scrubber
 * jumps, and Find marks all count this way, so a jump to a fraction lands where
 * the weights put that fraction (pretty-printed XHTML indentation counts once).
 */
export class TextCounter {
  characters = 0;
  cjk = 0;
  private started = false;
  private pendingSpace = false;

  /** Where the next non-space character would sit, in counted characters. */
  get position(): number {
    return this.characters + (this.pendingSpace ? 1 : 0);
  }

  add(value: string): void {
    this.cjk += value.match(CJK)?.length ?? 0;
    for (let index = 0; index < value.length; index += 1) this.step(value.charCodeAt(index));
  }

  /** Feeds one UTF-16 unit; true when it counts as a character of its own. */
  step(code: number): boolean {
    if (isSpace(code)) {
      if (this.started) this.pendingSpace = true;
      return false;
    }
    if (this.pendingSpace) {
      this.characters += 1;
      this.pendingSpace = false;
    }
    this.characters += 1;
    this.started = true;
    return true;
  }

  result(): SectionTextCount {
    return { characters: this.characters, cjk: this.cjk };
  }
}

/** Counts what a reader reads: whitespace runs as one, none at either end. */
export function countSectionText(text: string): SectionTextCount {
  const counter = new TextCounter();
  counter.add(text);
  return counter.result();
}

/**
 * Where each raw offset into `text` falls in counted characters. `offsets` must
 * be ascending, as search matches are, so the text is walked once.
 */
export function countedOffsets(text: string, offsets: readonly number[]): number[] {
  const counter = new TextCounter();
  const result: number[] = [];
  let raw = 0;
  for (const offset of offsets) {
    const end = Math.min(Math.max(offset, raw), text.length);
    for (; raw < end; raw += 1) counter.step(text.charCodeAt(raw));
    // Trailing whitespace is not counted, so the end is the count itself.
    result.push(raw >= text.length ? counter.characters : counter.position);
  }
  return result;
}

/**
 * The raw offset into `text` of the counted character at `target`, the inverse
 * of `countedOffsets`: where a jump to a fraction of the chapter should land.
 * Past the end it is the last character.
 */
export function rawOffsetOfCounted(text: string, target: number): number {
  const counter = new TextCounter();
  let last = 0;
  for (let raw = 0; raw < text.length; raw += 1) {
    const at = counter.position;
    if (counter.step(text.charCodeAt(raw))) {
      if (at >= target) return raw;
      last = raw;
    }
  }
  return last;
}

/**
 * Every section weighs at least one character, so an image-only cover still has
 * a place of its own and positions stay strictly ordered.
 */
const weightOf = (count: SectionTextCount) => Math.max(count.characters, 1);

export function buildTextWeights(
  sections: readonly SectionTextCount[],
  bilingual?: CachedBilingualSummary,
): TextWeights {
  const starts: number[] = [];
  let total = 0;
  for (const section of sections) {
    starts.push(total);
    total += weightOf(section);
  }
  return bilingual !== undefined
    ? { sections, starts, total, bilingual }
    : { sections, starts, total };
}

/** Classifies a text node's parent into its mutually-exclusive bilingual visibility bucket. */
function classifyBilingualTextBucket(
  parent: Element | null,
):
  | { readonly kind: 'unpaired' }
  | { readonly kind: 'secondary'; readonly key: string }
  | { readonly kind: 'pairedPrimary'; readonly key: string } {
  for (let cur = parent; cur; cur = cur.parentElement) {
    const tag = cur.localName.toLowerCase();
    if (tag === 'body' || tag === 'html') break;
    if (cur.getAttribute(BILINGUAL_ATTR) === 'secondary') {
      return { kind: 'secondary', key: cur.getAttribute(BILINGUAL_LANG_ATTR)?.trim() || '_' };
    }
    const pairedAttr =
      cur.getAttribute(BILINGUAL_PAIRED_LANGS_ATTR) ??
      cur.getAttribute(BILINGUAL_SHARED_BLOCK_ATTR);
    if (pairedAttr) {
      const normalizedKey = pairedAttr.trim().split(/\s+/).filter(Boolean).sort().join(' ');
      if (normalizedKey) {
        return { kind: 'pairedPrimary', key: normalizedKey };
      }
    }
  }
  return { kind: 'unpaired' };
}

/** Incrementally counts a chapter's readable text split by bilingual visibility buckets (#286). */
export class BilingualBreakdownAccumulator {
  private readonly unpaired = new TextCounter();
  private readonly pairedPrimary = new Map<string, TextCounter>();
  private readonly secondary = new Map<string, TextCounter>();

  add(parent: Element | null, value: string): void {
    const bucket = classifyBilingualTextBucket(parent);
    if (bucket.kind === 'unpaired') {
      this.unpaired.add(value);
      return;
    }
    const map = bucket.kind === 'secondary' ? this.secondary : this.pairedPrimary;
    let counter = map.get(bucket.key);
    if (!counter) {
      counter = new TextCounter();
      map.set(bucket.key, counter);
    }
    counter.add(value);
  }

  snapshot(): SectionBilingualBreakdown {
    const pairedPrimary: Record<string, TextCountPair> = {};
    for (const [key, counter] of this.pairedPrimary) {
      pairedPrimary[key] = { characters: counter.characters, cjk: counter.cjk };
    }
    const secondary: Record<string, TextCountPair> = {};
    for (const [key, counter] of this.secondary) {
      secondary[key] = { characters: counter.characters, cjk: counter.cjk };
    }
    return {
      unpaired: { characters: this.unpaired.characters, cjk: this.unpaired.cjk },
      pairedPrimary,
      secondary,
    };
  }
}

/** Subtracts a start snapshot from an end snapshot for split-spine logical chapters (#286). */
export function diffBilingualBreakdowns(
  end: SectionBilingualBreakdown,
  start?: SectionBilingualBreakdown,
): SectionBilingualBreakdown {
  if (!start) return end;
  const subRecord = (
    endMap: Readonly<Record<string, TextCountPair>>,
    startMap: Readonly<Record<string, TextCountPair>>,
  ): Record<string, TextCountPair> => {
    const out: Record<string, TextCountPair> = {};
    for (const [key, endVal] of Object.entries(endMap)) {
      const startVal = startMap[key];
      const characters = Math.max(0, endVal.characters - (startVal?.characters ?? 0));
      const cjk = Math.max(0, endVal.cjk - (startVal?.cjk ?? 0));
      if (characters > 0 || cjk > 0) out[key] = { characters, cjk };
    }
    return out;
  };
  return {
    unpaired: {
      characters: Math.max(0, end.unpaired.characters - start.unpaired.characters),
      cjk: Math.max(0, end.unpaired.cjk - start.unpaired.cjk),
    },
    pairedPrimary: subRecord(end.pairedPrimary, start.pairedPrimary),
    secondary: subRecord(end.secondary, start.secondary),
  };
}

/** Computes exact visible character and CJK counts for `breakdown` under `visibility` (#286). */
export function countVisibleBilingualText(
  breakdown: SectionBilingualBreakdown,
  visibility: BilingualVisibility,
): SectionTextCount {
  const allSecondary = Object.keys(breakdown.secondary);
  const enabledSecondary =
    allSecondary.length > 0
      ? normalizeEnabledSecondaryLanguages(allSecondary, visibility.enabledSecondaryLanguages)
      : [];
  const enabledSet = new Set(enabledSecondary);

  let characters = breakdown.unpaired.characters;
  let cjk = breakdown.unpaired.cjk;

  for (const [key, bucket] of Object.entries(breakdown.pairedPrimary)) {
    const hiddenInTranslation =
      visibility.view === 'translation' &&
      (enabledSet.size === 0 || key.split(' ').some((lang) => enabledSet.has(lang)));
    if (!hiddenInTranslation) {
      characters += bucket.characters;
      cjk += bucket.cjk;
    }
  }

  if (visibility.view !== 'original') {
    for (const [lang, bucket] of Object.entries(breakdown.secondary)) {
      if (enabledSet.has(lang)) {
        characters += bucket.characters;
        cjk += bucket.cjk;
      }
    }
  }

  return { characters, cjk };
}

/**
 * Selects the character count to use for "minutes left in chapter" (#284, #286):
 * uses the exact visible text breakdown when present (accounting for selected
 * trilingual languages and untranslated blocks in Translation view), falling
 * back to `primaryCharacters` for legacy/mock counts.
 */
export function sectionCountForMinutes(
  count: SectionTextCount,
  viewOrVisibility: EpubBilingualView | BilingualVisibility | boolean,
): SectionTextCount {
  const visibility: BilingualVisibility =
    typeof viewOrVisibility === 'boolean'
      ? { view: viewOrVisibility ? 'original' : 'both' }
      : typeof viewOrVisibility === 'string'
        ? { view: viewOrVisibility }
        : viewOrVisibility;

  if (count.bilingualBreakdown) {
    return countVisibleBilingualText(count.bilingualBreakdown, visibility);
  }
  if (
    visibility.view === 'original' &&
    count.primaryCharacters !== undefined &&
    count.primaryCjk !== undefined
  ) {
    return { characters: count.primaryCharacters, cjk: count.primaryCjk };
  }
  if (
    visibility.view === 'translation' &&
    count.primaryCharacters !== undefined &&
    count.primaryCjk !== undefined
  ) {
    const secondaryChars = Math.max(0, count.characters - count.primaryCharacters);
    const secondaryCjk = Math.max(0, count.cjk - count.primaryCjk);
    if (secondaryChars > 0) {
      return { characters: secondaryChars, cjk: secondaryCjk };
    }
  }
  return { characters: count.characters, cjk: count.cjk };
}

const clamp01 = (value: number) => Math.min(Math.max(value, 0), 1);

/**
 * The share of the book before a point `within` (`0..1`) of a section. Without
 * weights every section is an equal share, which is what the reader shows while
 * the measuring pass is still running.
 */
export function bookFraction(
  weights: TextWeights | null,
  sectionCount: number,
  index: number,
  within: number,
): number {
  if (sectionCount <= 0) return 0;
  const section = Math.min(Math.max(index, 0), sectionCount - 1);
  const section01 = clamp01(within);
  const count = weights?.sections[section];
  const start = weights?.starts[section];
  if (!weights || weights.total <= 0 || count === undefined || start === undefined) {
    return (section + section01) / sectionCount;
  }
  return clamp01((start + weightOf(count) * section01) / weights.total);
}

/** The section holding a book fraction, and how far into that section it is. */
export function locateBookFraction(
  weights: TextWeights | null,
  sectionCount: number,
  fraction: number,
): { index: number; within: number } {
  if (sectionCount <= 0) return { index: 0, within: 0 };
  const at = clamp01(fraction);
  if (!weights || weights.total <= 0 || weights.sections.length !== sectionCount) {
    const scaled = at * sectionCount;
    const index = Math.min(Math.floor(scaled), sectionCount - 1);
    return { index, within: clamp01(scaled - index) };
  }
  const target = at * weights.total;
  // The last section that starts at or before the target; binary search, since a
  // drag asks this on every pointer move.
  let low = 0;
  let high = sectionCount - 1;
  while (low < high) {
    const middle = Math.ceil((low + high) / 2);
    if ((weights.starts[middle] ?? Infinity) <= target) low = middle;
    else high = middle - 1;
  }
  const count = weights.sections[low];
  const start = weights.starts[low] ?? 0;
  const within = count ? clamp01((target - start) / weightOf(count)) : 0;
  return { index: low, within };
}

/**
 * Silent reading speeds from Brysbaert (2019) for English, about 238 words or
 * 1,300 characters a minute, and Trauzettel-Klosinski et al. (2012) for Chinese
 * and Japanese, about 260 to 360 characters a minute. Korean Hangul uses the CJK
 * rate too: a syllable block is read far slower than a Latin letter, and no rate
 * of its own is sourced yet, so this errs toward more minutes rather than fewer.
 * A rough guide by design: the readout says "about".
 */
export const ALPHABETIC_CHARS_PER_MINUTE = 1300;
export const CJK_CHARS_PER_MINUTE = 300;

/** Minutes of reading left in a section from a point `within` (`0..1`) of it. */
export function minutesLeftInSection(count: SectionTextCount, within: number): number {
  const left = 1 - clamp01(within);
  const cjk = Math.min(count.cjk, count.characters);
  return (
    (left * (count.characters - cjk)) / ALPHABETIC_CHARS_PER_MINUTE +
    (left * cjk) / CJK_CHARS_PER_MINUTE
  );
}

export function minutesLeftText(minutes: number): string {
  if (!Number.isFinite(minutes) || minutes < 1) return 'Less than a minute left in chapter';
  const rounded = Math.round(minutes);
  if (rounded < 60) {
    return rounded === 1
      ? 'About 1 minute left in chapter'
      : `About ${rounded} minutes left in chapter`;
  }
  const hours = Math.floor(rounded / 60);
  const rest = rounded % 60;
  return `About ${hours} h${rest > 0 ? ` ${rest} min` : ''} left in chapter`;
}

/** Waits for a moment the page is idle, so measuring never delays a page turn. */
export function whenIdle(signal: AbortSignal): Promise<void> {
  return new Promise((resolve, reject) => {
    if (signal.aborted) {
      reject(signal.reason);
      return;
    }
    const onAbort = () => {
      cancel();
      reject(signal.reason);
    };
    const done = () => {
      signal.removeEventListener('abort', onAbort);
      resolve();
    };
    // WebKit has no `requestIdleCallback`, so WKWebView falls back to a timer.
    const idle = globalThis.requestIdleCallback as
      ((callback: () => void, options?: { timeout: number }) => number) | undefined;
    let cancel: () => void;
    if (typeof idle === 'function') {
      const id = idle(done, { timeout: 1000 });
      cancel = () => globalThis.cancelIdleCallback?.(id);
    } else {
      const id = globalThis.setTimeout(done, IDLE_FALLBACK_MS);
      cancel = () => globalThis.clearTimeout(id);
    }
    signal.addEventListener('abort', onAbort, { once: true });
  });
}

/** Without idle callbacks, wait long enough for a page turn's frames to go first. */
const IDLE_FALLBACK_MS = 50;

/**
 * Measures every section in order, one per idle moment, and resolves with the
 * weights. Rejects with the abort reason once `signal` aborts, so a closed book
 * stops loading chapters at once. A section that cannot be read weighs nothing
 * rather than stopping the pass.
 */
export async function measureBook(
  sectionCount: number,
  measure: (index: number) => Promise<SectionTextCount | null>,
  signal: AbortSignal,
  idle: (signal: AbortSignal) => Promise<void> = whenIdle,
): Promise<TextWeights> {
  const sections: SectionTextCount[] = [];
  for (let index = 0; index < sectionCount; index += 1) {
    await idle(signal);
    let count: SectionTextCount | null;
    try {
      count = await measure(index);
    } catch {
      count = null;
    }
    signal.throwIfAborted();
    sections.push(count ?? { characters: 0, cjk: 0 });
  }
  return buildTextWeights(sections);
}

/**
 * Version of the section counting rules (`TextCounter`, `isSpace`, `CJK`,
 * `forEachReadableText`, and bilingual primary/secondary/per-language breakdown #284, #286).
 * Bump this whenever any of those rules change so old cached section weights
 * are treated as misses rather than mixing metrics (#68).
 */
export const TEXT_WEIGHT_RULES_VERSION = 4;

/**
 * Outer map storage key (`synapseread.epubTextWeights.v1`); per-entry counting
 * compatibility is versioned by `TEXT_WEIGHT_RULES_VERSION` above.
 */
const CACHE_KEY = 'synapseread.epubTextWeights.v1';
/** Enough for a reader's current shelf; each entry is a few bytes per chapter. */
const CACHE_LIMIT = 40;

type CachedSectionTuple =
  | [number, number]
  | [number, number, number, number]
  | [number, number, number, number, SectionBilingualBreakdown];

function isValidCountPair(value: unknown): value is TextCountPair {
  if (!value || typeof value !== 'object') return false;
  const pair = value as Record<string, unknown>;
  return (
    typeof pair['characters'] === 'number' &&
    typeof pair['cjk'] === 'number' &&
    Number.isFinite(pair['characters']) &&
    Number.isFinite(pair['cjk']) &&
    pair['characters'] >= 0 &&
    pair['cjk'] >= 0
  );
}

function isValidCountRecord(value: unknown): value is Record<string, TextCountPair> {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return false;
  return Object.values(value as Record<string, unknown>).every(isValidCountPair);
}

function isValidBilingualBreakdown(value: unknown): value is SectionBilingualBreakdown {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return false;
  const candidate = value as Record<string, unknown>;
  return (
    isValidCountPair(candidate['unpaired']) &&
    isValidCountRecord(candidate['pairedPrimary']) &&
    isValidCountRecord(candidate['secondary'])
  );
}

interface CachedBookEntry {
  at: number;
  rules?: number;
  sections: CachedSectionTuple[];
  bilingual?: CachedBilingualSummary;
}

type CachedBooks = Record<string, CachedBookEntry>;

function cacheEntryKey(fileHash: string, swapped: boolean): string {
  return swapped ? `${fileHash}:swapped` : fileHash;
}

function isValidCachedBilingual(value: unknown): value is CachedBilingualSummary {
  if (!value || typeof value !== 'object') return false;
  const candidate = value as Record<string, unknown>;
  if (typeof candidate['isBilingual'] !== 'boolean') return false;
  if (candidate['primary'] !== null && typeof candidate['primary'] !== 'string') return false;
  if (
    !Array.isArray(candidate['secondary']) ||
    !candidate['secondary'].every((item) => typeof item === 'string')
  ) {
    return false;
  }
  const level = candidate['matchLevel'];
  return level === 'primary' || level === 'script' || level === 'region';
}

function readCache(): CachedBooks {
  try {
    const raw = globalThis.localStorage?.getItem(CACHE_KEY);
    const parsed: unknown = raw ? JSON.parse(raw) : null;
    return parsed && typeof parsed === 'object' && !Array.isArray(parsed)
      ? (parsed as CachedBooks)
      : {};
  } catch {
    return {};
  }
}

/**
 * A book's measured text from an earlier open, so reopening it shows the
 * text-based percentage at once instead of re-measuring every chapter. Keyed by
 * the file's content hash, so a changed file is measured afresh. Refreshes `at`
 * on a hit for true LRU eviction (#67). Null when there is none, the rules
 * version differs (#68), or the entry does not fit this book.
 */
export function readCachedWeights(
  fileHash: string,
  sectionCount: number,
  now = Date.now(),
  swapped = false,
): TextWeights | null {
  const books = readCache();
  const key = cacheEntryKey(fileHash, swapped);
  const entry = books[key];
  if (!entry || entry.rules !== TEXT_WEIGHT_RULES_VERSION) return null;
  const sections = entry.sections;
  if (!Array.isArray(sections) || sections.length !== sectionCount) return null;
  const counts: SectionTextCount[] = [];
  for (const tuple of sections) {
    if (!Array.isArray(tuple) || (tuple.length !== 2 && tuple.length !== 4 && tuple.length !== 5)) {
      return null;
    }
    const [characters, cjk, primaryCharacters, primaryCjk, breakdown] = tuple;
    if (
      typeof characters !== 'number' ||
      typeof cjk !== 'number' ||
      !Number.isFinite(characters) ||
      !Number.isFinite(cjk) ||
      characters < 0 ||
      cjk < 0
    ) {
      return null;
    }
    if (tuple.length === 4 || tuple.length === 5) {
      if (
        typeof primaryCharacters !== 'number' ||
        typeof primaryCjk !== 'number' ||
        !Number.isFinite(primaryCharacters) ||
        !Number.isFinite(primaryCjk) ||
        primaryCharacters < 0 ||
        primaryCjk < 0
      ) {
        return null;
      }
      if (tuple.length === 5) {
        if (!isValidBilingualBreakdown(breakdown)) return null;
        counts.push({
          characters,
          cjk,
          primaryCharacters,
          primaryCjk,
          bilingualBreakdown: breakdown,
        });
      } else {
        counts.push({ characters, cjk, primaryCharacters, primaryCjk });
      }
    } else {
      counts.push({ characters, cjk });
    }
  }
  const bilingual = isValidCachedBilingual(entry.bilingual) ? entry.bilingual : undefined;
  try {
    books[key] = { ...entry, at: now };
    globalThis.localStorage?.setItem(CACHE_KEY, JSON.stringify(books));
  } catch {
    // Storage can be full or read-only; the validated hit is still usable.
  }
  return buildTextWeights(counts, bilingual);
}

/** Remembers a measured book, dropping the least recently used past the limit. */
export function writeCachedWeights(
  fileHash: string,
  weights: TextWeights,
  now = Date.now(),
  swapped = false,
): void {
  try {
    const books = readCache();
    const key = cacheEntryKey(fileHash, swapped);
    books[key] = {
      at: now,
      rules: TEXT_WEIGHT_RULES_VERSION,
      sections: weights.sections.map((count): CachedSectionTuple => {
        if (count.primaryCharacters !== undefined && count.primaryCjk !== undefined) {
          return count.bilingualBreakdown !== undefined
            ? [
                count.characters,
                count.cjk,
                count.primaryCharacters,
                count.primaryCjk,
                count.bilingualBreakdown,
              ]
            : [count.characters, count.cjk, count.primaryCharacters, count.primaryCjk];
        }
        return [count.characters, count.cjk];
      }),
      ...(weights.bilingual !== undefined ? { bilingual: weights.bilingual } : {}),
    };
    const kept = Object.entries(books)
      .sort(([, one], [, two]) => (two.at ?? 0) - (one.at ?? 0))
      .slice(0, CACHE_LIMIT);
    globalThis.localStorage?.setItem(CACHE_KEY, JSON.stringify(Object.fromEntries(kept)));
  } catch {
    // Storage can be full or disabled; the book is simply measured again next time.
  }
}
