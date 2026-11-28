import type { WorkspacePaneLayout } from '@/types/domain';

export const DEFAULT_MIND_MAP_SIZE = 35;
export const DEFAULT_INSPECTOR_SIZE = 20;
export const MAX_MIND_MAP_SIZE = 50;
export const MAX_INSPECTOR_SIZE = 30;
export const MIN_READER_PERCENT = 20;
/** Keeps the active tab, Open, Recent, and Excerpt to MindMap visible at 960px (#180). */
export const MIN_READER_PX = 420;
/** Two 1px `ResizableHandle` separators between Reader, MindMap, and Inspector. */
export const RESIZE_HANDLE_TOTAL_PX = 2;

export type PanelLayout = {
  reader: number;
  mindmap: number;
  inspector: number;
};

export type PreferredSidePane = 'mindmap' | 'inspector';

export const roundPercent = (value: number): number => Math.round(value * 10) / 10;

export function clampMindMapSize(size: number | null | undefined): number {
  if (size == null || !Number.isFinite(size)) return DEFAULT_MIND_MAP_SIZE;
  return roundPercent(Math.min(MAX_MIND_MAP_SIZE, Math.max(DEFAULT_MIND_MAP_SIZE, size)));
}

export function clampInspectorSize(size: number | null | undefined): number {
  if (size == null || !Number.isFinite(size)) return DEFAULT_INSPECTOR_SIZE;
  return roundPercent(Math.min(MAX_INSPECTOR_SIZE, Math.max(DEFAULT_INSPECTOR_SIZE, size)));
}

/**
 * Minimum percentage the reader panel needs so it stays above both the
 * percentage floor and `MIN_READER_PX` at the current container width.
 */
export function effectiveMinReaderPercent(containerWidthPx?: number | null): number {
  if (containerWidthPx == null || !Number.isFinite(containerWidthPx) || containerWidthPx <= 0) {
    return MIN_READER_PERCENT;
  }
  const availableWidth = Math.max(1, containerWidthPx - RESIZE_HANDLE_TOTAL_PX);
  const pxPercent = Math.ceil((MIN_READER_PX / availableWidth) * 1000) / 10;
  return Math.min(100, Math.max(MIN_READER_PERCENT, pxPercent));
}

/**
 * Computes an explicit 3-panel layout (`reader + mindmap + inspector = 100`)
 * from persisted preferences and the current container width (#180):
 * - When the container can fit all three panes at their minimums, both side
 *   panes' preferred widths are first constrained against the 3-pane side
 *   budget, then hidden panes return their exact share to the reader. This
 *   guarantees hiding one side pane never widens the other side pane, and the
 *   same open pane set always gets the same widths at a given window width.
 * - When the container cannot fit all three panes at their minimums, the
 *   Inspector collapses first (unless `preferKeep === 'inspector'`) and any
 *   remaining single open pane is capped so the reader stays above `MIN_READER_PX`.
 */
export function computePanelLayout(
  paneLayout: WorkspacePaneLayout,
  immersive: boolean,
  containerWidthPx?: number | null,
  preferKeep: PreferredSidePane = 'mindmap',
): PanelLayout {
  if (immersive) {
    return { reader: 100, mindmap: 0, inspector: 0 };
  }

  const minReader = effectiveMinReaderPercent(containerWidthPx);
  const maxSideCombined = Math.max(0, roundPercent(100 - minReader));
  const preferredMindMap = clampMindMapSize(paneLayout.mindMapSize);
  const preferredInspector = clampInspectorSize(paneLayout.inspectorSize);

  const canFitAllThree = DEFAULT_MIND_MAP_SIZE + DEFAULT_INSPECTOR_SIZE <= maxSideCombined;

  if (canFitAllThree) {
    let constrainedMindMap = preferredMindMap;
    let constrainedInspector = preferredInspector;
    if (constrainedMindMap + constrainedInspector > maxSideCombined) {
      let excess = roundPercent(constrainedMindMap + constrainedInspector - maxSideCombined);
      const trimMindMap = Math.min(
        excess,
        Math.max(0, roundPercent(constrainedMindMap - DEFAULT_MIND_MAP_SIZE)),
      );
      constrainedMindMap = roundPercent(constrainedMindMap - trimMindMap);
      excess = roundPercent(excess - trimMindMap);
      if (excess > 0) {
        const trimInspector = Math.min(
          excess,
          Math.max(0, roundPercent(constrainedInspector - DEFAULT_INSPECTOR_SIZE)),
        );
        constrainedInspector = roundPercent(constrainedInspector - trimInspector);
      }
    }
    const mindmap = paneLayout.mindMapOpen ? constrainedMindMap : 0;
    const inspector = paneLayout.inspectorOpen ? constrainedInspector : 0;
    const reader = roundPercent(100 - mindmap - inspector);
    return { reader, mindmap, inspector };
  }

  let mindmap = paneLayout.mindMapOpen ? preferredMindMap : 0;
  let inspector = paneLayout.inspectorOpen ? preferredInspector : 0;

  if (mindmap > 0 && inspector > 0) {
    if (preferKeep === 'inspector') {
      mindmap = 0;
    } else {
      inspector = 0;
    }
  }

  if (mindmap > 0 && DEFAULT_MIND_MAP_SIZE > maxSideCombined) {
    mindmap = 0;
  }
  if (inspector > 0 && DEFAULT_INSPECTOR_SIZE > maxSideCombined) {
    inspector = 0;
  }

  if (mindmap > 0) {
    mindmap = Math.min(mindmap, maxSideCombined);
  }
  if (inspector > 0) {
    inspector = Math.min(inspector, maxSideCombined);
  }

  const reader = roundPercent(100 - mindmap - inspector);
  return { reader, mindmap, inspector };
}
