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

  it('marks translated containers (ul, ol, dl, table, caption, article, header, figure) and inherits container language into mixed containers (#281)', () => {
    const doc = parseXhtml(`
      <header id="hdr-en"><h1>Title</h1></header>
      <header id="hdr-zh" lang="zh-Hans"><h1>标题</h1></header>
      <p id="p-en">Original intro.</p>
      <p id="p-zh" lang="zh-Hans">中文介绍。</p>
      <ul id="ul-en"><li>Item A</li></ul>
      <ul id="ul-zh" lang="zh-Hans"><li>条目甲</li></ul>
      <ol id="ol-en"><li>Step 1</li></ol>
      <ol id="ol-zh" lang="zh-Hans"><li>步骤一</li></ol>
      <dl id="dl-en"><dt>Term</dt><dd>Meaning</dd></dl>
      <dl id="dl-zh" lang="zh-Hans"><dt>术语</dt><dd>含义</dd></dl>
      <table id="tbl-en"><caption>Table 1</caption><tr><td>A</td></tr></table>
      <table id="tbl-zh" lang="zh-Hans"><caption>表一</caption><tr><td>甲</td></tr></table>
      <article id="art-en"><p>Original article.</p></article>
      <article id="art-zh" lang="zh-Hans"><p>译文文章。</p></article>
      <figure id="fig-en"><figcaption>Figure 1</figcaption></figure>
      <figure id="fig-zh" lang="zh-Hans"><figcaption>图一</figcaption></figure>
      <table id="tbl-mixed" lang="zh-Hans">
        <caption id="cap-en" lang="en">Mixed Table</caption>
        <tbody>
          <tr>
            <td id="cell-en" lang="en">English cell</td>
            <td id="cell-inherited">继承中文单元格</td>
          </tr>
        </tbody>
      </table>
    `);

    const beforeTags = Array.from(doc.querySelectorAll('*')).map((el) => el.tagName);
    markBilingualChapter(doc, enZh);
    expect(Array.from(doc.querySelectorAll('*')).map((el) => el.tagName)).toEqual(beforeTags);

    for (const id of ['hdr-zh', 'ul-zh', 'ol-zh', 'dl-zh', 'tbl-zh', 'art-zh', 'fig-zh']) {
      expect(doc.getElementById(id)?.getAttribute(BILINGUAL_ATTR)).toBe('secondary');
    }
    // Mixed table is NOT marked as a whole; its untagged secondary cell inherits lang="zh-Hans".
    expect(doc.getElementById('tbl-mixed')?.getAttribute(BILINGUAL_ATTR)).toBeNull();
    expect(doc.getElementById('cap-en')?.getAttribute(BILINGUAL_ATTR)).toBeNull();
    expect(doc.getElementById('cell-en')?.getAttribute(BILINGUAL_ATTR)).toBeNull();
    expect(doc.getElementById('cell-inherited')?.getAttribute(BILINGUAL_ATTR)).toBe('secondary');
  });

  it('marks translated paragraphs containing inline primary-language terms while leaving inline foreign words in original prose untouched (#281)', () => {
    const doc = parseXhtml(`
      <p id="orig-1">A <span lang="en">Pod</span> runs containers.</p>
      <p id="trans-1" lang="zh-Hans">一个 <span id="inline-en" lang="en">Pod</span> 用 <i lang="en">kubelet</i> 运行 <code lang="en">init</code> 容器。</p>
      <p id="orig-2">English prose quoting <span id="inline-zh" lang="zh-Hans">中文词</span> and <em id="inline-em-zh" lang="zh-Hans">短语</em> inline.</p>
      <p id="trans-2" lang="zh-Hans">包含英文引语的译文。</p>
    `);

    markBilingualChapter(doc, enZh);

    expect(doc.getElementById('trans-1')?.getAttribute(BILINGUAL_ATTR)).toBe('secondary');
    expect(doc.getElementById('inline-en')?.getAttribute(BILINGUAL_ATTR)).toBeNull();
    expect(doc.getElementById('orig-2')?.getAttribute(BILINGUAL_ATTR)).toBeNull();
    expect(doc.getElementById('inline-zh')?.getAttribute(BILINGUAL_ATTR)).toBeNull();
    expect(doc.getElementById('inline-em-zh')?.getAttribute(BILINGUAL_ATTR)).toBeNull();
    expect(doc.getElementById('trans-2')?.getAttribute(BILINGUAL_ATTR)).toBe('secondary');
  });

  it('marks whole-block and <br>-separated inline translations inside shared blocks without marking mid-sentence foreign spans (#281)', () => {
    const enIt = detectBilingualBook(opfWithLanguages(['en', 'it']), false);
    const sideBySideTable = parseXhtml(`
      <table>
        <tr>
          <td id="td-en">The Idiots</td>
          <td id="td-it"><span id="span-it" lang="it">Gli Idioti</span></td>
        </tr>
      </table>
    `);
    markBilingualChapter(sideBySideTable, enIt);
    expect(sideBySideTable.getElementById('td-en')?.getAttribute(BILINGUAL_ATTR)).toBeNull();
    expect(sideBySideTable.getElementById('td-it')?.getAttribute(BILINGUAL_ATTR)).toBeNull();
    expect(sideBySideTable.getElementById('span-it')?.getAttribute(BILINGUAL_ATTR)).toBe(
      'secondary',
    );

    const sharedBlocks = parseXhtml(`
      <ul>
        <li id="li-shared">Original item<br id="br-shared"/><span id="span-shared-zh" lang="zh-Hans">条目译文</span></li>
        <li id="li-mid">Line one<br id="br-mid"/><span id="span-mid-zh" lang="zh-Hans">中文词</span> followed by English</li>
      </ul>
      <table>
        <caption id="cap-shared">Table title<br id="br-cap"/><span id="span-cap-zh" lang="zh-Hans">表题</span></caption>
        <tr>
          <th id="th-shared">Header<br id="br-th"/><span id="span-th-zh" lang="zh-Hans">表头</span></th>
          <td id="td-shared">Cell<br id="br-td"/><span id="span-td-zh" lang="zh-Hans">单元格</span></td>
        </tr>
      </table>
    `);
    const beforeCount = sharedBlocks.querySelectorAll('*').length;
    markBilingualChapter(sharedBlocks, enZh);
    expect(sharedBlocks.querySelectorAll('*').length).toBe(beforeCount);

    for (const id of [
      'br-shared',
      'span-shared-zh',
      'br-cap',
      'span-cap-zh',
      'br-th',
      'span-th-zh',
      'br-td',
      'span-td-zh',
    ]) {
      expect(sharedBlocks.getElementById(id)?.getAttribute(BILINGUAL_ATTR)).toBe('secondary');
    }
    // Inline foreign word at start of a line followed by English text stays unmarked.
    expect(sharedBlocks.getElementById('br-mid')?.getAttribute(BILINGUAL_ATTR)).toBeNull();
    expect(sharedBlocks.getElementById('span-mid-zh')?.getAttribute(BILINGUAL_ATTR)).toBeNull();
  });

  it('leaves unpaired foreign-language chapters unmarked while keeping paired chapters, translator notes, and one-to-many translations marked (#279)', () => {
    const enFr = detectBilingualBook(opfWithLanguages(['en', 'fr']), false);

    // 1. Pure foreign-language chapter (anthology / appendix): must stay completely unmarked.
    const unpaired = parseXhtml(`
      <h1 id="title">LETTRES PORTVGAISES</h1>
      <p id="fr-1" lang="fr">Considère, mon amour, jusqu'à quel excès tu as manqué de prévoyance.</p>
      <p id="fr-2" lang="fr">Ah ! malheureux, tu as été trahi.</p>
      <p id="fr-3" lang="fr">Une passion sur laquelle tu avais fait tant de projets.</p>
    `);
    markBilingualChapter(unpaired, enFr);
    expect(unpaired.querySelector(`[${BILINGUAL_ATTR}]`)).toBeNull();
    expect(unpaired.querySelector(`[${BILINGUAL_PAIR_ATTR}]`)).toBeNull();

    // 2. Bilingual chapter title above an unpaired foreign chapter body: still unmarked.
    const bilingualHeadingForeignBody = parseXhtml(`
      <h1 id="h-en">Letters</h1>
      <h1 id="h-fr" lang="fr">Lettres</h1>
      <p id="body-fr-1" lang="fr">Première lettre en français.</p>
      <p id="body-fr-2" lang="fr">Seconde lettre en français.</p>
    `);
    markBilingualChapter(bilingualHeadingForeignBody, enFr);
    expect(bilingualHeadingForeignBody.querySelector(`[${BILINGUAL_ATTR}]`)).toBeNull();

    // 3. Single English editor intro followed by a long foreign appendix (6 paragraphs): unmarked.
    const introPlusAppendix = parseXhtml(`
      <p id="intro-en">The original French text follows below.</p>
      <p id="a1" lang="fr">Paragraphe 1.</p>
      <p id="a2" lang="fr">Paragraphe 2.</p>
      <p id="a3" lang="fr">Paragraphe 3.</p>
      <p id="a4" lang="fr">Paragraphe 4.</p>
      <p id="a5" lang="fr">Paragraphe 5.</p>
      <p id="a6" lang="fr">Paragraphe 6.</p>
    `);
    markBilingualChapter(introPlusAppendix, enFr);
    expect(introPlusAppendix.querySelector(`[${BILINGUAL_ATTR}]`)).toBeNull();

    // 4. Paired chapter with an unpaired translator's note: all secondary blocks stay marked.
    const pairedWithNote = parseXhtml(`
      <p id="p1-en">First paragraph.</p>
      <p id="p1-zh" lang="zh-Hans">第一段译文。</p>
      <p id="p2-en">Second paragraph.</p>
      <p id="p2-zh" lang="zh-Hans">第二段译文。</p>
      <aside id="tn-zh" lang="zh-Hans"><p>译者注：此处保留原意。</p></aside>
    `);
    markBilingualChapter(pairedWithNote, enZh);
    expect(pairedWithNote.getElementById('p1-zh')?.getAttribute(BILINGUAL_ATTR)).toBe('secondary');
    expect(pairedWithNote.getElementById('p2-zh')?.getAttribute(BILINGUAL_ATTR)).toBe('secondary');
    expect(pairedWithNote.getElementById('tn-zh')?.getAttribute(BILINGUAL_ATTR)).toBe('secondary');

    // 5. One-to-many translation (original paragraph split into 3 translation paragraphs): kept.
    const oneToMany = parseXhtml(`
      <p id="o1">A long original paragraph that splits across three translated paragraphs.</p>
      <p id="t1a" lang="zh-Hans">拆分为第一段译文。</p>
      <p id="t1b" lang="zh-Hans">拆分为第二段译文。</p>
      <p id="t1c" lang="zh-Hans">拆分为第三段译文。</p>
    `);
    markBilingualChapter(oneToMany, enZh);
    expect(oneToMany.getElementById('t1a')?.getAttribute(BILINGUAL_ATTR)).toBe('secondary');
    expect(oneToMany.getElementById('t1b')?.getAttribute(BILINGUAL_ATTR)).toBe('secondary');
    expect(oneToMany.getElementById('t1c')?.getAttribute(BILINGUAL_ATTR)).toBe('secondary');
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
