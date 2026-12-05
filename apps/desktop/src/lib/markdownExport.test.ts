import { describe, expect, it } from 'vitest';

import parityFixture from '../../../../fixtures/contract/markdown-export.json';
import {
  encodeUriPathSegment,
  formatCardMarkdown,
  formatHighlightsMarkdown,
  formatNotebookMarkdown,
} from '@/lib/markdownExport';
import { isAnnotationNeedsReview } from '@/stores/useStudySyncStore';
import type {
  Annotation,
  MindMapEdge,
  MindMapNode,
  NoteCard,
  NotebookGraph,
  StudyDocument,
} from '@/types/domain';

const DOC_1: StudyDocument = {
  id: 'doc-1',
  title: 'design-of-tools',
  displayTitle: 'The Design of Reading Tools',
  filePath: '/books/design-of-tools.pdf',
  fileHash: 'h1',
  format: 'pdf',
  encoding: 'binary',
  lastCursorAnchor: null,
  lastOpenedAt: null,
  createdAt: '2026-01-01T00:00:00Z',
  lastProgress: null,
  hiddenFromRecentAt: null,
};

const DOC_2: StudyDocument = {
  id: 'doc-2',
  title: 'Local-First Software',
  displayTitle: null,
  filePath: '/books/local-first.epub',
  fileHash: 'h2',
  format: 'epub',
  encoding: 'utf-8',
  lastCursorAnchor: null,
  lastOpenedAt: null,
  createdAt: '2026-01-01T00:00:00Z',
  lastProgress: null,
  hiddenFromRecentAt: null,
};

const ANN_1: Annotation = {
  id: 'ann-1',
  documentId: 'doc-1',
  notebookId: 'nb-1',
  anchor: { format: 'pdf', pageIndex: 11, rects: [] },
  excerptText: 'Good tools disappear into the work.\nThey keep context intact.',
  excerptImagePath: null,
  note: null,
  color: '#fde047',
  style: 'highlight',
  locationLabel: 'Chapter 2 · Page 12',
  sourceFileHash: null,
  createdAt: '2026-01-01T01:00:00Z',
};

const ANN_2: Annotation = {
  id: 'ann-2',
  documentId: 'doc-2',
  notebookId: 'nb-1',
  anchor: { format: 'epub', cfiRange: 'epubcfi(/6/4!/4/2)', chapterHref: 'ch3.xhtml' },
  excerptText: 'Local-first software lets you keep your data.',
  excerptImagePath: null,
  note: 'Key principle for export design.',
  color: '#93c5fd',
  style: 'highlight',
  locationLabel: 'Chapter 3',
  sourceFileHash: null,
  createdAt: '2026-01-01T02:00:00Z',
};

const ANN_IMG: Annotation = {
  id: 'ann-3',
  documentId: 'doc-1',
  notebookId: 'nb-1',
  anchor: { format: 'pdf', pageIndex: 14, rects: [] },
  excerptText: null,
  excerptImagePath: 'captures/ann-3.png',
  note: null,
  color: '#fde047',
  style: 'highlight',
  locationLabel: 'Page 15',
  sourceFileHash: 'h1',
  createdAt: '2026-01-01T03:00:00Z',
};

describe('markdownExport (#187)', () => {
  it('matches the shared Rust/TypeScript contract fixture byte-for-byte in clipboard and file modes', () => {
    const graph = parityFixture.graph as unknown as NotebookGraph;
    const documents = parityFixture.documents as unknown as StudyDocument[];

    const clipboard = formatNotebookMarkdown(graph, documents);
    expect(clipboard.markdown).toBe(parityFixture.expectedClipboardMarkdown);
    expect(clipboard.summary.captureCount).toBe(0);

    const available = new Set(parityFixture.availableCapturePaths);
    const file = formatNotebookMarkdown(graph, documents, {
      assetDirName: parityFixture.assetDirName,
      isCaptureAvailable: (relPath) => available.has(relPath),
    });
    expect(file.markdown).toBe(parityFixture.expectedFileMarkdown);
    expect(file.summary.captureCount).toBe(3);
  });

  it('percent-encodes spaces, reserved URI delimiters, and Unicode in relative image segments', () => {
    expect(encodeUriPathSegment('review.assets')).toBe('review.assets');
    expect(encodeUriPathSegment('笔记 (2026) #1%?.assets')).toBe(
      '%E7%AC%94%E8%AE%B0%20%282026%29%20%231%25%3F.assets',
    );
  });

  it('formats a card with tags, verbatim notes, excerpts, citations, and cross-links', () => {
    const rootCard: NoteCard = {
      id: 'card-root',
      notebookId: 'nb-1',
      title: 'Core Thesis',
      markdownNotes: 'Synthesis needs **durable** references.',
      tags: ['synthesis', '#local-first'],
      annotationIds: ['ann-1'],
      origin: 'excerpt',
      createdAt: '2026-01-01T01:00:00Z',
    };
    const childCard: NoteCard = {
      id: 'card-child',
      notebookId: 'nb-1',
      title: 'Child Card',
      markdownNotes: '',
      tags: [],
      annotationIds: [],
      origin: 'own',
      createdAt: '2026-01-01T02:00:00Z',
    };
    const peerCard: NoteCard = {
      id: 'card-peer',
      notebookId: 'nb-1',
      title: 'Open Questions',
      markdownNotes: '',
      tags: [],
      annotationIds: [],
      origin: 'own',
      createdAt: '2026-01-01T03:00:00Z',
    };
    const nodes: MindMapNode[] = [
      {
        id: 'node-root',
        notebookId: 'nb-1',
        cardId: 'card-root',
        parentNodeId: null,
        posX: 0,
        posY: 0,
        isCollapsed: false,
        style: null,
      },
      {
        id: 'node-child',
        notebookId: 'nb-1',
        cardId: 'card-child',
        parentNodeId: 'node-root',
        posX: 200,
        posY: 0,
        isCollapsed: false,
        style: null,
      },
      {
        id: 'node-peer',
        notebookId: 'nb-1',
        cardId: 'card-peer',
        parentNodeId: null,
        posX: 0,
        posY: 200,
        isCollapsed: false,
        style: null,
      },
    ];
    const edges: MindMapEdge[] = [
      {
        id: 'edge-nest',
        notebookId: 'nb-1',
        sourceNodeId: 'node-root',
        targetNodeId: 'node-child',
        label: null,
      },
      {
        id: 'edge-cross',
        notebookId: 'nb-1',
        sourceNodeId: 'node-root',
        targetNodeId: 'node-peer',
        label: 'raises',
      },
    ];

    const md = formatCardMarkdown(rootCard, {
      annotations: [ANN_1],
      documents: [DOC_1],
      nodeId: 'node-root',
      nodes,
      edges,
      cards: [rootCard, childCard, peerCard],
    });

    expect(md).toBe(
      [
        '## Core Thesis',
        'Tags: #synthesis, #local-first',
        'Synthesis needs **durable** references.',
        '> Good tools disappear into the work.\n> They keep context intact.\n>\n> — The Design of Reading Tools, Chapter 2 · Page 12',
        'Links:\n\n- raises → Open Questions',
      ].join('\n\n'),
    );
  });

  it('renders a notebook hierarchy with nested headings and image placeholders', () => {
    const graph: NotebookGraph = {
      notebook: {
        id: 'nb-1',
        title: 'Literature Review',
        viewport: null,
        createdAt: '2026-01-01T00:00:00Z',
      },
      annotations: [ANN_1, ANN_2, ANN_IMG],
      cards: [
        {
          id: 'card-root',
          notebookId: 'nb-1',
          title: 'Root',
          markdownNotes: '',
          tags: [],
          annotationIds: ['ann-1'],
          origin: 'excerpt',
          createdAt: '2026-01-01T01:00:00Z',
        },
        {
          id: 'card-child',
          notebookId: 'nb-1',
          title: 'Child',
          markdownNotes: '',
          tags: [],
          annotationIds: ['ann-2', 'ann-3'],
          origin: 'excerpt',
          createdAt: '2026-01-01T02:00:00Z',
        },
      ],
      nodes: [
        {
          id: 'node-root',
          notebookId: 'nb-1',
          cardId: 'card-root',
          parentNodeId: null,
          posX: 0,
          posY: 0,
          isCollapsed: false,
          style: null,
        },
        {
          id: 'node-child',
          notebookId: 'nb-1',
          cardId: 'card-child',
          parentNodeId: 'node-root',
          posX: 200,
          posY: 40,
          isCollapsed: false,
          style: null,
        },
      ],
      edges: [],
    };

    const { markdown, summary } = formatNotebookMarkdown(graph, [DOC_1, DOC_2]);
    expect(summary).toEqual({ cardCount: 2, excerptCount: 3, captureCount: 0 });
    expect(markdown).toContain('# Literature Review\n\n## Root');
    expect(markdown).toContain('\n\n### Child\n\n');
    expect(markdown).toContain('> *[Image excerpt]*\n>\n> — The Design of Reading Tools, Page 15');
  });

  it('formats document highlights & notes in the same blockquote + citation format', () => {
    const md = formatHighlightsMarkdown([ANN_1, ANN_2], {
      documentTitle: 'The Design of Reading Tools',
    });
    expect(md).toBe(
      [
        '# The Design of Reading Tools',
        '> Good tools disappear into the work.\n> They keep context intact.\n>\n> — The Design of Reading Tools, Chapter 2 · Page 12',
        '> Local-first software lets you keep your data.\n>\n> — The Design of Reading Tools, Chapter 3',
        'Key principle for export design.',
      ].join('\n\n'),
    );
  });

  it('uses identical anchor fallbacks and unconfirmed-location semantics across card copy and highlights copy', () => {
    const pdfSingle: Annotation = {
      id: 'ann-pdf-single',
      documentId: DOC_1.id,
      notebookId: 'nb-1',
      anchor: {
        format: 'pdf',
        pageIndex: 11,
        rects: [{ x: 0.1, y: 0.1, width: 0.4, height: 0.05 }],
      },
      excerptText: 'Legacy single-page excerpt.',
      excerptImagePath: null,
      note: null,
      color: '#fde047',
      style: 'highlight',
      locationLabel: null,
      sourceFileHash: DOC_1.fileHash,
      createdAt: '2026-04-01T00:00:00Z',
    };
    const pdfSpan: Annotation = {
      id: 'ann-pdf-span',
      documentId: DOC_1.id,
      notebookId: 'nb-1',
      anchor: {
        format: 'pdf',
        pageIndex: 1,
        rects: [{ x: 0.1, y: 0.8, width: 0.4, height: 0.05 }],
        pageSpans: [
          { pageIndex: 1, rects: [{ x: 0.1, y: 0.8, width: 0.4, height: 0.05 }] },
          { pageIndex: 3, rects: [{ x: 0.1, y: 0.1, width: 0.4, height: 0.05 }] },
        ],
      },
      excerptText: 'Legacy multi-page excerpt.',
      excerptImagePath: null,
      note: null,
      color: '#fde047',
      style: 'highlight',
      locationLabel: null,
      sourceFileHash: DOC_1.fileHash,
      createdAt: '2026-04-01T00:00:01Z',
    };
    const needsReviewNoLabel: Annotation = {
      id: 'ann-unconfirmed-no-label',
      documentId: DOC_1.id,
      notebookId: 'nb-1',
      anchor: {
        format: 'pdf',
        pageIndex: 6,
        rects: [{ x: 0.1, y: 0.1, width: 0.4, height: 0.05 }],
      },
      excerptText: 'Unconfirmed excerpt without stored label.',
      excerptImagePath: null,
      note: null,
      color: '#fde047',
      style: 'highlight',
      locationLabel: null,
      sourceFileHash: 'stale-hash',
      createdAt: '2026-04-01T00:00:02Z',
    };
    const needsReviewWithLabel: Annotation = {
      id: 'ann-unconfirmed-with-label',
      documentId: DOC_1.id,
      notebookId: 'nb-1',
      anchor: {
        format: 'pdf',
        pageIndex: 7,
        rects: [{ x: 0.1, y: 0.1, width: 0.4, height: 0.05 }],
      },
      excerptText: 'Unconfirmed excerpt with stored label.',
      excerptImagePath: null,
      note: null,
      color: '#fde047',
      style: 'highlight',
      locationLabel: 'Page 8',
      sourceFileHash: 'stale-hash',
      createdAt: '2026-04-01T00:00:03Z',
    };
    const legacyImageNoLabel: Annotation = {
      id: 'ann-legacy-img-no-label',
      documentId: DOC_1.id,
      notebookId: 'nb-1',
      anchor: {
        format: 'pdf',
        pageIndex: 14,
        rects: [{ x: 0.1, y: 0.1, width: 0.4, height: 0.05 }],
      },
      excerptText: null,
      excerptImagePath: 'captures/ann-legacy-img-no-label.png',
      note: null,
      color: '#fde047',
      style: 'highlight',
      locationLabel: null,
      sourceFileHash: null,
      createdAt: '2026-04-01T00:00:04Z',
    };
    const legacyImageWithLabel: Annotation = {
      id: 'ann-legacy-img-with-label',
      documentId: DOC_1.id,
      notebookId: 'nb-1',
      anchor: {
        format: 'pdf',
        pageIndex: 14,
        rects: [{ x: 0.1, y: 0.1, width: 0.4, height: 0.05 }],
      },
      excerptText: null,
      excerptImagePath: 'captures/ann-legacy-img-with-label.png',
      note: null,
      color: '#fde047',
      style: 'highlight',
      locationLabel: 'Page 15',
      sourceFileHash: null,
      createdAt: '2026-04-01T00:00:05Z',
    };

    const all = [
      pdfSingle,
      pdfSpan,
      needsReviewNoLabel,
      needsReviewWithLabel,
      legacyImageNoLabel,
      legacyImageWithLabel,
    ];
    const cardMd = formatCardMarkdown(
      {
        title: 'Legacy Card',
        markdownNotes: '',
        tags: [],
        annotationIds: all.map((a) => a.id),
      },
      { annotations: all, documents: [DOC_1] },
    );
    const highlightsMd = formatHighlightsMarkdown(all, {
      documentTitle: DOC_1.displayTitle,
      isNeedsReview: (ann) => isAnnotationNeedsReview(ann, [DOC_1], {}),
    });

    for (const expectedCitation of [
      '— The Design of Reading Tools, Page 12',
      '— The Design of Reading Tools, Pages 2–4',
      '— The Design of Reading Tools, location unconfirmed',
      '— The Design of Reading Tools, Page 8 (location unconfirmed)',
      '— The Design of Reading Tools, Page 15 (location unconfirmed)',
    ]) {
      expect(cardMd).toContain(expectedCitation);
      expect(highlightsMd).toContain(expectedCitation);
    }
    expect(cardMd).not.toContain('Page 7');
    expect(highlightsMd).not.toContain('Page 7');
    expect(cardMd).not.toContain('— The Design of Reading Tools, Page 15\n');
    expect(highlightsMd).not.toContain('— The Design of Reading Tools, Page 15\n');
  });

  it('deduplicates an excerpt note only when identical to card notes after trimming and newline normalization (#202)', () => {
    const graph = parityFixture.graph as unknown as NotebookGraph;
    const documents = parityFixture.documents as unknown as StudyDocument[];

    const seededCard = graph.cards.find((card) => card.id === 'card-seeded-same');
    const editedCard = graph.cards.find((card) => card.id === 'card-seeded-edited');
    expect(seededCard).toBeDefined();
    expect(editedCard).toBeDefined();

    const seededCopy = formatCardMarkdown(seededCard!, {
      annotations: graph.annotations,
      documents,
    });
    expect(seededCopy).toBe(
      [
        '## Seeded Note',
        'My own thought:\nspeed vs. laziness.',
        '> Quick brown fox.\n>\n> — Field Notes, Line 6',
      ].join('\n\n'),
    );

    const editedCopy = formatCardMarkdown(editedCard!, {
      annotations: graph.annotations,
      documents,
    });
    expect(editedCopy).toBe(
      [
        '## Edited Note',
        'Original highlight note.\n\nAdded synthesis.',
        '> Lazy dog.\n>\n> — Field Notes, Line 7',
        'Original highlight note.',
      ].join('\n\n'),
    );

    // Classic CR line endings and surrounding spaces still match as identical.
    const crAnn: Annotation = {
      ...ANN_2,
      id: 'ann-cr',
      note: '  First line\rSecond line  ',
    };
    const crCopy = formatCardMarkdown(
      {
        title: 'CR Note',
        markdownNotes: 'First line\nSecond line',
        tags: [],
        annotationIds: ['ann-cr'],
      },
      { annotations: [crAnn], documents: [DOC_2] },
    );
    expect(crCopy).toBe(
      [
        '## CR Note',
        'First line\nSecond line',
        '> Local-first software lets you keep your data.\n>\n> — Local-First Software, Chapter 3',
      ].join('\n\n'),
    );

    // Unicode White_Space parity with Rust: U+FEFF (BOM) is NOT trimmed, while U+0085 (NEL) IS trimmed.
    const bomCard = graph.cards.find((card) => card.id === 'card-seeded-bom');
    const nelCard = graph.cards.find((card) => card.id === 'card-seeded-nel');
    expect(bomCard).toBeDefined();
    expect(nelCard).toBeDefined();
    expect(formatCardMarkdown(bomCard!, { annotations: graph.annotations, documents })).toBe(
      [
        '## BOM Note',
        'Unicode whitespace check',
        '> BOM boundary.\n>\n> — Field Notes, Line 8',
        '\uFEFFUnicode whitespace check',
      ].join('\n\n'),
    );
    expect(formatCardMarkdown(nelCard!, { annotations: graph.annotations, documents })).toBe(
      ['## NEL Note', 'NEL whitespace check', '> NEL boundary.\n>\n> — Field Notes, Line 9'].join(
        '\n\n',
      ),
    );

    // Highlights & Notes Copy All prints each highlight's note unchanged, including
    // its existing blank check for U+0085-only (emitted) and U+FEFF-only (skipped) notes.
    const annDuplicateHighlightNote: Annotation = {
      ...ANN_2,
      id: 'ann-2-dup',
      excerptText: 'Another passage with the same highlight note.',
      locationLabel: 'Chapter 4',
    };
    const annNelOnly: Annotation = {
      ...ANN_2,
      id: 'ann-nel-only',
      excerptText: 'Passage with NEL-only note.',
      note: '\u0085',
      locationLabel: 'Chapter 5',
    };
    const annBomOnly: Annotation = {
      ...ANN_2,
      id: 'ann-bom-only',
      excerptText: 'Passage with BOM-only note.',
      note: '\uFEFF',
      locationLabel: 'Chapter 6',
    };
    const highlightsCopy = formatHighlightsMarkdown(
      [ANN_2, annDuplicateHighlightNote, annNelOnly, annBomOnly],
      {
        documentTitle: 'Local-First Software',
      },
    );
    expect(highlightsCopy).toBe(
      [
        '# Local-First Software',
        '> Local-first software lets you keep your data.\n>\n> — Local-First Software, Chapter 3',
        'Key principle for export design.',
        '> Another passage with the same highlight note.\n>\n> — Local-First Software, Chapter 4',
        'Key principle for export design.',
        '> Passage with NEL-only note.\n>\n> — Local-First Software, Chapter 5',
        '\u0085',
        '> Passage with BOM-only note.\n>\n> — Local-First Software, Chapter 6',
      ].join('\n\n'),
    );
  });
});
