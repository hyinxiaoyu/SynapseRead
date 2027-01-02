import { describe, expect, it } from 'vitest';

import { PAGE_PALETTES } from '@/features/reader/appearance/themes';

import {
  BILINGUAL_ATTR,
  BILINGUAL_GROUP_ATTR,
  BILINGUAL_LANG_ATTR,
  BILINGUAL_PAIR_ATTR,
  BILINGUAL_PAIRED_LANGS_ATTR,
  BILINGUAL_REVEALED_ATTR,
  BILINGUAL_SHARED_BLOCK_ATTR,
  analyzeBilingualChapter,
  applyBilingualSwap,
  buildBilingualCss,
  collectChapterBilingualPeekMatches,
  detectBilingualBook,
  extractOpfBilingualHint,
  extractOpfLanguages,
  findBilingualPeekMatch,
  findHiddenBilingualAncestor,
  formatBilingualLanguageName,
  markBilingualChapter,
  normalizeLanguageTag,
  parseLanguageTag,
  resolveBookBilingualInfo,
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
    expect(normalizeLanguageTag('eng')).toBe('en');
    expect(normalizeLanguageTag('zho')).toBe('zh');
    expect(normalizeLanguageTag('chi')).toBe('zh');
    expect(normalizeLanguageTag('cmn-Hans-CN')).toBe('zh');
    expect(normalizeLanguageTag('fre')).toBe('fr');
    expect(normalizeLanguageTag('lat')).toBe('la');
    expect(normalizeLanguageTag('')).toBeNull();
    expect(normalizeLanguageTag('   ')).toBeNull();
    expect(normalizeLanguageTag(null)).toBeNull();
    expect(normalizeLanguageTag(undefined)).toBeNull();
  });

  it('parses script and region subtags for zh-Hant/zh-Hans and pt-PT/pt-BR pairs (#277)', () => {
    expect(parseLanguageTag('zh-Hant')).toEqual({ primary: 'zh', script: 'hant', region: null });
    expect(parseLanguageTag('zh-Hans')).toEqual({ primary: 'zh', script: 'hans', region: null });
    expect(parseLanguageTag('zh-TW')).toEqual({ primary: 'zh', script: 'hant', region: 'tw' });
    expect(parseLanguageTag('zh-CN')).toEqual({ primary: 'zh', script: 'hans', region: 'cn' });
    expect(parseLanguageTag('pt-PT')).toEqual({ primary: 'pt', script: null, region: 'pt' });
    expect(parseLanguageTag('pt-BR')).toEqual({ primary: 'pt', script: null, region: 'br' });
    expect(parseLanguageTag('eng-US')).toEqual({ primary: 'en', script: null, region: 'us' });
    expect(parseLanguageTag('zho-Hans')).toEqual({ primary: 'zh', script: 'hans', region: null });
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

describe('content-based bilingual detection and packaging shapes (#277)', () => {
  it('picks English as original for bilingual_book_maker shape (dc:language zh-Hans, en; pairs <p lang="en"> then <p lang="zh-Hans">)', () => {
    const hint = extractOpfBilingualHint(opfWithLanguages(['zh-Hans', 'en']), false);
    const doc = parseXhtml(`
      <h1 id="h-en" lang="en">Chapter One</h1>
      <h1 id="h-zh" lang="zh-Hans">第一章</h1>
      <p id="p1-en" lang="en">First English sentence.</p>
      <p id="p1-zh" lang="zh-Hans">第一句中文译文。</p>
      <p id="p2-en" lang="en">Second English sentence.</p>
      <p id="p2-zh" lang="zh-Hans">第二句中文译文。</p>
    `);

    const resolved = resolveBookBilingualInfo(hint, [analyzeBilingualChapter(doc, hint)]);
    expect(resolved.isBilingual).toBe(true);
    expect(resolved.primary).toBe('en');
    expect(resolved.secondary).toEqual(['zh']);

    const marked = markBilingualChapter(doc, resolved, hint);
    expect(marked).toBe(true);
    expect(doc.getElementById('p1-en')?.getAttribute(BILINGUAL_ATTR)).toBeNull();
    expect(doc.getElementById('p1-zh')?.getAttribute(BILINGUAL_ATTR)).toBe('secondary');
    expect(doc.getElementById('p2-en')?.getAttribute(BILINGUAL_ATTR)).toBeNull();
    expect(doc.getElementById('p2-zh')?.getAttribute(BILINGUAL_ATTR)).toBe('secondary');
  });

  it('produces no bilingual toggle for bilingual_book_maker books with no lang attributes on blocks', () => {
    const hint = extractOpfBilingualHint(opfWithLanguages(['zh-Hans', 'en']), false);
    const doc = parseXhtml(`
      <p>First English sentence.</p>
      <p>第一句中文译文。</p>
      <p>Second English sentence.</p>
      <p>第二句中文译文。</p>
    `);

    const resolved = resolveBookBilingualInfo(hint, [analyzeBilingualChapter(doc, hint)]);
    expect(resolved.isBilingual).toBe(false);
    expect(markBilingualChapter(doc, resolved, hint)).toBe(false);
    expect(doc.querySelector(`[${BILINGUAL_ATTR}]`)).toBeNull();
  });

  it('detects Calibre Ebook Translator shape (single dc:language en, translations tagged lang="zh")', () => {
    const hint = extractOpfBilingualHint(opfWithLanguages(['en']), false);
    const doc = parseXhtml(
      `
      <p id="p1-en">First English sentence.</p>
      <p id="p1-zh" lang="zh">第一句中文译文。</p>
      <p id="p2-en">Second English sentence.</p>
      <p id="p2-zh" lang="zh">第二句中文译文。</p>
      <p id="p3-en">Third English sentence.</p>
      <p id="p3-zh" lang="zh">第三句中文译文。</p>
    `,
      'lang="en"',
    );

    const resolved = resolveBookBilingualInfo(hint, [analyzeBilingualChapter(doc, hint)]);
    expect(resolved.isBilingual).toBe(true);
    expect(resolved.primary).toBe('en');
    expect(resolved.secondary).toEqual(['zh']);
    expect(markBilingualChapter(doc, resolved, hint)).toBe(true);
    expect(doc.getElementById('p1-en')?.getAttribute(BILINGUAL_ATTR)).toBeNull();
    expect(doc.getElementById('p1-zh')?.getAttribute(BILINGUAL_ATTR)).toBe('secondary');
  });

  it('picks Latin as original for De Officiis shape (dc:language en, la; Latin before English)', () => {
    const hint = extractOpfBilingualHint(opfWithLanguages(['en', 'la']), false);
    const doc = parseXhtml(`
      <p id="l1" lang="la">Quamquam te, Marce fili, annum iam audientem Cratippum.</p>
      <p id="e1" lang="en">My dear son Marcus, you have now been studying a full year under Cratippus.</p>
      <p id="l2" lang="la">Tamen, ut ipse ad meam utilitatem semper cum Graecis Latina coniunxi.</p>
      <p id="e2" lang="en">Still, as I myself have always combined Greek and Latin studies for my own profit.</p>
    `);

    const resolved = resolveBookBilingualInfo(hint, [analyzeBilingualChapter(doc, hint)]);
    expect(resolved.isBilingual).toBe(true);
    expect(resolved.primary).toBe('la');
    expect(resolved.secondary).toEqual(['en']);
    expect(markBilingualChapter(doc, resolved, hint)).toBe(true);
    expect(doc.getElementById('l1')?.getAttribute(BILINGUAL_ATTR)).toBeNull();
    expect(doc.getElementById('e1')?.getAttribute(BILINGUAL_ATTR)).toBe('secondary');
  });

  it('matches eng/en and zho/zh, and supports zh-Hant/zh-Hans and pt-PT/pt-BR pairs', () => {
    const engZhoHint = extractOpfBilingualHint(opfWithLanguages(['eng', 'zho']), false);
    const engZhoDoc = parseXhtml(`
      <p id="e1" lang="en">Hello world.</p>
      <p id="z1" lang="zh">你好世界。</p>
      <p id="e2" lang="en">Goodbye world.</p>
      <p id="z2" lang="zh">再见世界。</p>
    `);
    const engZho = resolveBookBilingualInfo(engZhoHint, [
      analyzeBilingualChapter(engZhoDoc, engZhoHint),
    ]);
    expect(engZho.isBilingual).toBe(true);
    expect(engZho.primary).toBe('en');
    expect(engZho.secondary).toEqual(['zh']);
    expect(markBilingualChapter(engZhoDoc, engZho, engZhoHint)).toBe(true);
    expect(engZhoDoc.getElementById('z1')?.getAttribute(BILINGUAL_ATTR)).toBe('secondary');

    const zhHint = extractOpfBilingualHint(opfWithLanguages(['zh-Hant', 'zh-Hans']), false);
    const zhDoc = parseXhtml(`
      <p id="t1" lang="zh-Hant">繁體中文原文第一段。</p>
      <p id="s1" lang="zh-Hans">简体中文译文第一段。</p>
      <p id="t2" lang="zh-TW">繁體中文原文第二段。</p>
      <p id="s2" lang="zh-CN">简体中文译文第二段。</p>
    `);
    const zhResolved = resolveBookBilingualInfo(zhHint, [analyzeBilingualChapter(zhDoc, zhHint)]);
    expect(zhResolved.isBilingual).toBe(true);
    expect(zhResolved.matchLevel).toBe('script');
    expect(zhResolved.primary).toBe('zh-hant');
    expect(zhResolved.secondary).toEqual(['zh-hans']);
    expect(markBilingualChapter(zhDoc, zhResolved, zhHint)).toBe(true);
    expect(zhDoc.getElementById('t1')?.getAttribute(BILINGUAL_ATTR)).toBeNull();
    expect(zhDoc.getElementById('s1')?.getAttribute(BILINGUAL_ATTR)).toBe('secondary');
    expect(zhDoc.getElementById('t2')?.getAttribute(BILINGUAL_ATTR)).toBeNull();
    expect(zhDoc.getElementById('s2')?.getAttribute(BILINGUAL_ATTR)).toBe('secondary');

    const ptHint = extractOpfBilingualHint(opfWithLanguages(['pt-PT']), false);
    const ptDoc = parseXhtml(
      `
      <p id="pt1" lang="pt-PT">O comboio chegou à estação.</p>
      <p id="br1" lang="pt-BR">O trem chegou à estação.</p>
      <p id="pt2" lang="pt-PT">O pequeno-almoço está pronto.</p>
      <p id="br2" lang="pt-BR">O café da manhã está pronto.</p>
    `,
      'lang="pt-PT"',
    );
    const ptResolved = resolveBookBilingualInfo(ptHint, [analyzeBilingualChapter(ptDoc, ptHint)]);
    expect(ptResolved.isBilingual).toBe(true);
    expect(ptResolved.matchLevel).toBe('region');
    expect(ptResolved.primary).toBe('pt-pt');
    expect(ptResolved.secondary).toEqual(['pt-br']);
    expect(markBilingualChapter(ptDoc, ptResolved, ptHint)).toBe(true);
    expect(ptDoc.getElementById('pt1')?.getAttribute(BILINGUAL_ATTR)).toBeNull();
    expect(ptDoc.getElementById('br1')?.getAttribute(BILINGUAL_ATTR)).toBe('secondary');
  });

  it('leaves monolingual books quoting a foreign passage next to its translation untouched', () => {
    const hint = extractOpfBilingualHint(opfWithLanguages(['en']), false);
    const doc = parseXhtml(
      `
      <p>The essay begins by examining classical rhetoric in English.</p>
      <p>It quotes one French maxim directly from the original letter.</p>
      <p lang="fr">Le cœur a ses raisons que la raison ne connaît point.</p>
      <p>The heart has its reasons which reason knows nothing of.</p>
      <p>The remaining paragraphs continue solely in English.</p>
    `,
      'lang="en"',
    );

    const resolved = resolveBookBilingualInfo(hint, [analyzeBilingualChapter(doc, hint)]);
    expect(resolved.isBilingual).toBe(false);
    expect(markBilingualChapter(doc, resolved, hint)).toBe(false);
    expect(doc.querySelector(`[${BILINGUAL_ATTR}]`)).toBeNull();
  });

  it('swaps original and translation cleanly without adding, removing, or moving DOM nodes', () => {
    const hint = extractOpfBilingualHint(opfWithLanguages(['en', 'zh-Hans']), false);
    const doc = parseXhtml(
      `
      <p id="p1-en">First original paragraph.</p>
      <p id="p1-zh" lang="zh-Hans">第一段译文。</p>
      <p id="p2-en">Second original paragraph.</p>
      <p id="p2-zh" lang="zh-Hans">第二段译文。</p>
    `,
      'lang="en"',
    );
    const beforeNodes = Array.from(doc.querySelectorAll('*'));
    const detected = resolveBookBilingualInfo(hint, [analyzeBilingualChapter(doc, hint)]);
    expect(markBilingualChapter(doc, detected, hint)).toBe(true);
    expect(doc.getElementById('p1-en')?.getAttribute(BILINGUAL_ATTR)).toBeNull();
    expect(doc.getElementById('p1-zh')?.getAttribute(BILINGUAL_ATTR)).toBe('secondary');

    const swapped = applyBilingualSwap(detected, true);
    expect(swapped.primary).toBe('zh');
    expect(swapped.secondary).toEqual(['en']);
    expect(markBilingualChapter(doc, swapped, hint)).toBe(true);
    expect(doc.getElementById('p1-en')?.getAttribute(BILINGUAL_ATTR)).toBe('secondary');
    expect(doc.getElementById('p1-zh')?.getAttribute(BILINGUAL_ATTR)).toBeNull();
    expect(doc.getElementById('p2-en')?.getAttribute(BILINGUAL_ATTR)).toBe('secondary');
    expect(doc.getElementById('p2-zh')?.getAttribute(BILINGUAL_ATTR)).toBeNull();
    expect(Array.from(doc.querySelectorAll('*'))).toEqual(beforeNodes);
  });

  it('detects books whose only bilingual content is a <br>-separated list or a two-column table, while rejecting inline foreign words (#277)', () => {
    const singleOpfHint = extractOpfBilingualHint(opfWithLanguages(['en']), false);
    const dualOpfHint = extractOpfBilingualHint(opfWithLanguages(['en', 'zh-Hans']), false);

    // 1. Only bilingual content is a <ul> of <br>-separated inline translations.
    const listOnly = parseXhtml(
      `
      <ul>
        <li id="l1">First item.<br id="br1"/><span id="s1" lang="zh-Hans">第一项。</span></li>
        <li id="l2">Second item.<br id="br2"/><span id="s2" lang="zh-Hans">第二项。</span></li>
        <li id="l3">Third item.<br id="br3"/><span id="s3" lang="zh-Hans">第三项。</span></li>
      </ul>
    `,
      'lang="en"',
    );
    for (const hint of [singleOpfHint, dualOpfHint]) {
      const analysis = analyzeBilingualChapter(listOnly, hint);
      expect(analysis.pairs).toEqual([
        {
          level: 'primary',
          langA: 'en',
          langB: 'zh',
          aFirstCount: 3,
          bFirstCount: 0,
          nonHeadingPairCount: 3,
        },
      ]);
      const resolved = resolveBookBilingualInfo(hint, [analysis]);
      expect(resolved.isBilingual).toBe(true);
      expect(resolved.primary).toBe('en');
      expect(resolved.secondary).toEqual(['zh']);
      expect(markBilingualChapter(listOnly, resolved, hint)).toBe(true);
      expect(listOnly.getElementById('s1')?.getAttribute(BILINGUAL_ATTR)).toBe('secondary');
      expect(listOnly.getElementById('br1')?.getAttribute(BILINGUAL_ATTR)).toBe('secondary');
      expect(listOnly.getElementById('s3')?.getAttribute(BILINGUAL_ATTR)).toBe('secondary');
    }

    // 2. Only bilingual content is a two-column table with whole-cell inline <span> translations.
    const tableInlineSpan = parseXhtml(
      `
      <table>
        <tbody>
          <tr><td id="e1">First entry.</td><td><span id="z1" lang="zh-Hans">第一条。</span></td></tr>
          <tr><td id="e2">Second entry.</td><td><span id="z2" lang="zh-Hans">第二条。</span></td></tr>
          <tr><td id="e3">Third entry.</td><td><span id="z3" lang="zh-Hans">第三条。</span></td></tr>
        </tbody>
      </table>
    `,
      'lang="en"',
    );
    for (const hint of [singleOpfHint, dualOpfHint]) {
      const analysis = analyzeBilingualChapter(tableInlineSpan, hint);
      expect(analysis.pairs).toEqual([
        {
          level: 'primary',
          langA: 'en',
          langB: 'zh',
          aFirstCount: 3,
          bFirstCount: 0,
          nonHeadingPairCount: 3,
        },
      ]);
      const resolved = resolveBookBilingualInfo(hint, [analysis]);
      expect(resolved.isBilingual).toBe(true);
      expect(resolved.primary).toBe('en');
      expect(resolved.secondary).toEqual(['zh']);
      expect(markBilingualChapter(tableInlineSpan, resolved, hint)).toBe(true);
      expect(tableInlineSpan.getElementById('e1')?.getAttribute(BILINGUAL_ATTR)).toBeNull();
      expect(tableInlineSpan.getElementById('z1')?.getAttribute(BILINGUAL_ATTR)).toBe('secondary');
      expect(tableInlineSpan.getElementById('z3')?.getAttribute(BILINGUAL_ATTR)).toBe('secondary');

      // Swapping marks the English cells as secondary without swallowing the table or Chinese cells.
      const swapped = applyBilingualSwap(resolved, true);
      expect(markBilingualChapter(tableInlineSpan, swapped, hint)).toBe(true);
      expect(tableInlineSpan.getElementById('e1')?.getAttribute(BILINGUAL_ATTR)).toBe('secondary');
      expect(tableInlineSpan.getElementById('z1')?.getAttribute(BILINGUAL_ATTR)).toBeNull();
    }

    // 3. Two-column table with lang directly on <td> cells.
    const tableDirectTd = parseXhtml(
      `
      <table>
        <tr><td>One</td><td id="td1" lang="zh-Hans">一</td></tr>
        <tr><td>Two</td><td id="td2" lang="zh-Hans">二</td></tr>
        <tr><td>Three</td><td id="td3" lang="zh-Hans">三</td></tr>
      </table>
    `,
      'lang="en"',
    );
    const tdAnalysis = analyzeBilingualChapter(tableDirectTd, singleOpfHint);
    expect(tdAnalysis.pairs[0]?.aFirstCount).toBe(3);
    const tdResolved = resolveBookBilingualInfo(singleOpfHint, [tdAnalysis]);
    expect(tdResolved.isBilingual).toBe(true);
    expect(markBilingualChapter(tableDirectTd, tdResolved, singleOpfHint)).toBe(true);
    expect(tableDirectTd.getElementById('td1')?.getAttribute(BILINGUAL_ATTR)).toBe('secondary');

    // 4. Counterexamples: inline foreign words inside prose, list items, or table cells must NOT trigger bilingual mode.
    const inlineWords = parseXhtml(
      `
      <p>First English sentence quoting <span lang="zh-Hans">信标</span> inline.</p>
      <p>Second English sentence quoting <span lang="zh-Hans">港口</span> inline.</p>
      <p>Third English sentence quoting <span lang="zh-Hans">潮汐</span> inline.</p>
      <ul>
        <li>List item citing <span lang="zh-Hans">灯火</span> in English.</li>
        <li>Another item<br/><span lang="zh-Hans">译词</span> followed by English prose.</li>
      </ul>
      <table>
        <tr><td>Term</td><td>Meaning of <span lang="zh-Hans">信标</span> in English</td></tr>
        <tr><td>Tide</td><td>Meaning of <span lang="zh-Hans">潮汐</span> in English</td></tr>
      </table>
    `,
      'lang="en"',
    );
    for (const hint of [singleOpfHint, dualOpfHint]) {
      const analysis = analyzeBilingualChapter(inlineWords, hint);
      expect(analysis.pairs).toEqual([]);
      expect(resolveBookBilingualInfo(hint, [analysis]).isBilingual).toBe(false);
    }
  });

  it('analyzes long monolingual chapters in linear time without O(N^2) blowup', () => {
    const hint = extractOpfBilingualHint(opfWithLanguages(['en']), false);
    const count = 4000;
    const body = `<section>${Array.from({ length: count }, (_, i) => `<p lang="en">Paragraph ${i}</p>`).join('')}</section>`;
    const doc = parseXhtml(body, 'lang="en"');

    const analysis = analyzeBilingualChapter(doc, hint);
    expect(analysis.pairs).toEqual([]);
    expect(analysis.totalBlocks).toBe(count);
    expect(resolveBookBilingualInfo(hint, [analysis]).isBilingual).toBe(false);
  });
});

describe('translation-only view, trilingual language selection (#286), and paragraph peek (#282)', () => {
  it('detects and marks three-language stacked EPUB chapters with per-language tags and group ids', () => {
    const hint = extractOpfBilingualHint(opfWithLanguages(['en', 'zh-Hans', 'ja']), false);
    const doc = parseXhtml(
      `
      <h1 id="solo-h1" lang="en">Untranslated Prologue</h1>
      <p id="p1-en" lang="en">The lantern glows at dusk.</p>
      <p id="p1-zh" lang="zh-Hans">黄昏时灯火微亮。</p>
      <p id="p1-ja" lang="ja">夕暮れに灯りがともる。</p>
      <p id="p2-en" lang="en">The harbor grows quiet.</p>
      <p id="p2-zh" lang="zh-Hans">港口渐渐安静下来。</p>
      <p id="p2-ja" lang="ja">港はしだいに静かになる。</p>
      <p id="p3-en" lang="en">English and Chinese only.</p>
      <p id="p3-zh" lang="zh-Hans">只有中英双语。</p>
      <pre id="code-only"><code>const x = 1;</code></pre>
      <figure id="fig-only"><img src="a.png" alt="fig" /></figure>
    `,
      'lang="en"',
    );

    const analysis = analyzeBilingualChapter(doc, hint);
    const resolved = resolveBookBilingualInfo(hint, [analysis]);
    expect(resolved.isBilingual).toBe(true);
    expect(resolved.primary).toBe('en');
    expect(resolved.secondary).toEqual(['zh', 'ja']);

    expect(markBilingualChapter(doc, resolved, hint)).toBe(true);

    // Paired primary carries paired language list + group id, never `data-synapse-bilingual="secondary"`.
    const p1En = doc.getElementById('p1-en')!;
    const p1Zh = doc.getElementById('p1-zh')!;
    const p1Ja = doc.getElementById('p1-ja')!;
    expect(p1En.getAttribute(BILINGUAL_ATTR)).toBeNull();
    expect(p1En.getAttribute(BILINGUAL_PAIR_ATTR)).toBe('lead');
    expect(p1En.getAttribute(BILINGUAL_PAIRED_LANGS_ATTR)).toBe('zh ja');
    expect(p1Zh.getAttribute(BILINGUAL_ATTR)).toBe('secondary');
    expect(p1Zh.getAttribute(BILINGUAL_LANG_ATTR)).toBe('zh');
    expect(p1Zh.getAttribute(BILINGUAL_PAIR_ATTR)).toBe('middle');
    expect(p1Ja.getAttribute(BILINGUAL_ATTR)).toBe('secondary');
    expect(p1Ja.getAttribute(BILINGUAL_LANG_ATTR)).toBe('ja');
    expect(p1Ja.getAttribute(BILINGUAL_PAIR_ATTR)).toBe('follow');
    expect(p1En.getAttribute(BILINGUAL_GROUP_ATTR)).toBe(p1Zh.getAttribute(BILINGUAL_GROUP_ATTR));
    expect(p1En.getAttribute(BILINGUAL_GROUP_ATTR)).toBe(p1Ja.getAttribute(BILINGUAL_GROUP_ATTR));

    // Paragraph with only zh translation pairs only with `zh` (stays visible if only `ja` is enabled).
    expect(doc.getElementById('p3-en')?.getAttribute(BILINGUAL_PAIRED_LANGS_ATTR)).toBe('zh');

    // Untranslated heading, code block, and figure have no paired-langs attr so they never disappear in Translation view.
    expect(doc.getElementById('solo-h1')?.getAttribute(BILINGUAL_PAIRED_LANGS_ATTR)).toBeNull();
    expect(doc.getElementById('code-only')?.getAttribute(BILINGUAL_PAIRED_LANGS_ATTR)).toBeNull();
    expect(doc.getElementById('fig-only')?.getAttribute(BILINGUAL_PAIRED_LANGS_ATTR)).toBeNull();
  });

  it('generates Translation-only CSS with normal text color and supports trilingual filtering', () => {
    const transCss = buildBilingualCss('light', 'translation', {
      allSecondaryLanguages: ['zh'],
    });
    expect(transCss).toContain(
      `[${BILINGUAL_PAIRED_LANGS_ATTR}~="zh"]:not([${BILINGUAL_REVEALED_ATTR}="true"])`,
    );
    expect(transCss).toContain('display: none !important;');
    // Translations use normal text color in Translation view (no muted secondaryText override).
    expect(transCss).not.toContain(PAGE_PALETTES.light.secondaryText);

    // Trilingual `both` view with only Japanese selected hides Chinese while muting Japanese.
    const trilingualBothJa = buildBilingualCss('light', 'both', {
      allSecondaryLanguages: ['zh', 'ja'],
      enabledSecondaryLanguages: ['ja'],
    });
    expect(trilingualBothJa).toContain(
      `[${BILINGUAL_ATTR}="secondary"][${BILINGUAL_LANG_ATTR}="zh"]:not([${BILINGUAL_REVEALED_ATTR}="true"])`,
    );
    expect(trilingualBothJa).not.toContain(`[${BILINGUAL_LANG_ATTR}="ja"]`);
    expect(trilingualBothJa).toContain(PAGE_PALETTES.light.secondaryText);

    // Trilingual `translation` view with only Japanese hides Chinese and only originals paired with Japanese.
    const trilingualTransJa = buildBilingualCss('dark', 'translation', {
      allSecondaryLanguages: ['zh', 'ja'],
      enabledSecondaryLanguages: ['ja'],
    });
    expect(trilingualTransJa).toContain(`[${BILINGUAL_PAIRED_LANGS_ATTR}~="ja"]`);
    expect(trilingualTransJa).not.toContain(`[${BILINGUAL_PAIRED_LANGS_ATTR}~="zh"]`);
    expect(trilingualTransJa).toContain(
      `[${BILINGUAL_ATTR}="secondary"][${BILINGUAL_LANG_ATTR}="zh"]:not([${BILINGUAL_REVEALED_ATTR}="true"])`,
    );
  });

  it('resolves paired hidden counterparts for single-paragraph peek and returns null for unpaired blocks (#282)', () => {
    const hint = extractOpfBilingualHint(opfWithLanguages(['en', 'zh-Hans']), false);
    const doc = parseXhtml(
      `
      <h1 id="solo">Untranslated Heading</h1>
      <p id="p1-en" lang="en"><span>First original sentence.</span></p>
      <p id="p1-zh" lang="zh-Hans">第一句译文。</p>
      <p id="p2-en" lang="en">Second original sentence.</p>
      <p id="p2-zh" lang="zh-Hans">第二句译文。</p>
    `,
      'lang="en"',
    );
    const info = resolveBookBilingualInfo(hint, [analyzeBilingualChapter(doc, hint)]);
    expect(markBilingualChapter(doc, info, hint)).toBe(true);

    // In `both` view with all languages shown, nothing is hidden to peek.
    expect(findBilingualPeekMatch(doc.getElementById('p1-en'), doc, { view: 'both' })).toBeNull();
    expect(collectChapterBilingualPeekMatches(doc, { view: 'both' })).toEqual([]);

    // In `original` view, hovering a child inside p1-en finds p1-zh, while solo heading offers nothing.
    expect(
      findBilingualPeekMatch(doc.getElementById('solo'), doc, { view: 'original' }),
    ).toBeNull();
    const peekOrig = findBilingualPeekMatch(doc.getElementById('p1-en')!.firstElementChild, doc, {
      view: 'original',
    });
    expect(peekOrig?.kind).toBe('translation');
    expect(peekOrig?.anchorElement.id).toBe('p1-en');
    expect(peekOrig?.hiddenElements.map((el) => el.id)).toEqual(['p1-zh']);

    const allOrig = collectChapterBilingualPeekMatches(doc, { view: 'original' });
    expect(allOrig.map((m) => m.anchorElement.id)).toEqual(['p1-en', 'p2-en']);

    // In `translation` view, hovering p1-zh peeks the hidden original p1-en.
    const peekTrans = findBilingualPeekMatch(doc.getElementById('p1-zh'), doc, {
      view: 'translation',
    });
    expect(peekTrans?.kind).toBe('original');
    expect(peekTrans?.anchorElement.id).toBe('p1-zh');
    expect(peekTrans?.hiddenElements.map((el) => el.id)).toEqual(['p1-en']);
  });

  it('formats normalized language keys into readable display names (#286)', () => {
    expect(formatBilingualLanguageName('zh')).toBe('Chinese');
    expect(formatBilingualLanguageName('ja')).toBe('Japanese');
    expect(formatBilingualLanguageName('en')).toBe('English');
    expect(formatBilingualLanguageName('zh-hans')).toMatch(/Chinese/i);
    expect(formatBilingualLanguageName('zh-hant')).toMatch(/Chinese/i);
  });

  it('hides bare original text in <br>-separated shared list items in Translation view without wrapping DOM nodes (#286)', () => {
    const hint = extractOpfBilingualHint(opfWithLanguages(['en', 'zh-Hans']), false);
    const doc = parseXhtml(
      `
      <ul>
        <li id="li1">First original <em id="em1">term</em>.<br id="br1"/><span id="zh1" lang="zh-Hans">第一条译文。</span></li>
        <li id="li2">Second original item.<br id="br2"/><span id="zh2" lang="zh-Hans">第二条译文。</span></li>
      </ul>
    `,
      'lang="en"',
    );
    const li1 = doc.getElementById('li1')!;
    const childCountBefore = li1.childNodes.length;
    const info = resolveBookBilingualInfo(hint, [analyzeBilingualChapter(doc, hint)]);
    expect(markBilingualChapter(doc, info, hint)).toBe(true);

    // Zero DOM node wrapping: childNodes layout is preserved 100% for CFI stability.
    expect(li1.childNodes.length).toBe(childCountBefore);
    expect(li1.getAttribute(BILINGUAL_SHARED_BLOCK_ATTR)).toBe('zh');
    expect(doc.getElementById('br1')?.getAttribute(BILINGUAL_PAIRED_LANGS_ATTR)).toBe('zh');

    // Translation view CSS hides bare text & non-secondary children while keeping secondary spans visible.
    const css = buildBilingualCss('light', 'translation', { allSecondaryLanguages: ['zh'] });
    expect(css).toContain(
      `[${BILINGUAL_SHARED_BLOCK_ATTR}~="zh"]:not([${BILINGUAL_REVEALED_ATTR}="true"])`,
    );
    expect(css).toContain('font-size: 0 !important;');
    expect(css).toContain(`> [${BILINGUAL_ATTR}="secondary"]:not(br)`);

    // Hidden-ancestor checks treat bare text & inline primary children as hidden,
    // while keeping the visible secondary <span> unhidden.
    const transVis = { view: 'translation' as const };
    expect(findHiddenBilingualAncestor(li1, transVis)).toBe(li1);
    expect(findHiddenBilingualAncestor(doc.getElementById('em1'), transVis)).toBe(li1);
    expect(findHiddenBilingualAncestor(doc.getElementById('zh1'), transVis)).toBeNull();
  });

  it('never leaks unchecked trilingual languages when peeking original or translation (#282, #286)', () => {
    const hint = extractOpfBilingualHint(opfWithLanguages(['en', 'zh-Hans', 'ja']), false);
    const doc = parseXhtml(
      `
      <p id="p1-en" lang="en">Alpha sentence.</p>
      <p id="p1-zh" lang="zh-Hans">阿尔法句子。</p>
      <p id="p1-ja" lang="ja">アルファの文。</p>
      <p id="p2-en" lang="en">Beta sentence.</p>
      <p id="p2-zh" lang="zh-Hans">贝塔句子。</p>
      <p id="p2-ja" lang="ja">ベータの文。</p>
    `,
      'lang="en"',
    );
    const info = resolveBookBilingualInfo(hint, [analyzeBilingualChapter(doc, hint)]);
    expect(markBilingualChapter(doc, info, hint)).toBe(true);

    // Translation view with only Chinese enabled: peeking from Chinese shows ONLY English, never disabled Japanese.
    const transZhOnly = { view: 'translation' as const, enabledSecondaryLanguages: ['zh'] };
    const peekOrig = findBilingualPeekMatch(doc.getElementById('p1-zh'), doc, transZhOnly);
    expect(peekOrig?.kind).toBe('original');
    expect(peekOrig?.hiddenElements.map((el) => el.id)).toEqual(['p1-en']);

    // Original view with only Chinese enabled: peeking from English shows ONLY Chinese, never disabled Japanese.
    const origZhOnly = { view: 'original' as const, enabledSecondaryLanguages: ['zh'] };
    const peekTrans = findBilingualPeekMatch(doc.getElementById('p1-en'), doc, origZhOnly);
    expect(peekTrans?.kind).toBe('translation');
    expect(peekTrans?.hiddenElements.map((el) => el.id)).toEqual(['p1-zh']);

    // Both view with Japanese disabled: no peek trigger is offered for the disabled language.
    const bothZhOnly = { view: 'both' as const, enabledSecondaryLanguages: ['zh'] };
    expect(findBilingualPeekMatch(doc.getElementById('p1-en'), doc, bothZhOnly)).toBeNull();
    expect(collectChapterBilingualPeekMatches(doc, bothZhOnly)).toEqual([]);
  });
});
