/**
 * What a footnote reference points at, as plain text (#49). Book markup is untrusted
 * and never enters the app's DOM (ADR 0005): this reads only text nodes out of the
 * chapter's own document, and the card renders the string as text.
 */

import {
  BILINGUAL_ATTR,
  BILINGUAL_SHARED_BLOCK_ATTR,
  type BilingualVisibility,
  findHiddenBilingualAncestor,
  isElementHiddenByBilingualView,
} from './bilingual';

const OPS_NS = 'http://www.idpf.org/2007/ops';

/** The longest target a link without `noteref` may have and still be peeked at. */
export const SHORT_TARGET_CHARS = 400;
/** The most text a card shows; longer notes end in an ellipsis. */
export const PEEK_MAX_CHARS = 800;

const NOTE_TYPES = ['footnote', 'endnote', 'rearnote', 'note'];
const NOTE_ROLES = ['doc-footnote', 'doc-endnote'];
/** Never part of a note's text: code, styling, embedded content, ruby readings, and the way back. */
const SKIPPED = new Set([
  'script',
  'style',
  'template',
  'noscript',
  'svg',
  'math',
  'head',
  'rt',
  'rp',
  'rtc',
]);
/** Targets that start a part of the book or a code listing, not a note, so a link to one jumps. */
const STRUCTURAL = new Set([
  'h1',
  'h2',
  'h3',
  'h4',
  'h5',
  'h6',
  'section',
  'body',
  'html',
  'nav',
  'pre',
]);
/**
 * Structural elements an inline target may stand for (`<h2><span id="sec2">…</span></h2>`),
 * unlike container roots (`section`, `body`, `html`) where climbing would read a whole chapter.
 */
const HEADINGS = new Set(['h1', 'h2', 'h3', 'h4', 'h5', 'h6', 'nav']);
/** An inline target (`<a id="fn1"/>`, `<span id="fn1">1.</span>`) stands for the block it sits in. */
const BLOCKS = new Set(['p', 'li', 'dd', 'dt', 'aside', 'div', 'blockquote', 'td', 'footer']);

function epubTypes(element: Element): string[] {
  const value = element.getAttributeNS(OPS_NS, 'type') ?? element.getAttribute('epub:type') ?? '';
  return value.split(/\s+/).filter(Boolean);
}

const tagOf = (element: Element) => element.localName.toLowerCase();

/** Whether a link says it is a note reference (`epub:type="noteref"` or ARIA's role). */
export function isNoteRef(anchor: Element): boolean {
  return epubTypes(anchor).includes('noteref') || anchor.getAttribute('role') === 'doc-noteref';
}

function isNote(element: Element): boolean {
  return (
    epubTypes(element).some((type) => NOTE_TYPES.includes(type)) ||
    NOTE_ROLES.includes(element.getAttribute('role') ?? '')
  );
}

function isBacklink(element: Element): boolean {
  return epubTypes(element).includes('backlink') || element.getAttribute('role') === 'doc-backlink';
}

/** Text content, minus the parts listed in `SKIPPED` and links back to the reference. */
export function plainText(
  root: Node,
  options?: {
    skipHiddenBilingual?: boolean;
    bilingualVisibility?: BilingualVisibility;
  },
): string {
  const visibility: BilingualVisibility | undefined =
    options?.bilingualVisibility ??
    (options?.skipHiddenBilingual ? { view: 'original' } : undefined);
  const parts: string[] = [];
  const walk = (node: Node) => {
    if (node.nodeType === 3 || node.nodeType === 4) {
      parts.push((node as CharacterData).data);
      return;
    }
    if (node.nodeType !== 1) return;
    const element = node as Element;
    if (SKIPPED.has(tagOf(element)) || isBacklink(element)) return;
    if (visibility && isElementHiddenByBilingualView(element, visibility, { ignoreReveal: true })) {
      // A shared `<br>`-separated block (`<li>Original<br/><span lang="zh">译文</span></li>`)
      // hides only its direct primary content in Translation view while its secondary
      // child spans stay visible, so still walk visible secondary children.
      if (visibility.view === 'translation' && element.hasAttribute(BILINGUAL_SHARED_BLOCK_ATTR)) {
        const block = BLOCKS.has(tagOf(element));
        if (block) parts.push(' ');
        for (const child of Array.from(element.childNodes)) {
          if (
            child.nodeType === 1 &&
            (child as Element).getAttribute(BILINGUAL_ATTR) === 'secondary' &&
            !isElementHiddenByBilingualView(child as Element, visibility, { ignoreReveal: true })
          ) {
            walk(child);
          }
        }
        if (block) parts.push(' ');
      }
      return;
    }
    // Blocks and breaks separate words that markup alone kept apart.
    const block = BLOCKS.has(tagOf(element)) || tagOf(element) === 'br';
    if (block) parts.push(' ');
    for (const child of Array.from(element.childNodes)) walk(child);
    if (block) parts.push(' ');
  };
  walk(root);
  return parts.join('').replace(/\s+/g, ' ').trim();
}

function findTarget(chapterDoc: Document, fragment: string): Element | null {
  let id = fragment;
  try {
    id = decodeURIComponent(fragment);
  } catch {
    // A malformed escape is looked up as written.
  }
  if (!id) return null;
  const byId = chapterDoc.getElementById(id);
  if (byId) return byId;
  // Older books mark notes with `<a name>`.
  for (const named of Array.from(chapterDoc.getElementsByTagName('a'))) {
    if (named.getAttribute('name') === id) return named;
  }
  return null;
}

/**
 * The element whose text is the note. An inline target stands for its block, empty
 * (`<a id="fn1"/>`) or not: books without `epub:type` often put the id on the note's
 * own label (`<p><a id="fn1" href="…">[1]</a> The note…</p>`), and the label alone
 * says nothing.
 */
function noteElement(target: Element): Element {
  const note = findNoteAncestor(target);
  if (note) return note;
  if (BLOCKS.has(tagOf(target)) || STRUCTURAL.has(tagOf(target))) return target;
  let block: Element | null = target.parentElement;
  while (block && !BLOCKS.has(tagOf(block)) && !STRUCTURAL.has(tagOf(block))) {
    block = block.parentElement;
  }
  return block && (!STRUCTURAL.has(tagOf(block)) || HEADINGS.has(tagOf(block))) ? block : target;
}

function findNoteAncestor(target: Element): Element | null {
  for (let element: Element | null = target; element; element = element.parentElement) {
    if (isNote(element)) return element;
    if (STRUCTURAL.has(tagOf(element))) return null;
  }
  return null;
}

function clip(text: string): string {
  if (text.length <= PEEK_MAX_CHARS) return text;
  const cut = text.slice(0, PEEK_MAX_CHARS);
  const space = cut.lastIndexOf(' ');
  return `${(space > PEEK_MAX_CHARS * 0.8 ? cut.slice(0, space) : cut).trimEnd()}…`;
}

/**
 * The text a link to `#fragment` in `chapterDoc` should show in a card, or null when
 * the link should jump instead: there is no such element, it starts a part of the
 * book, or, for a link that does not say it is a note reference, the target is long.
 */
export function noteTextAt(
  chapterDoc: Document,
  fragment: string,
  {
    noteref,
    hideTranslation = false,
    bilingualVisibility,
  }: {
    noteref: boolean;
    hideTranslation?: boolean;
    bilingualVisibility?: BilingualVisibility;
  },
): string | null {
  const target = findTarget(chapterDoc, fragment);
  if (!target) return null;
  const note = noteElement(target);
  const marked = noteref || isNote(note);
  if (!marked && STRUCTURAL.has(tagOf(note))) return null;
  const visibility: BilingualVisibility | undefined =
    bilingualVisibility ?? (hideTranslation ? { view: 'original' } : undefined);
  // Omit hidden bilingual passages inside a note unless the note exists only
  // in the hidden language (such as a translator's note), which stays visible (#284, #286).
  const noteIsHiddenOnly =
    visibility !== undefined
      ? findHiddenBilingualAncestor(note, visibility, { ignoreReveal: true }) !== null
      : note.closest(`[${BILINGUAL_ATTR}="secondary"]`) !== null;
  let text =
    visibility !== undefined && !noteIsHiddenOnly
      ? plainText(note, { bilingualVisibility: visibility })
      : plainText(note);
  if (text === '' && visibility !== undefined && !noteIsHiddenOnly) {
    text = plainText(note);
  }
  if (text === '') return null;
  if (!marked && text.length > SHORT_TARGET_CHARS) return null;
  return clip(text);
}
