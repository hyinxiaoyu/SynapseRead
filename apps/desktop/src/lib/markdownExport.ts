import { documentDisplayName } from '@/lib/documentTitles';
import type {
  AnchorLocation,
  Annotation,
  MarkdownExportResult,
  MindMapEdge,
  MindMapNode,
  NoteCard,
  NotebookGraph,
  StudyDocument,
} from '@/types/domain';

const UTF8_ENCODER = new TextEncoder();

/**
 * Percent-encodes a single relative URI path segment per RFC 3986 unreserved rules,
 * matching `encode_uri_path_segment` in `crates/synapse-core/src/export.rs`.
 */
export function encodeUriPathSegment(segment: string): string {
  const bytes = UTF8_ENCODER.encode(segment);
  let out = '';
  for (const byte of bytes) {
    const isUnreserved =
      (byte >= 0x41 && byte <= 0x5a) || // A-Z
      (byte >= 0x61 && byte <= 0x7a) || // a-z
      (byte >= 0x30 && byte <= 0x39) || // 0-9
      byte === 0x2d || // -
      byte === 0x2e || // .
      byte === 0x5f || // _
      byte === 0x7e; // ~
    out += isUnreserved
      ? String.fromCharCode(byte)
      : `%${byte.toString(16).toUpperCase().padStart(2, '0')}`;
  }
  return out;
}

function formatRelativeMarkdownUri(dirName: string, fileName: string): string {
  return `${encodeUriPathSegment(dirName)}/${encodeUriPathSegment(fileName)}`;
}

/**
 * Deterministic Unicode scalar comparison matching Rust's `str::cmp`
 * (independent of host locale and surrogate-pair ordering).
 */
function compareUnicodeScalar(a: string, b: string): number {
  const iterA = a[Symbol.iterator]();
  const iterB = b[Symbol.iterator]();
  for (;;) {
    const nextA = iterA.next();
    const nextB = iterB.next();
    if (nextA.done && nextB.done) return 0;
    if (nextA.done) return -1;
    if (nextB.done) return 1;
    const cpA = nextA.value.codePointAt(0) ?? 0;
    const cpB = nextB.value.codePointAt(0) ?? 0;
    if (cpA !== cpB) return cpA < cpB ? -1 : 1;
  }
}

/** Matches Rust's `Option<String>::cmp` where `None < Some(...)`. */
function compareOptionScalar(a: string | null, b: string | null): number {
  if (a === null && b === null) return 0;
  if (a === null) return -1;
  if (b === null) return 1;
  return compareUnicodeScalar(a, b);
}

/** Matches Rust's `f64::total_cmp` for finite coordinates and NaN edge cases. */
function compareTotalNumber(a: number, b: number): number {
  if (Number.isNaN(a) && Number.isNaN(b)) return 0;
  if (Number.isNaN(a)) return 1;
  if (Number.isNaN(b)) return -1;
  if (a === 0 && b === 0) {
    const aNeg = Object.is(a, -0);
    const bNeg = Object.is(b, -0);
    if (aNeg === bNeg) return 0;
    return aNeg ? -1 : 1;
  }
  return a < b ? -1 : a > b ? 1 : 0;
}

const LEADING_OR_TRAILING_UNICODE_WHITESPACE = /^\p{White_Space}+|\p{White_Space}+$/gu;

/**
 * Trims leading and trailing Unicode `White_Space` characters, matching Rust's
 * `str::trim` (`char::is_whitespace`) rather than JS `String.prototype.trim`
 * (which strips U+FEFF and leaves U+0085).
 */
function trimUnicodeWhitespace(raw: string): string {
  return raw.replace(LEADING_OR_TRAILING_UNICODE_WHITESPACE, '');
}

/**
 * Preserves raw user Markdown content (including leading indentation for code
 * blocks/lists and trailing two-space hard line breaks), normalizing only CRLF
 * and stripping trailing line breaks so block separators stay clean.
 */
function preserveMarkdownBlock(raw: string, useUnicodeWhitespace = false): string | null {
  const isBlank = useUnicodeWhitespace
    ? trimUnicodeWhitespace(raw).length === 0
    : raw.trim().length === 0;
  if (isBlank) return null;
  return raw.replace(/\r\n/g, '\n').replace(/\n+$/, '');
}

/**
 * Normalizes a note for card/excerpt deduplication (#202): unify line endings
 * (`\r\n` and `\r` -> `\n`) and trim leading/trailing Unicode `White_Space`.
 */
function normalizeNoteForDedup(raw: string): string {
  return trimUnicodeWhitespace(raw.replace(/\r\n?/g, '\n'));
}

/**
 * Derives a human-readable location label from a trusted anchor when a legacy
 * annotation has no stored `locationLabel`, matching `format_anchor_fallback`
 * in `crates/synapse-core/src/export.rs`.
 */
export function formatAnchorLocationFallback(anchor: AnchorLocation): string | null {
  switch (anchor.format) {
    case 'pdf': {
      const spans = anchor.pageSpans;
      if (spans && spans.length > 1) {
        const first = spans[0]?.pageIndex;
        const last = spans.at(-1)?.pageIndex;
        if (first !== undefined && last !== undefined && first !== last) {
          return `Pages ${first + 1}–${last + 1}`;
        }
      }
      return `Page ${anchor.pageIndex + 1}`;
    }
    case 'txt':
      return `Line ${anchor.lineIndex + 1}`;
    case 'epub': {
      const href = anchor.chapterHref.trim();
      return href.length > 0 ? href : null;
    }
    case 'md': {
      const id = anchor.astNodeId.trim();
      return id.length > 0 ? id : null;
    }
  }
}

function defaultIsAnnotationNeedsReview(
  annotation: Annotation,
  doc: StudyDocument | undefined,
): boolean {
  if (!doc) return false;
  if (annotation.sourceFileHash !== null && annotation.sourceFileHash !== undefined) {
    return annotation.sourceFileHash !== doc.fileHash;
  }
  // Pre-v21 image/area captures carry neither a source hash nor excerpt text to
  // verify against the current file, matching `isAnnotationNeedsReview` in
  // `useStudySyncStore.ts` and `is_annotation_needs_review` in `export.rs` (#181, #187).
  return !annotation.excerptText || annotation.excerptText.trim().length === 0;
}

function resolveCitationLocation(
  annotation: Annotation,
  options: {
    needsReview: boolean;
    fallbackLocation?: string | null | undefined;
  },
): string | null {
  const stored = annotation.locationLabel?.trim() || null;
  if (options.needsReview) {
    return stored ? `${stored} (location unconfirmed)` : 'location unconfirmed';
  }
  return (
    stored || options.fallbackLocation?.trim() || formatAnchorLocationFallback(annotation.anchor)
  );
}

function formatCitation(
  documentTitle: string | null | undefined,
  locationLabel: string | null | undefined,
): string | null {
  const title = documentTitle?.trim() ?? '';
  const location = locationLabel?.trim() ?? '';
  if (title && location) return `— ${title}, ${location}`;
  if (title) return `— ${title}`;
  if (location) return `— ${location}`;
  return null;
}

function formatBlockquote(text: string, citation: string | null): string {
  const lines = text
    .trim()
    .split(/\r?\n/)
    .map((line) => {
      const trimmedEnd = line.trimEnd();
      return trimmedEnd.length === 0 ? '>' : `> ${trimmedEnd}`;
    });
  if (citation) {
    lines.push('>', `> ${citation}`);
  }
  return lines.join('\n');
}

function formatTags(tags: readonly string[]): string | null {
  const formatted = tags
    .map((tag) => tag.trim())
    .filter((tag) => tag.length > 0)
    .map((tag) => (tag.startsWith('#') ? tag : `#${tag}`));
  return formatted.length > 0 ? `Tags: ${formatted.join(', ')}` : null;
}

interface CaptureRenderOptions {
  assetDirName?: string | null | undefined;
  isCaptureAvailable?: ((relativePath: string) => boolean) | undefined;
}

interface AnnotationBlockOptions extends CaptureRenderOptions {
  normalizedCardNotes?: string | null | undefined;
  useUnicodeWhitespace?: boolean | undefined;
}

function formatAnnotationBlock(
  annotation: Pick<Annotation, 'id' | 'excerptText' | 'excerptImagePath' | 'note'>,
  citation: string | null,
  captureOptions: AnnotationBlockOptions = {},
): string[] {
  const blocks: string[] = [];
  if (annotation.excerptImagePath) {
    if (captureOptions.assetDirName) {
      const available = captureOptions.isCaptureAvailable?.(annotation.excerptImagePath) ?? false;
      if (available) {
        const destination = formatRelativeMarkdownUri(
          captureOptions.assetDirName,
          `${annotation.id}.png`,
        );
        blocks.push(`![Captured excerpt](${destination})`);
        if (citation) blocks.push(citation);
      } else {
        blocks.push(formatBlockquote('*[Image excerpt missing]*', citation));
      }
    } else {
      blocks.push(formatBlockquote('*[Image excerpt]*', citation));
    }
  } else {
    const text = annotation.excerptText?.trim();
    if (text) {
      blocks.push(formatBlockquote(text, citation));
    }
  }
  if (annotation.note) {
    const note = preserveMarkdownBlock(
      annotation.note,
      captureOptions.useUnicodeWhitespace ?? false,
    );
    if (
      note &&
      (captureOptions.normalizedCardNotes === undefined ||
        captureOptions.normalizedCardNotes === null ||
        normalizeNoteForDedup(note) !== captureOptions.normalizedCardNotes)
    ) {
      blocks.push(note);
    }
  }
  return blocks;
}

export interface CardMarkdownContext extends CaptureRenderOptions {
  annotations: readonly Annotation[];
  documents: readonly StudyDocument[];
  nodeId?: string | null;
  nodes?: readonly MindMapNode[];
  edges?: readonly MindMapEdge[];
  cards?: readonly NoteCard[];
  /** Heading depth (2..6). Defaults to 2 (`##`). */
  headingLevel?: number;
  /** Optional override for whether an annotation's anchor needs review (#181). */
  isNeedsReview?: ((annotation: Annotation) => boolean) | undefined;
}

/**
 * Formats a single MindMap card as Markdown, matching the Rust notebook exporter
 * (`crates/synapse-core/src/export.rs`) for title, tags, verbatim notes, excerpts,
 * source citations, and cross-links (#187).
 */
export function formatCardMarkdown(
  card: Pick<NoteCard, 'title' | 'markdownNotes' | 'tags' | 'annotationIds'>,
  context: CardMarkdownContext,
): string {
  const level = Math.min(Math.max(context.headingLevel ?? 2, 2), 6);
  const hashes = '#'.repeat(level);
  const title = card.title.trim() || 'Untitled Card';

  const blocks: string[] = [`${hashes} ${title}`];

  const tagsLine = formatTags(card.tags);
  if (tagsLine) blocks.push(tagsLine);

  const notes = preserveMarkdownBlock(card.markdownNotes, true);
  const normalizedCardNotes = notes ? normalizeNoteForDedup(notes) : null;
  if (notes) blocks.push(notes);

  const docsById = new Map(context.documents.map((doc) => [doc.id, doc]));
  const annotationsById = new Map(context.annotations.map((ann) => [ann.id, ann]));

  for (const annotationId of card.annotationIds) {
    const annotation = annotationsById.get(annotationId);
    if (!annotation) continue;
    const doc = docsById.get(annotation.documentId);
    const needsReview = context.isNeedsReview
      ? context.isNeedsReview(annotation)
      : defaultIsAnnotationNeedsReview(annotation, doc);
    const location = resolveCitationLocation(annotation, { needsReview });
    const citation = formatCitation(doc ? documentDisplayName(doc) : null, location);
    blocks.push(
      ...formatAnnotationBlock(annotation, citation, {
        assetDirName: context.assetDirName,
        isCaptureAvailable: context.isCaptureAvailable,
        normalizedCardNotes,
        useUnicodeWhitespace: true,
      }),
    );
  }

  if (context.nodeId && context.nodes && context.edges && context.cards) {
    const nodesById = new Map(context.nodes.map((node) => [node.id, node]));
    const cardsById = new Map(context.cards.map((candidate) => [candidate.id, candidate]));
    const links: { targetTitle: string; label: string | null; id: string }[] = [];

    for (const edge of context.edges) {
      if (edge.sourceNodeId !== context.nodeId) continue;
      const targetNode = nodesById.get(edge.targetNodeId);
      if (!targetNode) continue;
      // Nesting edges are represented by hierarchy, not cross-links.
      if (targetNode.parentNodeId === context.nodeId) continue;
      const targetCard = cardsById.get(targetNode.cardId);
      if (!targetCard) continue;
      const targetTitle = targetCard.title.trim() || 'Untitled Card';
      const label = edge.label?.trim() || null;
      links.push({ targetTitle, label, id: edge.id });
    }

    links.sort(
      (a, b) =>
        compareUnicodeScalar(a.targetTitle, b.targetTitle) ||
        compareOptionScalar(a.label, b.label) ||
        compareUnicodeScalar(a.id, b.id),
    );

    if (links.length > 0) {
      const list = links
        .map(({ targetTitle, label }) =>
          label ? `- ${label} → ${targetTitle}` : `- → ${targetTitle}`,
        )
        .join('\n');
      blocks.push(`Links:\n\n${list}`);
    }
  }

  return blocks.join('\n\n');
}

function compareNodes(
  a: MindMapNode,
  b: MindMapNode,
  cardsById: ReadonlyMap<string, NoteCard>,
): number {
  return (
    compareTotalNumber(a.posY, b.posY) ||
    compareTotalNumber(a.posX, b.posX) ||
    compareUnicodeScalar(
      cardsById.get(a.cardId)?.createdAt ?? '',
      cardsById.get(b.cardId)?.createdAt ?? '',
    ) ||
    compareUnicodeScalar(a.id, b.id)
  );
}

/**
 * Renders a whole notebook to Markdown in hierarchy order, matching
 * `crates/synapse-core/src/export.rs` for the in-memory backend (#187).
 */
export function formatNotebookMarkdown(
  graph: NotebookGraph,
  documents: readonly StudyDocument[],
  captureOptions: CaptureRenderOptions = {},
): { markdown: string; summary: MarkdownExportResult } {
  const cardsById = new Map(graph.cards.map((card) => [card.id, card]));
  const nodesById = new Map(graph.nodes.map((node) => [node.id, node]));
  const annotationsById = new Map(graph.annotations.map((ann) => [ann.id, ann]));

  const childrenByParent = new Map<string, MindMapNode[]>();
  const roots: MindMapNode[] = [];
  for (const node of graph.nodes) {
    if (node.parentNodeId && node.parentNodeId !== node.id && nodesById.has(node.parentNodeId)) {
      const list = childrenByParent.get(node.parentNodeId) ?? [];
      list.push(node);
      childrenByParent.set(node.parentNodeId, list);
    } else {
      roots.push(node);
    }
  }
  roots.sort((a, b) => compareNodes(a, b, cardsById));
  for (const children of childrenByParent.values()) {
    children.sort((a, b) => compareNodes(a, b, cardsById));
  }

  const notebookTitle = graph.notebook.title.trim() || 'Notebook';
  const sections: string[] = [`# ${notebookTitle}`];
  const visitedNodes = new Set<string>();
  const visitedCards = new Set<string>();
  const seenCaptures = new Set<string>();
  let cardCount = 0;
  let excerptCount = 0;

  const emitCard = (card: NoteCard, nodeId: string | null, depth: number) => {
    cardCount += 1;
    for (const annId of card.annotationIds) {
      const ann = annotationsById.get(annId);
      if (!ann) continue;
      excerptCount += 1;
      if (
        ann.excerptImagePath &&
        captureOptions.assetDirName &&
        captureOptions.isCaptureAvailable?.(ann.excerptImagePath)
      ) {
        seenCaptures.add(ann.id);
      }
    }
    sections.push(
      formatCardMarkdown(card, {
        annotations: graph.annotations,
        documents,
        nodeId,
        nodes: graph.nodes,
        edges: graph.edges,
        cards: graph.cards,
        headingLevel: depth + 2,
        assetDirName: captureOptions.assetDirName,
        isCaptureAvailable: captureOptions.isCaptureAvailable,
      }),
    );
  };

  const visitNode = (node: MindMapNode, depth: number) => {
    if (visitedNodes.has(node.id)) return;
    visitedNodes.add(node.id);
    const card = cardsById.get(node.cardId);
    if (card) {
      visitedCards.add(card.id);
      emitCard(card, node.id, depth);
    }
    for (const child of childrenByParent.get(node.id) ?? []) {
      visitNode(child, depth + 1);
    }
  };

  for (const root of roots) visitNode(root, 0);

  const remaining = graph.nodes
    .filter((node) => !visitedNodes.has(node.id))
    .sort((a, b) => compareNodes(a, b, cardsById));
  for (const node of remaining) visitNode(node, 0);

  const orphanCards = graph.cards
    .filter((card) => !visitedCards.has(card.id))
    .sort(
      (a, b) => compareUnicodeScalar(a.createdAt, b.createdAt) || compareUnicodeScalar(a.id, b.id),
    );
  for (const card of orphanCards) emitCard(card, null, 0);

  return {
    markdown: `${sections.join('\n\n')}\n`,
    summary: {
      cardCount,
      excerptCount,
      captureCount: seenCaptures.size,
    },
  };
}

export interface HighlightsMarkdownOptions {
  documentTitle?: string | null | undefined;
  locationLabelOf?: (annotation: Annotation) => string | null | undefined;
  isNeedsReview?: ((annotation: Annotation) => boolean) | undefined;
}

/**
 * Formats a filtered list of highlights & notes for the current document using
 * the same blockquote + citation format as notebook/card export (#187).
 */
export function formatHighlightsMarkdown(
  annotations: readonly Annotation[],
  options: HighlightsMarkdownOptions = {},
): string {
  const sections: string[] = [];
  const title = options.documentTitle?.trim() || null;
  if (title) {
    sections.push(`# ${title}`);
  }

  for (const annotation of annotations) {
    const needsReview = Boolean(options.isNeedsReview?.(annotation));
    const location = resolveCitationLocation(annotation, {
      needsReview,
      fallbackLocation: options.locationLabelOf?.(annotation),
    });
    const citation = formatCitation(title, location);
    sections.push(...formatAnnotationBlock(annotation, citation));
  }

  return sections.join('\n\n');
}

export async function copyTextToClipboard(text: string): Promise<boolean> {
  if (typeof navigator === 'undefined' || !navigator.clipboard?.writeText) {
    return false;
  }
  try {
    await navigator.clipboard.writeText(text);
    return true;
  } catch {
    return false;
  }
}
