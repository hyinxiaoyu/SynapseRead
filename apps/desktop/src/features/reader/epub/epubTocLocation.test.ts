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
});
