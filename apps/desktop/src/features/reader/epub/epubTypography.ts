export const DEFAULT_EPUB_ROOT_PX = 16;
/** Baseline body font size at 100% (`1.05 * 16px`), independent of book root `font-size`. */
export const DEFAULT_EPUB_BODY_PX = 16.8;

const WIDE_TABLE_ATTR = 'data-synapse-wide-table';
const SCALED_FONT_ATTR = 'data-synapse-scaled-font';
const UNJUSTIFIED_ATTR = 'data-synapse-unjustified';

/**
 * Elements whose font sizes never contain reflowable prose and should not be
 * probed or overridden during fixed-size font scaling (#257).
 */
const SKIP_FONT_SCALE_TAGS = new Set([
  'head',
  'style',
  'script',
  'noscript',
  'template',
  'meta',
  'link',
  'title',
  'br',
  'hr',
  'wbr',
  'img',
  'picture',
  'source',
  'video',
  'audio',
  'track',
  'canvas',
  'iframe',
  'object',
  'embed',
  'area',
  'map',
  'colgroup',
  'col',
]);

const PROSE_JUSTIFY_SELECTOR = 'p, li, dd, dt, blockquote';

interface SavedInlineProp {
  value: string;
  priority: string;
}

interface SavedJustifyProps {
  textAlign: SavedInlineProp;
  hyphens: SavedInlineProp;
  webkitHyphens: SavedInlineProp;
}

interface FixedFontElementEntry {
  element: Element;
  basePx: number;
  original: SavedInlineProp;
}

export interface ChapterTypographyCalibration {
  readonly baseRootPx: number;
  readonly fixedElements: readonly FixedFontElementEntry[];
}

const chapterCalibrations = new WeakMap<Document, ChapterTypographyCalibration>();
const savedJustifyInline = new WeakMap<Element, SavedJustifyProps>();

/**
 * Parses a computed CSS `font-size` into CSS pixels.
 *
 * Real browsers (Chromium, WebKit) always return `px` from `getComputedStyle`,
 * hitting the fast path directly. Supporting relative/physical units here lets
 * the exact same calibration logic run cleanly under jsdom unit tests as well.
 */
export function parseComputedFontSizePx(
  raw: string | null | undefined,
  parentPx: number,
  rootPx: number,
): number | null {
  if (!raw) return null;
  const trimmed = raw.trim().toLowerCase();
  if (!trimmed) return null;
  if (trimmed.endsWith('px')) {
    const value = Number.parseFloat(trimmed);
    return Number.isFinite(value) && value > 0 ? value : null;
  }
  const match = /^(-?\d+(?:\.\d+)?|\.\d+)(pt|rem|em|%|pc|in|cm|mm|q)$/.exec(trimmed);
  if (match) {
    const value = Number.parseFloat(match[1] ?? '');
    const unit = match[2];
    if (!Number.isFinite(value) || value <= 0) return null;
    switch (unit) {
      case 'pt':
        return (value * 96) / 72;
      case 'pc':
        return value * 16;
      case 'in':
        return value * 96;
      case 'cm':
        return (value * 96) / 2.54;
      case 'mm':
        return (value * 96) / 25.4;
      case 'q':
        return (value * 96) / 101.6;
      case 'rem':
        return value * rootPx;
      case 'em':
        return value * parentPx;
      case '%':
        return (value / 100) * parentPx;
      default:
        return null;
    }
  }
  // CSS font-size keywords (mainly encountered in jsdom when not resolved to px).
  switch (trimmed) {
    case 'xx-small':
      return 9;
    case 'x-small':
      return 10;
    case 'small':
      return 13;
    case 'medium':
      return 16;
    case 'large':
      return 18;
    case 'x-large':
      return 24;
    case 'xx-large':
      return 32;
    case 'xxx-large':
      return 48;
    case 'smaller':
      return parentPx / 1.2;
    case 'larger':
      return parentPx * 1.2;
    default:
      return null;
  }
}

function isInsideSvg(element: Element): boolean {
  const tag = element.localName.toLowerCase();
  if (tag === 'svg') return true;
  if (element.namespaceURI === 'http://www.w3.org/2000/svg') return true;
  return element.closest('svg') !== null;
}

function collectScalableElements(body: Element): Element[] {
  const elements: Element[] = [];
  for (const el of body.querySelectorAll('*')) {
    const tag = el.localName.toLowerCase();
    if (SKIP_FONT_SCALE_TAGS.has(tag)) continue;
    if (isInsideSvg(el)) continue;
    elements.push(el);
  }
  return elements;
}

function measureTreeFontSizes(
  view: Window,
  body: Element,
  elements: readonly Element[],
  rootPx: number,
  bodyPx: number,
): Map<Element, number> {
  const sizes = new Map<Element, number>();
  sizes.set(body, bodyPx);
  for (const el of elements) {
    const parentPx = (el.parentElement && sizes.get(el.parentElement)) || bodyPx;
    const raw = view.getComputedStyle(el as HTMLElement).fontSize;
    const px = parseComputedFontSizePx(raw, parentPx, rootPx) ?? parentPx;
    sizes.set(el, px);
  }
  return sizes;
}

/**
 * Calibrates a live chapter document once to discover:
 * 1. The book's own root `font-size` (e.g. `10px` under `html { font-size: 62.5% }`,
 *    or `16px` normally), so `rem`-sized rules scale cleanly while `body` stays at
 *    `16.8px` at 100% (#257).
 * 2. Every element whose computed `font-size` does not follow root/`body` scaling
 *    (e.g. `pt`, `px`, or absolute keyword rules), batched level-by-level so a
 *    chapter incurs only 2–3 style recalculations instead of one per paragraph.
 */
export function calibrateChapterTypography(
  chapterDoc: Document,
  prefsStyle: Element,
  buildCssForScale: (fontSizePercent: number, baseRootPx: number) => string,
): ChapterTypographyCalibration | null {
  const cached = chapterCalibrations.get(chapterDoc);
  if (cached) return cached;

  const root = chapterDoc.documentElement;
  const body = chapterDoc.body;
  const view = chapterDoc.defaultView;
  if (!root || !body || !view) return null;

  // Step 1: read the book's own root font-size with user preference CSS cleared.
  const previousCss = prefsStyle.textContent ?? '';
  prefsStyle.textContent = '';
  const rawRootSize = view.getComputedStyle(root).fontSize;
  const baseRootPx =
    parseComputedFontSizePx(rawRootSize, DEFAULT_EPUB_ROOT_PX, DEFAULT_EPUB_ROOT_PX) ??
    DEFAULT_EPUB_ROOT_PX;

  // Step 2: measure baseline sizes at 100% (root = baseRootPx, body = 16.8px).
  prefsStyle.textContent = buildCssForScale(100, baseRootPx);
  const elements = collectScalableElements(body);
  const baseSizes = measureTreeFontSizes(view, body, elements, baseRootPx, DEFAULT_EPUB_BODY_PX);

  // Step 3: probe at 200% in batches (parents before children) to find elements
  // whose computed size stayed fixed rather than scaling with `html`/`body`.
  const PROBE_SCALE = 2;
  prefsStyle.textContent = buildCssForScale(100 * PROBE_SCALE, baseRootPx);

  const fixedEntries: FixedFontElementEntry[] = [];
  const fixedSet = new Set<Element>();
  let candidates: readonly Element[] = elements;

  for (let pass = 0; pass < 8 && candidates.length > 0; pass += 1) {
    const probeSizes = measureTreeFontSizes(
      view,
      body,
      elements,
      baseRootPx * PROBE_SCALE,
      DEFAULT_EPUB_BODY_PX * PROBE_SCALE,
    );
    const newlyFixed: FixedFontElementEntry[] = [];
    const failedThisPass = new Set<Element>();

    for (const el of candidates) {
      const basePx = baseSizes.get(el);
      const probePx = probeSizes.get(el);
      if (basePx === undefined || probePx === undefined || basePx <= 0) continue;
      if (probePx >= basePx * 1.75) continue;
      failedThisPass.add(el);
      // Only fix top-most failing roots in this pass; their descendants will
      // automatically follow if they use relative units (`em`, `%`, `smaller`).
      let ancestorFailed = false;
      for (
        let parent = el.parentElement;
        parent && parent !== body;
        parent = parent.parentElement
      ) {
        if (failedThisPass.has(parent)) {
          ancestorFailed = true;
          break;
        }
      }
      if (ancestorFailed || fixedSet.has(el)) continue;

      const style = (el as HTMLElement).style;
      newlyFixed.push({
        element: el,
        basePx,
        original: {
          value: style.getPropertyValue('font-size'),
          priority: style.getPropertyPriority('font-size'),
        },
      });
      fixedSet.add(el);
    }

    if (newlyFixed.length === 0) break;

    for (const entry of newlyFixed) {
      (entry.element as HTMLElement).style.setProperty(
        'font-size',
        `${(entry.basePx * PROBE_SCALE).toFixed(3)}px`,
        'important',
      );
      fixedEntries.push(entry);
    }

    // Next pass only inspects descendants of elements newly fixed in this pass
    // (catches nested absolute-unit rules like `<span style="font-size: 10pt">`
    // inside `<p style="font-size: 12pt">`).
    const nextCandidates: Element[] = [];
    for (const el of candidates) {
      if (fixedSet.has(el)) continue;
      if (failedThisPass.has(el)) nextCandidates.push(el);
    }
    candidates = nextCandidates;
  }

  // Restore inline probe overrides before returning control to the caller.
  for (const entry of fixedEntries) {
    const style = (entry.element as HTMLElement).style;
    if (entry.original.value) {
      style.setProperty('font-size', entry.original.value, entry.original.priority);
    } else {
      style.removeProperty('font-size');
    }
  }
  prefsStyle.textContent = previousCss;

  const calibration: ChapterTypographyCalibration = {
    baseRootPx,
    fixedElements: fixedEntries,
  };
  chapterCalibrations.set(chapterDoc, calibration);
  return calibration;
}

/**
 * Applies `fontSizePercent` scaling to fixed-size elements discovered during
 * chapter calibration, restoring original inline styles cleanly at 100%.
 * Returns true if any inline font-size was mutated.
 */
export function applyChapterFontScale(
  calibration: ChapterTypographyCalibration | null,
  fontSizePercent: number,
): boolean {
  if (!calibration || calibration.fixedElements.length === 0) return false;
  const scale = fontSizePercent / 100;
  let changed = false;
  for (const entry of calibration.fixedElements) {
    const el = entry.element;
    if (!el.isConnected) continue;
    const style = (el as HTMLElement).style;
    if (Math.abs(scale - 1) < 1e-6) {
      if (el.hasAttribute(SCALED_FONT_ATTR)) {
        if (entry.original.value) {
          style.setProperty('font-size', entry.original.value, entry.original.priority);
        } else {
          style.removeProperty('font-size');
        }
        el.removeAttribute(SCALED_FONT_ATTR);
        changed = true;
      }
    } else {
      const targetPx = entry.basePx * scale;
      const currentRaw = style.getPropertyValue('font-size').trim().toLowerCase();
      const currentPx = currentRaw.endsWith('px') ? Number.parseFloat(currentRaw) : Number.NaN;
      const sameSize = Number.isFinite(currentPx) && Math.abs(currentPx - targetPx) < 1e-3;
      if (!sameSize || style.getPropertyPriority('font-size') !== 'important') {
        style.setProperty('font-size', `${targetPx.toFixed(3)}px`, 'important');
        changed = true;
      }
      el.setAttribute(SCALED_FONT_ATTR, 'true');
    }
  }
  return changed;
}

function revertUnjustifiedElements(chapterDoc: Document): void {
  for (const el of chapterDoc.querySelectorAll(`[${UNJUSTIFIED_ATTR}]`)) {
    const saved = savedJustifyInline.get(el);
    const style = (el as HTMLElement).style;
    if (saved) {
      if (saved.textAlign.value) {
        style.setProperty('text-align', saved.textAlign.value, saved.textAlign.priority);
      } else {
        style.removeProperty('text-align');
      }
      if (saved.hyphens.value) {
        style.setProperty('hyphens', saved.hyphens.value, saved.hyphens.priority);
      } else {
        style.removeProperty('hyphens');
      }
      if (saved.webkitHyphens.value) {
        style.setProperty(
          '-webkit-hyphens',
          saved.webkitHyphens.value,
          saved.webkitHyphens.priority,
        );
      } else {
        style.removeProperty('-webkit-hyphens');
      }
      savedJustifyInline.delete(el);
    }
    el.removeAttribute(UNJUSTIFIED_ATTR);
  }
}

/**
 * When `justify` is off, replaces only paragraphs/blocks whose computed
 * alignment is `justify` (or `justify-all`) with ragged `start`, leaving
 * centered titles, epigraph credits, and right-aligned lines untouched (#257).
 */
export function applyChapterJustify(chapterDoc: Document, justify: boolean): void {
  revertUnjustifiedElements(chapterDoc);
  if (justify) return;
  const body = chapterDoc.body;
  const view = chapterDoc.defaultView;
  if (!body || !view) return;

  for (const el of body.querySelectorAll(PROSE_JUSTIFY_SELECTOR)) {
    const computedAlign = view
      .getComputedStyle(el as HTMLElement)
      .textAlign.trim()
      .toLowerCase();
    if (computedAlign !== 'justify' && computedAlign !== 'justify-all') continue;
    const style = (el as HTMLElement).style;
    savedJustifyInline.set(el, {
      textAlign: {
        value: style.getPropertyValue('text-align'),
        priority: style.getPropertyPriority('text-align'),
      },
      hyphens: {
        value: style.getPropertyValue('hyphens'),
        priority: style.getPropertyPriority('hyphens'),
      },
      webkitHyphens: {
        value: style.getPropertyValue('-webkit-hyphens'),
        priority: style.getPropertyPriority('-webkit-hyphens'),
      },
    });
    style.setProperty('text-align', 'start', 'important');
    style.setProperty('hyphens', 'manual', 'important');
    style.setProperty('-webkit-hyphens', 'manual', 'important');
    el.setAttribute(UNJUSTIFIED_ATTR, 'true');
  }
}

/**
 * Marks tables wider than the paginated text column with `data-synapse-wide-table="true"`
 * so CSS contains them in a horizontal scroll box instead of letting them spill across
 * the spine or inflate "pages left" (#252).
 *
 * Narrow tables and Scroll mode stay untouched (`display: table`).
 * Returns `true` when any table's attribute changed so the caller can reframe the view.
 */
export function syncWideTables(
  chapterDoc: Document,
  options: { paginated: boolean; columnWidth?: number | undefined },
): boolean {
  const body = chapterDoc.body;
  if (!body) return false;
  const tables = Array.from(body.querySelectorAll('table'));
  if (tables.length === 0) return false;

  let changed = false;
  if (!options.paginated) {
    for (const table of tables) {
      if (table.hasAttribute(WIDE_TABLE_ATTR)) {
        table.removeAttribute(WIDE_TABLE_ATTR);
        changed = true;
      }
    }
    return changed;
  }

  const view = chapterDoc.defaultView;
  const computedColumnWidth = view ? Number.parseFloat(view.getComputedStyle(body).columnWidth) : 0;
  const fallbackColumnWidth = options.columnWidth ?? 0;
  const columnWidth =
    Number.isFinite(computedColumnWidth) && computedColumnWidth > 0
      ? computedColumnWidth
      : fallbackColumnWidth > 0
        ? fallbackColumnWidth
        : body.clientWidth;

  if (!Number.isFinite(columnWidth) || columnWidth <= 0) return false;

  for (const table of tables) {
    // Do not independently mark nested layout tables inside an already-wide table.
    const outerWide = table.parentElement?.closest(`table[${WIDE_TABLE_ATTR}="true"]`);
    if (outerWide) {
      if (table.hasAttribute(WIDE_TABLE_ATTR)) {
        table.removeAttribute(WIDE_TABLE_ATTR);
        changed = true;
      }
      continue;
    }

    const parentWidth = table.parentElement?.clientWidth ?? 0;
    const availableWidth = parentWidth > 0 && parentWidth < columnWidth ? parentWidth : columnWidth;
    const intrinsicWidth = Math.max(table.scrollWidth, table.getBoundingClientRect().width);
    const shouldBeWide = intrinsicWidth > availableWidth + 1;
    const wasWide = table.hasAttribute(WIDE_TABLE_ATTR);
    if (shouldBeWide && !wasWide) {
      table.setAttribute(WIDE_TABLE_ATTR, 'true');
      changed = true;
    } else if (!shouldBeWide && wasWide) {
      table.removeAttribute(WIDE_TABLE_ATTR);
      changed = true;
    }
  }

  return changed;
}

/**
 * Computes the laid-out horizontal span of `chapterDoc.body` (matching epub.js'
 * `contents.textWidth()`), except that any `table[data-synapse-wide-table="true"]`
 * is measured by its own clipped border box rather than descending into scrolled-off
 * table cells whose unclipped `Range.getBoundingClientRect()` would otherwise
 * inflate the iframe width and "pages left in chapter" (#252).
 */
export function measureClippedTextWidth(chapterDoc: Document): number | null {
  const body = chapterDoc.body;
  const view = chapterDoc.defaultView;
  if (!body || !view) return null;

  let minLeft = Number.POSITIVE_INFINITY;
  let maxRight = Number.NEGATIVE_INFINITY;
  const range = chapterDoc.createRange();

  const includeRect = (rect: DOMRect) => {
    if (rect.width <= 0 && rect.height <= 0) return;
    if (rect.left < minLeft) minLeft = rect.left;
    if (rect.right > maxRight) maxRight = rect.right;
  };

  const walk = (container: Element) => {
    for (let child = container.firstChild; child; child = child.nextSibling) {
      if (child.nodeType === Node.TEXT_NODE) {
        if (!child.textContent || !/\S/.test(child.textContent)) continue;
        range.selectNode(child);
        includeRect(range.getBoundingClientRect());
        continue;
      }
      if (child.nodeType !== Node.ELEMENT_NODE) continue;
      const el = child as Element;
      const tag = el.localName.toLowerCase();
      if (tag === 'script' || tag === 'style' || tag === 'noscript' || tag === 'template') {
        continue;
      }
      if (el.getAttribute(WIDE_TABLE_ATTR) === 'true') {
        includeRect(el.getBoundingClientRect());
        continue;
      }
      if (el.querySelector(`table[${WIDE_TABLE_ATTR}="true"]`) !== null) {
        walk(el);
        continue;
      }
      range.selectNode(el);
      includeRect(range.getBoundingClientRect());
    }
  };

  walk(body);
  if (!Number.isFinite(minLeft) || !Number.isFinite(maxRight)) return null;

  const computed = view.getComputedStyle(body);
  const extraHorizontal =
    (Number.parseFloat(computed.paddingLeft) || 0) +
    (Number.parseFloat(computed.paddingRight) || 0) +
    (Number.parseFloat(computed.borderLeftWidth) || 0) +
    (Number.parseFloat(computed.borderRightWidth) || 0);

  return Math.round(Math.max(0, maxRight - minLeft) + extraHorizontal);
}

/**
 * Computes the next `scrollLeft` needed to bring an offscreen target range into
 * view inside a horizontally scrollable wide table (#252).
 *
 * LTR containers scroll within `[0, maxScroll]`, whereas RTL containers in
 * Chromium/WebKit/Firefox start at `0` on the right edge and scroll leftward
 * into `[-maxScroll, 0]`. Returns `null` when the target is already visible or
 * the table cannot scroll.
 */
export function computeWideTableScrollLeft(params: {
  currentScrollLeft: number;
  scrollWidth: number;
  clientWidth: number;
  tableLeft: number;
  tableRight: number;
  targetLeft: number;
  targetRight: number;
  isRtl: boolean;
  padding?: number;
}): number | null {
  const {
    currentScrollLeft,
    scrollWidth,
    clientWidth,
    tableLeft,
    tableRight,
    targetLeft,
    targetRight,
    isRtl,
    padding = 16,
  } = params;
  if (targetLeft >= tableLeft && targetRight <= tableRight) return null;
  const maxScroll = Math.max(0, scrollWidth - clientWidth);
  if (maxScroll <= 0) return null;
  const delta = isRtl ? targetRight - tableRight + padding : targetLeft - tableLeft - padding;
  const minBound = isRtl ? -maxScroll : 0;
  const maxBound = isRtl ? 0 : maxScroll;
  return Math.min(Math.max(currentScrollLeft + delta, minBound), maxBound);
}

export { WIDE_TABLE_ATTR };
