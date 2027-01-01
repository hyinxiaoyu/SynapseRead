import { BILINGUAL_ATTR } from '@/features/reader/epub/bilingual';
import { contrastRatio } from '@/lib/contrast';
import type { ReadingTheme } from '@/types/domain';

import { PAGE_PALETTES, resolveReadingTheme } from './themes';

/** WCAG AA for body text, which is what a chapter's prose is. */
const AA_TEXT = 4.5;
/** Marks an element whose color this module replaced, so a later theme can restore it. */
const OVERRIDDEN = 'data-synapse-readable-color';
/** Records the theme a chapter's colors were settled for, so a later identical pass is free. */
const SETTLED_THEME = 'data-synapse-color-theme';
/** The inline color each element had before this module replaced it. */
const originalInline = new WeakMap<Element, { value: string; priority: string }>();

function contrastOnPage(color: string, background: string): number {
  try {
    return contrastRatio(color, background);
  } catch {
    // A computed color with alpha, or in a syntax the WCAG helper does not parse,
    // has an indeterminate contrast. Replacing it is safe; leaving it is not.
    return 0;
  }
}

/**
 * An element's own background when it is opaque, as the paper its text sits on.
 * A translucent or absent background leaves the parent's paper in charge.
 */
function opaqueBackground(value: string): string | null {
  const rgb = /^rgba?[(\s]*([\d.]+)[\s,]+([\d.]+)[\s,]+([\d.]+)(?:[\s,/]*([\d.]+%?))?/.exec(
    value.trim().toLowerCase(),
  );
  if (!rgb) return null;
  const alpha = rgb[4];
  if (alpha === undefined) return value;
  const fraction = alpha.endsWith('%') ? Number.parseFloat(alpha) / 100 : Number.parseFloat(alpha);
  return fraction >= 0.95 ? value : null;
}

function restoreInlineColor(element: Element): void {
  const saved = originalInline.get(element);
  if (!saved) return;
  const style = (element as HTMLElement).style;
  if (saved.value) style.setProperty('color', saved.value, saved.priority);
  else style.removeProperty('color');
  originalInline.delete(element);
}

export function revertAuthorColors(doc: Document): void {
  for (const element of doc.querySelectorAll(`[${OVERRIDDEN}]`)) {
    restoreInlineColor(element);
    element.removeAttribute(OVERRIDDEN);
  }
}

function isSecondaryTranslationElement(element: Element): boolean {
  return element.getAttribute(BILINGUAL_ATTR) === 'secondary';
}

/**
 * Finds the original text color inside the same opaque box as a marked
 * bilingual translation element (preferring an adjacent non-secondary sibling
 * on the same background, then the enclosing container's color). Returns null
 * if no original color in that box reaches WCAG AA on `background` (#283).
 */
function boxOriginalColor(
  element: Element,
  background: string,
  inheritedColor: string,
  settled: WeakMap<Element, { color: string; background: string }>,
  view: Window,
): string | null {
  const checkSibling = (sibling: Element | null): string | null => {
    if (!sibling || isSecondaryTranslationElement(sibling)) return null;
    if (sibling.closest(`[${BILINGUAL_ATTR}="secondary"]`) !== null) return null;
    const settledSibling = settled.get(sibling);
    if (settledSibling) {
      if (
        settledSibling.background === background &&
        contrastOnPage(settledSibling.color, background) >= AA_TEXT
      ) {
        return settledSibling.color;
      }
      return null;
    }
    const siblingComputed = view.getComputedStyle(sibling as HTMLElement);
    const siblingBg = opaqueBackground(siblingComputed.backgroundColor) ?? background;
    if (siblingBg === background && contrastOnPage(siblingComputed.color, background) >= AA_TEXT) {
      return siblingComputed.color;
    }
    return null;
  };

  const fromPrev = checkSibling(element.previousElementSibling);
  if (fromPrev) return fromPrev;
  const fromNext = checkSibling(element.nextElementSibling);
  if (fromNext) return fromNext;

  const parent = element.parentElement;
  if (parent) {
    for (const child of Array.from(parent.children)) {
      if (child === element) continue;
      const fromAny = checkSibling(child);
      if (fromAny) return fromAny;
    }
  }

  if (contrastOnPage(inheritedColor, background) >= AA_TEXT) {
    return inheritedColor;
  }
  return null;
}

/**
 * Picks the highest-contrast replacement ink on `background` from the active
 * theme ink, Light dark ink, and Dark light ink. Giving Sepia a light ink
 * option ensures dark callouts and table headers remain readable in Sepia as
 * well as Dark (#283).
 */
function bestReplacementInk(themeInk: string, background: string, pageBackground: string): string {
  if (background === pageBackground) return themeInk;
  const candidates = [themeInk, PAGE_PALETTES.light.text, PAGE_PALETTES.dark.text];
  let best = themeInk;
  let bestContrast = contrastOnPage(themeInk, background);
  for (const candidate of candidates.slice(1)) {
    const score = contrastOnPage(candidate, background);
    if (score > bestContrast) {
      best = candidate;
      bestContrast = score;
    }
  }
  return best;
}

/**
 * Dark and Sepia put the theme's text color on `html` and `body` only, so a color
 * the book sets on a heading, a paragraph, or a class survives the theme and can
 * be unreadable on the tinted page. Replace only author colors that fall below
 * WCAG AA on the paper they actually sit on: the book's own opaque background
 * when it has one, otherwise the page. A textbook's meaningful colors survive.
 *
 * Light keeps the publisher's colors untouched, except on SynapseRead's own
 * muted bilingual translations (`[data-synapse-bilingual="secondary"]`) when
 * they sit inside a book's opaque dark box (#283).
 *
 * An element whose computed color differs from its parent's is the one that
 * declared a color; an equal one is inherited from a parent already handled.
 * The replacement is an inline `!important`, which beats both a stylesheet
 * declaration and the book's own inline one.
 */
export function applyReadableAuthorColors(doc: Document, theme: ReadingTheme): void {
  const root = doc.documentElement;
  // `auto` settles to Light here, as the chapter's own CSS does.
  const resolved = resolveReadingTheme(theme, false);
  if (!root || root.getAttribute(SETTLED_THEME) === resolved) return;
  revertAuthorColors(doc);
  root.setAttribute(SETTLED_THEME, resolved);
  const body = doc.body;
  const view = doc.defaultView;
  if (!body || !view) return;

  // Light keeps the publisher's colors untouched for monolingual books; only
  // chapters with marked bilingual translations need dark-box rescue (#283).
  const lightBilingualOnly = resolved === 'light';
  if (lightBilingualOnly && body.querySelector(`[${BILINGUAL_ATTR}="secondary"]`) === null) {
    return;
  }

  const palette = PAGE_PALETTES[resolved];
  const page = { color: palette.text, background: palette.background };
  // Parents are visited before their children, so the map already holds what
  // this pass left on the parent: its color and the paper behind its text.
  const settled = new WeakMap<Element, { color: string; background: string }>();
  settled.set(body, page);
  for (const element of body.querySelectorAll('*')) {
    const parent = element.parentElement;
    const inherited = (parent && settled.get(parent)) || page;
    const computed = view.getComputedStyle(element as HTMLElement);
    const color = computed.color;
    // A dark paragraph on the book's own white callout box is readable there,
    // even though it would vanish on the Dark page; compare with that paper.
    const background = opaqueBackground(computed.backgroundColor) ?? inherited.background;

    if (computed.display === 'none') {
      settled.set(element, { color, background });
      continue;
    }

    const isSecondary = isSecondaryTranslationElement(element);
    const insideSecondary =
      isSecondary || element.closest(`[${BILINGUAL_ATTR}="secondary"]`) !== null;

    // In Light, leave publisher colors completely alone; only check marked
    // translations where SynapseRead's muted token sits on an author's own box.
    if (lightBilingualOnly && (!insideSecondary || background === palette.background)) {
      settled.set(element, { color, background });
      continue;
    }

    const currentContrast = contrastOnPage(color, background);
    if (
      (!isSecondary && inherited.color === color && inherited.background === background) ||
      currentContrast >= AA_TEXT
    ) {
      settled.set(element, { color, background });
      continue;
    }

    let replacement: string | null = null;
    if (insideSecondary && background !== palette.background) {
      replacement = boxOriginalColor(element, background, inherited.color, settled, view);
    }
    replacement ??= bestReplacementInk(palette.text, background, palette.background);

    // Never replace a color with one that has equal or worse contrast (#283).
    if (contrastOnPage(replacement, background) <= currentContrast) {
      settled.set(element, { color, background });
      continue;
    }

    const style = (element as HTMLElement).style;
    originalInline.set(element, {
      value: style.getPropertyValue('color'),
      priority: style.getPropertyPriority('color'),
    });
    style.setProperty('color', replacement, 'important');
    element.setAttribute(OVERRIDDEN, resolved);
    settled.set(element, { color: replacement, background });
  }
}
