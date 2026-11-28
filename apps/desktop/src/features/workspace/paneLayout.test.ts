import { describe, expect, it } from 'vitest';

import {
  DEFAULT_INSPECTOR_SIZE,
  DEFAULT_MIND_MAP_SIZE,
  MAX_INSPECTOR_SIZE,
  MAX_MIND_MAP_SIZE,
  MIN_READER_PERCENT,
  MIN_READER_PX,
  RESIZE_HANDLE_TOTAL_PX,
  clampInspectorSize,
  clampMindMapSize,
  computePanelLayout,
  computeSidePaneMaxSizes,
  effectiveMinReaderPercent,
} from './paneLayout';

describe('paneLayout (#180)', () => {
  it('computes a pixel-floored minimum reader percentage when container width is known', () => {
    expect(effectiveMinReaderPercent(0)).toBe(MIN_READER_PERCENT);
    expect(effectiveMinReaderPercent(undefined)).toBe(MIN_READER_PERCENT);

    const at960 = effectiveMinReaderPercent(960);
    expect((at960 / 100) * (960 - RESIZE_HANDLE_TOTAL_PX)).toBeGreaterThanOrEqual(MIN_READER_PX);
    // Leaves room for default MindMap (35%) + Inspector (20%) = 55%.
    expect(100 - at960).toBeGreaterThanOrEqual(DEFAULT_MIND_MAP_SIZE + DEFAULT_INSPECTOR_SIZE);

    const at1440 = effectiveMinReaderPercent(1440);
    expect((at1440 / 100) * (1440 - RESIZE_HANDLE_TOTAL_PX)).toBeGreaterThanOrEqual(MIN_READER_PX);
  });

  it('gives a hidden side pane width back to the reader without changing the sibling pane', () => {
    const base = {
      mindMapOpen: true,
      inspectorOpen: true,
      mindMapSize: 42,
      inspectorSize: 24,
    };
    const allOpen = computePanelLayout(base, false, 1440);
    expect(allOpen).toEqual({ reader: 34, mindmap: 42, inspector: 24 });

    const mindMapHidden = computePanelLayout({ ...base, mindMapOpen: false }, false, 1440);
    expect(mindMapHidden).toEqual({ reader: 76, mindmap: 0, inspector: 24 });
    expect(mindMapHidden.reader - allOpen.reader).toBeCloseTo(allOpen.mindmap, 1);

    const inspectorHidden = computePanelLayout({ ...base, inspectorOpen: false }, false, 1440);
    expect(inspectorHidden).toEqual({ reader: 58, mindmap: 42, inspector: 0 });
    expect(inspectorHidden.reader - allOpen.reader).toBeCloseTo(allOpen.inspector, 1);
  });

  it('keeps constrained side-pane widths stable when hiding a sibling at 960px and restores dragged sizes at 1440px', () => {
    const dragged = {
      mindMapOpen: true,
      inspectorOpen: true,
      mindMapSize: 42,
      inspectorSize: 20,
    };

    const narrowAllOpen = computePanelLayout(dragged, false, 960);
    expect(narrowAllOpen).toEqual({ reader: 43.9, mindmap: 36.1, inspector: 20 });

    // Hiding Inspector at 960px must leave MindMap at 36.1%, not expand it back to 42%.
    const narrowInspectorHidden = computePanelLayout(
      { ...dragged, inspectorOpen: false },
      false,
      960,
    );
    expect(narrowInspectorHidden).toEqual({ reader: 63.9, mindmap: 36.1, inspector: 0 });
    expect(narrowInspectorHidden.mindmap).toBe(narrowAllOpen.mindmap);
    expect(narrowInspectorHidden.reader - narrowAllOpen.reader).toBeCloseTo(
      narrowAllOpen.inspector,
      1,
    );

    // Hiding MindMap at 960px leaves Inspector at 20% and returns 36.1% to Reader.
    const narrowMindMapHidden = computePanelLayout({ ...dragged, mindMapOpen: false }, false, 960);
    expect(narrowMindMapHidden).toEqual({ reader: 80, mindmap: 0, inspector: 20 });
    expect(narrowMindMapHidden.inspector).toBe(narrowAllOpen.inspector);

    // Widening back to 1440px restores the user's dragged 42% MindMap width.
    expect(computePanelLayout(dragged, false, 1440)).toEqual({
      reader: 38,
      mindmap: 42,
      inspector: 20,
    });
  });

  it('caps single-pane drag limits to the same 3-pane budget that hide/show and relaunch restore', () => {
    const defaults = {
      mindMapOpen: true,
      inspectorOpen: false,
      mindMapSize: null,
      inspectorSize: null,
    };

    // At 960px (side budget 56.1%), MindMap alone caps at 56.1 - 20 = 36.1%.
    expect(
      computeSidePaneMaxSizes(defaults, { mindMapOpen: true, inspectorOpen: false }, 960).mindmap,
    ).toBe(36.1);

    // At 960px, Inspector alone caps at 56.1 - 35 = 21.1%.
    expect(
      computeSidePaneMaxSizes(defaults, { mindMapOpen: false, inspectorOpen: true }, 960).inspector,
    ).toBe(21.1);

    // When both panes are open, separators can redistribute freely within shared 3-pane budget.
    expect(
      computeSidePaneMaxSizes(defaults, { mindMapOpen: true, inspectorOpen: true }, 960),
    ).toEqual({
      mindmap: MAX_MIND_MAP_SIZE,
      inspector: MAX_INSPECTOR_SIZE,
    });

    // At 1440px (side budget 70.7%), MindMap alone can reach full 50% and Inspector alone 30%.
    expect(
      computeSidePaneMaxSizes(defaults, { mindMapOpen: true, inspectorOpen: false }, 1440).mindmap,
    ).toBe(MAX_MIND_MAP_SIZE);
    expect(
      computeSidePaneMaxSizes(defaults, { mindMapOpen: false, inspectorOpen: true }, 1440)
        .inspector,
    ).toBe(MAX_INSPECTOR_SIZE);

    // Narrower than 3-pane minimum (750px, side budget 43.8%): single pane caps at available budget.
    expect(
      computeSidePaneMaxSizes(defaults, { mindMapOpen: true, inspectorOpen: false }, 750).mindmap,
    ).toBe(43.8);
    expect(
      computeSidePaneMaxSizes(defaults, { mindMapOpen: false, inspectorOpen: true }, 750).inspector,
    ).toBe(MAX_INSPECTOR_SIZE);
  });

  it('clamps inflated persisted widths so stale saved layouts cannot squeeze the reader', () => {
    expect(clampMindMapSize(75)).toBe(MAX_MIND_MAP_SIZE);
    expect(clampMindMapSize(10)).toBe(DEFAULT_MIND_MAP_SIZE);
    expect(clampInspectorSize(55)).toBe(MAX_INSPECTOR_SIZE);
    expect(clampInspectorSize(5)).toBe(DEFAULT_INSPECTOR_SIZE);

    const at960 = computePanelLayout(
      {
        mindMapOpen: true,
        inspectorOpen: true,
        mindMapSize: 55,
        inspectorSize: 55,
      },
      false,
      960,
    );
    expect(at960.reader + at960.mindmap + at960.inspector).toBeCloseTo(100, 1);
    expect((at960.reader / 100) * (960 - RESIZE_HANDLE_TOTAL_PX)).toBeGreaterThanOrEqual(
      MIN_READER_PX,
    );
    expect(at960.mindmap).toBeGreaterThanOrEqual(DEFAULT_MIND_MAP_SIZE);
    expect(at960.inspector).toBeGreaterThanOrEqual(DEFAULT_INSPECTOR_SIZE);
  });

  it('collapses Inspector first when the container cannot fit all three panes above the reader floor', () => {
    // At 750px: reader needs >= 420px (~56.2%), leaving ~43.8% (< 35% + 20% = 55%).
    const narrowDefault = computePanelLayout(
      {
        mindMapOpen: true,
        inspectorOpen: true,
        mindMapSize: null,
        inspectorSize: null,
      },
      false,
      750,
    );
    expect(narrowDefault).toEqual({ reader: 65, mindmap: 35, inspector: 0 });

    // Explicitly opening Inspector in a narrow window keeps Inspector and collapses MindMap.
    const narrowKeepInspector = computePanelLayout(
      {
        mindMapOpen: true,
        inspectorOpen: true,
        mindMapSize: null,
        inspectorSize: null,
      },
      false,
      750,
      'inspector',
    );
    expect(narrowKeepInspector).toEqual({ reader: 80, mindmap: 0, inspector: 20 });

    // Too narrow for even one side pane: reader takes 100%.
    const veryNarrow = computePanelLayout(
      {
        mindMapOpen: true,
        inspectorOpen: true,
        mindMapSize: null,
        inspectorSize: null,
      },
      false,
      500,
    );
    expect(veryNarrow).toEqual({ reader: 100, mindmap: 0, inspector: 0 });
  });

  it('collapses both side panes in focus mode', () => {
    expect(
      computePanelLayout(
        {
          mindMapOpen: true,
          inspectorOpen: true,
          mindMapSize: 45,
          inspectorSize: 25,
        },
        true,
        1440,
      ),
    ).toEqual({ reader: 100, mindmap: 0, inspector: 0 });
  });
});
