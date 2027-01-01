import { describe, expect, it } from 'vitest';

import {
  buildLogicalChapters,
  createSearchTocLabelResolver,
  type EpubTocItem,
  findFirstReadablePointInOrAfter,
  findLastReadablePointBefore,
  findLogicalChapterForPosition,
  findLogicalChapterForSpineFraction,
  indexSpineTocEntries,
  indexSpineTocWithDomBoundaries,
  resolveEpubFallbackChapterLabel,
  resolveEpubPositionTocEntry,
  resolveEpubSelectionChapterLabel,
  resolveTocEntryByCfi,
} from './epubTocLocation';

function createXhtmlDoc(bodyHtml: string): Document {
  const doc = document.implementation.createHTMLDocument('Fixture');
  doc.body.innerHTML = bodyHtml;
  return doc;
}

function rangeForText(doc: Document, needle: string): Range {
  const walker = doc.createTreeWalker(doc.body, NodeFilter.SHOW_TEXT);
  for (let node = walker.nextNode(); node; node = walker.nextNode()) {
    const text = node.textContent ?? '';
    const idx = text.indexOf(needle);
    if (idx !== -1) {
      const range = doc.createRange();
      range.setStart(node, idx);
      range.setEnd(node, idx + needle.length);
      return range;
    }
  }
  throw new Error(`Text not found in document: ${needle}`);
}

describe('epubTocLocation (#125)', () => {
  it('resolves two chapters sharing one XHTML file by DOM order of #fragment targets', () => {
    const toc: EpubTocItem[] = [
      { id: 'ch1', label: 'Chapter One: Arrival', href: 'chapter1.xhtml#arrival', children: [] },
      {
        id: 'ch2',
        label: 'Chapter Two: Departure',
        href: 'chapter1.xhtml#departure',
        children: [],
      },
    ];
    const doc = createXhtmlDoc(`
      <p>Front epigraph before first chapter.</p>
      <section id="arrival">
        <h1>Chapter One: Arrival</h1>
        <p>The ship reached the harbor at dawn.</p>
      </section>
      <section id="departure">
        <h1>Chapter Two: Departure</h1>
        <p>The crew cast off the lines at dusk.</p>
      </section>
    `);

    expect(
      resolveEpubSelectionChapterLabel({
        toc,
        chapterHref: 'OEBPS/chapter1.xhtml',
        document: doc,
        selectionRange: rangeForText(doc, 'harbor at dawn'),
      }),
    ).toBe('Chapter One: Arrival');

    expect(
      resolveEpubSelectionChapterLabel({
        toc,
        chapterHref: 'OEBPS/chapter1.xhtml',
        document: doc,
        selectionRange: rangeForText(doc, 'cast off the lines'),
      }),
    ).toBe('Chapter Two: Departure');

    // Selection inside the heading of chapter 2 itself also resolves to chapter 2.
    expect(
      resolveEpubSelectionChapterLabel({
        toc,
        chapterHref: 'OEBPS/chapter1.xhtml',
        document: doc,
        selectionRange: rangeForText(doc, 'Chapter Two: Departure'),
      }),
    ).toBe('Chapter Two: Departure');

    // Text before the first fragment with no file-level entry falls back to null (book title only).
    expect(
      resolveEpubSelectionChapterLabel({
        toc,
        chapterHref: 'OEBPS/chapter1.xhtml',
        document: doc,
        selectionRange: rangeForText(doc, 'Front epigraph'),
      }),
    ).toBeNull();
  });

  it('resolves mixed file-level and nested #fragment entries in one XHTML file', () => {
    const toc: EpubTocItem[] = [
      {
        id: 'ch1',
        label: 'One',
        href: 'chapter1.xhtml',
        children: [
          { id: 'sec1', label: 'Section 1.1', href: 'chapter1.xhtml#section-1-1', children: [] },
        ],
      },
    ];
    const doc = createXhtmlDoc(`
      <h1>Chapter One</h1>
      <p>The quick brown fox jumps over the lazy dog.</p>
      <h2 id="section-1-1">Section 1.1</h2>
      <p>Details inside subsection one point one.</p>
    `);

    expect(
      resolveEpubSelectionChapterLabel({
        toc,
        chapterHref: 'OEBPS/chapter1.xhtml',
        document: doc,
        selectionRange: rangeForText(doc, 'quick brown fox'),
      }),
    ).toBe('One');

    expect(
      resolveEpubSelectionChapterLabel({
        toc,
        chapterHref: 'OEBPS/chapter1.xhtml',
        document: doc,
        selectionRange: rangeForText(doc, 'subsection one point one'),
      }),
    ).toBe('Section 1.1');
  });

  it('falls back safely when a fragment target cannot be resolved or DOM is unavailable', () => {
    const fragmentOnlyToc: EpubTocItem[] = [
      { id: 'ch1', label: 'Chapter One: Arrival', href: 'chapter1.xhtml#arrival', children: [] },
      {
        id: 'ch2',
        label: 'Chapter Two: Departure',
        href: 'chapter1.xhtml#missing-anchor',
        children: [],
      },
    ];
    const doc = createXhtmlDoc(`
      <section id="arrival"><p>Arrival text.</p></section>
      <section><p>Departure text without id.</p></section>
    `);

    // Unresolvable fragment in a fragment-only shared file -> null (never guesses Arrival).
    expect(
      resolveEpubSelectionChapterLabel({
        toc: fragmentOnlyToc,
        chapterHref: 'OEBPS/chapter1.xhtml',
        document: doc,
        selectionRange: rangeForText(doc, 'Departure text'),
      }),
    ).toBeNull();

    // Without a DOM, fragment-only shared file also falls back to null.
    expect(
      resolveEpubFallbackChapterLabel(fragmentOnlyToc, 'OEBPS/chapter1.xhtml', 0, [
        'Chapter One: Arrival',
      ]),
    ).toBeNull();

    // When a unique file-level TOC entry exists alongside an unresolvable fragment, fall back to it.
    const withFileLevelToc: EpubTocItem[] = [
      {
        id: 'part',
        label: 'Part I',
        href: 'chapter1.xhtml',
        children: [
          { id: 'sec', label: 'Missing Section', href: 'chapter1.xhtml#gone', children: [] },
        ],
      },
    ];
    expect(
      resolveEpubSelectionChapterLabel({
        toc: withFileLevelToc,
        chapterHref: 'OEBPS/chapter1.xhtml',
        document: doc,
        selectionRange: rangeForText(doc, 'Departure text'),
      }),
    ).toBe('Part I');
    expect(
      resolveEpubFallbackChapterLabel(withFileLevelToc, 'OEBPS/chapter1.xhtml', 0, ['Part I']),
    ).toBe('Part I');
  });

  it('supports percent-encoded fragments and legacy <a name="..."> anchors, and orders by DOM position', () => {
    const toc: EpubTocItem[] = [
      // Deliberately out of DOM order in TOC to verify DOM order governs.
      { id: 'ch2', label: 'Second Part', href: 'chapter1.xhtml#part%20two', children: [] },
      { id: 'ch1', label: 'First Part', href: 'chapter1.xhtml#part-one', children: [] },
    ];
    const doc = createXhtmlDoc(`
      <a name="part-one"></a>
      <p>Opening paragraph of first part.</p>
      <h2 id="part two">Second Part</h2>
      <p>Closing paragraph of second part.</p>
    `);

    expect(
      resolveEpubSelectionChapterLabel({
        toc,
        chapterHref: 'chapter1.xhtml',
        document: doc,
        selectionRange: rangeForText(doc, 'Opening paragraph'),
      }),
    ).toBe('First Part');

    expect(
      resolveEpubSelectionChapterLabel({
        toc,
        chapterHref: 'chapter1.xhtml',
        document: doc,
        selectionRange: rangeForText(doc, 'Closing paragraph'),
      }),
    ).toBe('Second Part');
  });

  it('returns undefined when no TOC entry matches the file so spine fallback applies', () => {
    const toc: EpubTocItem[] = [{ id: 'ch1', label: 'One', href: 'chapter1.xhtml', children: [] }];
    expect(
      resolveEpubSelectionChapterLabel({
        toc,
        chapterHref: 'chapter2.xhtml',
        document: null,
        selectionRange: null,
      }),
    ).toBeUndefined();
    expect(resolveEpubFallbackChapterLabel(toc, 'chapter2.xhtml', 1, ['One', 'One'])).toBe('One');
    expect(resolveEpubFallbackChapterLabel([], 'chapter2.xhtml', 1, [])).toBe('Chapter 2');
  });
});

describe('epubTocLocation shared-file chapters & indexing (#256)', () => {
  it('indexes DOM-ordered TOC entries with character offsets, CJK counts, and CFIs', () => {
    const toc: EpubTocItem[] = [
      { id: 'ch1', label: 'Chapter 1', href: 'text.xhtml#ch1', children: [] },
      { id: 'ch2', label: 'Chapter 2', href: 'text.xhtml#ch2', children: [] },
      {
        id: 'ch3',
        label: 'Chapter 3',
        href: 'text.xhtml#ch3',
        children: [{ id: 's32', label: 'Section 3.2', href: 'text.xhtml#s32', children: [] }],
      },
      { id: 'ch4', label: 'Chapter 4', href: 'text.xhtml#ch4', children: [] },
    ];
    const doc = createXhtmlDoc(`
      <section id="ch1"><h1>One</h1><p>Alpha beta.</p></section>
      <section id="ch2"><h1>Two</h1><p>Gamma 汉字.</p></section>
      <section id="ch3"><h1>Three</h1><p>Delta.</p><h2 id="s32">Sec</h2><p>Epsilon.</p></section>
      <section id="ch4"><h1>Four</h1><p>Omega.</p></section>
    `);

    const indexed = indexSpineTocEntries(toc, 'OEBPS/text.xhtml', doc, (el) => `cfi:${el.id}`);
    expect(indexed.entries.map((e) => [e.item.id, e.isChapterLevel, e.startCfi])).toEqual([
      ['ch1', true, 'cfi:ch1'],
      ['ch2', true, 'cfi:ch2'],
      ['ch3', true, 'cfi:ch3'],
      ['s32', false, 'cfi:s32'],
      ['ch4', true, 'cfi:ch4'],
    ]);
    // Offsets strictly increase across chapters and nested section.
    const offsets = indexed.entries.map((e) => e.countedOffset);
    expect(offsets[0]).toBe(0);
    for (let i = 1; i < offsets.length; i += 1) {
      expect(offsets[i]!).toBeGreaterThan(offsets[i - 1]!);
    }
    expect(indexed.totalChars).toBeGreaterThan(offsets.at(-1)!);
    expect(indexed.totalCjk).toBe(2);
    expect(indexed.entries[2]!.cjkOffset).toBe(2);

    const chapters = buildLogicalChapters(['OEBPS/text.xhtml'], toc, new Map([[0, indexed]]));
    expect(chapters).toHaveLength(4);
    expect(chapters.map((c) => [c.label, c.targetHref, c.nextChapterFragment])).toEqual([
      ['Chapter 1', 'OEBPS/text.xhtml#ch1', 'ch2'],
      ['Chapter 2', 'OEBPS/text.xhtml#ch2', 'ch3'],
      ['Chapter 3', 'OEBPS/text.xhtml#ch3', 'ch4'],
      ['Chapter 4', 'OEBPS/text.xhtml#ch4', null],
    ]);
    expect(chapters.every((c) => c.isSplitSpine)).toBe(true);

    // Position inside Section 3.2 resolves TOC entry to s32 and logical chapter to Chapter 3.
    const epsilonRange = rangeForText(doc, 'Epsilon');
    expect(
      resolveEpubPositionTocEntry({
        toc,
        chapterHref: 'OEBPS/text.xhtml',
        document: doc,
        positionRange: epsilonRange,
        failClosed: false,
      })?.id,
    ).toBe('s32');
    expect(
      findLogicalChapterForPosition(chapters, 0, {
        document: doc,
        positionRange: epsilonRange,
      })?.label,
    ).toBe('Chapter 3');

    // Spine fraction lookup maps back to the chapter containing that text share.
    expect(findLogicalChapterForSpineFraction(chapters, 0, 0.05)?.label).toBe('Chapter 1');
    expect(findLogicalChapterForSpineFraction(chapters, 0, 0.95)?.label).toBe('Chapter 4');

    // CFI lookup resolves highlights to their exact TOC entry (including nested sections).
    const order = ['cfi:ch1', 'cfi:ch2', 'cfi:ch3', 'cfi:s32', 'cfi:ch4'];
    const compare = (a: string, b: string) => {
      const ia = order.indexOf(a.split('/')[0] ?? a);
      const ib = order.indexOf(b.split('/')[0] ?? b);
      if (ia !== ib) return ia < ib ? -1 : 1;
      return a === b ? 0 : a < b ? -1 : 1;
    };
    expect(resolveTocEntryByCfi(indexed.entries, 'cfi:ch3/p1', compare)?.id).toBe('ch3');
    expect(resolveTocEntryByCfi(indexed.entries, 'cfi:s32/p1', compare)?.id).toBe('s32');
  });

  it('keeps one-chapter-per-file books (even with nested sections) and TOC-less books unsplit', () => {
    const toc: EpubTocItem[] = [
      {
        id: 'ch1',
        label: 'Chapter 1',
        href: 'ch1.xhtml',
        children: [{ id: 's12', label: 'Section 1.2', href: 'ch1.xhtml#s12', children: [] }],
      },
      { id: 'ch2', label: 'Chapter 2', href: 'ch2.xhtml', children: [] },
    ];
    const logical = buildLogicalChapters(['OEBPS/ch1.xhtml', 'OEBPS/ch2.xhtml'], toc, new Map());
    expect(logical).toHaveLength(2);
    expect(logical.every((c) => !c.isSplitSpine)).toBe(true);
    expect(logical.map((c) => c.label)).toEqual(['Chapter 1', 'Chapter 2']);

    const noToc = buildLogicalChapters(['OEBPS/ch1.xhtml', 'OEBPS/ch2.xhtml'], [], new Map());
    expect(noToc).toHaveLength(2);
    expect(noToc.map((c) => c.label)).toEqual(['Chapter 1', 'Chapter 2']);
  });

  it('unwraps empty-href Part containers and resolves search labels and chapter boundary points', () => {
    const toc: EpubTocItem[] = [
      {
        id: 'part1',
        label: 'Part I',
        href: '',
        children: [
          { id: 'ch1', label: 'Chapter 1', href: 'text.xhtml#ch1', children: [] },
          { id: 'ch2', label: 'Chapter 2', href: 'text.xhtml#ch2', children: [] },
        ],
      },
    ];
    const doc = createXhtmlDoc(`
      <section id="ch1"><h1>Chapter 1</h1><p>First sentence ends here.</p></section>
      <section id="ch2"><h1>Chapter 2</h1><p>Second sentence begins here.</p></section>
    `);

    const chapters = buildLogicalChapters(['OEBPS/text.xhtml'], toc, new Map());
    expect(chapters.map((c) => c.label)).toEqual(['Chapter 1', 'Chapter 2']);
    expect(chapters.every((c) => c.isSplitSpine)).toBe(true);

    const resolveLabel = createSearchTocLabelResolver(toc, 'OEBPS/text.xhtml', doc);
    expect(resolveLabel(rangeForText(doc, 'First sentence'))).toBe('Chapter 1');
    expect(resolveLabel(rangeForText(doc, 'Second sentence'))).toBe('Chapter 2');

    const ch2El = doc.getElementById('ch2')!;
    const lastBeforeCh2 = findLastReadablePointBefore(doc, ch2El);
    expect(lastBeforeCh2?.node.data).toBe('First sentence ends here.');
    expect(lastBeforeCh2?.node.data[lastBeforeCh2.offset]).toBe('.');

    const firstInCh2 = findFirstReadablePointInOrAfter(doc, ch2El);
    expect(firstInCh2?.node.data).toBe('Chapter 2');
    expect(firstInCh2?.offset).toBe(0);
  });

  it('unwraps clickable Volume/Part containers whose child chapters share an XHTML file while keeping chapter subsections unsplit', () => {
    // 1. Clickable Volume pointing into the same XHTML file shared by its two chapters,
    //    with a nested subsection inside Chapter 1 and a second volume in another file.
    const volumeToc: EpubTocItem[] = [
      {
        id: 'vol1',
        label: '第一卷',
        href: 'vol1.xhtml#vol1',
        children: [
          {
            id: 'ch1',
            label: '第一章',
            href: 'vol1.xhtml#ch1',
            children: [{ id: 's11', label: '1.1 小节', href: 'vol1.xhtml#s11', children: [] }],
          },
          { id: 'ch2', label: '第二章', href: 'vol1.xhtml#ch2', children: [] },
        ],
      },
      { id: 'vol2', label: '第二卷', href: 'vol2.xhtml', children: [] },
    ];
    const vol1Doc = createXhtmlDoc(`
      <section id="vol1">
        <h1>第一卷</h1>
        <section id="ch1">
          <h2>第一章</h2>
          <p>第一章开篇内容。</p>
          <h3 id="s11">1.1 小节</h3>
          <p>小节正文。</p>
        </section>
        <section id="ch2">
          <h2>第二章</h2>
          <p>第二章正文。</p>
        </section>
      </section>
    `);

    // Even before DOM indexing, clickable 第一卷 unwraps to 第一章 and 第二章 (and NOT 1.1 小节).
    const unindexed = buildLogicalChapters(
      ['OEBPS/vol1.xhtml', 'OEBPS/vol2.xhtml'],
      volumeToc,
      new Map(),
    );
    expect(unindexed.map((c) => [c.label, c.targetHref, c.nextChapterFragment])).toEqual([
      ['第一章', 'OEBPS/vol1.xhtml#ch1', 'ch2'],
      ['第二章', 'OEBPS/vol1.xhtml#ch2', null],
      ['第二卷', 'OEBPS/vol2.xhtml', null],
    ]);

    const indexedVol1 = indexSpineTocEntries(
      volumeToc,
      'OEBPS/vol1.xhtml',
      vol1Doc,
      (el) => `cfi:${el.id}`,
    );
    const indexed = buildLogicalChapters(
      ['OEBPS/vol1.xhtml', 'OEBPS/vol2.xhtml'],
      volumeToc,
      new Map([[0, indexedVol1]]),
    );
    expect(indexed.map((c) => [c.label, c.targetHref, c.nextChapterFragment])).toEqual([
      ['第一章', 'OEBPS/vol1.xhtml#ch1', 'ch2'],
      ['第二章', 'OEBPS/vol1.xhtml#ch2', null],
      ['第二卷', 'OEBPS/vol2.xhtml', null],
    ]);
    expect(indexed[0]?.isSplitSpine).toBe(true);
    expect(indexed[1]?.isSplitSpine).toBe(true);
    expect(indexed[2]?.isSplitSpine).toBe(false);

    // 2. Clickable Volume pointing to its own cover file while chapters share another XHTML file.
    const crossFileVolToc: EpubTocItem[] = [
      {
        id: 'vol1',
        label: '第一卷',
        href: 'vol1-cover.xhtml',
        children: [
          { id: 'ch1', label: '第一章', href: 'chapters.xhtml#ch1', children: [] },
          { id: 'ch2', label: '第二章', href: 'chapters.xhtml#ch2', children: [] },
        ],
      },
    ];
    const crossFileChapters = buildLogicalChapters(
      ['OEBPS/vol1-cover.xhtml', 'OEBPS/chapters.xhtml'],
      crossFileVolToc,
      new Map(),
    );
    expect(crossFileChapters.map((c) => [c.label, c.targetHref, c.nextChapterFragment])).toEqual([
      ['第一卷', 'OEBPS/vol1-cover.xhtml', null],
      ['第一章', 'OEBPS/chapters.xhtml#ch1', 'ch2'],
      ['第二章', 'OEBPS/chapters.xhtml#ch2', null],
    ]);

    // 3. Clickable Volume whose href duplicates its first chapter's href (no label cue needed).
    const sameHrefVolToc: EpubTocItem[] = [
      {
        id: 'v1',
        label: 'Opening Arc',
        href: 'arc1.xhtml#a1',
        children: [
          { id: 'c1', label: 'Dawn', href: 'arc1.xhtml#a1', children: [] },
          { id: 'c2', label: 'Dusk', href: 'arc1.xhtml#a2', children: [] },
        ],
      },
      { id: 'v2', label: 'Closing Arc', href: 'arc2.xhtml', children: [] },
    ];
    const sameHrefChapters = buildLogicalChapters(
      ['OEBPS/arc1.xhtml', 'OEBPS/arc2.xhtml'],
      sameHrefVolToc,
      new Map(),
    );
    expect(sameHrefChapters.map((c) => [c.label, c.targetHref, c.nextChapterFragment])).toEqual([
      ['Dawn', 'OEBPS/arc1.xhtml#a1', 'a2'],
      ['Dusk', 'OEBPS/arc1.xhtml#a2', null],
      ['Closing Arc', 'OEBPS/arc2.xhtml', null],
    ]);

    // 4. Chapters with 2+ inline subsections MUST NOT be split (with or without intro prose).
    const textbookToc: EpubTocItem[] = [
      {
        id: 'ch1',
        label: 'Chapter 1',
        href: 'ch1.xhtml',
        children: [
          { id: 's11', label: 'Section 1.1', href: 'ch1.xhtml#s11', children: [] },
          { id: 's12', label: 'Section 1.2', href: 'ch1.xhtml#s12', children: [] },
        ],
      },
      {
        id: 'ch2',
        label: '第二章',
        href: 'ch2.xhtml',
        children: [
          { id: 's21', label: '第一节', href: 'ch2.xhtml#s21', children: [] },
          { id: 's22', label: '第二节', href: 'ch2.xhtml#s22', children: [] },
        ],
      },
    ];
    const ch1NoIntroDoc = createXhtmlDoc(`
      <h1>Chapter 1</h1>
      <h2 id="s11">Section 1.1</h2><p>First section prose.</p>
      <h2 id="s12">Section 1.2</h2><p>Second section prose.</p>
    `);
    const indexedCh1 = indexSpineTocEntries(textbookToc, 'OEBPS/ch1.xhtml', ch1NoIntroDoc);
    const textbookChapters = buildLogicalChapters(
      ['OEBPS/ch1.xhtml', 'OEBPS/ch2.xhtml'],
      textbookToc,
      new Map([[0, indexedCh1]]),
    );
    expect(textbookChapters.map((c) => [c.label, c.isSplitSpine])).toEqual([
      ['Chapter 1', false],
      ['第二章', false],
    ]);

    // 5. Generic-titled chapter with intro prose before its 2 inline subsections stays unsplit.
    const genericChapterToc: EpubTocItem[] = [
      {
        id: 'intro',
        label: 'Introduction',
        href: 'intro.xhtml',
        children: [
          { id: 'bg', label: 'Background', href: 'intro.xhtml#bg', children: [] },
          { id: 'scope', label: 'Scope', href: 'intro.xhtml#scope', children: [] },
        ],
      },
      { id: 'body', label: 'Main Findings', href: 'body.xhtml', children: [] },
    ];
    const introWithProseDoc = createXhtmlDoc(`
      <h1>Introduction</h1>
      <p>Opening overview paragraph before the first subsection.</p>
      <h2 id="bg">Background</h2><p>Background text.</p>
      <h2 id="scope">Scope</h2><p>Scope text.</p>
    `);
    const indexedIntro = indexSpineTocEntries(
      genericChapterToc,
      'OEBPS/intro.xhtml',
      introWithProseDoc,
    );
    const genericChapters = buildLogicalChapters(
      ['OEBPS/intro.xhtml', 'OEBPS/body.xhtml'],
      genericChapterToc,
      new Map([[0, indexedIntro]]),
    );
    expect(genericChapters.map((c) => [c.label, c.isSplitSpine])).toEqual([
      ['Introduction', false],
      ['Main Findings', false],
    ]);
  });

  it('keeps deeply nested textbook sections out of chapter navigation even in mixed-depth TOCs (#256)', () => {
    // 1. English 3-level textbook chapter (Chapter 1 -> Section 1.1 -> Subsection 1.1.1, plus Section 1.2).
    const englishNestedToc: EpubTocItem[] = [
      {
        id: 'ch1',
        label: 'Chapter 1',
        href: 'ch1.xhtml',
        children: [
          {
            id: 's11',
            label: 'Section 1.1',
            href: 'ch1.xhtml#s11',
            children: [
              { id: 's111', label: 'Subsection 1.1.1', href: 'ch1.xhtml#s111', children: [] },
            ],
          },
          { id: 's12', label: 'Section 1.2', href: 'ch1.xhtml#s12', children: [] },
        ],
      },
      { id: 'ch2', label: 'Chapter 2', href: 'ch2.xhtml', children: [] },
    ];
    const ch1Doc = createXhtmlDoc(`
      <h1>Chapter 1</h1>
      <h2 id="s11">Section 1.1</h2>
      <p>Section 1.1 intro.</p>
      <h3 id="s111">Subsection 1.1.1</h3>
      <p>Deep subsection body.</p>
      <h2 id="s12">Section 1.2</h2>
      <p>Second section body.</p>
    `);
    const indexedCh1 = indexSpineTocEntries(englishNestedToc, 'OEBPS/ch1.xhtml', ch1Doc);
    const englishChapters = buildLogicalChapters(
      ['OEBPS/ch1.xhtml', 'OEBPS/ch2.xhtml'],
      englishNestedToc,
      new Map([[0, indexedCh1]]),
    );
    expect(englishChapters.map((c) => [c.label, c.targetHref, c.isSplitSpine])).toEqual([
      ['Chapter 1', 'OEBPS/ch1.xhtml', false],
      ['Chapter 2', 'OEBPS/ch2.xhtml', false],
    ]);
    // Contents still resolves the deep subsection at the reading position.
    expect(
      resolveEpubPositionTocEntry({
        toc: englishNestedToc,
        chapterHref: 'OEBPS/ch1.xhtml',
        document: ch1Doc,
        positionRange: rangeForText(ch1Doc, 'Deep subsection body'),
        failClosed: false,
      })?.id,
    ).toBe('s111');

    // 2. Chinese 3-level textbook chapter with spaces and dotted numbers (第 1 章 -> 第 1.1 节 -> 第 1.1.1 小节, 第 1.2 节).
    const chineseNestedToc: EpubTocItem[] = [
      {
        id: 'c1',
        label: '第 1 章',
        href: 'ch1.xhtml',
        children: [
          {
            id: 'c11',
            label: '第 1.1 节',
            href: 'ch1.xhtml#s11',
            children: [
              { id: 'c111', label: '第 1.1.1 小节', href: 'ch1.xhtml#s111', children: [] },
            ],
          },
          { id: 'c12', label: '第 1.2 节', href: 'ch1.xhtml#s12', children: [] },
        ],
      },
      { id: 'c2', label: '第 2 章', href: 'ch2.xhtml', children: [] },
    ];
    const chineseChapters = buildLogicalChapters(
      ['OEBPS/ch1.xhtml', 'OEBPS/ch2.xhtml'],
      chineseNestedToc,
      new Map(),
    );
    expect(chineseChapters.map((c) => [c.label, c.isSplitSpine])).toEqual([
      ['第 1 章', false],
      ['第 2 章', false],
    ]);

    // 3. Mixed-depth TOC: linked Part I container (cross-file shared chapters) alongside a sibling
    //    Chapter 3 that has 3-level nested sections; siblingIsContainer must NOT split Chapter 3.
    const mixedToc: EpubTocItem[] = [
      {
        id: 'part1',
        label: 'Part I',
        href: 'part1.xhtml',
        children: [
          { id: 'ch1', label: 'Chapter 1', href: 'shared.xhtml#ch1', children: [] },
          { id: 'ch2', label: 'Chapter 2', href: 'shared.xhtml#ch2', children: [] },
        ],
      },
      {
        id: 'ch3',
        label: 'Chapter 3',
        href: 'ch3.xhtml',
        children: [
          {
            id: 's31',
            label: 'Section 3.1',
            href: 'ch3.xhtml#s31',
            children: [
              { id: 's311', label: 'Subsection 3.1.1', href: 'ch3.xhtml#s311', children: [] },
            ],
          },
          { id: 's32', label: 'Section 3.2', href: 'ch3.xhtml#s32', children: [] },
        ],
      },
      { id: 'ch4', label: 'Chapter 4', href: 'ch4.xhtml', children: [] },
    ];
    const mixedChapters = buildLogicalChapters(
      ['OEBPS/part1.xhtml', 'OEBPS/shared.xhtml', 'OEBPS/ch3.xhtml', 'OEBPS/ch4.xhtml'],
      mixedToc,
      new Map(),
    );
    expect(mixedChapters.map((c) => [c.label, c.targetHref, c.isSplitSpine])).toEqual([
      ['Part I', 'OEBPS/part1.xhtml', false],
      ['Chapter 1', 'OEBPS/shared.xhtml#ch1', true],
      ['Chapter 2', 'OEBPS/shared.xhtml#ch2', true],
      ['Chapter 3', 'OEBPS/ch3.xhtml', false],
      ['Chapter 4', 'OEBPS/ch4.xhtml', false],
    ]);
  });

  it('keeps DOM Node and Range references out of IndexedSpineToc and logical chapters while providing separate document-scoped boundaries (#256)', () => {
    const assertNoDomReferences = (root: unknown) => {
      const seen = new Set<unknown>();
      const walk = (value: unknown) => {
        if (value === null || value === undefined || typeof value !== 'object') return;
        if (seen.has(value)) return;
        seen.add(value);
        expect(value instanceof Node).toBe(false);
        expect(value instanceof Range).toBe(false);
        if (Array.isArray(value)) {
          for (const item of value) walk(item);
        } else if (value instanceof Set) {
          for (const item of value) walk(item);
        } else if (value instanceof Map) {
          for (const [k, v] of value) {
            walk(k);
            walk(v);
          }
        } else {
          for (const entry of Object.values(value)) walk(entry);
        }
      };
      walk(root);
    };

    const toc: EpubTocItem[] = [
      { id: 'c1', label: 'Chapter 1', href: 'part1.xhtml#ch1', children: [] },
      { id: 'c2', label: 'Chapter 2', href: 'part1.xhtml#ch2', children: [] },
      { id: 'c3', label: 'Chapter 3', href: 'part2.xhtml#ch3', children: [] },
      { id: 'c4', label: 'Chapter 4', href: 'part2.xhtml#ch4', children: [] },
    ];
    const doc1 = createXhtmlDoc(`
      <section id="ch1"><h1>Chapter 1</h1><p>First passage ends here.</p></section>
      <section id="ch2"><h1>Chapter 2</h1><p>Second passage begins here.</p></section>
    `);
    const doc2 = createXhtmlDoc(`
      <section id="ch3"><h1>Chapter 3</h1><p>Third passage ends here.</p></section>
      <section id="ch4"><h1>Chapter 4</h1><p>Fourth passage begins here.</p></section>
    `);

    const pure1 = indexSpineTocEntries(toc, 'OEBPS/part1.xhtml', doc1, (el) => `cfi:${el.id}`);
    const withBounds2 = indexSpineTocWithDomBoundaries(
      toc,
      'OEBPS/part2.xhtml',
      doc2,
      (el) => `cfi:${el.id}`,
    );

    assertNoDomReferences(pure1);
    assertNoDomReferences(withBounds2.index);

    const chapters = buildLogicalChapters(
      ['OEBPS/part1.xhtml', 'OEBPS/part2.xhtml'],
      toc,
      new Map([
        [0, pure1],
        [1, withBounds2.index],
      ]),
    );
    assertNoDomReferences(chapters);

    // Document-scoped boundaries still carry live boundary TextPoints for the active document.
    expect(withBounds2.boundaries.byTocId.get('c3')?.targetElement).toBe(
      doc2.getElementById('ch3'),
    );
    expect(withBounds2.boundaries.byFragment.get('ch4')?.lastPointBefore?.node.data).toBe(
      'Third passage ends here.',
    );
    expect(withBounds2.boundaries.byFragment.get('ch4')?.firstPointInOrAfter?.node.data).toBe(
      'Chapter 4',
    );
  });

  it('skips hidden bilingual secondary blocks in findLastReadablePointBefore when requested (#280)', () => {
    const doc = createXhtmlDoc(`
      <section id="ch1">
        <h1>Chapter 1</h1>
        <p>Original ending sentence.</p>
        <p data-synapse-bilingual="secondary">结尾译文句子。</p>
      </section>
      <section id="ch2"><h1>Chapter 2</h1><p>Next chapter.</p></section>
    `);
    const ch2El = doc.getElementById('ch2')!;

    const withAll = findLastReadablePointBefore(doc, ch2El);
    expect(withAll?.node.data).toBe('结尾译文句子。');

    const skipHidden = findLastReadablePointBefore(doc, ch2El, { skipHiddenBilingual: true });
    expect(skipHidden?.node.data).toBe('Original ending sentence.');
    expect(skipHidden?.node.data[skipHidden.offset]).toBe('.');
  });
});
