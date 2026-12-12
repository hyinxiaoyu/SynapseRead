import { afterEach, describe, expect, it, vi } from 'vitest';

const events = vi.hoisted(() => ({
  order: [] as string[],
  taskDestroyGate: null as (() => Promise<void>) | null,
  taskMode: 'hang' as 'hang' | 'password' | 'resolve',
  lastOnPassword: null as ((updatePassword: (pw: string) => void, reason: number) => void) | null,
}));

vi.mock('pdfjs-dist/legacy/build/pdf.mjs', () => {
  class MockPDFWorker {
    port = typeof Worker !== 'undefined' ? Object.create(Worker.prototype) : {};
    promise = Promise.resolve();
    destroy() {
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
      const promise = new Promise((resolve) => {
        resolveDoc = resolve;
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
          resolveDoc({ numPages: 1 });
        }
      });

      return task;
    }),
  };
});

import { openPdfDocument } from './pdfEngine';

describe('openPdfDocument teardown ordering and abort settlement', () => {
  afterEach(() => {
    vi.unstubAllGlobals();
    events.order = [];
    events.taskDestroyGate = null;
    events.taskMode = 'hang';
    events.lastOnPassword = null;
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
  });
});
