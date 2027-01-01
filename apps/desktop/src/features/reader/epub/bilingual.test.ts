import { describe, expect, it } from 'vitest';

import { PAGE_PALETTES } from '@/features/reader/appearance/themes';

import {
  BILINGUAL_ATTR,
  BILINGUAL_PAIR_ATTR,
  BILINGUAL_REVEALED_ATTR,
  buildBilingualCss,
  detectBilingualBook,
  extractOpfLanguages,
  markBilingualChapter,
  normalizeLanguageTag,
} from './bilingual';

function opfWithLanguages(languages: readonly string[]): string {
  const dcLangs = languages.map((lang) => `<dc:language>${lang}</dc:language>`).join('\n');
  return `<?xml version="1.0" encoding="UTF-8"?>
<package xmlns="http://www.idpf.org/2007/opf" version="3.0" unique-identifier="id">
  <metadata xmlns:dc="http://purl.org/dc/elements/1.1/">
    <dc:identifier id="id">test-book</dc:identifier>
    <dc:title>Test Book</dc:title>
    ${dcLangs}
  </metadata>
  <manifest/>
  <spine/>
</package>`;
}

function parseXhtml(body: string, attrs = ''): Document {
  return new DOMParser().parseFromString(
    `<?xml version="1.0" encoding="UTF-8"?>
<html xmlns="http://www.w3.org/1999/xhtml"${attrs ? ` ${attrs}` : ''}>
  <head><title>Chapter</title></head>
  <body>${body}</body>
</html>`,
    'application/xhtml+xml',
  );
}

describe('bilingual OPF detection & BCP 47 normalization', () => {
  it('normalizes BCP 47 language tags to lowercase primary language subtags', () => {
    expect(normalizeLanguageTag('en-US')).toBe('en');
    expect(normalizeLanguageTag('EN_gb')).toBe('en');
    expect(normalizeLanguageTag('zh-Hans')).toBe('zh');
    expect(normalizeLanguageTag('zh-CN')).toBe('zh');
    expect(normalizeLanguageTag('  ja-JP  ')).toBe('ja');
    expect(normalizeLanguageTag('yue-Hant-HK')).toBe('yue');
    expect(normalizeLanguageTag('')).toBeNull();
    expect(normalizeLanguageTag('   ')).toBeNull();
    expect(normalizeLanguageTag(null)).toBeNull();
    expect(normalizeLanguageTag(undefined)).toBeNull();
  });

  it('extracts and deduplicates multiple <dc:language> tags in document order', () => {
    const opf = opfWithLanguages(['en-US', 'en-GB', 'zh-Hans', 'zh-CN', 'ja-JP']);
    expect(extractOpfLanguages(opf)).toEqual(['en', 'zh', 'ja']);
  });

  it('classifies reflowable multi-language EPUBs as bilingual with first primary and rest secondary', () => {
    const info = detectBilingualBook(opfWithLanguages(['en-US', 'zh-Hans', 'fr-FR']), false);
    expect(info).toEqual({
      isBilingual: true,
      primary: 'en',
      secondary: ['zh', 'fr'],
      languages: ['en', 'zh', 'fr'],
    });
  });

  it('rejects single-language, duplicate-primary, empty, malformed, and fixed-layout EPUBs', () => {
    expect(detectBilingualBook(opfWithLanguages(['en']), false).isBilingual).toBe(false);
    expect(detectBilingualBook(opfWithLanguages(['en-US', 'en-GB']), false).isBilingual).toBe(
      false,
    );
    expect(detectBilingualBook(opfWithLanguages([]), false).isBilingual).toBe(false);
    expect(detectBilingualBook('<package><broken', false).isBilingual).toBe(false);
    expect(detectBilingualBook(null, false).isBilingual).toBe(false);

    const fixedLayout = detectBilingualBook(opfWithLanguages(['en', 'zh-Hans']), true);
    expect(fixedLayout.isBilingual).toBe(false);
    expect(fixedLayout.secondary).toEqual([]);
    expect(fixedLayout.languages).toEqual(['en', 'zh']);
  });
});

describe('markBilingualChapter', () => {
  const enZh = detectBilingualBook(opfWithLanguages(['en', 'zh-Hans']), false);

  it('marks secondary blocks and original -> translation pairs without mutating DOM structure', () => {
    const doc = parseXhtml(`
      <h1 id="h-en">Chapter One</h1>
      <h1 id="h-zh" xml:lang="zh-Hans" lang="zh-Hans">第一章</h1>
      <p id="p1-en">First paragraph.</p>
      <p id="p1-zh" xml:lang="zh-CN">第一段。</p>
      <p id="p2-en">Standalone original paragraph.</p>
      <blockquote id="q-en"><p>Quoted original.</p></blockquote>
      <blockquote id="q-zh" xml:lang="zh-Hans"><p>引用译文。</p></blockquote>
      <ul>
        <li id="li1-en">Item one</li>
        <li id="li1-zh" xml:lang="zh-Hans">条目一</li>
      </ul>
    `);

    const beforeTags = Array.from(doc.querySelectorAll('*')).map((el) => el.tagName);
    markBilingualChapter(doc, enZh);
    const afterTags = Array.from(doc.querySelectorAll('*')).map((el) => el.tagName);
    expect(afterTags).toEqual(beforeTags);

    expect(doc.getElementById('h-en')?.getAttribute(BILINGUAL_ATTR)).toBeNull();
    expect(doc.getElementById('h-en')?.getAttribute(BILINGUAL_PAIR_ATTR)).toBe('lead');
    expect(doc.getElementById('h-zh')?.getAttribute(BILINGUAL_ATTR)).toBe('secondary');
    expect(doc.getElementById('h-zh')?.getAttribute(BILINGUAL_PAIR_ATTR)).toBe('follow');

    expect(doc.getElementById('p1-en')?.getAttribute(BILINGUAL_PAIR_ATTR)).toBe('lead');
    expect(doc.getElementById('p1-zh')?.getAttribute(BILINGUAL_ATTR)).toBe('secondary');
    expect(doc.getElementById('p1-zh')?.getAttribute(BILINGUAL_PAIR_ATTR)).toBe('follow');

    // Unpaired standalone block is untouched.
    expect(doc.getElementById('p2-en')?.getAttribute(BILINGUAL_ATTR)).toBeNull();
    expect(doc.getElementById('p2-en')?.getAttribute(BILINGUAL_PAIR_ATTR)).toBeNull();

    // Blockquote and list item pairs.
    expect(doc.getElementById('q-en')?.getAttribute(BILINGUAL_PAIR_ATTR)).toBe('lead');
    expect(doc.getElementById('q-zh')?.getAttribute(BILINGUAL_ATTR)).toBe('secondary');
    expect(doc.getElementById('q-zh')?.getAttribute(BILINGUAL_PAIR_ATTR)).toBe('follow');
    expect(doc.getElementById('li1-en')?.getAttribute(BILINGUAL_PAIR_ATTR)).toBe('lead');
    expect(doc.getElementById('li1-zh')?.getAttribute(BILINGUAL_ATTR)).toBe('secondary');
    expect(doc.getElementById('li1-zh')?.getAttribute(BILINGUAL_PAIR_ATTR)).toBe('follow');
  });

  it('supports translation -> original packaging order per parent container', () => {
    const doc = parseXhtml(`
      <p id="p1-zh" xml:lang="zh-Hans">第一段译文。</p>
      <p id="p1-en">First original paragraph.</p>
      <p id="p2-zh" xml:lang="zh-Hans">第二段译文。</p>
      <p id="p2-en">Second original paragraph.</p>
      <p id="solo-en">Trailing standalone original.</p>
    `);

    markBilingualChapter(doc, enZh);

    expect(doc.getElementById('p1-zh')?.getAttribute(BILINGUAL_ATTR)).toBe('secondary');
    expect(doc.getElementById('p1-zh')?.getAttribute(BILINGUAL_PAIR_ATTR)).toBe('lead');
    expect(doc.getElementById('p1-en')?.getAttribute(BILINGUAL_ATTR)).toBeNull();
    expect(doc.getElementById('p1-en')?.getAttribute(BILINGUAL_PAIR_ATTR)).toBe('follow');

    expect(doc.getElementById('p2-zh')?.getAttribute(BILINGUAL_PAIR_ATTR)).toBe('lead');
    expect(doc.getElementById('p2-en')?.getAttribute(BILINGUAL_PAIR_ATTR)).toBe('follow');

    expect(doc.getElementById('solo-en')?.getAttribute(BILINGUAL_PAIR_ATTR)).toBeNull();
  });

  it('never marks html, body, inline elements, ruby/rt/rp, or pre', () => {
    const doc = parseXhtml(
      `
      <p id="prose">
        English with <span id="inline-zh" xml:lang="zh-Hans">中文</span>,
        <em id="em-zh" xml:lang="zh-Hans">斜体</em>,
        <strong id="strong-zh" xml:lang="zh-Hans">粗体</strong>,
        <a id="a-zh" href="#note" xml:lang="zh-Hans">链接</a>,
        <code id="code-zh" xml:lang="zh-Hans">代码</code>,
        <ruby id="ruby-zh" xml:lang="zh-Hans">漢字<rp id="rp-zh" xml:lang="zh-Hans">(</rp><rt id="rt-zh" xml:lang="zh-Hans">かんじ</rt><rp>)</rp></ruby>.
      </p>
      <pre id="pre-zh" xml:lang="zh-Hans"><code>const x = 1;</code></pre>
    `,
      'xml:lang="zh-Hans" lang="zh-Hans"',
    );
    doc.body.setAttribute('xml:lang', 'zh-Hans');

    markBilingualChapter(doc, enZh);

    expect(doc.documentElement.getAttribute(BILINGUAL_ATTR)).toBeNull();
    expect(doc.body.getAttribute(BILINGUAL_ATTR)).toBeNull();
    for (const id of [
      'prose',
      'inline-zh',
      'em-zh',
      'strong-zh',
      'a-zh',
      'code-zh',
      'ruby-zh',
      'rp-zh',
      'rt-zh',
      'pre-zh',
    ]) {
      expect(doc.getElementById(id)?.getAttribute(BILINGUAL_ATTR)).toBeNull();
    }
  });

  it('never marks mixed containers with explicit primary-language descendants and never double-marks', () => {
    const doc = parseXhtml(`
      <section id="mixed" xml:lang="zh-Hans">
        <p id="child-en" xml:lang="en">English inside zh section.</p>
        <p id="child-zh" xml:lang="zh-Hans">中文段落。</p>
      </section>
      <div id="pure-zh" xml:lang="zh-Hans">
        <p id="nested-zh" xml:lang="zh-Hans">嵌套译文。</p>
      </div>
    `);

    markBilingualChapter(doc, enZh);

    // Mixed container is NOT marked; its pure secondary child IS marked and paired.
    expect(doc.getElementById('mixed')?.getAttribute(BILINGUAL_ATTR)).toBeNull();
    expect(doc.getElementById('child-en')?.getAttribute(BILINGUAL_ATTR)).toBeNull();
    expect(doc.getElementById('child-en')?.getAttribute(BILINGUAL_PAIR_ATTR)).toBe('lead');
    expect(doc.getElementById('child-zh')?.getAttribute(BILINGUAL_ATTR)).toBe('secondary');
    expect(doc.getElementById('child-zh')?.getAttribute(BILINGUAL_PAIR_ATTR)).toBe('follow');

    // Pure secondary container is marked, and its descendant is NOT double-marked.
    expect(doc.getElementById('pure-zh')?.getAttribute(BILINGUAL_ATTR)).toBe('secondary');
    expect(doc.getElementById('nested-zh')?.getAttribute(BILINGUAL_ATTR)).toBeNull();
  });

  it('does not pair an untranslated heading with a following translation paragraph', () => {
    const doc = parseXhtml(`
      <h1 id="title">Chapter One</h1>
      <p id="p1-zh" xml:lang="zh-Hans">第一段译文。</p>
      <p id="p1-en">First original paragraph.</p>
    `);

    markBilingualChapter(doc, enZh);

    expect(doc.getElementById('title')?.getAttribute(BILINGUAL_PAIR_ATTR)).toBeNull();
    expect(doc.getElementById('p1-zh')?.getAttribute(BILINGUAL_PAIR_ATTR)).toBe('lead');
    expect(doc.getElementById('p1-en')?.getAttribute(BILINGUAL_PAIR_ATTR)).toBe('follow');
  });

  it('is a no-op for monolingual books', () => {
    const mono = detectBilingualBook(opfWithLanguages(['en']), false);
    const doc = parseXhtml(`<p id="p1">English</p><p id="p2" xml:lang="zh-Hans">中文</p>`);
    markBilingualChapter(doc, mono);
    expect(doc.querySelector(`[${BILINGUAL_ATTR}]`)).toBeNull();
    expect(doc.querySelector(`[${BILINGUAL_PAIR_ATTR}]`)).toBeNull();
  });
});

describe('buildBilingualCss', () => {
  it('uses PAGE_PALETTES[theme].secondaryText without opacity for Light, Sepia, Dark, and Auto', () => {
    for (const [theme, expectedColor] of [
      ['light', PAGE_PALETTES.light.secondaryText],
      ['auto', PAGE_PALETTES.light.secondaryText],
      ['sepia', PAGE_PALETTES.sepia.secondaryText],
      ['dark', PAGE_PALETTES.dark.secondaryText],
    ] as const) {
      const css = buildBilingualCss(theme, true);
      expect(css).toContain(`color: ${expectedColor} !important;`);
      expect(css).toContain(`[${BILINGUAL_ATTR}="secondary"] :not(pre):not(code)`);
      expect(css).toContain('margin-bottom: 0.25em !important;');
      expect(css).toContain('margin-top: 0 !important;');
      expect(css).toContain('margin-bottom: 0.9em !important;');
      expect(css).toContain('margin-bottom: 0.2em !important;');
      expect(css).not.toContain('opacity');
      expect(css).not.toContain('font-size');
      expect(css).not.toContain('line-height');
      expect(css).not.toContain('text-indent');
    }
  });

  it('emits only the display:none hide rule when showTranslation is false', () => {
    const css = buildBilingualCss('dark', false);
    expect(css).toBe(
      `[${BILINGUAL_ATTR}="secondary"]:not([${BILINGUAL_REVEALED_ATTR}="true"]) {\n  display: none !important;\n}`,
    );
    expect(css).not.toContain('margin-');
    expect(css).not.toContain('color:');
  });
});
