import { afterEach, describe, expect, it } from 'vitest';

import { contrastRatio } from '@/lib/contrast';

import { applyReadableAuthorColors, revertAuthorColors } from './authorColors';
import { PAGE_PALETTES } from './themes';

const AA_TEXT = 4.5;
const frames: HTMLIFrameElement[] = [];

/** A chapter frame, as epub.js gives the engine: its own document and window. */
function chapter(markup: string): Document {
  const frame = document.createElement('iframe');
  document.body.appendChild(frame);
  frames.push(frame);
  const doc = frame.contentDocument;
  if (!doc) throw new Error('the test frame has no document');
  doc.head.innerHTML = `
    <style>
      body { color: rgb(228, 228, 231); }
      h1 { color: #204080; }
      .author-black { color: #000000; }
    </style>`;
  doc.body.innerHTML = markup;
  return doc;
}

const colorOf = (doc: Document, selector: string): string => {
  const element = doc.querySelector(selector);
  if (!element) throw new Error(`no ${selector} in the chapter`);
  return doc.defaultView?.getComputedStyle(element).color ?? '';
};

afterEach(() => {
  while (frames.length > 0) frames.pop()?.remove();
});

describe('readable author colors', () => {
  it('replaces only author colors below AA on the Dark page', () => {
    const doc = chapter(`
      <h1>Chapter One</h1>
      <p class="author-black">Body text</p>
      <p id="meaningful" style="color: #fde047">A meaningful heading color</p>
      <p id="callout" style="color: #000000; background-color: #ffffff">On its own paper</p>
      <span style="color: #204080">Inline reference</span>
    `);

    applyReadableAuthorColors(doc, 'dark');

    const palette = PAGE_PALETTES.dark;
    for (const selector of ['h1', '.author-black', 'span']) {
      expect(colorOf(doc, selector)).toBe('rgb(228, 228, 231)');
      expect(contrastRatio(colorOf(doc, selector), palette.background)).toBeGreaterThanOrEqual(
        AA_TEXT,
      );
    }
    // A color with enough contrast is a meaningful signal: keep it.
    expect(colorOf(doc, '#meaningful')).toBe('rgb(253, 224, 71)');
    // Dark text on the book's own white callout box is readable where it sits.
    expect(colorOf(doc, '#callout')).toBe('rgb(0, 0, 0)');
  });

  it('keeps the fixture blue in Sepia, where it already contrasts, and rescues pale ink', () => {
    const doc = chapter(`
      <h1>Chapter One</h1>
      <em style="color: #fff7d6">Pale ink</em>
    `);

    applyReadableAuthorColors(doc, 'sepia');

    expect(colorOf(doc, 'h1')).toBe('rgb(32, 64, 128)');
    expect(
      contrastRatio(colorOf(doc, 'h1'), PAGE_PALETTES.sepia.background),
    ).toBeGreaterThanOrEqual(AA_TEXT);
    expect(colorOf(doc, 'em')).toBe('rgb(67, 52, 34)');
    expect(
      contrastRatio(colorOf(doc, 'em'), PAGE_PALETTES.sepia.background),
    ).toBeGreaterThanOrEqual(AA_TEXT);
  });

  it('puts back the book’s own colors when a theme no longer tints the page', () => {
    const doc = chapter(`
      <h1>Chapter One</h1>
      <p class="author-black">Body text</p>
      <u style="color: #111111 !important">Important ink</u>
    `);
    const undecorated = (selector: string) => colorOf(doc, selector);

    applyReadableAuthorColors(doc, 'dark');
    expect(undecorated('h1')).toBe('rgb(228, 228, 231)');
    expect(doc.querySelector('h1')?.hasAttribute('data-synapse-readable-color')).toBe(true);

    applyReadableAuthorColors(doc, 'light');

    expect(undecorated('h1')).toBe('rgb(32, 64, 128)');
    expect(undecorated('p')).toBe('rgb(0, 0, 0)');
    expect(undecorated('u')).toBe('rgb(17, 17, 17)');
    expect(doc.querySelectorAll('[data-synapse-readable-color]')).toHaveLength(0);

    revertAuthorColors(doc);
    expect(doc.querySelectorAll('[data-synapse-readable-color]')).toHaveLength(0);
  });

  it('does not stack replacements when the same theme is settled twice', () => {
    const doc = chapter('<h1>Chapter One</h1>');

    applyReadableAuthorColors(doc, 'dark');
    const overridden = colorOf(doc, 'h1');
    applyReadableAuthorColors(doc, 'dark');

    expect(colorOf(doc, 'h1')).toBe(overridden);
    expect(doc.querySelectorAll('[data-synapse-readable-color]')).toHaveLength(1);
  });

  it('rescues inherited Dark/Sepia text and low-contrast tokens inside opaque #f2f2f2 code blocks', () => {
    const doc = chapter(`
      <div class="outer-white" style="color: rgb(228, 228, 231)">
        <div class="code-wrap" style="background-color: #f2f2f2">
          <pre><code>plain <span class="tok-low" style="color: #eeeeee">pale</span> <span class="tok-dark" style="color: #000080">navy</span></code></pre>
        </div>
      </div>
    `);

    applyReadableAuthorColors(doc, 'dark');

    expect(colorOf(doc, '.code-wrap')).toBe('rgb(28, 25, 23)');
    expect(colorOf(doc, 'code')).toBe('rgb(28, 25, 23)');
    expect(colorOf(doc, '.tok-low')).toBe('rgb(28, 25, 23)');
    expect(colorOf(doc, '.tok-dark')).toBe('rgb(0, 0, 128)');
    expect(contrastRatio(colorOf(doc, '.code-wrap'), '#f2f2f2')).toBeGreaterThanOrEqual(AA_TEXT);
    expect(contrastRatio(colorOf(doc, '.tok-low'), '#f2f2f2')).toBeGreaterThanOrEqual(AA_TEXT);

    // Re-settle in Sepia with a fresh low-contrast token on #f2f2f2.
    const sepiaDoc = chapter(`
      <div class="code-wrap" style="background-color: #f2f2f2">
        <pre><code><span class="tok-pale" style="color: #fff7d6">pale</span> <span class="tok-dark" style="color: #000080">navy</span></code></pre>
      </div>
    `);
    applyReadableAuthorColors(sepiaDoc, 'sepia');

    expect(colorOf(sepiaDoc, '.tok-pale')).toBe('rgb(28, 25, 23)');
    expect(colorOf(sepiaDoc, '.tok-dark')).toBe('rgb(0, 0, 128)');
    expect(contrastRatio(colorOf(sepiaDoc, '.tok-pale'), '#f2f2f2')).toBeGreaterThanOrEqual(
      AA_TEXT,
    );
  });

  it('rescues bilingual translations inside dark callouts and table headers in Light, Sepia, and Dark while keeping page translations muted (#283)', () => {
    const doc = chapter(`
      <p id="page-orig">Normal page original.</p>
      <p id="page-trans" data-synapse-bilingual="secondary">Normal page translation.</p>
      <div class="callout" style="background-color: #1b2a4a; color: #ffffff">
        <p id="box-orig">Original note in dark box.</p>
        <p id="box-trans" data-synapse-bilingual="secondary">Dark box translation.</p>
      </div>
      <table>
        <thead>
          <tr>
            <th id="th-orig" style="background-color: #1b2a4a; color: #ffffff">Header</th>
            <th id="th-trans" style="background-color: #1b2a4a; color: #ffffff" data-synapse-bilingual="secondary">表头</th>
          </tr>
        </thead>
      </table>
      <p id="author-light-only" style="color: #888888">Low-contrast publisher caption</p>
    `);

    const biStyle = doc.createElement('style');
    doc.head.appendChild(biStyle);

    for (const theme of ['light', 'sepia', 'dark'] as const) {
      const palette = PAGE_PALETTES[theme];
      biStyle.textContent = `[data-synapse-bilingual="secondary"] { color: ${palette.secondaryText} !important; }`;
      doc.documentElement.removeAttribute('data-synapse-color-theme');
      applyReadableAuthorColors(doc, theme);

      // Normal page translation keeps the theme's muted secondaryText token.
      expect(contrastRatio(colorOf(doc, '#page-trans'), palette.background)).toBeGreaterThanOrEqual(
        AA_TEXT,
      );
      expect(doc.querySelector('#page-trans')?.hasAttribute('data-synapse-readable-color')).toBe(
        false,
      );

      // Translations on dark callout and dark table header reach >= 4.5:1 in every theme;
      // in Light and Sepia where the muted color fails on navy, they adopt the box original white.
      if (theme === 'light' || theme === 'sepia') {
        expect(colorOf(doc, '#box-trans')).toBe('rgb(255, 255, 255)');
        expect(colorOf(doc, '#th-trans')).toBe('rgb(255, 255, 255)');
      }
      expect(contrastRatio(colorOf(doc, '#box-trans'), '#1b2a4a')).toBeGreaterThanOrEqual(AA_TEXT);
      expect(contrastRatio(colorOf(doc, '#th-trans'), '#1b2a4a')).toBeGreaterThanOrEqual(AA_TEXT);

      // Light leaves publisher's own non-translation colors untouched.
      if (theme === 'light') {
        expect(colorOf(doc, '#author-light-only')).toBe('rgb(136, 136, 136)');
      }
    }

    // Hiding translations (removing muted rule + re-auditing in Light) leaves no stale inline overrides.
    biStyle.textContent = '';
    doc.documentElement.removeAttribute('data-synapse-color-theme');
    applyReadableAuthorColors(doc, 'light');
    expect(doc.querySelectorAll('[data-synapse-readable-color]')).toHaveLength(0);
  });

  it('gives Sepia a light ink option on dark author boxes and never lowers contrast (#283)', () => {
    const doc = chapter(`
      <div style="background-color: #1b2a4a">
        <p id="dark-on-navy" style="color: #433422">Unreadable brown on navy</p>
        <p id="mid-on-navy" style="color: #778899">Mid grey on navy</p>
      </div>
    `);

    applyReadableAuthorColors(doc, 'sepia');

    expect(contrastRatio(colorOf(doc, '#dark-on-navy'), '#1b2a4a')).toBeGreaterThanOrEqual(AA_TEXT);
    expect(contrastRatio(colorOf(doc, '#mid-on-navy'), '#1b2a4a')).toBeGreaterThanOrEqual(
      contrastRatio('#778899', '#1b2a4a'),
    );
    expect(contrastRatio(colorOf(doc, '#mid-on-navy'), '#1b2a4a')).toBeGreaterThanOrEqual(AA_TEXT);
  });
});
