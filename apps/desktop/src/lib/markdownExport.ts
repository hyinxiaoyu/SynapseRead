import { documentDisplayName } from '@/lib/documentTitles';
import type {
  Annotation,
  MarkdownExportResult,
  MindMapEdge,
  MindMapNode,
  NoteCard,
  NotebookGraph,
  StudyDocument,
} from '@/types/domain';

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

function formatAnnotationBlock(
  annotation: Pick<Annotation, 'excerptText' | 'excerptImagePath' | 'note'>,
  citation: string | null,
): string[] {
  const blocks: string[] = [];
  if (annotation.excerptImagePath) {
    blocks.push(formatBlockquote('*[Image excerpt]*', citation));
  } else {
    const text = annotation.excerptText?.trim();
    if (text) {
      blocks.push(formatBlockquote(text, citation));
    }
  }
  const note = annotation.note?.trim();
  if (note) {
    blocks.push(note);
  }
  return blocks;
}

export interface CardMarkdownContext {
  annotations: readonly Annotation[];
  documents: readonly StudyDocument[];
  nodeId?: string | null;
  nodes?: readonly MindMapNode[];
  edges?: readonly MindMapEdge[];
  cards?: readonly NoteCard[];
  /** Heading depth (2..6). Defaults to 2 (`##`). */
  headingLevel?: number;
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

  const notes = card.markdownNotes.trim();
  if (notes) blocks.push(notes);

  const docsById = new Map(context.documents.map((doc) => [doc.id, doc]));
  const annotationsById = new Map(context.annotations.map((ann) => [ann.id, ann]));

  for (const annotationId of card.annotationIds) {
    const annotation = annotationsById.get(annotationId);
    if (!annotation) continue;
    const doc = docsById.get(annotation.documentId);
    const citation = formatCitation(
      doc ? documentDisplayName(doc) : null,
      annotation.locationLabel,
    );
    blocks.push(...formatAnnotationBlock(annotation, citation));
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
        a.targetTitle.localeCompare(b.targetTitle) ||
        (a.label ?? '').localeCompare(b.label ?? '') ||
        a.id.localeCompare(b.id),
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
  if (a.posY !== b.posY) return a.posY - b.posY;
  if (a.posX !== b.posX) return a.posX - b.posX;
  const aCreated = cardsById.get(a.cardId)?.createdAt ?? '';
  const bCreated = cardsById.get(b.cardId)?.createdAt ?? '';
  if (aCreated !== bCreated) return aCreated < bCreated ? -1 : 1;
  return a.id < b.id ? -1 : a.id > b.id ? 1 : 0;
}

/**
 * Renders a whole notebook to Markdown in hierarchy order, matching
 * `crates/synapse-core/src/export.rs` for the in-memory backend (#187).
 */
export function formatNotebookMarkdown(
  graph: NotebookGraph,
  documents: readonly StudyDocument[],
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
  let cardCount = 0;
  let excerptCount = 0;

  const emitCard = (card: NoteCard, nodeId: string | null, depth: number) => {
    cardCount += 1;
    for (const annId of card.annotationIds) {
      if (annotationsById.has(annId)) excerptCount += 1;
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
    .sort((a, b) => a.createdAt.localeCompare(b.createdAt) || a.id.localeCompare(b.id));
  for (const card of orphanCards) emitCard(card, null, 0);

  return {
    markdown: `${sections.join('\n\n')}\n`,
    summary: {
      cardCount,
      excerptCount,
      captureCount: 0,
    },
  };
}

export interface HighlightsMarkdownOptions {
  documentTitle?: string | null | undefined;
  locationLabelOf?: (annotation: Annotation) => string | null | undefined;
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
    const location =
      annotation.locationLabel?.trim() || options.locationLabelOf?.(annotation)?.trim() || null;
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
