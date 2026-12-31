import { PAGE_PALETTES, resolveReadingTheme } from '@/features/reader/appearance/themes';
import type { ReadingTheme } from '@/types/domain';

const DC_NS = 'http://purl.org/dc/elements/1.1/';
const XML_NS = 'http://www.w3.org/XML/1998/namespace';

export const BILINGUAL_ATTR = 'data-synapse-bilingual';
export const BILINGUAL_PAIR_ATTR = 'data-synapse-bilingual-pair';
export const BILINGUAL_REVEALED_ATTR = 'data-synapse-bilingual-revealed';
export const BILINGUAL_STYLE_ATTR = 'data-synapse-bilingual';

/**
 * Block elements eligible to be marked as secondary-language translation blocks.
 * Inline elements (`span`, `em`, `strong`, `a`, `code`), ruby annotations
 * (`ruby`, `rt`, `rp`), code blocks (`pre`), media/figures, and document roots
 * (`html`, `body`) are intentionally excluded.
 */
const SECONDARY_BLOCK_TAGS = new Set([
  'p',
  'div',
  'section',
  'aside',
  'blockquote',
  'li',
  'dd',
  'dt',
  'h1',
  'h2',
  'h3',
  'h4',
  'h5',
  'h6',
  'figcaption',
  'tr',
  'td',
  'th',
]);

/** Elements whose subtrees are never traversed for secondary block marking. */
const SKIP_SUBTREE_TAGS = new Set(['ruby', 'rt', 'rp', 'pre', 'svg', 'math', 'script', 'style']);

type PairCategory = 'prose' | 'heading' | 'list-item' | 'definition' | 'table-row' | 'table-cell';

function pairCategoryOf(element: Element): PairCategory | null {
  switch (element.localName.toLowerCase()) {
    case 'p':
    case 'div':
    case 'section':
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
      return 'heading';
    case 'li':
      return 'list-item';
    case 'dd':
    case 'dt':
      return 'definition';
    case 'tr':
      return 'table-row';
    case 'td':
    case 'th':
      return 'table-cell';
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

function hasExplicitPrimaryDescendant(element: Element, primary: string): boolean {
  for (const descendant of element.querySelectorAll('*')) {
    if (explicitElementLanguage(descendant) === primary) return true;
  }
  return false;
}

/**
 * Marks secondary-language translation blocks and adjacent original/translation
 * pairs in-place using `data-synapse-bilingual*` attributes only. Never inserts,
 * removes, wraps, or reorders DOM nodes so EPUB CFIs stay 100% stable.
 */
export function markBilingualChapter(chapter: Document, info: BilingualBookInfo): void {
  if (!info.isBilingual || !info.primary || info.secondary.length === 0) return;
  const body = chapter.body;
  if (!body) return;

  const primary = info.primary;
  const secondarySet = new Set(info.secondary);

  // Clear previous bilingual markers (preserving any temporary reveal attribute)
  // so re-running on the same document is idempotent.
  for (const marked of body.querySelectorAll(`[${BILINGUAL_ATTR}], [${BILINGUAL_PAIR_ATTR}]`)) {
    marked.removeAttribute(BILINGUAL_ATTR);
    marked.removeAttribute(BILINGUAL_PAIR_ATTR);
  }

  const markSubtree = (parent: Element): void => {
    for (const child of Array.from(parent.children)) {
      const tag = child.localName.toLowerCase();
      if (tag === 'html' || tag === 'body' || SKIP_SUBTREE_TAGS.has(tag)) continue;

      const lang = explicitElementLanguage(child);
      if (
        lang !== null &&
        secondarySet.has(lang) &&
        SECONDARY_BLOCK_TAGS.has(tag) &&
        !hasExplicitPrimaryDescendant(child, primary)
      ) {
        child.setAttribute(BILINGUAL_ATTR, 'secondary');
        // Never double-mark descendants inside an already-marked secondary block.
        continue;
      }

      markSubtree(child);
    }
  };

  markSubtree(body);

  // Mark adjacent heterogeneous pairs per parent container. Pair ordering
  // (`primary → secondary` vs `secondary → primary`) is inferred per parent from
  // its first adjacent compatible heterogeneous block pair.
  type ChildKind = 'primary' | 'secondary' | 'other';

  const classifyDirectChild = (child: Element): ChildKind => {
    if (child.getAttribute(BILINGUAL_ATTR) === 'secondary') return 'secondary';
    if (child.hasAttribute('hidden')) return 'other';
    const tag = child.localName.toLowerCase();
    if (!SECONDARY_BLOCK_TAGS.has(tag)) return 'other';
    // A wrapper container that already holds marked secondary descendants is a
    // pair container rather than a primary block to pair with its siblings.
    if (child.querySelector(`[${BILINGUAL_ATTR}="secondary"]`) !== null) return 'other';
    return 'primary';
  };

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
            children[i]?.setAttribute(BILINGUAL_PAIR_ATTR, 'lead');
            children[i + 1]?.setAttribute(BILINGUAL_PAIR_ATTR, 'follow');
            i += 2;
          } else {
            i += 1;
          }
        }
      }
    }

    for (const child of children) {
      const tag = child.localName.toLowerCase();
      if (SKIP_SUBTREE_TAGS.has(tag)) continue;
      if (child.getAttribute(BILINGUAL_ATTR) === 'secondary') continue;
      pairChildren(child);
    }
  };

  pairChildren(body);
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
