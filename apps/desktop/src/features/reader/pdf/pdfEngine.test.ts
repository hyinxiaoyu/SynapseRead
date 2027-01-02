import { afterEach, describe, expect, it, vi } from 'vitest';

const events = vi.hoisted(() => ({
  order: [] as string[],
  workerDestroyCount: 0,
  taskDestroyGate: null as (() => Promise<void>) | null,
  taskMode: 'hang' as 'hang' | 'password' | 'resolve' | 'reject',
  rejectError: null as unknown,
  lastOnPassword: null as ((updatePassword: (pw: string) => void, reason: number) => void) | null,
  mockAnnotations: [] as readonly Record<string, unknown>[],
}));

vi.mock('pdfjs-dist/legacy/build/pdf.mjs', () => {
  class MockPDFWorker {
    port = typeof Worker !== 'undefined' ? Object.create(Worker.prototype) : {};
    promise = Promise.resolve();
    destroy() {
      events.workerDestroyCount += 1;
      events.order.push('worker.destroy');
    }
  }

  return {
    GlobalWorkerOptions: { workerSrc: '' },
    PasswordResponses: { NEED_PASSWORD: 1, INCORRECT_PASSWORD: 2 },
    PDFWorker: MockPDFWorker,
    TextLayer: class {},
    getDocument: vi.fn(() => {
      let resolveDoc!: (doc: unknown) => void;
      let rejectDoc!: (err: unknown) => void;
      const promise = new Promise((resolve, reject) => {
        resolveDoc = resolve;
        rejectDoc = reject;
      });
      const task = {
        destroyed: false,
        onPassword: null as ((updatePassword: (pw: string) => void, reason: number) => void) | null,
        promise,
        async destroy() {
          task.destroyed = true;
          events.order.push('task.destroy:start');
          if (events.taskDestroyGate) {
            await events.taskDestroyGate();
          }
          events.order.push('task.destroy:end');
        },
      };

      queueMicrotask(() => {
        if (events.taskMode === 'password') {
          events.lastOnPassword = task.onPassword;
          task.onPassword?.(() => {}, 1);
        } else if (events.taskMode === 'resolve') {
          resolveDoc({
            numPages: 2,
            async getPage() {
              return {
                rotate: 0,
                getViewport: () => ({
                  width: 600,
                  height: 800,
                  convertToViewportPoint: (x: number, y: number) => [x, 800 - y],
                }),
                getAnnotations: async () => events.mockAnnotations,
              };
            },
          });
        } else if (events.taskMode === 'reject') {
          rejectDoc(events.rejectError);
        }
      });

      return task;
    }),
  };
});

import { openPdfDocument, PDF_TEARDOWN_TIMEOUT_MS } from './pdfEngine';

describe('openPdfDocument teardown ordering and abort settlement', () => {
  afterEach(() => {
    vi.useRealTimers();
    vi.unstubAllGlobals();
    events.order = [];
    events.workerDestroyCount = 0;
    events.taskDestroyGate = null;
    events.taskMode = 'hang';
    events.rejectError = null;
    events.lastOnPassword = null;
    events.mockAnnotations = [];
  });

  it('awaits task.destroy() before calling worker.destroy() and settles with AbortError when aborted', async () => {
    vi.stubGlobal('Worker', class MockWorker {});
    events.taskMode = 'password';
    let releaseTaskDestroy!: () => void;
    events.taskDestroyGate = () =>
      new Promise<void>((resolve) => {
        releaseTaskDestroy = resolve;
      });

    const controller = new AbortController();
    let promptedReason: string | null = null;
    const openPromise = openPdfDocument(
      { kind: 'bytes', bytes: new Uint8Array([1, 2, 3]) },
      {
        signal: controller.signal,
        onPassword: (_submit, reason) => {
          promptedReason = reason;
        },
      },
    );

    await vi.waitFor(() => expect(promptedReason).toBe('need-password'));

    controller.abort();
    await vi.waitFor(() => expect(events.order).toEqual(['task.destroy:start']));
    // External worker must stay alive until `task.destroy()` finishes its Terminate handshake.
    expect(events.order).not.toContain('worker.destroy');

    releaseTaskDestroy();
    await expect(openPromise).rejects.toMatchObject({ name: 'AbortError' });
    expect(events.order).toEqual(['task.destroy:start', 'task.destroy:end', 'worker.destroy']);
    expect(events.workerDestroyCount).toBe(1);
  });

  it('uses the same idempotent task-then-worker teardown when handle.destroy() is called', async () => {
    vi.stubGlobal('Worker', class MockWorker {});
    events.taskMode = 'resolve';
    let releaseTaskDestroy!: () => void;
    events.taskDestroyGate = () =>
      new Promise<void>((resolve) => {
        releaseTaskDestroy = resolve;
      });

    const handle = await openPdfDocument({ kind: 'bytes', bytes: new Uint8Array([1, 2, 3]) });
    handle.destroy();
    handle.destroy();

    await vi.waitFor(() => expect(events.order).toEqual(['task.destroy:start']));
    expect(events.order).not.toContain('worker.destroy');

    releaseTaskDestroy();
    await vi.waitFor(() =>
      expect(events.order).toEqual(['task.destroy:start', 'task.destroy:end', 'worker.destroy']),
    );
    expect(events.workerDestroyCount).toBe(1);
  });

  it('force-terminates the worker once after teardown timeout and settles with AbortError when Terminate hangs', async () => {
    vi.useFakeTimers();
    vi.stubGlobal('Worker', class MockWorker {});
    events.taskMode = 'password';
    let releaseStalledDestroy!: () => void;
    events.taskDestroyGate = () =>
      new Promise<void>((resolve) => {
        releaseStalledDestroy = resolve;
      });

    const controller = new AbortController();
    let prompted = false;
    const openPromise = openPdfDocument(
      { kind: 'bytes', bytes: new Uint8Array([1, 2, 3]) },
      {
        signal: controller.signal,
        onPassword: () => {
          prompted = true;
        },
      },
    );
    // Attach a rejection handler before advancing timers so Vitest sees no unhandled rejection.
    const outcomePromise = openPromise.then(
      () => ({ kind: 'resolved' as const }),
      (error: unknown) => ({ kind: 'rejected' as const, error }),
    );

    await vi.advanceTimersByTimeAsync(0);
    expect(prompted).toBe(true);

    controller.abort();
    await vi.advanceTimersByTimeAsync(PDF_TEARDOWN_TIMEOUT_MS - 1);
    expect(events.order).toEqual(['task.destroy:start']);
    expect(events.workerDestroyCount).toBe(0);

    await vi.advanceTimersByTimeAsync(1);
    const outcome = await outcomePromise;
    expect(outcome.kind).toBe('rejected');
    if (outcome.kind === 'rejected') {
      expect(outcome.error).toMatchObject({ name: 'AbortError' });
    }
    expect(events.workerDestroyCount).toBe(1);

    // A late resolution of the stalled `task.destroy()` must not destroy the worker a second time.
    releaseStalledDestroy();
    await vi.advanceTimersByTimeAsync(0);
    expect(events.workerDestroyCount).toBe(1);
  });

  it('force-terminates the worker once after teardown timeout and preserves an HTTP 403 ResponseException when Terminate hangs', async () => {
    vi.useFakeTimers();
    vi.stubGlobal('Worker', class MockWorker {});
    const forbiddenError = Object.assign(
      new Error(
        'Unexpected server response (403) while retrieving PDF "http://127.0.0.1/report.pdf".',
      ),
      { name: 'ResponseException', status: 403, missing: false },
    );
    events.taskMode = 'reject';
    events.rejectError = forbiddenError;
    let releaseStalledDestroy!: () => void;
    events.taskDestroyGate = () =>
      new Promise<void>((resolve) => {
        releaseStalledDestroy = resolve;
      });

    const openPromise = openPdfDocument({ kind: 'url', url: 'http://127.0.0.1/report.pdf' });
    const outcomePromise = openPromise.then(
      () => ({ kind: 'resolved' as const }),
      (error: unknown) => ({ kind: 'rejected' as const, error }),
    );

    await vi.advanceTimersByTimeAsync(PDF_TEARDOWN_TIMEOUT_MS - 1);
    expect(events.order).toEqual(['task.destroy:start']);
    expect(events.workerDestroyCount).toBe(0);

    await vi.advanceTimersByTimeAsync(1);
    const outcome = await outcomePromise;
    expect(outcome.kind).toBe('rejected');
    if (outcome.kind === 'rejected') {
      expect(outcome.error).toBe(forbiddenError);
    }
    expect(events.workerDestroyCount).toBe(1);

    // A late resolution of the stalled `task.destroy()` must not destroy the worker a second time.
    releaseStalledDestroy();
    await vi.advanceTimersByTimeAsync(0);
    expect(events.workerDestroyCount).toBe(1);
  });
});

describe('getPageAnnotations (#250, #236)', () => {
  afterEach(() => {
    vi.unstubAllGlobals();
    events.order = [];
    events.workerDestroyCount = 0;
    events.taskDestroyGate = null;
    events.taskMode = 'hang';
    events.rejectError = null;
    events.lastOnPassword = null;
    events.mockAnnotations = [];
  });

  it('keeps URI links (http/https/mailto), rejects unsafe schemes, reads all markup subtypes, and discloses only unrendered annotations', async () => {
    vi.stubGlobal('Worker', class MockWorker {});
    events.taskMode = 'resolve';
    events.mockAnnotations = [
      {
        id: 'link-internal',
        subtype: 'Link',
        rect: [60, 700, 180, 720],
        dest: [1, { name: 'Fit' }],
      },
      {
        id: 'link-https',
        subtype: 'Link',
        rect: [60, 660, 240, 680],
        url: 'https://example.org/',
        unsafeUrl: 'https://EXAMPLE.org:443',
        contentsObj: { str: 'Dataset DOI' },
      },
      {
        id: 'link-mailto',
        subtype: 'Link',
        rect: [60, 630, 240, 650],
        url: 'mailto:author@example.org',
      },
      {
        id: 'link-js',
        subtype: 'Link',
        rect: [60, 600, 200, 620],
        url: 'javascript:alert(1)',
        unsafeUrl: 'javascript:alert(1)',
      },
      {
        id: 'link-file',
        subtype: 'Link',
        rect: [60, 570, 200, 590],
        url: 'file:///etc/passwd',
      },
      {
        id: 'link-unsafe-only',
        subtype: 'Link',
        rect: [60, 540, 200, 560],
        unsafeUrl: 'https://should-never-be-used.example',
      },
      {
        id: 'annot-square',
        subtype: 'Square',
        rect: [60, 460, 260, 520],
        hasAppearance: true,
        contentsObj: { str: 'Rewrite this paragraph' },
        titleObj: { str: 'Supervisor' },
        color: [0, 0, 255],
      },
      {
        id: 'annot-ink',
        subtype: 'Ink',
        rect: [60, 400, 200, 440],
        hasAppearance: true,
        contentsObj: { str: 'Handwritten arrow' },
        titleObj: { str: 'Reviewer' },
        color: [255, 0, 0],
      },
      {
        id: 'annot-squiggly',
        subtype: 'Squiggly',
        rect: [60, 360, 220, 380],
        hasAppearance: false,
        contentsObj: { str: 'Awkward phrasing' },
        titleObj: { str: 'Editor' },
        color: [0, 180, 0],
      },
      {
        id: 'annot-widget',
        subtype: 'Widget',
        rect: [60, 300, 220, 330],
        hasAppearance: true,
      },
      {
        id: 'annot-stamp-ap',
        subtype: 'Stamp',
        rect: [300, 460, 420, 510],
        hasAppearance: true,
        contentsObj: { str: 'Approved stamp' },
      },
      {
        id: 'annot-stamp-no-ap',
        subtype: 'Stamp',
        rect: [300, 390, 420, 440],
        hasAppearance: false,
      },
      {
        id: 'annot-rich-with-ap',
        subtype: 'RichMedia',
        rect: [300, 320, 420, 360],
        hasAppearance: true,
      },
      {
        id: 'annot-sound-no-ap',
        subtype: 'Sound',
        rect: [300, 260, 420, 300],
        hasAppearance: false,
      },
    ];

    const handle = await openPdfDocument({ kind: 'bytes', bytes: new Uint8Array([1, 2, 3]) });
    const result = await handle.getPageAnnotations?.(0);
    expect(result).toBeDefined();

    // Internal link kept; only validated http/https/mailto external links kept.
    expect(result!.links).toHaveLength(1);
    expect(result!.links[0]!.targetPageIndex).toBe(1);
    expect(result!.externalLinks).toEqual([
      expect.objectContaining({
        id: 'link-https',
        url: 'https://EXAMPLE.org:443',
        title: 'Dataset DOI',
      }),
      expect.objectContaining({
        id: 'link-mailto',
        url: 'mailto:author@example.org',
      }),
    ]);

    // All markup subtypes (including Square, Ink, Squiggly, Stamp) keep contents and author.
    expect(result!.embeddedAnnotations.map((a) => a.subtype)).toEqual([
      'Square',
      'Ink',
      'Squiggly',
      'Stamp',
      'Stamp',
    ]);
    expect(result!.embeddedAnnotations[0]).toMatchObject({
      subtype: 'Square',
      author: 'Supervisor',
      contents: 'Rewrite this paragraph',
    });
    expect(result!.embeddedAnnotations[2]).toMatchObject({
      subtype: 'Squiggly',
      author: 'Editor',
      contents: 'Awkward phrasing',
    });

    // Only genuinely unrendered annotations without appearances appear in unsupportedSubtypes;
    // Square, Ink, Squiggly, Widget, Stamp-with-AP, and RichMedia-with-AP are excluded.
    expect(result!.unsupportedSubtypes).toEqual(['Sound', 'Stamp']);

    handle.destroy();
  });
});
