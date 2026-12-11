// Opt-in WKWebView driver for M4 large-file release performance smoke checks (#204).
// Injected ONLY when the `perf-smoke` Cargo feature is compiled AND
// `SYNAPSE_PERF_SMOKE_CONFIG` is set at launch. Never present in standard builds.
(() => {
  if (window !== window.top) return;
  if (window.__SYNAPSE_PERF_SMOKE_STARTED__) return;
  window.__SYNAPSE_PERF_SMOKE_STARTED__ = true;

  const SEARCH_DEBOUNCE_MS = 200;
  const cspViolations = [];
  const runtimeErrors = [];

  document.addEventListener('securitypolicyviolation', (event) => {
    cspViolations.push({
      directive: event.effectiveDirective || '',
      blockedURI: String(event.blockedURI || '').slice(0, 120),
    });
  });

  window.addEventListener('error', (event) => {
    runtimeErrors.push(`error: ${event.message || String(event.error || 'unknown')}`);
  });

  window.addEventListener('unhandledrejection', (event) => {
    const reason = event.reason;
    const message =
      reason && typeof reason === 'object' && 'message' in reason
        ? String(reason.message)
        : String(reason);
    runtimeErrors.push(`rejection: ${message.slice(0, 300)}`);
  });

  const round1 = (value) => Math.round(value * 10) / 10;
  const sleep = (ms) => new Promise((resolve) => window.setTimeout(resolve, ms));
  let rafThrottledCount = 0;
  const nextFrame = (fallbackMs = 250) =>
    new Promise((resolve) => {
      let done = false;
      const timer = window.setTimeout(() => {
        if (done) return;
        done = true;
        rafThrottledCount += 1;
        resolve(performance.now());
      }, fallbackMs);
      window.requestAnimationFrame(() => {
        if (done) return;
        done = true;
        window.clearTimeout(timer);
        resolve(performance.now());
      });
    });
  const afterTwoFrames = async () => {
    await nextFrame();
    return nextFrame();
  };

  function percentile(sorted, p) {
    if (sorted.length === 0) return null;
    const idx = Math.min(sorted.length - 1, Math.max(0, Math.ceil((p / 100) * sorted.length) - 1));
    return round1(sorted[idx]);
  }

  function invoke(cmd, args) {
    const internals = window.__TAURI_INTERNALS__;
    if (!internals || typeof internals.invoke !== 'function') {
      return Promise.reject(new Error('__TAURI_INTERNALS__.invoke unavailable'));
    }
    return internals.invoke(cmd, args);
  }

  async function checkpoint(label) {
    try {
      await invoke('perf_smoke_checkpoint', { label });
    } catch {
      // Best-effort diagnostic checkpoint.
    }
  }

  async function waitFor(label, predicate, timeoutMs, pollMs = 16) {
    const deadline = performance.now() + timeoutMs;
    while (performance.now() < deadline) {
      const result = predicate();
      if (result) return result;
      await sleep(pollMs);
    }
    throw new Error(`Timed out after ${timeoutMs}ms waiting for: ${label}`);
  }

  function setControlledInputValue(input, value) {
    const descriptor = Object.getOwnPropertyDescriptor(window.HTMLInputElement.prototype, 'value');
    if (descriptor && typeof descriptor.set === 'function') {
      descriptor.set.call(input, value);
    } else {
      input.value = value;
    }
    input.dispatchEvent(new Event('input', { bubbles: true }));
    input.dispatchEvent(new Event('change', { bubbles: true }));
  }

  function canvasHasInk(canvas) {
    if (!canvas || canvas.width === 0 || canvas.height === 0) return false;
    const ctx = canvas.getContext('2d', { willReadFrequently: true });
    if (!ctx) return true;
    const width = canvas.width;
    const height = canvas.height;
    const { data } = ctx.getImageData(0, 0, width, height);
    // Sample every 16th pixel for fast verification that text/ink rendered.
    for (let i = 0; i < data.length; i += 64) {
      if (data[i + 3] > 0 && (data[i] < 240 || data[i + 1] < 240 || data[i + 2] < 240)) {
        return true;
      }
    }
    return false;
  }

  function visibleElement(selector) {
    const nodes = document.querySelectorAll(selector);
    for (const node of nodes) {
      const rect = node.getBoundingClientRect();
      if (rect.width > 0 && rect.height > 0) return node;
    }
    return null;
  }

  async function submitTxtGoTo(lineText, timeoutMs) {
    const input = await waitFor(
      'TXT go-to input',
      () => document.querySelector('[data-testid="unified-toolbar"] [data-testid="go-to-input"]'),
      timeoutMs,
    );
    input.focus();
    setControlledInputValue(input, lineText);
    await nextFrame();
    const submittedAt = performance.now();
    input.dispatchEvent(
      new KeyboardEvent('keydown', {
        key: 'Enter',
        code: 'Enter',
        bubbles: true,
        cancelable: true,
      }),
    );
    return submittedAt;
  }

  async function submitPdfGoTo(pageText, timeoutMs) {
    const input = await waitFor(
      'PDF page number input',
      () =>
        document.querySelector('[data-testid="unified-toolbar"] input[aria-label="Page number"]'),
      timeoutMs,
    );
    input.focus();
    setControlledInputValue(input, pageText);
    await nextFrame();
    const submittedAt = performance.now();
    if (input.form && typeof input.form.requestSubmit === 'function') {
      input.form.requestSubmit();
    } else if (input.form) {
      input.form.dispatchEvent(new Event('submit', { bubbles: true, cancelable: true }));
    } else {
      input.dispatchEvent(
        new KeyboardEvent('keydown', {
          key: 'Enter',
          code: 'Enter',
          bubbles: true,
          cancelable: true,
        }),
      );
    }
    return submittedAt;
  }

  async function clearSearch(timeoutMs) {
    const input = await waitFor(
      'search input',
      () => document.querySelector('[data-testid="unified-toolbar"] [data-testid="search-input"]'),
      timeoutMs,
    );
    if (input.value !== '') {
      setControlledInputValue(input, '');
      await waitFor(
        'search status cleared',
        () => {
          const el = document.querySelector(
            '[data-testid="unified-toolbar"] [data-testid="search-status"]',
          );
          return !el || (el.textContent || '').trim() === '';
        },
        timeoutMs,
      );
      await afterTwoFrames();
    }
  }

  async function runSearchCase(spec, timeoutMs) {
    await clearSearch(timeoutMs);
    const input = await waitFor(
      'search input',
      () => document.querySelector('[data-testid="unified-toolbar"] [data-testid="search-input"]'),
      timeoutMs,
    );
    const statusEl = await waitFor(
      'search status element',
      () => document.querySelector('[data-testid="unified-toolbar"] [data-testid="search-status"]'),
      timeoutMs,
    );

    await checkpoint(`search-start:${spec.id}`);

    const progressTimestamps = [];
    const progressCounts = [];
    let searchingSeenAt = null;
    let firstMatchAt = null;
    let firstMatchCount = null;
    let firstMatchLabel = null;
    let completeAt = null;
    let finalLabel = '';
    let finalMatchCount = 0;
    let truncated = false;
    let lastObservedLabel = (statusEl.textContent || '').trim();

    let rafActive = true;
    let rafFrames = 0;
    let lastRafAt = null;
    let maxFrameGapMs = 0;
    let longFramesOver50Ms = 0;

    const tickRaf = (ts) => {
      if (!rafActive) return;
      rafFrames += 1;
      if (lastRafAt !== null) {
        const gap = ts - lastRafAt;
        if (gap > maxFrameGapMs) maxFrameGapMs = gap;
        if (gap > 50) longFramesOver50Ms += 1;
      }
      lastRafAt = ts;
      window.requestAnimationFrame(tickRaf);
    };
    window.requestAnimationFrame(tickRaf);

    const outcome = await new Promise((resolve, reject) => {
      let settled = false;
      const finish = (fn, value) => {
        if (settled) return;
        settled = true;
        rafActive = false;
        observer.disconnect();
        window.clearTimeout(timer);
        fn(value);
      };

      const inspectLabel = () => {
        const label = (statusEl.textContent || '').trim();
        if (!label || label === lastObservedLabel) return;
        lastObservedLabel = label;
        const now = performance.now();

        if (label === 'Searching…') {
          if (searchingSeenAt === null) searchingSeenAt = now;
          return;
        }

        const progressMatch = /^(\d+)\s+of\s+(\d+)…$/.exec(label);
        if (progressMatch) {
          const count = Number(progressMatch[2]);
          progressTimestamps.push(now);
          progressCounts.push(count);
          if (firstMatchAt === null) {
            firstMatchAt = now;
            firstMatchCount = count;
            firstMatchLabel = label;
          }
          return;
        }

        if (/^Search\s+(failed|cancelled)/.test(label)) {
          finish(reject, new Error(`Search '${spec.id}' ended with status: ${label}`));
          return;
        }

        if (label === 'No matches') {
          completeAt = now;
          finalLabel = label;
          finalMatchCount = 0;
          truncated = false;
          finish(resolve, undefined);
          return;
        }

        const doneMatch = /^(\d+)\s+of\s+(\d+)(\+)?$/.exec(label);
        if (doneMatch) {
          const count = Number(doneMatch[2]);
          completeAt = now;
          finalLabel = label;
          finalMatchCount = count;
          truncated = Boolean(doneMatch[3]);
          if (firstMatchAt === null && count > 0) {
            firstMatchAt = now;
            firstMatchCount = count;
            firstMatchLabel = label;
          }
          finish(resolve, undefined);
        }
      };

      const observer = new MutationObserver(inspectLabel);
      observer.observe(statusEl, {
        childList: true,
        characterData: true,
        subtree: true,
      });

      const timer = window.setTimeout(() => {
        finish(
          reject,
          new Error(
            `Search '${spec.id}' timed out after ${timeoutMs}ms (last status: '${lastObservedLabel}')`,
          ),
        );
      }, timeoutMs);

      input.focus();
      const inputStartedAt = performance.now();
      spec.__inputStartedAt = inputStartedAt;
      setControlledInputValue(input, spec.query);
      inspectLabel();
    });
    void outcome;

    await afterTwoFrames();
    await checkpoint(`search-done:${spec.id}`);

    const inputStartedAt = spec.__inputStartedAt;
    const progressDeltas = [];
    for (let i = 1; i < progressTimestamps.length; i += 1) {
      progressDeltas.push(progressTimestamps[i] - progressTimestamps[i - 1]);
    }
    progressDeltas.sort((a, b) => a - b);

    const timeToFirstMatchFromInputMs =
      firstMatchAt !== null ? round1(firstMatchAt - inputStartedAt) : null;
    const timeToCompleteFromInputMs =
      completeAt !== null ? round1(completeAt - inputStartedAt) : null;
    const timeToFirstMatchNetMs =
      timeToFirstMatchFromInputMs !== null
        ? round1(Math.max(0, timeToFirstMatchFromInputMs - SEARCH_DEBOUNCE_MS))
        : null;
    const timeToCompleteNetMs =
      timeToCompleteFromInputMs !== null
        ? round1(Math.max(0, timeToCompleteFromInputMs - SEARCH_DEBOUNCE_MS))
        : null;

    if (typeof spec.expectedMinMatches === 'number' && finalMatchCount < spec.expectedMinMatches) {
      throw new Error(
        `Search '${spec.id}' expected at least ${spec.expectedMinMatches} matches, got ${finalMatchCount} (${finalLabel})`,
      );
    }
    if (typeof spec.expectedMaxMatches === 'number' && finalMatchCount > spec.expectedMaxMatches) {
      throw new Error(
        `Search '${spec.id}' expected at most ${spec.expectedMaxMatches} matches, got ${finalMatchCount} (${finalLabel})`,
      );
    }

    const activeScanWindowSec =
      firstMatchAt !== null && completeAt !== null && completeAt > firstMatchAt
        ? (completeAt - firstMatchAt) / 1000
        : null;

    return {
      id: spec.id,
      label: spec.label,
      kind: spec.kind,
      query: spec.query,
      debounceMs: SEARCH_DEBOUNCE_MS,
      matchCount: finalMatchCount,
      truncated,
      finalStatusLabel: finalLabel,
      firstMatchCount,
      firstMatchLabel,
      timeToFirstMatchFromInputMs,
      timeToFirstMatchNetMs,
      timeToCompleteFromInputMs,
      timeToCompleteNetMs,
      progressUpdateCount: progressTimestamps.length,
      progressUpdatesPerSec:
        activeScanWindowSec && progressTimestamps.length > 0
          ? round1(progressTimestamps.length / activeScanWindowSec)
          : null,
      progressFirstCount: progressCounts.length > 0 ? progressCounts[0] : null,
      progressLastCount:
        progressCounts.length > 0 ? progressCounts[progressCounts.length - 1] : null,
      progressGapMs:
        progressDeltas.length > 0
          ? {
              min: round1(progressDeltas[0]),
              median: percentile(progressDeltas, 50),
              p95: percentile(progressDeltas, 95),
              max: round1(progressDeltas[progressDeltas.length - 1]),
            }
          : null,
      mainThread: {
        rafFrames,
        maxFrameGapMs: round1(maxFrameGapMs),
        longFramesOver50Ms,
        visibilityState: document.visibilityState,
      },
    };
  }

  async function runTxtScenario(plan) {
    const recentBtn = await waitFor(
      'TXT recent document item',
      () =>
        document.querySelector(
          `[data-testid="recent-document-item"][data-document-id="${plan.documentId}"]`,
        ),
      plan.timeoutMs,
    );

    await checkpoint('before-open');
    const openStart = performance.now();
    recentBtn.click();

    await waitFor(
      'TXT first paint',
      () => {
        const viewer = visibleElement('[data-testid="txt-viewer"]');
        if (!viewer) return false;
        const rows = viewer.querySelectorAll('[data-testid="txt-scroll"] [data-index]');
        if (rows.length === 0) return false;
        const slider = viewer.querySelector('[role="slider"]');
        const sliderText = slider?.getAttribute('aria-valuetext') || '';
        if (!sliderText || sliderText.includes('…')) return false;
        const visibleText = Array.from(rows)
          .map((row) => row.textContent || '')
          .join('\n');
        return visibleText.includes(plan.firstPaintExpectText);
      },
      plan.timeoutMs,
    );
    const openPaintedAt = await afterTwoFrames();
    const openFirstPaintMs = round1(openPaintedAt - openStart);
    const renderedDomRowsAfterOpen = document.querySelectorAll(
      '[data-testid="txt-scroll"] [data-index]',
    ).length;
    const sliderAfterOpen =
      document
        .querySelector('[data-testid="txt-viewer"] [role="slider"]')
        ?.getAttribute('aria-valuetext') || '';
    await checkpoint('after-open');

    const jumpStart = await submitTxtGoTo(plan.jumpTarget, plan.timeoutMs);
    await waitFor(
      `TXT jump to line ${plan.jumpTarget}`,
      () => {
        const viewer = visibleElement('[data-testid="txt-viewer"]');
        if (!viewer) return false;
        const rows = viewer.querySelectorAll('[data-testid="txt-scroll"] [data-index]');
        for (const row of rows) {
          if ((row.textContent || '').includes(plan.jumpExpectText)) return true;
        }
        return false;
      },
      plan.timeoutMs,
    );
    const jumpPaintedAt = await afterTwoFrames();
    const jumpMs = round1(jumpPaintedAt - jumpStart);
    const renderedDomRowsAfterJump = document.querySelectorAll(
      '[data-testid="txt-scroll"] [data-index]',
    ).length;
    const sliderAfterJump =
      document
        .querySelector('[data-testid="txt-viewer"] [role="slider"]')
        ?.getAttribute('aria-valuetext') || '';
    await checkpoint('after-jump');

    // Return to line 1 before search so search start is deterministic.
    await submitTxtGoTo('1', plan.timeoutMs);
    await waitFor(
      'TXT return to line 1',
      () => {
        const slider = document.querySelector('[data-testid="txt-viewer"] [role="slider"]');
        return (slider?.getAttribute('aria-valuetext') || '').startsWith('Line 1 of ');
      },
      plan.timeoutMs,
    );
    await afterTwoFrames();

    const searches = [];
    for (const querySpec of plan.queries) {
      const result = await runSearchCase({ ...querySpec }, plan.timeoutMs);
      searches.push(result);
    }

    return {
      open: {
        firstPaintMs: openFirstPaintMs,
        renderedDomRows: renderedDomRowsAfterOpen,
        positionReadout: sliderAfterOpen,
      },
      jump: {
        target: plan.jumpTarget,
        jumpMs,
        renderedDomRows: renderedDomRowsAfterJump,
        positionReadout: sliderAfterJump,
      },
      searches,
    };
  }

  async function runTxtRestoredScenario(plan) {
    await waitFor(
      'restored TXT tab visible',
      () => visibleElement(`#reader-tab-${CSS.escape(plan.documentId)}`),
      plan.timeoutMs,
    );
    const workspaceReadyAt = await afterTwoFrames();
    const workspaceReadyMs = round1(workspaceReadyAt);
    await checkpoint('workspace-ready');

    await waitFor(
      'restored TXT first paint',
      () => {
        const viewer = visibleElement('[data-testid="txt-viewer"]');
        if (!viewer) return false;
        const rows = viewer.querySelectorAll('[data-testid="txt-scroll"] [data-index]');
        if (rows.length === 0) return false;
        const slider = viewer.querySelector('[role="slider"]');
        const sliderText = slider?.getAttribute('aria-valuetext') || '';
        if (!sliderText || sliderText.includes('…')) return false;
        const visibleText = Array.from(rows)
          .map((row) => row.textContent || '')
          .join('\n');
        return visibleText.includes(plan.firstPaintExpectText);
      },
      plan.timeoutMs,
    );
    const firstPaintAt = await afterTwoFrames();
    const firstPaintMs = round1(firstPaintAt);
    const renderedDomRowsAfterOpen = document.querySelectorAll(
      '[data-testid="txt-scroll"] [data-index]',
    ).length;
    const sliderAfterOpen =
      document
        .querySelector('[data-testid="txt-viewer"] [role="slider"]')
        ?.getAttribute('aria-valuetext') || '';
    await checkpoint('after-first-paint');

    return {
      launch: {
        workspaceReadyMs,
        firstPaintMs,
      },
      open: {
        firstPaintMs,
        renderedDomRows: renderedDomRowsAfterOpen,
        positionReadout: sliderAfterOpen,
      },
      searches: [],
    };
  }

  async function runPdfScenario(plan) {
    const recentBtn = await waitFor(
      'PDF recent document item',
      () =>
        document.querySelector(
          `[data-testid="recent-document-item"][data-document-id="${plan.documentId}"]`,
        ),
      plan.timeoutMs,
    );

    await checkpoint('before-open');
    const openStart = performance.now();
    recentBtn.click();

    await waitFor(
      'PDF first paint',
      () => {
        const viewer = visibleElement('[data-testid="pdf-viewer"]');
        if (!viewer) return false;
        const page = viewer.querySelector('[data-page-index="0"]');
        if (!page) return false;
        const textLayer = page.querySelector('[data-testid="pdf-text-layer"]');
        if (!textLayer || !(textLayer.textContent || '').includes(plan.firstPaintExpectText)) {
          return false;
        }
        const canvas = page.querySelector('canvas');
        return canvasHasInk(canvas);
      },
      plan.timeoutMs,
    );
    const openPaintedAt = await afterTwoFrames();
    const openFirstPaintMs = round1(openPaintedAt - openStart);
    const pdfViewer = document.querySelector('[data-testid="pdf-viewer"]');
    const pdfWorker = pdfViewer?.dataset.pdfWorker || 'unknown';
    if (pdfWorker !== 'worker') {
      throw new Error(`Expected real pdf.js WebWorker ('worker'), got '${pdfWorker}'`);
    }
    const pageCountText =
      document.querySelector('[data-testid="pdf-page-count"]')?.textContent?.trim() || '';
    const canvasesAfterOpen = document.querySelectorAll('[data-testid="pdf-viewer"] canvas').length;
    await checkpoint('after-open');

    const targetPageIndex = Math.max(0, Number(plan.jumpTarget) - 1);
    const jumpStart = await submitPdfGoTo(plan.jumpTarget, plan.timeoutMs);
    await waitFor(
      `PDF jump to page ${plan.jumpTarget}`,
      () => {
        const viewer = visibleElement('[data-testid="pdf-viewer"]');
        if (!viewer) return false;
        const page = viewer.querySelector(`[data-page-index="${targetPageIndex}"]`);
        if (!page) return false;
        const textLayer = page.querySelector('[data-testid="pdf-text-layer"]');
        if (!textLayer || !(textLayer.textContent || '').includes(plan.jumpExpectText)) {
          return false;
        }
        const canvas = page.querySelector('canvas');
        return canvasHasInk(canvas);
      },
      plan.timeoutMs,
    );
    const jumpPaintedAt = await afterTwoFrames();
    const jumpMs = round1(jumpPaintedAt - jumpStart);
    const canvasesAfterJump = document.querySelectorAll('[data-testid="pdf-viewer"] canvas').length;
    await checkpoint('after-jump');

    const searches = [];
    for (const querySpec of plan.queries) {
      // Return to page 1 before each search query so search start is deterministic.
      await submitPdfGoTo('1', plan.timeoutMs);
      await waitFor(
        'PDF return to page 1',
        () => {
          const pageInput = document.querySelector(
            '[data-testid="unified-toolbar"] input[aria-label="Page number"]',
          );
          return pageInput && pageInput.value === '1';
        },
        plan.timeoutMs,
      );
      await afterTwoFrames();

      const result = await runSearchCase({ ...querySpec }, plan.timeoutMs);
      searches.push(result);
    }

    return {
      open: {
        firstPaintMs: openFirstPaintMs,
        pdfWorker,
        pageCountReadout: pageCountText,
        mountedCanvases: canvasesAfterOpen,
      },
      jump: {
        target: plan.jumpTarget,
        jumpMs,
        mountedCanvases: canvasesAfterJump,
      },
      searches,
    };
  }

  async function main() {
    let plan = null;
    const startedAt = performance.now();
    try {
      await waitFor(
        'Tauri internals',
        () => Boolean(window.__TAURI_INTERNALS__ && window.__TAURI_INTERNALS__.invoke),
        15_000,
        25,
      );
      plan = await invoke('perf_smoke_get_plan');
      if (!plan) return;

      await checkpoint('driver-ready');

      let metrics;
      if (plan.case === 'txt') {
        metrics = await runTxtScenario(plan);
      } else if (plan.case === 'txt-restored') {
        metrics = await runTxtRestoredScenario(plan);
      } else if (plan.case === 'pdf') {
        metrics = await runPdfScenario(plan);
      } else {
        throw new Error(`Unsupported perf-smoke case: ${String(plan.case)}`);
      }

      const ok = cspViolations.length === 0 && runtimeErrors.length === 0;
      const report = {
        ok,
        case: plan.case,
        totalDriverMs: round1(performance.now() - startedAt),
        webview: {
          userAgent: navigator.userAgent,
          location: window.location.href,
          devicePixelRatio: window.devicePixelRatio,
          viewportWidth: window.innerWidth,
          viewportHeight: window.innerHeight,
          visibilityState: document.visibilityState,
          rafThrottledCount,
        },
        metrics,
        cspViolations,
        runtimeErrors,
      };
      // Signal host runner to capture one post-run kernel `phys_footprint_peak` snapshot
      // after all timed work is complete (zero mid-run perturbation).
      await checkpoint('all-metrics-complete');
      await sleep(600);
      await invoke('perf_smoke_finish', { reportJson: JSON.stringify(report, null, 2), ok });
    } catch (error) {
      const message =
        error instanceof Error ? `${error.message}\n${error.stack || ''}` : String(error);
      const report = {
        ok: false,
        case: plan ? plan.case : 'unknown',
        totalDriverMs: round1(performance.now() - startedAt),
        error: message,
        webview: {
          userAgent: navigator.userAgent,
          location: window.location.href,
          devicePixelRatio: window.devicePixelRatio,
        },
        cspViolations,
        runtimeErrors,
      };
      try {
        await invoke('perf_smoke_finish', {
          reportJson: JSON.stringify(report, null, 2),
          ok: false,
        });
      } catch {
        // Nothing else we can do if IPC itself failed.
      }
    }
  }

  if (document.readyState === 'loading') {
    document.addEventListener('DOMContentLoaded', () => void main(), { once: true });
  } else {
    void main();
  }
})();
