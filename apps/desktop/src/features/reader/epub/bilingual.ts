import { PAGE_PALETTES, resolveReadingTheme } from '@/features/reader/appearance/themes';
import type { ReadingTheme } from '@/types/domain';

const DC_NS = 'http://purl.org/dc/elements/1.1/';
const XML_NS = 'http://www.w3.org/XML/1998/namespace';

export const BILINGUAL_ATTR = 'data-synapse-bilingual';
export const BILINGUAL_PAIR_ATTR = 'data-synapse-bilingual-pair';
export const BILINGUAL_REVEALED_ATTR = 'data-synapse-bilingual-revealed';
export const BILINGUAL_STYLE_ATTR = 'data-synapse-bilingual';

/**
 * Block and container elements eligible to be marked as secondary-language
 * translation blocks. Inline elements (`span`, `em`, `strong`, `a`, `code`) are
 * handled separately only when they represent a whole-block or `<br>`-separated
 * translation inside a shared block (#281). Ruby annotations (`ruby`, `rt`,
 * `rp`), code blocks (`pre`), media (`svg`, `math`), and document roots
 * (`html`, `body`) are intentionally excluded.
 */
const SECONDARY_BLOCK_TAGS = new Set([
  'p',
  'div',
  'section',
  'article',
  'header',
  'aside',
  'blockquote',
  'ul',
  'ol',
  'dl',
  'li',
  'dd',
  'dt',
  'h1',
  'h2',
  'h3',
  'h4',
  'h5',
  'h6',
  'figure',
  'figcaption',
  'table',
  'caption',
  'tr',
  'td',
  'th',
]);

/**
 * Block-level tags used to distinguish mixed multi-language containers (e.g. a
 * `<section lang="zh">` containing `<p lang="en">` blocks) from a translated
 * paragraph that merely tags an inline foreign word (`<span lang="en">Pod</span>`).
 */
export const BILINGUAL_BLOCK_LEVEL_TAGS: ReadonlySet<string> = new Set([
  ...SECONDARY_BLOCK_TAGS,
  'thead',
  'tbody',
  'tfoot',
  'footer',
  'main',
  'nav',
  'address',
  'details',
  'summary',
  'pre',
  'form',
  'fieldset',
  'hr',
]);

const BLOCK_LEVEL_TAGS = BILINGUAL_BLOCK_LEVEL_TAGS;

/** Elements whose subtrees are never traversed for secondary block marking. */
const SKIP_SUBTREE_TAGS = new Set(['ruby', 'rt', 'rp', 'pre', 'svg', 'math', 'script', 'style']);

/**
 * Maximum length of a contiguous run of same-category secondary blocks directly
 * adjacent to a compatible primary block that still counts as a one-to-many
 * split translation (#279), rather than an unpaired foreign-language passage.
 */
const MAX_ONE_TO_MANY_RUN = 4;

type PairCategory =
  | 'prose'
  | 'heading'
  | 'list'
  | 'list-item'
  | 'definition-list'
  | 'definition'
  | 'table'
  | 'caption'
  | 'table-row'
  | 'table-cell'
  | 'figure';

function pairCategoryOf(element: Element): PairCategory | null {
  switch (element.localName.toLowerCase()) {
    case 'p':
    case 'div':
    case 'section':
    case 'article':
    case 'aside':
    case 'blockquote':
    case 'figcaption':
      return 'prose';
    case 'h1':
    case 'h2':
    case 'h3':
    case 'h4':
    case 'h5':
    case 'h6':
    case 'header':
      return 'heading';
    case 'ul':
    case 'ol':
      return 'list';
    case 'li':
      return 'list-item';
    case 'dl':
      return 'definition-list';
    case 'dd':
    case 'dt':
      return 'definition';
    case 'table':
      return 'table';
    case 'caption':
      return 'caption';
    case 'tr':
      return 'table-row';
    case 'td':
    case 'th':
      return 'table-cell';
    case 'figure':
      return 'figure';
    default:
      return null;
  }
}

export interface BilingualBookInfo {
  readonly isBilingual: boolean;
  readonly primary: string | null;
  readonly secondary: readonly string[];
  readonly languages: readonly string[];
}

/**
 * Normalizes a BCP 47 language tag to its lowercase primary language subtag
 * (e.g. `en-US` → `en`, `zh-Hans` / `zh-CN` → `zh`). Returns `null` for empty
 * or non-language tags.
 */
export function normalizeLanguageTag(raw: string | null | undefined): string | null {
  if (!raw) return null;
  const trimmed = raw.trim().toLowerCase();
  if (!trimmed) return null;
  const primary = trimmed.split(/[-_]/)[0] ?? '';
  if (!/^[a-z]{2,8}$/.test(primary)) return null;
  return primary;
}

/**
 * Extracts all distinct normalized `<dc:language>` values from an OPF XML
 * string or parsed XML document, preserving OPF document order.
 */
export function extractOpfLanguages(opf: string | Document | null | undefined): string[] {
  if (!opf) return [];
  let doc: Document;
  if (typeof opf === 'string') {
    if (!opf.trim()) return [];
    const parsed = new DOMParser().parseFromString(opf, 'application/xml');
    if (parsed.getElementsByTagName('parsererror').length > 0) return [];
    doc = parsed;
  } else {
    doc = opf;
  }

  let nodes = Array.from(doc.getElementsByTagNameNS(DC_NS, 'language'));
  if (nodes.length === 0) {
    // Fallback for OPFs that omit or misdeclare the Dublin Core namespace.
    nodes = Array.from(doc.getElementsByTagName('*')).filter((el) => {
      const local = el.localName.toLowerCase();
      return local === 'language' || el.tagName.toLowerCase() === 'dc:language';
    });
  }

  const seen = new Set<string>();
  const languages: string[] = [];
  for (const node of nodes) {
    const normalized = normalizeLanguageTag(node.textContent);
    if (normalized && !seen.has(normalized)) {
      seen.add(normalized);
      languages.push(normalized);
    }
  }
  return languages;
}

/**
 * Classifies an EPUB as bilingual only when its OPF declares at least two
 * distinct normalized `<dc:language>` entries and the book is reflowable
 * (`!isFixedLayout`). First language is primary (original); remaining are
 * secondary (translation).
 */
export function detectBilingualBook(
  opf: string | Document | null | undefined,
  isFixedLayout: boolean,
): BilingualBookInfo {
  const languages = extractOpfLanguages(opf);
  const primary = languages[0] ?? null;
  if (isFixedLayout || languages.length < 2) {
    return {
      isBilingual: false,
      primary,
      secondary: [],
      languages,
    };
  }
  return {
    isBilingual: true,
    primary,
    secondary: languages.slice(1),
    languages,
  };
}

function explicitElementLanguage(element: Element): string | null {
  const xmlLang =
    element.getAttributeNS(XML_NS, 'lang') || element.getAttribute('xml:lang') || null;
  const normalizedXml = normalizeLanguageTag(xmlLang);
  if (normalizedXml) return normalizedXml;
  return normalizeLanguageTag(element.getAttribute('lang'));
}

function hasExplicitPrimaryBlockDescendant(element: Element, primary: string): boolean {
  for (const descendant of element.querySelectorAll('*')) {
    const tag = descendant.localName.toLowerCase();
    if (!BLOCK_LEVEL_TAGS.has(tag)) continue;
    if (explicitElementLanguage(descendant) === primary) return true;
  }
  return false;
}

function isMeaningfulChildNode(node: ChildNode): boolean {
  if (node.nodeType === Node.COMMENT_NODE) return false;
  if (node.nodeType === Node.TEXT_NODE) return (node.textContent ?? '').trim().length > 0;
  return node.nodeType === Node.ELEMENT_NODE;
}

function isBrElement(node: ChildNode): node is Element {
  return node.nodeType === Node.ELEMENT_NODE && (node as Element).localName.toLowerCase() === 'br';
}

function isSecondaryInlineElement(
  node: ChildNode,
  secondarySet: ReadonlySet<string>,
  primary: string,
): node is Element {
  if (node.nodeType !== Node.ELEMENT_NODE) return false;
  const el = node as Element;
  const tag = el.localName.toLowerCase();
  if (tag === 'br' || BLOCK_LEVEL_TAGS.has(tag) || SKIP_SUBTREE_TAGS.has(tag)) return false;
  const lang = explicitElementLanguage(el);
  if (lang === null || !secondarySet.has(lang)) return false;
  return !hasExplicitPrimaryBlockDescendant(el, primary);
}

/**
 * Marks secondary-language translation blocks, pure secondary containers,
 * shared-block inline translations (whole-block or `<br>`-separated), and
 * adjacent original/translation pairs in-place using `data-synapse-bilingual*`
 * attributes only. Never inserts, removes, wraps, or reorders DOM nodes so
 * EPUB CFIs stay 100% stable.
 *
 * Chapters whose marked secondary blocks are mostly unpaired with an original
 * (e.g. foreign-language appendices or anthologies, #279) are left unmarked.
 */
export function markBilingualChapter(chapter: Document, info: BilingualBookInfo): void {
  if (!info.isBilingual || !info.primary || info.secondary.length === 0) return;
  const body = chapter.body;
  if (!body) return;

  const primary = info.primary;
  const secondarySet = new Set(info.secondary);

  const clearChapterMarkers = (): void => {
    for (const marked of body.querySelectorAll(`[${BILINGUAL_ATTR}], [${BILINGUAL_PAIR_ATTR}]`)) {
      marked.removeAttribute(BILINGUAL_ATTR);
      marked.removeAttribute(BILINGUAL_PAIR_ATTR);
    }
  };

  // Clear previous bilingual markers (preserving any temporary reveal attribute)
  // so re-running on the same document is idempotent.
  clearChapterMarkers();

  /** Inline secondary elements paired with original text via `<br>` inside the same block. */
  const brPairedSecondaryElements = new Set<Element>();
  /** Blocks whose sole meaningful content is a marked secondary inline element (e.g. `<td><span lang="it">…</span></td>`). */
  const wholeBlockSecondaryParent = new Map<Element, Element>();

  const markSharedBlockInlineTranslations = (block: Element): boolean => {
    const meaningful = Array.from(block.childNodes).filter(isMeaningfulChildNode);
    if (meaningful.length === 0) return false;

    // Whole-block inline translation: `<td><span lang="it">…</span></td>` (#281).
    if (meaningful.length === 1) {
      const only = meaningful[0];
      if (only && isSecondaryInlineElement(only, secondarySet, primary)) {
        only.setAttribute(BILINGUAL_ATTR, 'secondary');
        wholeBlockSecondaryParent.set(block, only);
        return true;
      }
      return false;
    }

    // `<br>`-separated inline translation inside a shared block:
    // `<li>Original<br/><span lang="zh">译文</span></li>` (#281).
    if (!meaningful.some(isBrElement)) return false;

    const segments: ChildNode[][] = [[]];
    const separators: Element[] = [];
    for (const node of meaningful) {
      if (isBrElement(node)) {
        separators.push(node);
        segments.push([]);
      } else {
        segments[segments.length - 1]?.push(node);
      }
    }

    const segmentKinds = segments.map((seg): 'empty' | 'secondary' | 'primary' => {
      if (seg.length === 0) return 'empty';
      return seg.every((node) => isSecondaryInlineElement(node, secondarySet, primary))
        ? 'secondary'
        : 'primary';
    });

    if (!segmentKinds.includes('primary') || !segmentKinds.includes('secondary')) {
      return false;
    }

    let markedAny = false;
    for (let idx = 0; idx < segments.length; idx += 1) {
      if (segmentKinds[idx] !== 'secondary') continue;
      const seg = segments[idx] ?? [];
      for (const node of seg) {
        const el = node as Element;
        el.setAttribute(BILINGUAL_ATTR, 'secondary');
        brPairedSecondaryElements.add(el);
        markedAny = true;
      }
      const br = idx > 0 ? separators[idx - 1] : separators[0];
      if (br) {
        br.setAttribute(BILINGUAL_ATTR, 'secondary');
      }
    }
    return markedAny;
  };

  const markSubtree = (parent: Element, inheritedLang: string | null): void => {
    for (const child of Array.from(parent.children)) {
      const tag = child.localName.toLowerCase();
      if (tag === 'html' || tag === 'body' || SKIP_SUBTREE_TAGS.has(tag)) continue;
      if (child.getAttribute(BILINGUAL_ATTR) === 'secondary') continue;

      const explicitLang = explicitElementLanguage(child);
      const effectiveLang = explicitLang ?? inheritedLang;
      if (
        effectiveLang !== null &&
        secondarySet.has(effectiveLang) &&
        SECONDARY_BLOCK_TAGS.has(tag) &&
        !hasExplicitPrimaryBlockDescendant(child, primary)
      ) {
        child.setAttribute(BILINGUAL_ATTR, 'secondary');
        // Never double-mark descendants inside an already-marked secondary block.
        continue;
      }

      if (SECONDARY_BLOCK_TAGS.has(tag) && markSharedBlockInlineTranslations(child)) {
        // Whole-block or `<br>`-separated inline translation handled at this block.
        if (wholeBlockSecondaryParent.has(child)) continue;
      }

      markSubtree(child, effectiveLang);
    }
  };

  markSubtree(body, null);

  // Mark adjacent heterogeneous pairs per parent container. Pair ordering
  // (`primary → secondary` vs `secondary → primary`) is inferred per parent from
  // its first adjacent compatible heterogeneous block pair.
  type ChildKind = 'primary' | 'secondary' | 'other';

  const classifyDirectChild = (child: Element): ChildKind => {
    if (child.getAttribute(BILINGUAL_ATTR) === 'secondary') return 'secondary';
    if (wholeBlockSecondaryParent.has(child)) return 'secondary';
    if (child.hasAttribute('hidden')) return 'other';
    const tag = child.localName.toLowerCase();
    if (!SECONDARY_BLOCK_TAGS.has(tag)) return 'other';
    // A wrapper container that already holds marked secondary descendants is a
    // pair container rather than a primary block to pair with its siblings.
    if (child.querySelector(`[${BILINGUAL_ATTR}="secondary"]`) !== null) return 'other';
    return 'primary';
  };

  const pairedSecondaryUnits = new Set<Element>(brPairedSecondaryElements);

  const pairChildren = (parent: Element): void => {
    const children = Array.from(parent.children);
    if (children.length >= 2) {
      const kinds = children.map(classifyDirectChild);
      const categories = children.map(pairCategoryOf);

      let leadKind: 'primary' | 'secondary' | null = null;
      let followKind: 'primary' | 'secondary' | null = null;

      for (let i = 0; i < children.length - 1; i += 1) {
        const a = kinds[i];
        const b = kinds[i + 1];
        const catA = categories[i];
        const catB = categories[i + 1];
        if (
          catA !== null &&
          catA === catB &&
          ((a === 'primary' && b === 'secondary') || (a === 'secondary' && b === 'primary'))
        ) {
          leadKind = a;
          followKind = b;
          break;
        }
      }

      if (leadKind !== null && followKind !== null) {
        let i = 0;
        while (i < children.length - 1) {
          const catA = categories[i];
          const catB = categories[i + 1];
          if (
            kinds[i] === leadKind &&
            kinds[i + 1] === followKind &&
            catA !== null &&
            catA === catB
          ) {
            const leadEl = children[i];
            const followEl = children[i + 1];
            leadEl?.setAttribute(BILINGUAL_PAIR_ATTR, 'lead');
            followEl?.setAttribute(BILINGUAL_PAIR_ATTR, 'follow');
            const secEl = leadKind === 'secondary' ? leadEl : followEl;
            if (secEl) {
              pairedSecondaryUnits.add(wholeBlockSecondaryParent.get(secEl) ?? secEl);
            }
            i += 2;
          } else {
            i += 1;
          }
        }

        // Count a one-to-many split translation (up to MAX_ONE_TO_MANY_RUN
        // consecutive same-category secondary blocks directly adjacent to a
        // compatible primary block) as paired (#279).
        if (leadKind === 'primary' && followKind === 'secondary') {
          for (let idx = 0; idx < children.length - 1; idx += 1) {
            const cat = categories[idx];
            if (kinds[idx] !== 'primary' || cat === null) continue;
            if (kinds[idx + 1] !== 'secondary' || categories[idx + 1] !== cat) continue;
            let runEnd = idx + 1;
            while (
              runEnd < children.length &&
              kinds[runEnd] === 'secondary' &&
              categories[runEnd] === cat
            ) {
              runEnd += 1;
            }
            if (runEnd - (idx + 1) <= MAX_ONE_TO_MANY_RUN) {
              for (let j = idx + 1; j < runEnd; j += 1) {
                const secEl = children[j];
                if (secEl) {
                  pairedSecondaryUnits.add(wholeBlockSecondaryParent.get(secEl) ?? secEl);
                }
              }
            }
          }
        } else if (leadKind === 'secondary' && followKind === 'primary') {
          for (let idx = 1; idx < children.length; idx += 1) {
            const cat = categories[idx];
            if (kinds[idx] !== 'primary' || cat === null) continue;
            if (kinds[idx - 1] !== 'secondary' || categories[idx - 1] !== cat) continue;
            let runStart = idx - 1;
            while (
              runStart > 0 &&
              kinds[runStart - 1] === 'secondary' &&
              categories[runStart - 1] === cat
            ) {
              runStart -= 1;
            }
            if (idx - runStart <= MAX_ONE_TO_MANY_RUN) {
              for (let j = runStart; j < idx; j += 1) {
                const secEl = children[j];
                if (secEl) {
                  pairedSecondaryUnits.add(wholeBlockSecondaryParent.get(secEl) ?? secEl);
                }
              }
            }
          }
        }
      }
    }

    for (const child of children) {
      const tag = child.localName.toLowerCase();
      if (SKIP_SUBTREE_TAGS.has(tag)) continue;
      if (child.getAttribute(BILINGUAL_ATTR) === 'secondary') continue;
      if (wholeBlockSecondaryParent.has(child)) continue;
      pairChildren(child);
    }
  };

  pairChildren(body);

  // Per-chapter pairing gate (#279): if most of a chapter's marked secondary
  // units do not sit next to an original (e.g. a foreign-language anthology
  // chapter or appendix), leave the chapter untouched rather than hiding its text.
  const secondaryUnits = Array.from(
    body.querySelectorAll(`[${BILINGUAL_ATTR}="secondary"]`),
  ).filter((el) => el.localName.toLowerCase() !== 'br');
  if (secondaryUnits.length === 0) return;

  const pairedCount = secondaryUnits.filter((el) => pairedSecondaryUnits.has(el)).length;
  const hasNonHeadingUnit = secondaryUnits.some((el) => pairCategoryOf(el) !== 'heading');
  const hasPairedNonHeadingUnit = secondaryUnits.some(
    (el) => pairedSecondaryUnits.has(el) && pairCategoryOf(el) !== 'heading',
  );

  if (
    pairedCount === 0 ||
    pairedCount * 2 < secondaryUnits.length ||
    (hasNonHeadingUnit && !hasPairedNonHeadingUnit)
  ) {
    clearChapterMarkers();
  }
}

/**
 * Generates minimal theme-aware CSS for bilingual EPUB chapters.
 *
 * - Visible mode: mutes secondary blocks with the theme's WCAG AA
 *   `secondaryText` token (no opacity, leaving `pre`/`code` colors intact) and
 *   applies tight intra-pair vertical rhythm without altering font-size,
 *   line-height, text-indent, or table/list/code/figure box models.
 * - Hidden mode: hides unrevealed secondary blocks only, removing all spacing
 *   overrides so original primary-language typography reverts 100% to native
 *   book layout.
 */
export function buildBilingualCss(theme: ReadingTheme, showTranslation: boolean): string {
  if (!showTranslation) {
    return `[${BILINGUAL_ATTR}="secondary"]:not([${BILINGUAL_REVEALED_ATTR}="true"]) {
  display: none !important;
}`;
  }

  const resolved = resolveReadingTheme(theme, false);
  const palette = PAGE_PALETTES[resolved];

  return `[${BILINGUAL_ATTR}="secondary"] {
  color: ${palette.secondaryText} !important;
}
[${BILINGUAL_ATTR}="secondary"] :not(pre):not(code) {
  color: inherit;
}
p[${BILINGUAL_PAIR_ATTR}="lead"],
blockquote[${BILINGUAL_PAIR_ATTR}="lead"],
dd[${BILINGUAL_PAIR_ATTR}="lead"],
dt[${BILINGUAL_PAIR_ATTR}="lead"],
figcaption[${BILINGUAL_PAIR_ATTR}="lead"] {
  margin-bottom: 0.25em !important;
}
p[${BILINGUAL_PAIR_ATTR}="follow"],
blockquote[${BILINGUAL_PAIR_ATTR}="follow"],
dd[${BILINGUAL_PAIR_ATTR}="follow"],
dt[${BILINGUAL_PAIR_ATTR}="follow"],
figcaption[${BILINGUAL_PAIR_ATTR}="follow"] {
  margin-top: 0 !important;
  margin-bottom: 0.9em !important;
}
h1[${BILINGUAL_PAIR_ATTR}="lead"],
h2[${BILINGUAL_PAIR_ATTR}="lead"],
h3[${BILINGUAL_PAIR_ATTR}="lead"],
h4[${BILINGUAL_PAIR_ATTR}="lead"],
h5[${BILINGUAL_PAIR_ATTR}="lead"],
h6[${BILINGUAL_PAIR_ATTR}="lead"] {
  margin-bottom: 0.2em !important;
}
h1[${BILINGUAL_PAIR_ATTR}="follow"],
h2[${BILINGUAL_PAIR_ATTR}="follow"],
h3[${BILINGUAL_PAIR_ATTR}="follow"],
h4[${BILINGUAL_PAIR_ATTR}="follow"],
h5[${BILINGUAL_PAIR_ATTR}="follow"],
h6[${BILINGUAL_PAIR_ATTR}="follow"] {
  margin-top: 0 !important;
}`;
}
