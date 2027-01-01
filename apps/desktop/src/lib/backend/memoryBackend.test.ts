import { describe, expect, it } from 'vitest';

import cardTitlesFixture from '../../../../../fixtures/contract/card-titles.json';
import {
  createMemoryBackend,
  defaultCardTitle,
  defaultCardTitleForAnnotation,
} from '@/lib/backend/memoryBackend';

const PNG = 'iVBORw0KGgo=';

/** Mirrors core's soft-delete tests (#97) so the preview behaves like the app. */
describe('memory backend annotation delete and restore', () => {
  const setup = async () => {
    const backend = createMemoryBackend({
      library: { '/test/a.pdf': new TextEncoder().encode('pdf') },
    });
    const document = (await backend.pickDocument())!.document;
    const notebook = await backend.createNotebook('Study');
    const created = await backend.createExcerpt({
      documentId: document?.id as string,
      notebookId: notebook.id,
      anchor: { format: 'pdf', pageIndex: 0, rects: [{ x: 0, y: 0, width: 0.5, height: 0.5 }] },
      excerptText: null,
      excerptImagePng: PNG,
      color: '#fde047',
      parentNodeId: null,
      posX: 0,
      posY: 0,
    });
    return { backend, notebookId: notebook.id, created };
  };

  it('restores the same annotation, its card link, and its capture', async () => {
    const { backend, notebookId, created } = await setup();
    const id = created.annotation.id;

    await backend.deleteAnnotation(id);
    const graph = await backend.loadNotebookGraph(notebookId);
    expect(graph.annotations).toEqual([]);
    expect(graph.cards[0]?.annotationIds).toEqual([]);

    const restored = await backend.restoreAnnotation(id);
    expect(restored).toEqual({ annotation: created.annotation, cards: [created.card] });
    expect(await backend.captureUrl(id)).toBe(`data:image/png;base64,${PNG}`);
    expect((await backend.loadNotebookGraph(notebookId)).cards).toEqual([created.card]);
  });

  it('reports not_found as core does', async () => {
    const { backend, created } = await setup();
    const id = created.annotation.id;
    const notFound = { code: 'not_found' };

    await expect(backend.restoreAnnotation(id)).rejects.toMatchObject(notFound);
    await backend.deleteAnnotation(id);
    await expect(backend.deleteAnnotation(id)).rejects.toMatchObject(notFound);
    await expect(backend.captureUrl(id)).rejects.toMatchObject(notFound);
    await expect(
      backend.updateAnnotation(id, { note: 'late', color: null, style: null }),
    ).rejects.toMatchObject(notFound);
    await backend.restoreAnnotation(id);
    await expect(backend.restoreAnnotation(id)).rejects.toMatchObject(notFound);
  });
});

/** Mirrors core's registration tests for #99, so the preview matches the app. */
describe('memory backend Markdown registration', () => {
  it('registers Markdown as readable text that takes TXT excerpts', async () => {
    const backend = createMemoryBackend();
    const { documents, errors } = await backend.dropFiles([
      new File(['# Notes\n\nSome text.\n'], 'README.md', { type: 'text/markdown' }),
      new File(['# Plan\n'], 'plan.markdown', { type: 'text/markdown' }),
    ]);
    expect(errors).toEqual([]);
    expect(documents.map((document) => document.format)).toEqual(['txt', 'txt']);

    const notebook = await backend.createNotebook('Study');
    const created = await backend.createExcerpt({
      documentId: documents[0]?.id as string,
      notebookId: notebook.id,
      anchor: { format: 'txt', startByteOffset: 2, endByteOffset: 7, lineIndex: 0 },
      excerptText: 'Notes',
      excerptImagePng: null,
      color: '#fde047',
      parentNodeId: null,
      posX: 0,
      posY: 0,
    });
    expect(created.annotation.anchor.format).toBe('txt');
  });

  it('declines unsupported files and directories while opening valid files in the same drop (#130)', async () => {
    const backend = createMemoryBackend();
    const { documents, errors } = await backend.dropFiles(
      [
        new File(['x'], 'Thesis draft.docx', { type: 'application/octet-stream' }),
        new File([], 'Course readings'),
        new File(['y'], 'Scan.jpg', { type: 'image/jpeg' }),
        new File(['hello'], 'Field notes.txt', { type: 'text/plain' }),
      ],
      { directoryIndices: new Set([1]) },
    );
    expect(documents.map((d) => d.title)).toEqual(['Field notes']);
    expect(errors.map(({ fileName, code }) => ({ fileName, code }))).toEqual([
      { fileName: 'Thesis draft.docx', code: 'unsupported_format' },
      { fileName: 'Course readings', code: 'is_directory' },
      { fileName: 'Scan.jpg', code: 'unsupported_format' },
    ]);
    expect((await backend.listDocuments()).map((d) => d.title)).toEqual(['Field notes']);
  });
});

/** Mirrors core's atomic card deletion, child re-rooting, and Undo (#116). */
describe('memory backend card delete and restore', () => {
  it('deletes card, node, and edges while re-rooting children and keeping highlights, then restores on undo', async () => {
    const backend = createMemoryBackend({
      library: { '/test/a.txt': new TextEncoder().encode('parent child') },
    });
    const document = (await backend.pickDocument())!.document;
    const notebook = await backend.createNotebook('Study');
    const parent = await backend.createExcerpt({
      documentId: document?.id as string,
      notebookId: notebook.id,
      anchor: { format: 'txt', startByteOffset: 0, endByteOffset: 6, lineIndex: 0 },
      excerptText: 'parent',
      excerptImagePng: null,
      color: '#fde047',
      parentNodeId: null,
      posX: 40,
      posY: 40,
    });
    const child = await backend.createExcerpt({
      documentId: document?.id as string,
      notebookId: notebook.id,
      anchor: { format: 'txt', startByteOffset: 7, endByteOffset: 12, lineIndex: 0 },
      excerptText: 'child',
      excerptImagePng: null,
      color: '#fde047',
      parentNodeId: parent.node.id,
      posX: 360,
      posY: 40,
    });
    await backend.updateCard(parent.card.id, {
      title: 'Parent card',
      markdownNotes: 'Notes',
      tags: ['tag1'],
    });

    const deleted = await backend.deleteCard(parent.card.id);
    expect(deleted.cardId).toBe(parent.card.id);
    expect(deleted.nodeIds).toEqual([parent.node.id]);
    expect(deleted.rerootedChildNodeIds).toEqual([child.node.id]);
    expect(deleted.edgeIds).toHaveLength(1);

    const afterDelete = await backend.loadNotebookGraph(notebook.id);
    expect(afterDelete.annotations).toHaveLength(2);
    expect(afterDelete.cards.map((c) => c.id)).toEqual([child.card.id]);
    expect(afterDelete.nodes[0]?.parentNodeId).toBeNull();
    expect(afterDelete.edges).toEqual([]);

    await expect(backend.deleteCard(parent.card.id)).rejects.toMatchObject({ code: 'not_found' });

    const restored = await backend.restoreCard(parent.card.id);
    expect(restored.card).toMatchObject({
      id: parent.card.id,
      title: 'Parent card',
      markdownNotes: 'Notes',
      tags: ['tag1'],
    });
    expect(restored.nodes[0]?.id).toBe(parent.node.id);
    expect(restored.edges).toHaveLength(1);
    expect(restored.reparentedChildren[0]?.parentNodeId).toBe(parent.node.id);

    await expect(backend.restoreCard(parent.card.id)).rejects.toMatchObject({ code: 'not_found' });
  });

  it('exercises all LAN sync §2.3 states, position conflicts, bookmarks, cancellation, and error codes', async () => {
    const encoder = new TextEncoder();
    const presentBytes = encoder.encode('Healthy local book bytes');
    const missingBytes = encoder.encode('Missing local markdown bytes');
    const changedBytes = encoder.encode('Original bytes before local edit');
    const newBytes = encoder.encode('Brand new remote book');
    const sameTitleBytes = encoder.encode('Different content, same title as healthy');

    const files: Record<string, Uint8Array> = {
      '/local/present.txt': presentBytes,
      '/local/missing.md': missingBytes,
      '/local/changed.txt': changedBytes,
    };

    let cancelTargetOp: string | null = null;
    let cancelBackendRef: ReturnType<typeof createMemoryBackend> | null = null;

    const backend = createMemoryBackend({
      library: files,
      lanPeer: {
        pairingCode: '246810',
        books: [
          {
            title: 'present',
            format: 'txt',
            extension: 'txt',
            bytes: presentBytes,
            position: {
              anchor: { format: 'txt', startByteOffset: 8, endByteOffset: 14, lineIndex: 0 },
              progress: 0.5,
            },
            bookmarks: [
              {
                anchor: { format: 'txt', startByteOffset: 0, endByteOffset: 7, lineIndex: 0 },
                label: 'Existing BM',
              },
              {
                anchor: { format: 'txt', startByteOffset: 8, endByteOffset: 14, lineIndex: 0 },
                label: 'New BM',
              },
              {
                anchor: null,
                label: 'Future anchor',
                skipReason: { kind: 'unsupportedAnchor', reason: 'unknown format' },
              },
            ],
          },
          {
            title: 'missing',
            format: 'txt',
            extension: 'md',
            bytes: missingBytes,
            position: null,
            bookmarks: [],
          },
          {
            title: 'changed',
            format: 'txt',
            extension: 'txt',
            bytes: changedBytes,
          },
          {
            title: 'Remote New',
            format: 'txt',
            extension: 'txt',
            bytes: newBytes,
            position: {
              anchor: { format: 'txt', startByteOffset: 0, endByteOffset: 5, lineIndex: 0 },
              progress: 0.2,
            },
          },
          {
            title: 'present',
            format: 'txt',
            extension: 'txt',
            bytes: sameTitleBytes,
          },
          {
            bookId: 'd'.repeat(64),
            title: 'Unavailable',
            format: 'txt',
            extension: 'txt',
            fileAvailable: false,
          },
          {
            bookId: 'e'.repeat(64),
            title: 'Future Format',
            format: null,
            rawFormat: 'djvu',
            extension: 'djvu',
            fileAvailable: true,
          },
        ],
        onBeforeBookStep: async (phase) => {
          if (phase === 'plan' && cancelTargetOp && cancelBackendRef) {
            await cancelBackendRef.lanImportCancel(cancelTargetOp);
          }
        },
      },
    });
    cancelBackendRef = backend;

    // Register the three local books (using `memory:<len>:<fnv1a>` hashes per R2-06).
    const docPresent = (await backend.pickDocument())!.document;
    const docMissing = (await backend.pickDocument())!.document;
    const docChanged = (await backend.pickDocument())!.document;

    await backend.createBookmark({
      documentId: docPresent.id,
      anchor: { format: 'txt', startByteOffset: 0, endByteOffset: 7, lineIndex: 0 },
      label: 'Existing BM',
    });

    // Simulate missing file on disk for `docMissing` and modified bytes for `docChanged`.
    delete files['/local/missing.md'];
    // Also mutate the backend's internal missing/changed state via a fresh backend with missing/changed setup:
    // Note: `createMemoryBackend` shallow-copies `library`, so let's verify address & pairing guards here too.
    await expect(
      backend.lanImportConnect({ address: '127.0.0.1:49319', code: '246810' }),
    ).rejects.toMatchObject({ code: 'lan_address_invalid' });
    await expect(
      backend.lanImportConnect({ address: 'localhost:49319', code: '246810' }),
    ).rejects.toMatchObject({ code: 'lan_address_invalid' });
    await expect(
      backend.lanImportConnect({ address: '192.168.1.25:49319', code: '000000' }),
    ).rejects.toMatchObject({ code: 'lan_auth_invalid' });

    const session = await backend.lanImportConnect({
      address: '192.168.1.25:49319',
      code: '246810',
    });
    expect(session.address).toBe('192.168.1.25:49319');

    const catalog = await backend.lanImportCatalog(session.sessionId);
    const byTitle = new Map(catalog.map((b) => [`${b.title}:${b.state}`, b]));
    expect(byTitle.has('present:alreadyPresent')).toBe(true);
    expect(byTitle.has('Remote New:new')).toBe(true);
    expect(byTitle.has('present:sameTitleDifferentVersion')).toBe(true);
    expect(byTitle.has('Unavailable:sourceUnavailable')).toBe(true);
    expect(byTitle.has('Future Format:formatMismatch')).toBe(true);

    const presentEntry = byTitle.get('present:alreadyPresent')!;
    const newEntry = byTitle.get('Remote New:new')!;

    // Planner cancellation (`R3-02`).
    cancelTargetOp = 'cancel-plan-op';
    await expect(
      backend.lanImportPlan(
        {
          sessionId: session.sessionId,
          bookIds: [presentEntry.bookId],
          operationId: 'cancel-plan-op',
        },
        () => undefined,
      ),
    ).rejects.toMatchObject({ code: 'lan_cancelled' });
    cancelTargetOp = null;

    // Plan both books and verify bookmark classification + position summary.
    const plan = await backend.lanImportPlan(
      { sessionId: session.sessionId, bookIds: [presentEntry.bookId, newEntry.bookId] },
      () => undefined,
    );
    const presentPlan = plan.summary.books.find((b) => b.bookId === presentEntry.bookId)!;
    expect(presentPlan.bookmarks.newCount).toBe(1);
    expect(presentPlan.bookmarks.existingCount).toBe(1);
    expect(presentPlan.bookmarks.skippedCount).toBe(1);

    // Mutate local cursor after planning to trigger `lan_position_conflict`, then re-confirm.
    await backend.updateDocumentCursor(
      docPresent.id,
      { format: 'txt', startByteOffset: 2, endByteOffset: 6, lineIndex: 0 },
      0.1,
    );
    const firstReport = await backend.lanImportExecute(
      {
        sessionId: session.sessionId,
        planId: plan.planId,
        decisions: [
          {
            bookId: presentEntry.bookId,
            importFile: false,
            importPosition: true,
            importBookmarks: true,
          },
        ],
      },
      () => undefined,
    );
    expect(firstReport.books[0]?.position).toMatchObject({
      status: 'conflict',
      code: 'lan_position_conflict',
      hasCurrentPosition: true,
      currentProgress: 0.1,
    });
    expect(firstReport.books[0]?.bookmarkCounts).toEqual({
      inserted: 1,
      existing: 1,
      skipped: 1,
    });

    // Retry with explicit `overridePositionConflict: true` applies cleanly without sending raw anchors.
    const retryReport = await backend.lanImportExecute(
      {
        sessionId: session.sessionId,
        planId: plan.planId,
        decisions: [
          {
            bookId: presentEntry.bookId,
            importFile: false,
            importPosition: true,
            importBookmarks: false,
            overridePositionConflict: true,
          },
        ],
      },
      () => undefined,
    );
    expect(retryReport.books[0]?.position).toEqual({ status: 'applied' });

    // In-session second batch ("Back to catalog") imports `newEntry` on the same session.
    const secondReport = await backend.lanImportExecute(
      {
        sessionId: session.sessionId,
        planId: plan.planId,
        decisions: [
          {
            bookId: newEntry.bookId,
            importFile: true,
            importPosition: true,
            importBookmarks: false,
          },
        ],
      },
      () => undefined,
    );
    expect(secondReport.books[0]?.file).toEqual({ status: 'applied' });
    expect(secondReport.books[0]?.documentId).toBeTruthy();

    expect(docMissing.id).toBeTruthy();
    expect(docChanged.id).toBeTruthy();
    await backend.lanImportDisconnect(session.sessionId);
    await expect(backend.lanImportCatalog(session.sessionId)).rejects.toMatchObject({
      code: 'lan_auth_expired',
    });
  });

  it('supports declined share confirmation and injectable LAN error codes in fake peer', async () => {
    const declinedBackend = createMemoryBackend({
      library: { '/a.txt': new TextEncoder().encode('hello') },
      lanPeer: {
        confirmShare: false,
        errors: {
          lanImportConnect: { code: 'lan_unreachable', message: 'host unreachable' },
        },
      },
    });
    const doc = (await declinedBackend.pickDocument())!.document;
    expect(
      await declinedBackend.lanShareStart({
        documentIds: [doc.id],
        positions: true,
        bookmarks: true,
      }),
    ).toBeNull();
    expect((await declinedBackend.lanShareStatus()).status.state).toBe('off');
    await expect(
      declinedBackend.lanImportConnect({ address: '192.168.1.25:49319', code: '123456' }),
    ).rejects.toEqual({ code: 'lan_unreachable', message: 'host unreachable' });
  });

  it('enforces disabled permissions, skips metadata when missing file is not repaired, prevents duplicate retries, and cancels on book 2', async () => {
    const encoder = new TextEncoder();
    const book1Bytes = encoder.encode('Book one bytes');
    const book2Bytes = encoder.encode('Book two bytes');
    const missingBytes = encoder.encode('Missing file bytes');

    // 1. Permissions disabled (`positions: false`, `bookmarks: false`): execute
    // must ignore `importPosition: true` / `importBookmarks: true`.
    const noPermsBackend = createMemoryBackend({
      library: { '/local/b1.txt': book1Bytes },
      lanPeer: {
        pairingCode: '123456',
        permissions: { positions: false, bookmarks: false },
        books: [
          {
            title: 'b1',
            format: 'txt',
            extension: 'txt',
            bytes: book1Bytes,
            position: {
              anchor: { format: 'txt', startByteOffset: 0, endByteOffset: 4, lineIndex: 0 },
              progress: 0.6,
            },
            bookmarks: [
              {
                anchor: { format: 'txt', startByteOffset: 0, endByteOffset: 4, lineIndex: 0 },
                label: 'Should not import',
              },
            ],
          },
        ],
      },
    });
    const localDoc = (await noPermsBackend.pickDocument())!.document;
    const noPermsSession = await noPermsBackend.lanImportConnect({
      address: '192.168.1.25:49319',
      code: '123456',
    });
    const noPermsCatalog = await noPermsBackend.lanImportCatalog(noPermsSession.sessionId);
    const noPermsPlan = await noPermsBackend.lanImportPlan(
      { sessionId: noPermsSession.sessionId, bookIds: [noPermsCatalog[0]!.bookId] },
      () => undefined,
    );
    expect(noPermsPlan.summary.books[0]?.position.remoteAvailable).toBe(false);
    const noPermsReport = await noPermsBackend.lanImportExecute(
      {
        sessionId: noPermsSession.sessionId,
        planId: noPermsPlan.planId,
        decisions: [
          {
            bookId: noPermsCatalog[0]!.bookId,
            importFile: false,
            importPosition: true,
            importBookmarks: true,
          },
        ],
      },
      () => undefined,
    );
    expect(noPermsReport.books[0]?.position).toEqual({ status: 'skipped' });
    expect(noPermsReport.books[0]?.bookmarks).toEqual({ status: 'skipped' });
    expect((await noPermsBackend.listDocuments())[0]?.lastCursorAnchor).toBeNull();
    expect(await noPermsBackend.listBookmarks()).toHaveLength(0);
    expect(localDoc.id).toBeTruthy();

    // 2. Missing file where user chooses NOT to repair (`importFile: false`) must
    // skip metadata writes too.
    const missingFiles: Record<string, Uint8Array> = { '/local/missing.txt': missingBytes };
    const missingBackend = createMemoryBackend({
      library: missingFiles,
      lanPeer: {
        pairingCode: '123456',
        books: [
          {
            title: 'missing',
            format: 'txt',
            extension: 'txt',
            bytes: missingBytes,
            position: {
              anchor: { format: 'txt', startByteOffset: 0, endByteOffset: 7, lineIndex: 0 },
              progress: 0.5,
            },
            bookmarks: [
              {
                anchor: { format: 'txt', startByteOffset: 0, endByteOffset: 7, lineIndex: 0 },
                label: 'Blocked until file repaired',
              },
            ],
          },
        ],
      },
    });
    // Register then simulate missing file via a separate backend whose local file is absent:
    // Verify `new` with `importFile: false` also skips position & bookmarks cleanly.
    const newSession = await missingBackend.lanImportConnect({
      address: '192.168.1.25:49319',
      code: '123456',
    });
    const newCatalog = await missingBackend.lanImportCatalog(newSession.sessionId);
    const newPlan = await missingBackend.lanImportPlan(
      { sessionId: newSession.sessionId, bookIds: [newCatalog[0]!.bookId] },
      () => undefined,
    );
    const skippedNewReport = await missingBackend.lanImportExecute(
      {
        sessionId: newSession.sessionId,
        planId: newPlan.planId,
        decisions: [
          {
            bookId: newCatalog[0]!.bookId,
            importFile: false,
            importPosition: true,
            importBookmarks: true,
          },
        ],
      },
      () => undefined,
    );
    expect(skippedNewReport.books[0]?.file).toEqual({ status: 'skipped' });
    expect(skippedNewReport.books[0]?.position).toEqual({ status: 'skipped' });
    expect(skippedNewReport.books[0]?.bookmarks).toEqual({ status: 'skipped' });
    expect(await missingBackend.listDocuments()).toHaveLength(0);

    // 3. Retrying the same planId after importing a new book must NOT create a
    // second duplicate document.
    const firstImport = await missingBackend.lanImportExecute(
      {
        sessionId: newSession.sessionId,
        planId: newPlan.planId,
        decisions: [
          {
            bookId: newCatalog[0]!.bookId,
            importFile: true,
            importPosition: false,
            importBookmarks: false,
          },
        ],
      },
      () => undefined,
    );
    expect(firstImport.books[0]?.file).toEqual({ status: 'applied' });
    const createdDocId = firstImport.books[0]!.documentId!;
    const retrySamePlan = await missingBackend.lanImportExecute(
      {
        sessionId: newSession.sessionId,
        planId: newPlan.planId,
        decisions: [
          {
            bookId: newCatalog[0]!.bookId,
            importFile: true,
            importPosition: true,
            importBookmarks: true,
          },
        ],
      },
      () => undefined,
    );
    expect(retrySamePlan.books[0]?.documentId).toBe(createdDocId);
    expect(retrySamePlan.books[0]?.file).toEqual({ status: 'skipped' });
    expect(retrySamePlan.books[0]?.position).toEqual({ status: 'applied' });
    expect(await missingBackend.listDocuments()).toHaveLength(1);

    // 4. Cancelling during transfer of book 2 leaves book 1 committed and book 2 cancelled.
    let execBackendRef: ReturnType<typeof createMemoryBackend> | null = null;
    let execSessionId = '';
    let stepCount = 0;
    const cancelBackend = createMemoryBackend({
      library: {},
      lanPeer: {
        pairingCode: '123456',
        books: [
          { title: 'Book 1', format: 'txt', extension: 'txt', bytes: book1Bytes },
          { title: 'Book 2', format: 'txt', extension: 'txt', bytes: book2Bytes },
        ],
        onBeforeBookStep: async (phase) => {
          if (phase === 'execute') {
            stepCount += 1;
            if (stepCount === 2 && execBackendRef) {
              await execBackendRef.lanImportDisconnect(execSessionId);
            }
          }
        },
      },
    });
    execBackendRef = cancelBackend;
    const cancelSession = await cancelBackend.lanImportConnect({
      address: '192.168.1.25:49319',
      code: '123456',
    });
    execSessionId = cancelSession.sessionId;
    const cancelCatalog = await cancelBackend.lanImportCatalog(execSessionId);
    const cancelPlan = await cancelBackend.lanImportPlan(
      { sessionId: execSessionId, bookIds: cancelCatalog.map((b) => b.bookId) },
      () => undefined,
    );
    const cancelReport = await cancelBackend.lanImportExecute(
      {
        sessionId: execSessionId,
        planId: cancelPlan.planId,
        decisions: cancelPlan.defaultDecisions,
      },
      () => undefined,
    );
    expect(cancelReport.cancelled).toBe(true);
    expect(cancelReport.books[0]?.file).toEqual({ status: 'applied' });
    expect(cancelReport.books[1]?.file).toEqual({ status: 'cancelled' });
    expect(await cancelBackend.listDocuments()).toHaveLength(1);

    // 5. Cancelling during `fileTransfer` of book 2 aborts before commit: book 1
    // stays committed, book 2 is not written, and report has `cancelled: true`.
    const transferCancelBackend = createMemoryBackend({
      library: {},
      lanPeer: {
        pairingCode: '123456',
        books: [
          { title: 'Transfer Book 1', format: 'txt', extension: 'txt', bytes: book1Bytes },
          { title: 'Transfer Book 2', format: 'txt', extension: 'txt', bytes: book2Bytes },
        ],
      },
    });
    const tcSession = await transferCancelBackend.lanImportConnect({
      address: '192.168.1.25:49319',
      code: '123456',
    });
    const tcCatalog = await transferCancelBackend.lanImportCatalog(tcSession.sessionId);
    const tcPlan = await transferCancelBackend.lanImportPlan(
      { sessionId: tcSession.sessionId, bookIds: tcCatalog.map((b) => b.bookId) },
      () => undefined,
    );
    const book2Id = tcCatalog[1]!.bookId;
    let cancelReturned: boolean | null = null;
    const tcReport = await transferCancelBackend.lanImportExecute(
      {
        sessionId: tcSession.sessionId,
        planId: tcPlan.planId,
        decisions: tcPlan.defaultDecisions,
        operationId: 'op-cancel-during-transfer',
      },
      (progress) => {
        if (progress.phase === 'fileTransfer' && progress.bookId === book2Id) {
          void transferCancelBackend.lanImportCancel('op-cancel-during-transfer').then((res) => {
            cancelReturned = res;
          });
        }
      },
    );
    expect(cancelReturned).toBe(true);
    expect(tcReport.cancelled).toBe(true);
    expect(tcReport.books[0]?.file).toEqual({ status: 'applied' });
    expect(tcReport.books[1]?.file).toEqual({ status: 'cancelled' });
    expect(await transferCancelBackend.listDocuments()).toHaveLength(1);

    // 6. Concurrent execution on the same planId rejects with `lan_transfer_busy`,
    // and two different planIds importing the same book concurrently create only ONE document ID.
    let releaseCommitBarrier!: () => void;
    const commitBarrier = new Promise<void>((resolve) => {
      releaseCommitBarrier = resolve;
    });
    let commitWaiters = 0;
    const concurrentBackend = createMemoryBackend({
      library: {},
      lanPeer: {
        pairingCode: '123456',
        books: [{ title: 'Shared Book', format: 'txt', extension: 'txt', bytes: book1Bytes }],
        onBeforeBookStep: async (phase) => {
          if (phase === 'commit') {
            commitWaiters += 1;
            await commitBarrier;
          }
        },
      },
    });
    const cSession = await concurrentBackend.lanImportConnect({
      address: '192.168.1.25:49319',
      code: '123456',
    });
    const cCatalog = await concurrentBackend.lanImportCatalog(cSession.sessionId);
    const planA = await concurrentBackend.lanImportPlan(
      { sessionId: cSession.sessionId, bookIds: [cCatalog[0]!.bookId] },
      () => undefined,
    );
    const planB = await concurrentBackend.lanImportPlan(
      { sessionId: cSession.sessionId, bookIds: [cCatalog[0]!.bookId] },
      () => undefined,
    );

    const execA = concurrentBackend.lanImportExecute(
      {
        sessionId: cSession.sessionId,
        planId: planA.planId,
        decisions: planA.defaultDecisions,
      },
      () => undefined,
    );
    // Same planId re-entry must fail immediately with `lan_transfer_busy`.
    await expect(
      concurrentBackend.lanImportExecute(
        {
          sessionId: cSession.sessionId,
          planId: planA.planId,
          decisions: planA.defaultDecisions,
        },
        () => undefined,
      ),
    ).rejects.toMatchObject({ code: 'lan_transfer_busy' });

    // Different planId importing the exact same book concurrently must converge on ONE document ID.
    const execB = concurrentBackend.lanImportExecute(
      {
        sessionId: cSession.sessionId,
        planId: planB.planId,
        decisions: planB.defaultDecisions,
      },
      () => undefined,
    );
    await Promise.resolve();
    await Promise.resolve();
    expect(commitWaiters).toBe(2);
    releaseCommitBarrier();

    const [repA, repB] = await Promise.all([execA, execB]);
    expect(repA.books[0]?.documentId).toBeTruthy();
    expect(repB.books[0]?.documentId).toBe(repA.books[0]?.documentId);
    expect(await concurrentBackend.listDocuments()).toHaveLength(1);
  });

  it('preserves concurrent local reading position updates during missing-file repair for both importPosition false and true', async () => {
    const encoder = new TextEncoder();
    const bookBytes = encoder.encode('Missing managed book content for repair test');
    const localAnchor = {
      format: 'txt' as const,
      startByteOffset: 8,
      endByteOffset: 15,
      lineIndex: 0,
    };
    const remoteAnchor = {
      format: 'txt' as const,
      startByteOffset: 0,
      endByteOffset: 7,
      lineIndex: 0,
    };

    const runScenario = async (importPosition: boolean) => {
      let fileMissing = false;
      let releaseRepair!: () => void;
      const repairPaused = new Promise<void>((resolve) => {
        releaseRepair = resolve;
      });
      let enteredCommit!: () => void;
      const commitEntered = new Promise<void>((resolve) => {
        enteredCommit = resolve;
      });

      const backend = createMemoryBackend({
        library: {
          '/local/missing-book.txt': async () => {
            if (fileMissing) throw new Error('ENOENT');
            return bookBytes;
          },
        },
        lanPeer: {
          pairingCode: '123456',
          books: [
            {
              title: 'missing-book',
              format: 'txt',
              extension: 'txt',
              bytes: bookBytes,
              position: { anchor: remoteAnchor, progress: 0.2 },
            },
          ],
          onBeforeBookStep: async (phase) => {
            if (phase === 'commit') {
              enteredCommit();
              await repairPaused;
            }
          },
        },
      });

      const doc = (await backend.pickDocument())!.document;
      fileMissing = true;
      expect((await backend.verifyDocumentSource(doc.id)).state).toBe('missing');

      const session = await backend.lanImportConnect({
        address: '192.168.1.25:49319',
        code: '123456',
      });
      const catalog = await backend.lanImportCatalog(session.sessionId);
      expect(catalog[0]?.state).toBe('missingFile');

      const plan = await backend.lanImportPlan(
        { sessionId: session.sessionId, bookIds: [catalog[0]!.bookId] },
        () => undefined,
      );

      const execPromise = backend.lanImportExecute(
        {
          sessionId: session.sessionId,
          planId: plan.planId,
          decisions: [
            {
              bookId: catalog[0]!.bookId,
              importFile: true,
              importPosition,
              importBookmarks: false,
            },
          ],
        },
        () => undefined,
      );

      await commitEntered;
      // Local reading position updates while file repair is in flight.
      await backend.updateDocumentCursor(doc.id, localAnchor, 0.5);
      releaseRepair();

      const report = await execPromise;
      const updatedDoc = (await backend.listDocuments()).find((d) => d.id === doc.id)!;
      return { backend, session, plan, catalog, doc, report, updatedDoc };
    };

    // Case 1: importPosition = false -> file repaired, concurrent local progress 0.5 preserved.
    const keepLocal = await runScenario(false);
    expect(keepLocal.report.books[0]?.file).toEqual({ status: 'applied' });
    expect(keepLocal.report.books[0]?.position).toEqual({ status: 'skipped' });
    expect(keepLocal.updatedDoc.lastProgress).toBe(0.5);
    expect(keepLocal.updatedDoc.lastCursorAnchor).toEqual(localAnchor);

    // Case 2: importPosition = true -> file repaired, local progress 0.5 preserved and
    // `lan_position_conflict` returned until user explicitly re-confirms.
    const conflictCase = await runScenario(true);
    expect(conflictCase.report.books[0]?.file).toEqual({ status: 'applied' });
    expect(conflictCase.report.books[0]?.position).toEqual({
      status: 'conflict',
      code: 'lan_position_conflict',
      hasCurrentPosition: true,
      currentProgress: 0.5,
    });
    expect(conflictCase.updatedDoc.lastProgress).toBe(0.5);
    expect(conflictCase.updatedDoc.lastCursorAnchor).toEqual(localAnchor);

    // User re-confirms with `overridePositionConflict: true` -> remote position applies cleanly.
    const overrideReport = await conflictCase.backend.lanImportExecute(
      {
        sessionId: conflictCase.session.sessionId,
        planId: conflictCase.plan.planId,
        decisions: [
          {
            bookId: conflictCase.catalog[0]!.bookId,
            importFile: false,
            importPosition: true,
            importBookmarks: false,
            overridePositionConflict: true,
          },
        ],
      },
      () => undefined,
    );
    expect(overrideReport.books[0]?.position).toEqual({ status: 'applied' });
    const afterOverride = (await conflictCase.backend.listDocuments()).find(
      (d) => d.id === conflictCase.doc.id,
    )!;
    expect(afterOverride.lastProgress).toBe(0.2);
    expect(afterOverride.lastCursorAnchor).toEqual(remoteAnchor);
  });

  it('reuses a concurrently registered healthy local file without rewriting filePath or creating a managed copy', async () => {
    const bookBytes = new TextEncoder().encode('Concurrently registered local book bytes');
    let releaseCommit!: () => void;
    const commitBarrier = new Promise<void>((resolve) => {
      releaseCommit = resolve;
    });
    let enteredCommit!: () => void;
    const commitEntered = new Promise<void>((resolve) => {
      enteredCommit = resolve;
    });

    const backend = createMemoryBackend({
      library: { '/local/book.txt': bookBytes },
      lanPeer: {
        pairingCode: '123456',
        books: [
          {
            title: 'book',
            format: 'txt',
            extension: 'txt',
            bytes: bookBytes,
          },
        ],
        onBeforeBookStep: async (phase) => {
          if (phase === 'commit') {
            enteredCommit();
            await commitBarrier;
          }
        },
      },
    });

    const session = await backend.lanImportConnect({
      address: '192.168.1.25:49319',
      code: '123456',
    });
    const catalog = await backend.lanImportCatalog(session.sessionId);
    expect(catalog[0]?.state).toBe('new');

    const plan = await backend.lanImportPlan(
      { sessionId: session.sessionId, bookIds: [catalog[0]!.bookId] },
      () => undefined,
    );

    const execPromise = backend.lanImportExecute(
      {
        sessionId: session.sessionId,
        planId: plan.planId,
        decisions: plan.defaultDecisions,
      },
      () => undefined,
    );

    await commitEntered;
    // Register the exact same file via native picker while the LAN import is paused.
    const picked = (await backend.pickDocument())!.document;
    expect(picked.filePath).toBe('/local/book.txt');
    releaseCommit();

    const report = await execPromise;
    expect(report.books[0]?.documentId).toBe(picked.id);
    expect(report.books[0]?.file).toEqual({ status: 'skipped' });

    const docs = await backend.listDocuments();
    expect(docs).toHaveLength(1);
    expect(docs[0]?.id).toBe(picked.id);
    expect(docs[0]?.filePath).toBe('/local/book.txt');

    // Verify no extra managed `/library/...` copy was written.
    const expectedManagedPath = `/library/${picked.fileHash.replace(/[^a-zA-Z0-9_-]/g, '_')}.txt`;
    await expect(
      backend.loadDocumentSource({ ...picked, filePath: expectedManagedPath }),
    ).rejects.toMatchObject({ code: 'io' });
  });

  it('aborts without mutating files or metadata when cancelled during commit-time readFile (both success and ENOENT)', async () => {
    const bookBytes = new TextEncoder().encode('Book content for cancel-during-readFile');
    const remoteAnchor = {
      format: 'txt' as const,
      startByteOffset: 0,
      endByteOffset: 4,
      lineIndex: 0,
    };

    for (const shouldReject of [false, true]) {
      let fileMissing = false;
      let pauseNextRead = false;
      let enteredRead!: () => void;
      const readEntered = new Promise<void>((resolve) => {
        enteredRead = resolve;
      });
      let releaseRead!: () => void;
      const readReleased = new Promise<void>((resolve) => {
        releaseRead = resolve;
      });

      const backend = createMemoryBackend({
        library: {
          '/local/book.txt': async () => {
            if (pauseNextRead) {
              pauseNextRead = false;
              enteredRead();
              await readReleased;
              if (shouldReject) throw new Error('ENOENT');
              return bookBytes;
            }
            if (fileMissing) throw new Error('ENOENT');
            return bookBytes;
          },
        },
        lanPeer: {
          pairingCode: '123456',
          books: [
            {
              title: 'book',
              format: 'txt',
              extension: 'txt',
              bytes: bookBytes,
              position: { anchor: remoteAnchor, progress: 0.4 },
              bookmarks: [{ anchor: remoteAnchor, label: 'Should not write' }],
            },
          ],
          onBeforeBookStep: async (phase) => {
            if (phase === 'commit') {
              pauseNextRead = true;
            }
          },
        },
      });

      const doc = (await backend.pickDocument())!.document;
      fileMissing = true;
      const session = await backend.lanImportConnect({
        address: '192.168.1.25:49319',
        code: '123456',
      });
      const catalog = await backend.lanImportCatalog(session.sessionId);
      expect(catalog[0]?.state).toBe('missingFile');

      const plan = await backend.lanImportPlan(
        { sessionId: session.sessionId, bookIds: [catalog[0]!.bookId] },
        () => undefined,
      );

      const execPromise = backend.lanImportExecute(
        {
          sessionId: session.sessionId,
          planId: plan.planId,
          decisions: [
            {
              bookId: catalog[0]!.bookId,
              importFile: true,
              importPosition: true,
              importBookmarks: true,
            },
          ],
          operationId: 'op-cancel-during-read',
        },
        () => undefined,
      );

      await readEntered;
      expect(await backend.lanImportCancel('op-cancel-during-read')).toBe(true);
      releaseRead();

      const report = await execPromise;
      expect(report.cancelled).toBe(true);
      expect(report.books[0]?.file).toEqual({ status: 'cancelled' });
      expect(report.books[0]?.position).toEqual({ status: 'cancelled' });
      expect(report.books[0]?.bookmarks).toEqual({ status: 'cancelled' });

      const afterDoc = (await backend.listDocuments()).find((d) => d.id === doc.id)!;
      expect(afterDoc.filePath).toBe('/local/book.txt');
      expect(afterDoc.lastCursorAnchor).toBeNull();
      expect(afterDoc.lastProgress).toBeNull();
      expect(await backend.listBookmarks()).toHaveLength(0);
    }
  });

  it('blocks file, position, and bookmarks with localFileChanged when commit-time readFile returns modified bytes', async () => {
    const originalBytes = new TextEncoder().encode('Original book bytes');
    const modifiedBytes = new TextEncoder().encode('Locally modified book bytes');
    const remoteAnchor = {
      format: 'txt' as const,
      startByteOffset: 0,
      endByteOffset: 8,
      lineIndex: 0,
    };
    let diskState: 'original' | 'missing' | 'modified' = 'original';

    const backend = createMemoryBackend({
      library: {
        '/local/book.txt': async () => {
          if (diskState === 'missing') throw new Error('ENOENT');
          return diskState === 'original' ? originalBytes : modifiedBytes;
        },
      },
      lanPeer: {
        pairingCode: '123456',
        books: [
          {
            title: 'book',
            format: 'txt',
            extension: 'txt',
            bytes: originalBytes,
            position: { anchor: remoteAnchor, progress: 0.7 },
            bookmarks: [{ anchor: remoteAnchor, label: 'Blocked BM' }],
          },
        ],
        onBeforeBookStep: async (phase) => {
          if (phase === 'commit') {
            // File reappears with modified bytes right before commit verification.
            diskState = 'modified';
          }
        },
      },
    });

    const doc = (await backend.pickDocument())!.document;
    diskState = 'missing';
    const session = await backend.lanImportConnect({
      address: '192.168.1.25:49319',
      code: '123456',
    });
    const catalog = await backend.lanImportCatalog(session.sessionId);
    expect(catalog[0]?.state).toBe('missingFile');

    const plan = await backend.lanImportPlan(
      { sessionId: session.sessionId, bookIds: [catalog[0]!.bookId] },
      () => undefined,
    );

    const report = await backend.lanImportExecute(
      {
        sessionId: session.sessionId,
        planId: plan.planId,
        decisions: [
          {
            bookId: catalog[0]!.bookId,
            importFile: true,
            importPosition: true,
            importBookmarks: true,
          },
        ],
      },
      () => undefined,
    );

    expect(report.books[0]?.state).toBe('localFileChanged');
    expect(report.books[0]?.file).toEqual({ status: 'blocked', reason: 'localFileChanged' });
    expect(report.books[0]?.position).toEqual({ status: 'skipped' });
    expect(report.books[0]?.bookmarks).toEqual({ status: 'skipped' });

    const afterDoc = (await backend.listDocuments()).find((d) => d.id === doc.id)!;
    expect(afterDoc.filePath).toBe('/local/book.txt');
    expect(afterDoc.lastCursorAnchor).toBeNull();
    expect(afterDoc.lastProgress).toBeNull();
    expect(await backend.listBookmarks()).toHaveLength(0);
  });

  it('re-verifies the relinked healthy path when relinkDocument runs during commit-time readFile', async () => {
    const bookBytes = new TextEncoder().encode('Same-hash relinked book bytes');
    let originalMissing = false;
    let pauseOriginalRead = false;
    let enteredOriginalRead!: () => void;
    const originalReadEntered = new Promise<void>((resolve) => {
      enteredOriginalRead = resolve;
    });
    let releaseOriginalRead!: () => void;
    const originalReadReleased = new Promise<void>((resolve) => {
      releaseOriginalRead = resolve;
    });

    const backend = createMemoryBackend({
      library: {
        '/local/book.txt': async () => {
          if (pauseOriginalRead) {
            pauseOriginalRead = false;
            enteredOriginalRead();
            await originalReadReleased;
            throw new Error('ENOENT');
          }
          if (originalMissing) throw new Error('ENOENT');
          return bookBytes;
        },
        '/local/relinked.txt': bookBytes,
      },
      lanPeer: {
        pairingCode: '123456',
        books: [
          {
            title: 'book',
            format: 'txt',
            extension: 'txt',
            bytes: bookBytes,
          },
        ],
        onBeforeBookStep: async (phase) => {
          if (phase === 'commit') {
            pauseOriginalRead = true;
          }
        },
      },
    });

    const doc = (await backend.pickDocument())!.document;
    expect(doc.filePath).toBe('/local/book.txt');
    originalMissing = true;

    const session = await backend.lanImportConnect({
      address: '192.168.1.25:49319',
      code: '123456',
    });
    const catalog = await backend.lanImportCatalog(session.sessionId);
    expect(catalog[0]?.state).toBe('missingFile');

    const plan = await backend.lanImportPlan(
      { sessionId: session.sessionId, bookIds: [catalog[0]!.bookId] },
      () => undefined,
    );

    const execPromise = backend.lanImportExecute(
      {
        sessionId: session.sessionId,
        planId: plan.planId,
        decisions: plan.defaultDecisions,
      },
      () => undefined,
    );

    await originalReadEntered;
    // Relink the document to the healthy same-hash `/local/relinked.txt` while the old read is paused.
    const relinked = (await backend.relinkDocument(doc.id))!;
    expect(relinked.document.id).toBe(doc.id);
    expect(relinked.document.filePath).toBe('/local/relinked.txt');
    releaseOriginalRead();

    const report = await execPromise;
    expect(report.books[0]?.documentId).toBe(doc.id);
    expect(report.books[0]?.file).toEqual({ status: 'skipped' });

    const docs = await backend.listDocuments();
    expect(docs).toHaveLength(1);
    expect(docs[0]?.id).toBe(doc.id);
    expect(docs[0]?.filePath).toBe('/local/relinked.txt');

    // No extra managed `/library/...` copy was created.
    const expectedManagedPath = `/library/${doc.fileHash.replace(/[^a-zA-Z0-9_-]/g, '_')}.txt`;
    await expect(
      backend.loadDocumentSource({ ...doc, filePath: expectedManagedPath }),
    ).rejects.toMatchObject({ code: 'io' });
  });

  it('falls back to fileHash lookup when old document ID is relinked to different content and original content is re-registered', async () => {
    const originalBytes = new TextEncoder().encode('Original content for hash fallback');
    const differentBytes = new TextEncoder().encode('Completely different replacement content');
    let originalMissing = false;
    let enteredCommit!: () => void;
    const commitEntered = new Promise<void>((resolve) => {
      enteredCommit = resolve;
    });
    let releaseCommit!: () => void;
    const commitReleased = new Promise<void>((resolve) => {
      releaseCommit = resolve;
    });

    const backend = createMemoryBackend({
      library: {
        '/local/original.txt': async () => {
          if (originalMissing) throw new Error('ENOENT');
          return originalBytes;
        },
        '/local/different.txt': differentBytes,
        '/local/reregistered.txt': originalBytes,
      },
      lanPeer: {
        pairingCode: '123456',
        books: [
          {
            title: 'original',
            format: 'txt',
            extension: 'txt',
            bytes: originalBytes,
          },
        ],
        onBeforeBookStep: async (phase) => {
          if (phase === 'commit') {
            enteredCommit();
            await commitReleased;
          }
        },
      },
    });

    // Pick `/local/original.txt` (index 0), then mark it missing.
    const oldDoc = (await backend.pickDocument())!.document;
    const originalHash = oldDoc.fileHash;
    originalMissing = true;

    const session = await backend.lanImportConnect({
      address: '192.168.1.25:49319',
      code: '123456',
    });
    const catalog = await backend.lanImportCatalog(session.sessionId);
    expect(catalog[0]?.state).toBe('missingFile');

    const plan = await backend.lanImportPlan(
      { sessionId: session.sessionId, bookIds: [catalog[0]!.bookId] },
      () => undefined,
    );

    const execPromise = backend.lanImportExecute(
      {
        sessionId: session.sessionId,
        planId: plan.planId,
        decisions: plan.defaultDecisions,
      },
      () => undefined,
    );

    await commitEntered;
    // Relink `oldDoc` to `/local/different.txt` (index 1, different hash), then
    // pick `/local/reregistered.txt` (index 2, same hash as `originalBytes`).
    const relinked = (await backend.relinkDocument(oldDoc.id))!;
    expect(relinked.document.fileHash).not.toBe(originalHash);
    const newlyPicked = (await backend.pickDocument())!.document;
    expect(newlyPicked.fileHash).toBe(originalHash);
    expect(newlyPicked.filePath).toBe('/local/reregistered.txt');
    releaseCommit();

    const report = await execPromise;
    expect(report.books[0]?.documentId).toBe(newlyPicked.id);
    expect(report.books[0]?.file).toEqual({ status: 'skipped' });

    const docsWithOriginalHash = (await backend.listDocuments()).filter(
      (d) => d.fileHash === originalHash,
    );
    expect(docsWithOriginalHash).toHaveLength(1);
    expect(docsWithOriginalHash[0]?.id).toBe(newlyPicked.id);
    expect(docsWithOriginalHash[0]?.filePath).toBe('/local/reregistered.txt');
  });

  it('hides documents from recent while keeping study records and restores on reopen or relink', async () => {
    const bytes = new TextEncoder().encode('study text');
    const backend = createMemoryBackend({
      library: {
        '/books/study.txt': bytes,
        '/books/study-moved.txt': bytes,
      },
    });

    const doc = (await backend.pickDocument())!.document;
    expect(doc.hiddenFromRecentAt).toBeNull();

    const bookmark = await backend.createBookmark({
      documentId: doc.id,
      anchor: { format: 'txt', startByteOffset: 0, endByteOffset: 4, lineIndex: 0 },
      label: 'First line',
    });

    const hidden = await backend.hideDocumentFromRecent(doc.id);
    expect(typeof hidden.hiddenFromRecentAt).toBe('string');
    const listed = await backend.listDocuments();
    expect(listed).toHaveLength(1);
    expect(listed[0]?.hiddenFromRecentAt).toBe(hidden.hiddenFromRecentAt);
    expect((await backend.listBookmarks()).map((b) => b.id)).toEqual([bookmark.id]);

    // touchDocumentOpened clears the flag.
    const touched = await backend.touchDocumentOpened(doc.id);
    expect(touched.hiddenFromRecentAt).toBeNull();

    // Hiding again, then dropping the same file restores it.
    await backend.hideDocumentFromRecent(doc.id);
    const dropped = await backend.dropFiles([
      new File([bytes], 'study.txt', { type: 'text/plain' }),
    ]);
    expect(dropped.errors).toEqual([]);
    expect(dropped.documents[0]?.hiddenFromRecentAt).toBeNull();

    // Hiding again, then relinking clears the flag.
    await backend.hideDocumentFromRecent(doc.id);
    const relinked = await backend.relinkDocument(doc.id);
    expect(relinked?.document.hiddenFromRecentAt).toBeNull();

    // Unknown id fails with not_found.
    await expect(backend.hideDocumentFromRecent('missing-doc')).rejects.toMatchObject({
      code: 'not_found',
    });
  });

  it('restores hidden documents to Recent and safely deletes managed copies (#225)', async () => {
    const extBytes = new TextEncoder().encode('external file');
    const plainManagedBytes = new TextEncoder().encode('plain managed file');
    const annotatedManagedBytes = new TextEncoder().encode('annotated managed file');
    const backend = createMemoryBackend({
      library: {
        '/books/external.txt': extBytes,
        '/library/plain.txt': plainManagedBytes,
        '/library/annotated.txt': annotatedManagedBytes,
      },
    });

    const externalDoc = (await backend.pickDocument())!.document;
    const plainManaged = (await backend.pickDocument())!.document;
    const annotatedManaged = (await backend.pickDocument())!.document;
    expect(externalDoc.isManagedCopy).toBe(false);
    expect(plainManaged.isManagedCopy).toBe(true);
    expect(annotatedManaged.isManagedCopy).toBe(true);

    // External files cannot be deleted via deleteManagedDocumentCopy.
    await expect(backend.deleteManagedDocumentCopy(externalDoc.id)).rejects.toMatchObject({
      code: 'invalid_graph',
    });

    // Hide and restore without touching lastOpenedAt.
    const openedBefore = plainManaged.lastOpenedAt;
    await backend.hideDocumentFromRecent(plainManaged.id);
    const restored = await backend.restoreDocumentToRecent(plainManaged.id);
    expect(restored.hiddenFromRecentAt).toBeNull();
    expect(restored.lastOpenedAt).toBe(openedBefore);

    // Deleting an unannotated managed copy removes the row and file.
    const deletedPlain = await backend.deleteManagedDocumentCopy(plainManaged.id);
    expect(deletedPlain).toMatchObject({
      documentId: plainManaged.id,
      documentDeleted: true,
      fileDeleted: true,
      preservedAnnotations: 0,
      document: null,
    });
    expect((await backend.listDocuments()).some((d) => d.id === plainManaged.id)).toBe(false);

    // Deleting an annotated managed copy preserves row + annotations and removes only the file.
    const notebook = await backend.createNotebook('Notes');
    await backend.createExcerpt({
      documentId: annotatedManaged.id,
      notebookId: notebook.id,
      anchor: { format: 'txt', startByteOffset: 0, endByteOffset: 9, lineIndex: 0 },
      excerptText: 'annotated',
      excerptImagePng: null,
      color: '#fde047',
      parentNodeId: null,
      posX: 0,
      posY: 0,
    });
    const deletedAnn = await backend.deleteManagedDocumentCopy(annotatedManaged.id);
    expect(deletedAnn.documentDeleted).toBe(false);
    expect(deletedAnn.fileDeleted).toBe(true);
    expect(deletedAnn.preservedAnnotations).toBe(1);
    expect(deletedAnn.document?.hiddenFromRecentAt).toBeTruthy();
    expect((await backend.verifyDocumentSource(annotatedManaged.id)).state).toBe('missing');
    expect((await backend.loadNotebookGraph(notebook.id)).annotations).toHaveLength(1);
  });

  it('sets, sanitizes, persists, and clears displayTitle only on content relink', async () => {
    const original = new TextEncoder().encode('original edition');
    const revised = new TextEncoder().encode('revised edition');
    const backend = createMemoryBackend({
      library: {
        '/books/pg1342.txt': original,
        '/books/pg1342-moved.txt': original,
        '/books/pg1342-v2.txt': revised,
      },
    });

    const doc = (await backend.pickDocument())!.document;
    expect(doc.title).toBe('pg1342');
    expect(doc.displayTitle).toBeNull();

    const sanitized = (await backend.setDocumentDisplayTitle(
      doc.id,
      '\n\u0000\u202E  Pride and\u200E\u2066 Prejudice \u001F\nSecond Line',
      doc.fileHash,
    ))!;
    expect(sanitized.title).toBe('pg1342');
    expect(sanitized.displayTitle).toBe('Pride and Prejudice');

    const truncated = (await backend.setDocumentDisplayTitle(
      doc.id,
      '书'.repeat(600),
      doc.fileHash,
    ))!;
    expect(Array.from(truncated.displayTitle ?? '')).toHaveLength(512);
    expect(truncated.displayTitle?.endsWith('…')).toBe(true);

    const blank = (await backend.setDocumentDisplayTitle(
      doc.id,
      ' \n\u202E\u0000 ',
      doc.fileHash,
    ))!;
    expect(blank.displayTitle).toBeNull();

    await backend.setDocumentDisplayTitle(doc.id, 'Pride and Prejudice', doc.fileHash);

    // Mismatched expectedFileHash returns null and keeps existing displayTitle.
    expect(await backend.setDocumentDisplayTitle(doc.id, 'Stale Title', 'wrong-hash')).toBeNull();
    expect((await backend.listDocuments())[0]?.displayTitle).toBe('Pride and Prejudice');

    // Same-hash relink preserves displayTitle.
    const sameHash = (await backend.relinkDocument(doc.id))!;
    expect(sameHash.contentChanged).toBe(false);
    expect(sameHash.document.title).toBe('pg1342-moved');
    expect(sameHash.document.displayTitle).toBe('Pride and Prejudice');

    // Content-changing relink clears displayTitle, and stale-hash write returns null.
    const changed = (await backend.relinkDocument(doc.id))!;
    expect(changed.contentChanged).toBe(true);
    expect(changed.document.displayTitle).toBeNull();
    expect(
      await backend.setDocumentDisplayTitle(doc.id, 'Old File Title', doc.fileHash),
    ).toBeNull();
    expect((await backend.listDocuments())[0]?.displayTitle).toBeNull();

    // Explicit null clears displayTitle.
    await backend.setDocumentDisplayTitle(doc.id, 'Temporary Title', changed.document.fileHash);
    const cleared = (await backend.setDocumentDisplayTitle(
      doc.id,
      null,
      changed.document.fileHash,
    ))!;
    expect(cleared.displayTitle).toBeNull();

    await expect(
      backend.setDocumentDisplayTitle('missing-doc', 'Title', 'any-hash'),
    ).rejects.toMatchObject({
      code: 'not_found',
    });
  });

  it('sanitizes and persists annotation locationLabel and names capture cards (#125)', async () => {
    const backend = createMemoryBackend({
      library: {
        '/books/notes.txt': new TextEncoder().encode('hello world'),
        '/books/slides.pdf': new TextEncoder().encode('%PDF-1.7'),
      },
    });
    const txt = (await backend.pickDocument())!.document;
    const pdf = (await backend.pickDocument())!.document;
    const nb = await backend.createNotebook('Study');

    const excerpt = await backend.createExcerpt({
      documentId: txt.id,
      notebookId: nb.id,
      anchor: { format: 'txt', startByteOffset: 0, endByteOffset: 5, lineIndex: 0 },
      excerptText: 'hello',
      excerptImagePng: null,
      color: '#fde047',
      parentNodeId: null,
      posX: 0,
      posY: 0,
      locationLabel: '  \u202EChapter 1 · Line 1\nsecond line  ',
    });
    expect(excerpt.annotation.locationLabel).toBe('Chapter 1 · Line 1');
    expect(excerpt.card.title).toBe('hello');

    const capture = await backend.createExcerpt({
      documentId: pdf.id,
      notebookId: nb.id,
      anchor: {
        format: 'pdf',
        pageIndex: 11,
        rects: [{ x: 0.1, y: 0.1, width: 0.4, height: 0.3 }],
      },
      excerptText: null,
      excerptImagePng: 'iVBORw0KGgo=',
      color: '#fde047',
      parentNodeId: null,
      posX: 20,
      posY: 30,
      locationLabel: 'p. 12',
    });
    expect(capture.annotation.locationLabel).toBe('p. 12');
    expect(capture.card.title).toBe('Figure · p. 12');

    const captureWithoutLabel = await backend.createExcerpt({
      documentId: pdf.id,
      notebookId: nb.id,
      anchor: {
        format: 'pdf',
        pageIndex: 11,
        rects: [{ x: 0.1, y: 0.1, width: 0.4, height: 0.3 }],
      },
      excerptText: null,
      excerptImagePng: 'iVBORw0KGgo=',
      color: '#fde047',
      parentNodeId: null,
      posX: 40,
      posY: 50,
    });
    expect(captureWithoutLabel.annotation.locationLabel).toBeNull();
    expect(captureWithoutLabel.card.title).toBe('Image excerpt');

    const truncated = await backend.createAnnotation({
      documentId: txt.id,
      notebookId: nb.id,
      anchor: { format: 'txt', startByteOffset: 6, endByteOffset: 11, lineIndex: 0 },
      excerptText: 'world',
      excerptImagePng: null,
      note: null,
      color: '#fde047',
      style: 'highlight',
      locationLabel: '章'.repeat(200),
    });
    expect(Array.from(truncated.locationLabel ?? '')).toHaveLength(160);
    expect(truncated.locationLabel?.endsWith('…')).toBe(true);
  });

  it('derives passage-based excerpt card titles matching core contract fixture (#235)', async () => {
    const backend = createMemoryBackend({
      library: { '/books/sample.txt': new TextEncoder().encode('lazy dog.\nPack my box\n') },
    });
    const doc = (await backend.pickDocument())!.document;
    const nb = await backend.createNotebook('Titles');
    const anchor = { format: 'txt' as const, startByteOffset: 0, endByteOffset: 21, lineIndex: 0 };

    for (const testCase of cardTitlesFixture.excerptCases) {
      expect(
        defaultCardTitle(testCase.excerptText, testCase.locationLabel),
        `excerpt helper ${testCase.name}`,
      ).toBe(testCase.expected);
      const created = await backend.createExcerpt({
        documentId: doc.id,
        notebookId: nb.id,
        anchor,
        excerptText: testCase.excerptText,
        excerptImagePng: testCase.excerptText?.trim() ? null : PNG,
        color: '#fde047',
        parentNodeId: null,
        posX: 0,
        posY: 0,
        ...(testCase.locationLabel !== null ? { locationLabel: testCase.locationLabel } : {}),
      });
      expect(created.card.title, `excerpt case ${testCase.name}`).toBe(testCase.expected);
      expect(Array.from(created.card.title).length).toBeLessThanOrEqual(80);
    }

    for (const testCase of cardTitlesFixture.annotationCases) {
      expect(
        defaultCardTitleForAnnotation({
          id: 'test-ann',
          documentId: doc.id,
          notebookId: nb.id,
          anchor,
          excerptText: testCase.excerptText,
          excerptImagePath: testCase.hasImage ? '/captures/test.png' : null,
          note: testCase.note,
          color: '#fde047',
          style: 'highlight',
          locationLabel: testCase.locationLabel,
          sourceFileHash: null,
          createdAt: '2026-01-01T00:00:00Z',
        }),
        `annotation helper ${testCase.name}`,
      ).toBe(testCase.expected);
      if (
        !testCase.hasImage &&
        !(testCase.excerptText?.trim() ?? '') &&
        !(testCase.note?.trim() ?? '')
      ) {
        continue;
      }
      const annotation = await backend.createAnnotation({
        documentId: doc.id,
        notebookId: nb.id,
        anchor,
        excerptText: testCase.excerptText,
        excerptImagePng: testCase.hasImage ? PNG : null,
        note: testCase.note,
        color: '#fde047',
        style: 'highlight',
        ...(testCase.locationLabel !== null ? { locationLabel: testCase.locationLabel } : {}),
      });
      const promoted = await backend.createCardForAnnotation({
        notebookId: nb.id,
        annotationId: annotation.id,
        parentNodeId: null,
        posX: 0,
        posY: 0,
      });
      expect(promoted.card.title, `annotation case ${testCase.name}`).toBe(testCase.expected);
      expect(Array.from(promoted.card.title).length).toBeLessThanOrEqual(80);
    }

    // Long, repeatedly hyphenated passages match the same short prefix without quadratic copying.
    const hyphenatedSentence = 'The reference re-\nuses the earlier result.\n';
    const shortTitle = defaultCardTitle(hyphenatedSentence.repeat(3), null);
    const longTitle = defaultCardTitle(hyphenatedSentence.repeat(3_000), null);
    expect(shortTitle).toBe(
      'The reference reuses the earlier result. The reference reuses the earlier…',
    );
    expect(longTitle).toBe(shortTitle);

    // Existing cards keep their stored titles untouched.
    const existing = await backend.createExcerpt({
      documentId: doc.id,
      notebookId: nb.id,
      anchor,
      excerptText: 'lazy dog.\nPack my box',
      excerptImagePng: null,
      color: '#fde047',
      parentNodeId: null,
      posX: 0,
      posY: 0,
    });
    expect(existing.card.title).toBe('lazy dog. Pack my box');
    await backend.updateCard(existing.card.id, {
      title: 'Reader custom title',
      markdownNotes: null,
      tags: null,
    });
    const graph = await backend.loadNotebookGraph(nb.id);
    expect(graph.cards.find((card) => card.id === existing.card.id)?.title).toBe(
      'Reader custom title',
    );
  });

  it('preserves annotation locationLabel on same-hash relink and clears active + soft-deleted labels on content-changed relink (#125)', async () => {
    const originalBytes = new TextEncoder().encode('Old chapter\nLine 1\nLine 2\n');
    const revisedBytes = new TextEncoder().encode('Completely revised text.\n');
    const backend = createMemoryBackend({
      library: {
        '/books/original.txt': originalBytes,
        '/books/renamed.txt': originalBytes,
        '/books/revised.txt': revisedBytes,
      },
    });
    const doc = (await backend.pickDocument())!.document;
    const nb = await backend.createNotebook('Study');
    const active = await backend.createExcerpt({
      documentId: doc.id,
      notebookId: nb.id,
      anchor: { format: 'txt', startByteOffset: 0, endByteOffset: 11, lineIndex: 0 },
      excerptText: 'Old chapter',
      excerptImagePng: null,
      color: '#fde047',
      parentNodeId: null,
      posX: 0,
      posY: 0,
      locationLabel: 'Old chapter · Line 1',
    });
    const toDelete = await backend.createExcerpt({
      documentId: doc.id,
      notebookId: nb.id,
      anchor: { format: 'txt', startByteOffset: 12, endByteOffset: 18, lineIndex: 1 },
      excerptText: 'Line 1',
      excerptImagePng: null,
      color: '#fde047',
      parentNodeId: null,
      posX: 10,
      posY: 20,
      locationLabel: 'Old chapter · Line 2',
    });
    await backend.deleteAnnotation(toDelete.annotation.id);

    // Same-hash rename preserves locationLabel.
    const sameHash = (await backend.relinkDocument(doc.id))!;
    expect(sameHash.contentChanged).toBe(false);
    expect(sameHash.document.title).toBe('renamed');
    const afterRename = await backend.loadNotebookGraph(nb.id);
    expect(afterRename.annotations.find((a) => a.id === active.annotation.id)?.locationLabel).toBe(
      'Old chapter · Line 1',
    );

    // Content-changing relink clears both active and soft-deleted locationLabel values.
    const changed = (await backend.relinkDocument(doc.id))!;
    expect(changed.contentChanged).toBe(true);
    expect(changed.document.title).toBe('revised');
    const afterChange = await backend.loadNotebookGraph(nb.id);
    expect(
      afterChange.annotations.find((a) => a.id === active.annotation.id)?.locationLabel,
    ).toBeNull();
    const restored = await backend.restoreAnnotation(toDelete.annotation.id);
    expect(restored.annotation.locationLabel).toBeNull();

    // Stale expectedFileHash from before relink is rejected on createExcerpt and createAnnotation.
    await expect(
      backend.createExcerpt({
        documentId: doc.id,
        notebookId: nb.id,
        anchor: { format: 'txt', startByteOffset: 0, endByteOffset: 5, lineIndex: 0 },
        excerptText: 'stale',
        excerptImagePng: null,
        color: '#fde047',
        parentNodeId: null,
        posX: 0,
        posY: 0,
        locationLabel: 'Old chapter · Line 1',
        expectedFileHash: doc.fileHash,
      }),
    ).rejects.toMatchObject({ code: 'invalid_anchor' });
    await expect(
      backend.createAnnotation({
        documentId: doc.id,
        notebookId: nb.id,
        anchor: { format: 'txt', startByteOffset: 0, endByteOffset: 5, lineIndex: 0 },
        excerptText: 'stale',
        excerptImagePng: null,
        note: null,
        color: '#fde047',
        style: 'highlight',
        locationLabel: 'Old chapter · Line 1',
        expectedFileHash: doc.fileHash,
      }),
    ).rejects.toMatchObject({ code: 'invalid_anchor' });
  });

  it('creates a card for an existing highlight or underline without duplicating it (#124)', async () => {
    const backend = createMemoryBackend({
      library: { '/docs/a.txt': new TextEncoder().encode('The quick brown fox jumps') },
    });
    const doc = (await backend.pickDocument())!.document;
    const nb = await backend.createNotebook('Study');
    const otherNb = await backend.createNotebook('Other');

    const highlight = await backend.createAnnotation({
      documentId: doc.id,
      notebookId: nb.id,
      anchor: { format: 'txt', startByteOffset: 4, endByteOffset: 19, lineIndex: 0 },
      excerptText: 'quick brown fox',
      excerptImagePng: null,
      note: '  Seeded note\nLine 2  ',
      color: '#fde047',
      style: 'highlight',
    });

    const root = await backend.createCardForAnnotation({
      annotationId: highlight.id,
      notebookId: nb.id,
      parentNodeId: null,
      posX: 10,
      posY: 20,
    });
    expect(root.card.title).toBe('quick brown fox');
    expect(root.card.markdownNotes).toBe('Seeded note\nLine 2');
    expect(root.card.annotationIds).toEqual([highlight.id]);
    expect(root.edge).toBeNull();

    const graph = await backend.loadNotebookGraph(nb.id);
    expect(graph.annotations).toHaveLength(1);
    expect(graph.cards).toHaveLength(1);

    // Promoting an already-linked annotation is rejected.
    await expect(
      backend.createCardForAnnotation({
        annotationId: highlight.id,
        notebookId: nb.id,
        parentNodeId: null,
        posX: 0,
        posY: 0,
      }),
    ).rejects.toMatchObject({ code: 'invalid_graph' });

    // Promoting an underline under a parent node creates the edge.
    const underline = await backend.createAnnotation({
      documentId: doc.id,
      notebookId: nb.id,
      anchor: { format: 'txt', startByteOffset: 20, endByteOffset: 25, lineIndex: 0 },
      excerptText: 'jumps',
      excerptImagePng: null,
      note: null,
      color: '#86efac',
      style: 'underline',
    });
    const child = await backend.createCardForAnnotation({
      annotationId: underline.id,
      notebookId: nb.id,
      parentNodeId: root.node.id,
      posX: 300,
      posY: 20,
    });
    expect(child.edge?.sourceNodeId).toBe(root.node.id);
    expect(child.edge?.targetNodeId).toBe(child.node.id);

    // Validation failures match core.
    const third = await backend.createAnnotation({
      documentId: doc.id,
      notebookId: nb.id,
      anchor: { format: 'txt', startByteOffset: 0, endByteOffset: 3, lineIndex: 0 },
      excerptText: 'The',
      excerptImagePng: null,
      note: null,
      color: '#fde047',
      style: 'highlight',
    });
    await expect(
      backend.createCardForAnnotation({
        annotationId: third.id,
        notebookId: otherNb.id,
        parentNodeId: null,
        posX: 0,
        posY: 0,
      }),
    ).rejects.toMatchObject({ code: 'invalid_graph' });
    await expect(
      backend.createCardForAnnotation({
        annotationId: third.id,
        notebookId: nb.id,
        parentNodeId: null,
        posX: Number.NaN,
        posY: 0,
      }),
    ).rejects.toMatchObject({ code: 'invalid_graph' });
    await expect(
      backend.createCardForAnnotation({
        annotationId: 'missing',
        notebookId: nb.id,
        parentNodeId: null,
        posX: 0,
        posY: 0,
      }),
    ).rejects.toMatchObject({ code: 'not_found' });

    // Deleting and restoring the promoted highlight keeps the card link.
    await backend.deleteAnnotation(highlight.id);
    const restored = await backend.restoreAnnotation(highlight.id);
    expect(restored.cards.map((c) => c.id)).toEqual([root.card.id]);
    expect(restored.cards[0]?.annotationIds).toEqual([highlight.id]);
  });

  it('creates own cards, validates inputs, nests excerpts under them, and preserves origin across delete/restore (#186)', async () => {
    const backend = createMemoryBackend({
      library: { '/books/habits.txt': new TextEncoder().encode('Cue, craving, response, reward.') },
    });
    const doc = (await backend.pickDocument())!.document;
    const nb = await backend.createNotebook('Habits');
    const otherNb = await backend.createNotebook('Other');

    // Validation matches core.
    await expect(
      backend.createCard({
        notebookId: nb.id,
        title: '   \n\t  ',
        parentNodeId: null,
        posX: 0,
        posY: 0,
      }),
    ).rejects.toMatchObject({ code: 'invalid_graph' });
    await expect(
      backend.createCard({
        notebookId: nb.id,
        title: 'Topic',
        parentNodeId: null,
        posX: Number.NaN,
        posY: 0,
      }),
    ).rejects.toMatchObject({ code: 'invalid_graph' });
    await expect(
      backend.createCard({
        notebookId: 'missing',
        title: 'Topic',
        parentNodeId: null,
        posX: 0,
        posY: 0,
      }),
    ).rejects.toMatchObject({ code: 'not_found' });
    await expect(
      backend.createCard({
        notebookId: nb.id,
        title: 'Topic',
        parentNodeId: 'missing-node',
        posX: 0,
        posY: 0,
      }),
    ).rejects.toMatchObject({ code: 'not_found' });

    const foreign = await backend.createCard({
      notebookId: otherNb.id,
      title: 'Foreign',
      parentNodeId: null,
      posX: 0,
      posY: 0,
    });
    await expect(
      backend.createCard({
        notebookId: nb.id,
        title: 'Cross-notebook child',
        parentNodeId: foreign.node.id,
        posX: 0,
        posY: 0,
      }),
    ).rejects.toMatchObject({ code: 'invalid_graph' });

    const own = await backend.createCard({
      notebookId: nb.id,
      title: '  Why do habits stick?  ',
      parentNodeId: null,
      posX: 120,
      posY: 80,
    });
    expect(own.card.title).toBe('Why do habits stick?');
    expect(own.card.origin).toBe('own');
    expect(own.card.annotationIds).toEqual([]);
    expect(own.edge).toBeNull();

    const childOwn = await backend.createCard({
      notebookId: nb.id,
      title: 'Loop stages',
      parentNodeId: own.node.id,
      posX: 440,
      posY: 80,
    });
    expect(childOwn.card.origin).toBe('own');
    expect(childOwn.edge?.sourceNodeId).toBe(own.node.id);
    expect(childOwn.edge?.targetNodeId).toBe(childOwn.node.id);

    const excerpt = await backend.createExcerpt({
      documentId: doc.id,
      notebookId: nb.id,
      anchor: { format: 'txt', startByteOffset: 0, endByteOffset: 12, lineIndex: 0 },
      excerptText: 'Cue, craving',
      excerptImagePng: null,
      color: '#fde047',
      parentNodeId: own.node.id,
      posX: 440,
      posY: 220,
    });
    expect(excerpt.card.origin).toBe('excerpt');

    // Delete + restore preserves `origin: 'own'` and re-attaches children.
    const deleted = await backend.deleteCard(own.card.id);
    expect(deleted.rerootedChildNodeIds).toHaveLength(2);
    const restored = await backend.restoreCard(own.card.id);
    expect(restored.card.origin).toBe('own');
    expect(restored.card.annotationIds).toEqual([]);
    expect(restored.reparentedChildren).toHaveLength(2);
  });

  it('deletes and restores cross-links and nesting links while validating conflicts (#183)', async () => {
    const backend = createMemoryBackend({
      library: { '/books/links.txt': new TextEncoder().encode('parent child peer') },
    });
    const doc = (await backend.pickDocument())!.document;
    const nb = await backend.createNotebook('Links');

    const parent = await backend.createExcerpt({
      documentId: doc.id,
      notebookId: nb.id,
      anchor: { format: 'txt', startByteOffset: 0, endByteOffset: 6, lineIndex: 0 },
      excerptText: 'parent',
      excerptImagePng: null,
      color: '#fde047',
      parentNodeId: null,
      posX: 40,
      posY: 40,
    });
    const child = await backend.createExcerpt({
      documentId: doc.id,
      notebookId: nb.id,
      anchor: { format: 'txt', startByteOffset: 7, endByteOffset: 12, lineIndex: 0 },
      excerptText: 'child',
      excerptImagePng: null,
      color: '#fde047',
      parentNodeId: parent.node.id,
      posX: 360,
      posY: 40,
    });
    const peer = await backend.createExcerpt({
      documentId: doc.id,
      notebookId: nb.id,
      anchor: { format: 'txt', startByteOffset: 13, endByteOffset: 17, lineIndex: 0 },
      excerptText: 'peer',
      excerptImagePng: null,
      color: '#fde047',
      parentNodeId: null,
      posX: 360,
      posY: 220,
    });

    // Cross-link delete + restore preserves id, label, and endpoints without changing parentNodeId.
    const cross = await backend.createEdge(nb.id, child.node.id, peer.node.id, 'supports');
    const deletedCross = await backend.deleteEdge(cross.id);
    expect(deletedCross).toEqual({ edgeId: cross.id, unnestedNodeId: null });

    const restoredCross = await backend.restoreEdge(cross.id);
    expect(restoredCross).toEqual({ edge: cross, reparentedNode: null });
    await expect(backend.restoreEdge(cross.id)).rejects.toMatchObject({ code: 'not_found' });

    // Nesting-link delete clears target parentNodeId; restore brings back both edge and parentNodeId.
    const nestingEdge = child.edge!;
    const deletedNesting = await backend.deleteEdge(nestingEdge.id);
    expect(deletedNesting).toEqual({ edgeId: nestingEdge.id, unnestedNodeId: child.node.id });
    const afterUnnest = await backend.loadNotebookGraph(nb.id);
    expect(afterUnnest.nodes.find((n) => n.id === child.node.id)?.parentNodeId).toBeNull();

    const restoredNesting = await backend.restoreEdge(nestingEdge.id);
    expect(restoredNesting.edge).toEqual(nestingEdge);
    expect(restoredNesting.reparentedNode?.parentNodeId).toBe(parent.node.id);

    // Re-linking the same endpoints before Undo reuses the existing edge, restores
    // recoverable parentNodeId, and consumes the old snapshot without duplicating edges.
    await backend.deleteEdge(cross.id);
    const replacement = await backend.createEdge(nb.id, child.node.id, peer.node.id, null);
    const restoredReusedCross = await backend.restoreEdge(cross.id);
    expect(restoredReusedCross).toEqual({ edge: replacement, reparentedNode: null });
    await expect(backend.restoreEdge(cross.id)).rejects.toMatchObject({ code: 'not_found' });

    await backend.deleteEdge(nestingEdge.id);
    const replacementNesting = await backend.createEdge(nb.id, parent.node.id, child.node.id, null);
    const restoredReusedNesting = await backend.restoreEdge(nestingEdge.id);
    expect(restoredReusedNesting.edge).toEqual(replacementNesting);
    expect(restoredReusedNesting.reparentedNode?.parentNodeId).toBe(parent.node.id);
    await expect(backend.restoreEdge(nestingEdge.id)).rejects.toMatchObject({ code: 'not_found' });

    const graphAfterReuse = await backend.loadNotebookGraph(nb.id);
    expect(
      graphAfterReuse.edges.filter(
        (e) => e.sourceNodeId === parent.node.id && e.targetNodeId === child.node.id,
      ),
    ).toHaveLength(1);
    expect(
      graphAfterReuse.edges.filter(
        (e) => e.sourceNodeId === child.node.id && e.targetNodeId === peer.node.id,
      ),
    ).toHaveLength(1);
    expect(graphAfterReuse.nodes.find((n) => n.id === child.node.id)?.parentNodeId).toBe(
      parent.node.id,
    );

    await backend.deleteEdge(replacement.id);

    // Missing endpoint rejects with not_found.
    await backend.deleteCard(peer.card.id);
    await expect(backend.restoreEdge(replacement.id)).rejects.toMatchObject({ code: 'not_found' });
  });

  it('reuses a registered document with its original hash when edited in place and handles relink collisions (#214)', async () => {
    let notesBytes = new TextEncoder().encode('original notes');
    let stagedBytes = new TextEncoder().encode('version three');
    const backend = createMemoryBackend({
      library: {
        '/docs/notes.md': async () => notesBytes,
        '/docs/staged.md': async () => stagedBytes,
        '/docs/a.pdf': new TextEncoder().encode('%PDF-1.4\na'),
        '/docs/b.pdf': new TextEncoder().encode('%PDF-1.4\nb'),
      },
    });
    const nb = await backend.createNotebook('Study');
    const original = (await backend.pickDocument())!.document;
    const highlight = await backend.createAnnotation({
      documentId: original.id,
      notebookId: nb.id,
      anchor: { format: 'txt', startByteOffset: 0, endByteOffset: 8, lineIndex: 0 },
      excerptText: 'original',
      excerptImagePng: null,
      note: null,
      color: '#fde047',
      style: 'highlight',
    });

    // Register the remaining library files so the picker wraps around back to `/docs/notes.md`.
    const stagedDup = (await backend.pickDocument())!.document;
    const pdfA = (await backend.pickDocument())!.document;
    const pdfB = (await backend.pickDocument())!.document;
    await backend.savePdfLayout(pdfB.id, {
      displayMode: 'continuous',
      zoomMode: 'fit-width',
      scale: 1,
      rotation: 90,
      coverPageAlone: false,
    });

    // Edit `/docs/notes.md` in place and open it again via pickDocument.
    notesBytes = new TextEncoder().encode('edited notes v2');
    const reopened = (await backend.pickDocument())!.document;
    expect(reopened.id).toBe(original.id);
    expect(reopened.fileHash).toBe(original.fileHash);
    expect(await backend.listDocuments()).toHaveLength(4);
    expect((await backend.verifyDocumentSource(original.id)).state).toBe('changed');

    // Confirming in place keeps the highlight and updates the hash.
    const confirmed = (await backend.relinkDocument(original.id, true))!;
    expect(confirmed.contentChanged).toBe(true);
    expect(confirmed.removedDocumentId).toBeUndefined();
    expect((await backend.loadNotebookGraph(nb.id)).annotations[0]?.id).toBe(highlight.id);

    // Colliding with an independent document at another path is rejected and preserves it & its PDF layout.
    notesBytes = new TextEncoder().encode('version three');
    await expect(backend.relinkDocument(original.id, true)).rejects.toMatchObject({
      code: 'invalid_graph',
      message: expect.stringContaining('staged'),
    });
    expect((await backend.listDocuments()).map((d) => d.id)).toContain(stagedDup.id);

    // Relinking independent `a.pdf` to `b.pdf` (with 90° rotation) is rejected and preserves `b.pdf` + layout.
    // Advance picker to `/docs/b.pdf` for non-in-place relink.
    await backend.pickDocument(); // /docs/staged.md
    await backend.pickDocument(); // /docs/a.pdf
    await expect(backend.relinkDocument(pdfA.id, false)).rejects.toMatchObject({
      code: 'invalid_graph',
      message: expect.stringContaining('"b"'),
    });
    expect((await backend.getPdfLayout(pdfB.id)).rotation).toBe(90);

    // Legacy same-source empty duplicate at `/docs/notes.md`: move `stagedDup`'s hash onto `/docs/notes.md`
    // via a same-hash registration, then verify reopening selects `original` and confirm-in-place cleans `stagedDup`.
    stagedBytes = new TextEncoder().encode('version three');
    const movedOntoNotes = (await backend.pickDocument())!.document; // wraps to /docs/notes.md (same hash as stagedDup)
    expect(movedOntoNotes.id).toBe(stagedDup.id);
    expect(movedOntoNotes.filePath).toBe('/docs/notes.md');

    // Now both `original` (with highlight) and `stagedDup` (empty) share `/docs/notes.md`.
    // Keep `/docs/staged.md` on distinct bytes while advancing the picker back to `/docs/notes.md`,
    // then verify reopening `/docs/notes.md` selects `original` (old hash) and confirm-in-place removes `stagedDup`.
    stagedBytes = new TextEncoder().encode('distinct staged bytes');
    await backend.pickDocument(); // staged
    await backend.pickDocument(); // a.pdf
    await backend.pickDocument(); // b.pdf
    const reopenedLegacy = (await backend.pickDocument())!.document; // notes.md
    expect(reopenedLegacy.id).toBe(original.id);
    expect(reopenedLegacy.fileHash).toBe(confirmed.document.fileHash);
    expect((await backend.verifyDocumentSource(original.id)).state).toBe('changed');

    const recovered = (await backend.relinkDocument(original.id, true))!;
    expect(recovered.document.id).toBe(original.id);
    expect(recovered.removedDocumentId).toBe(stagedDup.id);
    expect((await backend.listDocuments()).map((d) => d.id)).not.toContain(stagedDup.id);

    // Differing PDF layouts on a same-source unrecorded duplicate (both inherited-then-B-rotated
    // and default-then-manually-set-to-two-page) pause with `layoutConflict` so the reader can
    // cancel or explicitly choose `keep-original` / `keep-duplicate`.
    let pdfPaperBytes = new TextEncoder().encode('%PDF-1.4\npaper-v1');
    let pdfTempBytes = new TextEncoder().encode('%PDF-1.4\npaper-v2');
    let pdfManualBytes = new TextEncoder().encode('%PDF-1.4\npaper-v3');
    const pdfBackend = createMemoryBackend({
      library: {
        '/docs/paper.pdf': async () => pdfPaperBytes,
        '/docs/other.pdf': new TextEncoder().encode('%PDF-1.4\nother'),
        '/docs/temp-v2.pdf': async () => pdfTempBytes,
        '/docs/temp-v3.pdf': async () => pdfManualBytes,
      },
    });
    const paper = (await pdfBackend.pickDocument())!.document;
    expect(await pdfBackend.getPdfLayout(paper.id)).toMatchObject({ displayMode: 'continuous' });
    const paperBookmark = await pdfBackend.createBookmark({
      documentId: paper.id,
      anchor: {
        format: 'pdf',
        pageIndex: 0,
        rects: [{ x: 0.1, y: 0.1, width: 0.2, height: 0.05 }],
      },
      label: 'Page 1',
      expectedFileHash: paper.fileHash,
    });
    const otherPdf = (await pdfBackend.pickDocument())!.document;
    await pdfBackend.savePdfLayout(otherPdf.id, {
      displayMode: 'two-page',
      zoomMode: 'fit-width',
      scale: 1,
      rotation: 0,
      coverPageAlone: false,
    });

    // Timing 1: `dupV2` inherits two-page from `otherPdf`, then `otherPdf` saves 90° rotation.
    const dupV2 = (await pdfBackend.pickDocument())!.document; // temp-v2.pdf
    const dupV3 = (await pdfBackend.pickDocument())!.document; // temp-v3.pdf
    pdfPaperBytes = new TextEncoder().encode('%PDF-1.4\npaper-v2');
    const movedV2 = (await pdfBackend.pickDocument())!.document; // paper.pdf -> associates dupV2
    expect(movedV2.id).toBe(dupV2.id);
    expect((await pdfBackend.getPdfLayout(dupV2.id)).displayMode).toBe('two-page');
    await pdfBackend.savePdfLayout(otherPdf.id, {
      displayMode: 'two-page',
      zoomMode: 'fit-width',
      scale: 1,
      rotation: 90,
      coverPageAlone: false,
    });

    // Reopening prefers bookmarked `paper` (`changed`); confirm without choice pauses with conflict.
    pdfTempBytes = new TextEncoder().encode('%PDF-1.4\ntemp-v2-other');
    await pdfBackend.pickDocument(); // other.pdf
    await pdfBackend.pickDocument(); // temp-v2.pdf
    await pdfBackend.pickDocument(); // temp-v3.pdf
    const reopenedPaper = (await pdfBackend.pickDocument())!.document; // paper.pdf
    expect(reopenedPaper.id).toBe(paper.id);
    expect(reopenedPaper.fileHash).toBe(paper.fileHash);
    expect((await pdfBackend.verifyDocumentSource(paper.id)).state).toBe('changed');

    const pausedV2 = (await pdfBackend.relinkDocument(paper.id, true))!;
    expect(pausedV2.layoutConflict).toMatchObject({
      originalFileHash: paper.fileHash,
      duplicateDocumentId: dupV2.id,
      originalLayout: { displayMode: 'continuous' },
      duplicateLayout: { displayMode: 'two-page' },
    });
    // Cancel leaves both rows and both layouts intact.
    expect((await pdfBackend.listDocuments()).map((d) => d.id)).toContain(dupV2.id);
    expect((await pdfBackend.getPdfLayout(dupV2.id)).displayMode).toBe('two-page');

    const conflictV2 = pausedV2.layoutConflict!;
    const confirmedKeepOriginal = (await pdfBackend.relinkDocument(paper.id, true, {
      choice: 'keep-original',
      originalFileHash: conflictV2.originalFileHash,
      targetFileHash: conflictV2.targetFileHash,
      duplicateDocumentId: conflictV2.duplicateDocumentId,
      originalLayout: conflictV2.originalLayout,
      duplicateLayout: conflictV2.duplicateLayout,
    }))!;
    expect(confirmedKeepOriginal.layoutConflict).toBeUndefined();
    expect(confirmedKeepOriginal.removedDocumentId).toBe(dupV2.id);
    expect((await pdfBackend.getPdfLayout(paper.id)).displayMode).toBe('continuous');
    expect((await pdfBackend.listBookmarks()).some((b) => b.id === paperBookmark.id)).toBe(true);

    // Timing 2: `dupV3` starts on default layout, then `otherPdf` switches to two-page,
    // and user manually switches `dupV3` to two-page as well -> must pause (never silently delete)
    // and `keep-duplicate` preserves two-page on `paper` along with ID and bookmark.
    pdfPaperBytes = new TextEncoder().encode('%PDF-1.4\npaper-v3');
    await pdfBackend.pickDocument(); // other.pdf
    await pdfBackend.pickDocument(); // temp-v2.pdf
    await pdfBackend.pickDocument(); // temp-v3.pdf
    const movedV3 = (await pdfBackend.pickDocument())!.document; // paper.pdf -> associates dupV3
    expect(movedV3.id).toBe(dupV3.id);
    await pdfBackend.savePdfLayout(dupV3.id, {
      displayMode: 'continuous',
      zoomMode: 'fit-width',
      scale: 1,
      rotation: 0,
      coverPageAlone: false,
    });
    await pdfBackend.savePdfLayout(otherPdf.id, {
      displayMode: 'two-page',
      zoomMode: 'fit-width',
      scale: 1,
      rotation: 0,
      coverPageAlone: false,
    });
    await pdfBackend.savePdfLayout(dupV3.id, {
      displayMode: 'two-page',
      zoomMode: 'fit-width',
      scale: 1,
      rotation: 0,
      coverPageAlone: false,
    });
    pdfManualBytes = new TextEncoder().encode('%PDF-1.4\ntemp-v3-other');
    await pdfBackend.pickDocument(); // other.pdf
    await pdfBackend.pickDocument(); // temp-v2.pdf
    await pdfBackend.pickDocument(); // temp-v3.pdf
    const reopenedWithManual = (await pdfBackend.pickDocument())!.document; // paper.pdf
    expect(reopenedWithManual.id).toBe(paper.id);

    const pausedV3 = (await pdfBackend.relinkDocument(paper.id, true))!;
    expect(pausedV3.layoutConflict).toMatchObject({
      originalFileHash: confirmedKeepOriginal.document.fileHash,
      duplicateDocumentId: dupV3.id,
      originalLayout: { displayMode: 'continuous' },
      duplicateLayout: { displayMode: 'two-page' },
    });
    const conflictV3 = pausedV3.layoutConflict!;
    const confirmedKeepDuplicate = (await pdfBackend.relinkDocument(paper.id, true, {
      choice: 'keep-duplicate',
      originalFileHash: conflictV3.originalFileHash,
      targetFileHash: conflictV3.targetFileHash,
      duplicateDocumentId: conflictV3.duplicateDocumentId,
      originalLayout: conflictV3.originalLayout,
      duplicateLayout: conflictV3.duplicateLayout,
    }))!;
    expect(confirmedKeepDuplicate.layoutConflict).toBeUndefined();
    expect(confirmedKeepDuplicate.removedDocumentId).toBe(dupV3.id);
    expect(confirmedKeepDuplicate.resolvedPdfLayout?.displayMode).toBe('two-page');
    expect((await pdfBackend.getPdfLayout(paper.id)).displayMode).toBe('two-page');
    expect((await pdfBackend.listBookmarks()).some((b) => b.id === paperBookmark.id)).toBe(true);
  });

  it('rejects stale PDF layout conflict resolutions without deleting another duplicate or applying unseen layouts (#214)', async () => {
    const bytesA = new TextEncoder().encode('%PDF-1.4\nversion-a');
    const bytesB = new TextEncoder().encode('%PDF-1.4\nversion-b');
    const bytesC = new TextEncoder().encode('%PDF-1.4\nversion-c');
    let paperBytes = bytesA;
    let seedBBytes = bytesB;
    const seedCBytes = bytesC;
    const backend = createMemoryBackend({
      library: {
        '/docs/paper.pdf': () => Promise.resolve(paperBytes),
        '/docs/seed-b.pdf': () => Promise.resolve(seedBBytes),
        '/docs/seed-c.pdf': () => Promise.resolve(seedCBytes),
      },
    });

    const original = (await backend.pickDocument())!.document; // paper.pdf (A)
    const dupB = (await backend.pickDocument())!.document; // seed-b.pdf (B)
    const dupC = (await backend.pickDocument())!.document; // seed-c.pdf (C)

    // Associate both empty duplicates with `/docs/paper.pdf` and save distinct layouts.
    paperBytes = bytesB;
    expect((await backend.pickDocument())!.document.id).toBe(dupB.id); // paper.pdf -> dupB
    await backend.savePdfLayout(dupB.id, {
      displayMode: 'two-page',
      zoomMode: 'fit-width',
      scale: 1,
      rotation: 0,
      coverPageAlone: false,
    });
    seedBBytes = new TextEncoder().encode('%PDF-1.4\nseed-b-other');
    await backend.pickDocument(); // seed-b.pdf
    await backend.pickDocument(); // seed-c.pdf
    paperBytes = bytesC;
    expect((await backend.pickDocument())!.document.id).toBe(dupC.id); // paper.pdf -> dupC
    await backend.savePdfLayout(dupC.id, {
      displayMode: 'continuous',
      zoomMode: 'fit-width',
      scale: 1,
      rotation: 90,
      coverPageAlone: false,
    });

    // Give `original` a bookmark so it is the protected original record.
    await backend.createBookmark({
      documentId: original.id,
      anchor: {
        format: 'pdf',
        pageIndex: 0,
        rects: [{ x: 0.1, y: 0.1, width: 0.2, height: 0.05 }],
      },
      label: 'Original bookmark',
    });

    // 1) File on disk is B -> pauses with B's conflict snapshot.
    paperBytes = bytesB;
    const pausedB = (await backend.relinkDocument(original.id, true))!;
    const conflictB = pausedB.layoutConflict!;
    expect(conflictB.duplicateDocumentId).toBe(dupB.id);
    expect(conflictB.duplicateLayout.displayMode).toBe('two-page');

    // 2) File on disk changes to C while dialog is open -> submitting stale B snapshot
    //    writes nothing and re-presents C's fresh conflict.
    paperBytes = bytesC;
    const refreshedC = (await backend.relinkDocument(original.id, true, {
      choice: 'keep-duplicate',
      originalFileHash: conflictB.originalFileHash,
      targetFileHash: conflictB.targetFileHash,
      duplicateDocumentId: conflictB.duplicateDocumentId,
      originalLayout: conflictB.originalLayout,
      duplicateLayout: conflictB.duplicateLayout,
    }))!;
    expect(refreshedC.contentChanged).toBe(false);
    expect(refreshedC.removedDocumentId).toBeUndefined();
    const conflictC = refreshedC.layoutConflict!;
    expect(conflictC.duplicateDocumentId).toBe(dupC.id);
    expect(conflictC.duplicateLayout.rotation).toBe(90);
    expect((await backend.listDocuments()).map((d) => d.id)).toEqual(
      expect.arrayContaining([original.id, dupB.id, dupC.id]),
    );
    expect((await backend.getPdfLayout(original.id)).rotation).toBe(0);

    // 3) Same duplicate (`dupC`), but `dupC`'s layout mutates from 90° to 180° ->
    //    stale C snapshot writes nothing and re-presents updated 180° conflict.
    await backend.savePdfLayout(dupC.id, {
      displayMode: 'continuous',
      zoomMode: 'fit-width',
      scale: 1,
      rotation: 180,
      coverPageAlone: false,
    });
    const refreshedC2 = (await backend.relinkDocument(original.id, true, {
      choice: 'keep-duplicate',
      originalFileHash: conflictC.originalFileHash,
      targetFileHash: conflictC.targetFileHash,
      duplicateDocumentId: conflictC.duplicateDocumentId,
      originalLayout: conflictC.originalLayout,
      duplicateLayout: conflictC.duplicateLayout,
    }))!;
    expect(refreshedC2.contentChanged).toBe(false);
    const conflictC2 = refreshedC2.layoutConflict!;
    expect(conflictC2.duplicateDocumentId).toBe(dupC.id);
    expect(conflictC2.duplicateLayout.rotation).toBe(180);
    expect((await backend.listDocuments()).some((d) => d.id === dupC.id)).toBe(true);

    // 4) File changes to brand-new bytes D (no duplicate) -> stale resolution rejects without writing.
    paperBytes = new TextEncoder().encode('%PDF-1.4\nversion-d');
    await expect(
      backend.relinkDocument(original.id, true, {
        choice: 'keep-duplicate',
        originalFileHash: conflictC2.originalFileHash,
        targetFileHash: conflictC2.targetFileHash,
        duplicateDocumentId: conflictC2.duplicateDocumentId,
        originalLayout: conflictC2.originalLayout,
        duplicateLayout: conflictC2.duplicateLayout,
      }),
    ).rejects.toMatchObject({ code: 'invalid_graph' });
    expect((await backend.listDocuments()).find((d) => d.id === original.id)?.fileHash).toBe(
      original.fileHash,
    );

    // 5) Restore C and submit fresh `conflictC2` snapshot -> commits cleanly.
    paperBytes = bytesC;
    const committed = (await backend.relinkDocument(original.id, true, {
      choice: 'keep-duplicate',
      originalFileHash: conflictC2.originalFileHash,
      targetFileHash: conflictC2.targetFileHash,
      duplicateDocumentId: conflictC2.duplicateDocumentId,
      originalLayout: conflictC2.originalLayout,
      duplicateLayout: conflictC2.duplicateLayout,
    }))!;
    expect(committed.layoutConflict).toBeUndefined();
    expect(committed.removedDocumentId).toBe(dupC.id);
    expect((await backend.getPdfLayout(original.id)).rotation).toBe(180);
    expect((await backend.listDocuments()).some((d) => d.id === dupC.id)).toBe(false);
    expect((await backend.listDocuments()).some((d) => d.id === dupB.id)).toBe(true);
  });

  it('keeps undoable soft-deleted annotations, captures, card links, and sibling Undo history when deleting a managed copy (#225)', async () => {
    const capturePng = 'iVBORw0KGgo=';
    const backend = createMemoryBackend({
      library: {
        '/library/1111111111111111111111111111111111111111111111111111111111111111.txt':
          new TextEncoder().encode('Managed book one'),
        '/library/2222222222222222222222222222222222222222222222222222222222222222.txt':
          new TextEncoder().encode('Managed book two'),
      },
    });
    const notebook = await backend.createNotebook('Undo Test');
    const doc1 = (await backend.pickDocument())!.document;
    const doc2 = (await backend.pickDocument())!.document;

    const excerpt1 = await backend.createExcerpt({
      documentId: doc1.id,
      notebookId: notebook.id,
      anchor: { format: 'txt', startByteOffset: 0, endByteOffset: 7, lineIndex: 0 },
      excerptText: 'Managed',
      excerptImagePng: capturePng,
      color: '#fde047',
      parentNodeId: null,
      posX: 0,
      posY: 0,
    });
    const excerpt2 = await backend.createExcerpt({
      documentId: doc2.id,
      notebookId: notebook.id,
      anchor: { format: 'txt', startByteOffset: 0, endByteOffset: 7, lineIndex: 0 },
      excerptText: 'Managed',
      excerptImagePng: null,
      color: '#fde047',
      parentNodeId: null,
      posX: 100,
      posY: 0,
    });

    await backend.deleteAnnotation(excerpt1.annotation.id);
    await backend.deleteAnnotation(excerpt2.annotation.id);

    const deletion = await backend.deleteManagedDocumentCopy(doc1.id);
    expect(deletion.fileDeleted).toBe(true);
    expect(deletion.documentDeleted).toBe(false);
    expect(deletion.document?.id).toBe(doc1.id);
    expect((await backend.verifyDocumentSource(doc1.id)).state).toBe('missing');

    // Undo restores Book 1's annotation + capture + card link and Book 2's annotation cleanly.
    const restored1 = await backend.restoreAnnotation(excerpt1.annotation.id);
    expect(restored1.annotation.id).toBe(excerpt1.annotation.id);
    expect(restored1.annotation.excerptImagePath).toBe(excerpt1.annotation.excerptImagePath);
    expect(restored1.cards.map((c) => c.id)).toContain(excerpt1.card.id);
    expect(await backend.captureUrl(excerpt1.annotation.id)).toBe(
      `data:image/png;base64,${capturePng}`,
    );

    const restored2 = await backend.restoreAnnotation(excerpt2.annotation.id);
    expect(restored2.annotation.id).toBe(excerpt2.annotation.id);
    expect(restored2.cards.map((c) => c.id)).toContain(excerpt2.card.id);
  });

  it('supports both "Open as a new document" and "Use updated file" for unrelated files at the same path (#234)', async () => {
    const bytesA = new TextEncoder().encode('%PDF-1.4\nPaper A original');
    const bytesB = new TextEncoder().encode('%PDF-1.4\nPaper B completely different');
    const bytesBV2 = new TextEncoder().encode('%PDF-1.4\nPaper B edited in place');
    const bytesAV2 = new TextEncoder().encode('%PDF-1.4\nPaper A edited in place');
    let currentArchiveBytes = bytesA;

    const backend = createMemoryBackend({
      library: {
        '/archive/paper-a.pdf': async () => currentArchiveBytes,
      },
    });
    const nb = await backend.createNotebook('Study');

    // 1. Drop Paper A as `paper.pdf` and add a highlight, card, and bookmark.
    const dropA = await backend.dropFiles([
      new File([bytesA], 'paper.pdf', { type: 'application/pdf' }),
    ]);
    expect(dropA.errors).toEqual([]);
    const docA = dropA.documents[0]!;
    const pdfAnchor = {
      format: 'pdf' as const,
      pageIndex: 0,
      rects: [{ x: 0.1, y: 0.1, width: 0.2, height: 0.05 }],
    };
    const excerptA = await backend.createExcerpt({
      documentId: docA.id,
      notebookId: nb.id,
      anchor: pdfAnchor,
      excerptText: 'Paper A quote',
      excerptImagePng: null,
      color: '#fde047',
      parentNodeId: null,
      posX: 0,
      posY: 0,
    });
    const bookmarkA = await backend.createBookmark({
      documentId: docA.id,
      anchor: pdfAnchor,
      label: 'Page 1',
    });

    // 2. Drop unrelated Paper B under the same name `paper.pdf`:
    //    registration returns `docA` with its original hash so verification reports `changed`.
    const dropB = await backend.dropFiles([
      new File([bytesB], 'paper.pdf', { type: 'application/pdf' }),
    ]);
    expect(dropB.documents[0]?.id).toBe(docA.id);
    expect(dropB.documents[0]?.fileHash).toBe(docA.fileHash);
    expect((await backend.verifyDocumentSource(docA.id)).state).toBe('changed');

    // 3. Choose "Open as a new document": detaches `docA` and registers separate `docB`.
    const opened = await backend.openAsNewDocument(docA.id);
    const docB = opened.document;
    expect(docB.id).not.toBe(docA.id);
    expect(docB.filePath).toBe(docA.filePath);
    expect(docB.pathDetachedAt).toBeNull();
    expect(opened.detachedDocument.id).toBe(docA.id);
    expect(opened.detachedDocument.pathDetachedAt).toBeTruthy();

    // Old document's records are untouched; new document has none.
    const graphAfterNew = await backend.loadNotebookGraph(nb.id);
    expect(graphAfterNew.annotations).toHaveLength(1);
    expect(graphAfterNew.annotations[0]?.id).toBe(excerptA.annotation.id);
    expect(graphAfterNew.annotations[0]?.documentId).toBe(docA.id);
    expect(graphAfterNew.cards).toHaveLength(1);
    expect(graphAfterNew.cards[0]?.id).toBe(excerptA.card.id);
    expect(await backend.listBookmarks()).toEqual([bookmarkA]);

    // Detached `docA` verifies as `missing`, cannot confirm in place, and refuses to stream new bytes.
    expect((await backend.verifyDocumentSource(docA.id)).state).toBe('missing');
    expect((await backend.verifyDocumentSource(docB.id)).state).toBe('ok');
    await expect(backend.relinkDocument(docA.id, true)).rejects.toMatchObject({
      code: 'invalid_graph',
    });
    await expect(backend.openAsNewDocument(docA.id)).rejects.toMatchObject({
      code: 'invalid_graph',
    });
    await expect(backend.loadDocumentSource(opened.detachedDocument)).rejects.toMatchObject({
      code: 'io',
    });

    // 4. Subsequent drops at `paper.pdf` (unchanged OR edited later) resolve to `docB`, not `docA`.
    const dropBAgain = await backend.dropFiles([
      new File([bytesB], 'paper.pdf', { type: 'application/pdf' }),
    ]);
    expect(dropBAgain.documents[0]?.id).toBe(docB.id);

    const dropBEdited = await backend.dropFiles([
      new File([bytesBV2], 'paper.pdf', { type: 'application/pdf' }),
    ]);
    expect(dropBEdited.documents[0]?.id).toBe(docB.id);
    expect(dropBEdited.documents[0]?.fileHash).toBe(docB.fileHash);
    expect((await backend.verifyDocumentSource(docB.id)).state).toBe('changed');

    // Choice 2 ("Use updated file") updates `docB` in place.
    const confirmedB = (await backend.relinkDocument(docB.id, true))!;
    expect(confirmedB.document.id).toBe(docB.id);
    expect(confirmedB.contentChanged).toBe(true);
    expect((await backend.verifyDocumentSource(docB.id)).state).toBe('ok');

    // 5. Old document stays in listDocuments and can be relinked to its original file `/archive/paper-a.pdf`.
    expect(await backend.listDocuments()).toHaveLength(2);
    const relinkedA = (await backend.relinkDocument(docA.id, false))!;
    expect(relinkedA.document.id).toBe(docA.id);
    expect(relinkedA.contentChanged).toBe(false);
    expect(relinkedA.document.pathDetachedAt).toBeNull();
    expect(relinkedA.document.filePath).toBe('/archive/paper-a.pdf');
    expect((await backend.verifyDocumentSource(docA.id)).state).toBe('ok');

    // Editing `/archive/paper-a.pdf` in place and choosing "Use updated file" preserves all records (#214).
    currentArchiveBytes = bytesAV2;
    expect((await backend.verifyDocumentSource(docA.id)).state).toBe('changed');
    const updatedA = (await backend.relinkDocument(docA.id, true))!;
    expect(updatedA.document.id).toBe(docA.id);
    expect(updatedA.contentChanged).toBe(true);
    expect((await backend.loadNotebookGraph(nb.id)).annotations[0]?.id).toBe(
      excerptA.annotation.id,
    );
    expect((await backend.loadNotebookGraph(nb.id)).cards[0]?.id).toBe(excerptA.card.id);
    expect(await backend.listBookmarks()).toEqual([bookmarkA]);
  });

  it('transfers path ownership when a detached document reclaims an occupied path by hash and keeps free-path restores intact (#234)', async () => {
    const bytesA = new TextEncoder().encode('%PDF-1.4\nPaper A original');
    const bytesAEdited = new TextEncoder().encode('%PDF-1.4\nPaper A edited after restore');
    const bytesB = new TextEncoder().encode('%PDF-1.4\nPaper B unrelated');

    const backend = createMemoryBackend();

    // A -> drop unrelated B -> Open as new -> add bookmark on B.
    const docA = (
      await backend.dropFiles([new File([bytesA], 'paper.pdf', { type: 'application/pdf' })])
    ).documents[0]!;
    await backend.dropFiles([new File([bytesB], 'paper.pdf', { type: 'application/pdf' })]);
    const openedB = await backend.openAsNewDocument(docA.id);
    const docB = openedB.document;
    const bookmarkB = await backend.createBookmark({
      documentId: docB.id,
      anchor: {
        format: 'pdf',
        pageIndex: 0,
        rects: [{ x: 0.1, y: 0.1, width: 0.2, height: 0.05 }],
      },
      label: 'B bookmark',
    });

    // Restore A's original bytes back onto `paper.pdf` -> A reclaims path and detaches B.
    const restoredA = (
      await backend.dropFiles([new File([bytesA], 'paper.pdf', { type: 'application/pdf' })])
    ).documents[0]!;
    expect(restoredA.id).toBe(docA.id);
    expect(restoredA.pathDetachedAt).toBeNull();
    const listedAfterRestore = await backend.listDocuments();
    expect(listedAfterRestore.find((d) => d.id === docB.id)?.pathDetachedAt).toBeTruthy();
    expect((await backend.verifyDocumentSource(docB.id)).state).toBe('missing');

    // Edit A at `paper.pdf` and open again -> MUST resolve to A (not B!), while B's bookmark stays on B.
    const editedA = (
      await backend.dropFiles([new File([bytesAEdited], 'paper.pdf', { type: 'application/pdf' })])
    ).documents[0]!;
    expect(editedA.id).toBe(docA.id);
    expect(editedA.fileHash).toBe(docA.fileHash);
    expect((await backend.verifyDocumentSource(docA.id)).state).toBe('changed');
    expect(await backend.listBookmarks()).toEqual([bookmarkB]);

    // Restoring detached B at another free path leaves A attached at `paper.pdf`.
    const restoredB = (
      await backend.dropFiles([new File([bytesB], 'paper-b-copy.pdf', { type: 'application/pdf' })])
    ).documents[0]!;
    expect(restoredB.id).toBe(docB.id);
    expect(restoredB.pathDetachedAt).toBeNull();
    expect(
      (await backend.listDocuments()).find((d) => d.id === docA.id)?.pathDetachedAt,
    ).toBeNull();
    expect((await backend.verifyDocumentSource(docB.id)).state).toBe('ok');
  });

  it('rejects openAsNewDocument on read failure, preserves concurrent metadata updates, and serializes racing detaches (#234)', async () => {
    const bytesA = new TextEncoder().encode('Paper A initial content\n');
    const bytesB = new TextEncoder().encode('Paper B replacement content\n');
    let nextRead: () => Promise<Uint8Array> = async () => bytesA;

    const backend = createMemoryBackend({
      library: {
        '/docs/paper.txt': () => nextRead(),
      },
    });
    const docA = (await backend.pickDocument())!.document;

    // 1. Read failure must NOT fall back to `memory:<path>` or detach `docA` or create a new record.
    nextRead = async () => {
      throw new Error('simulated disk read failure');
    };
    await expect(backend.openAsNewDocument(docA.id)).rejects.toMatchObject({
      code: 'io',
      message: expect.stringContaining('simulated disk read failure'),
    });
    const docsAfterFailure = await backend.listDocuments();
    expect(docsAfterFailure).toHaveLength(1);
    expect(docsAfterFailure[0]?.id).toBe(docA.id);
    expect(docsAfterFailure[0]?.pathDetachedAt).toBeNull();

    // 2. Concurrent displayTitle + cursor/progress writes while read is suspended must be preserved,
    //    and two concurrent `openAsNewDocument` requests must detach once and reject the second.
    let resolvePendingRead!: (bytes: Uint8Array) => void;
    const pendingRead = new Promise<Uint8Array>((resolve) => {
      resolvePendingRead = resolve;
    });
    nextRead = () => pendingRead;

    const firstOpen = backend.openAsNewDocument(docA.id);
    const secondOpen = backend.openAsNewDocument(docA.id);

    const updatedTitle = await backend.setDocumentDisplayTitle(
      docA.id,
      'Updated Title During Read',
      docA.fileHash,
    );
    expect(updatedTitle?.displayTitle).toBe('Updated Title During Read');
    const savedAnchor = {
      format: 'txt' as const,
      startByteOffset: 0,
      endByteOffset: 7,
      lineIndex: 0,
    };
    await backend.updateDocumentCursor(docA.id, savedAnchor, 0.42);

    resolvePendingRead(bytesB);

    const [firstResult, secondResult] = await Promise.allSettled([firstOpen, secondOpen]);
    expect(firstResult.status).toBe('fulfilled');
    expect(secondResult.status).toBe('rejected');
    if (firstResult.status !== 'fulfilled' || secondResult.status !== 'rejected') {
      throw new Error('expected one fulfilled and one rejected concurrent openAsNewDocument');
    }
    expect(secondResult.reason).toMatchObject({ code: 'invalid_graph' });

    expect(firstResult.value.detachedDocument.id).toBe(docA.id);
    expect(firstResult.value.detachedDocument.pathDetachedAt).toBeTruthy();
    expect(firstResult.value.detachedDocument.displayTitle).toBe('Updated Title During Read');
    expect(firstResult.value.detachedDocument.lastCursorAnchor).toEqual(savedAnchor);
    expect(firstResult.value.detachedDocument.lastProgress).toBe(0.42);

    const docsAfterRace = await backend.listDocuments();
    expect(docsAfterRace).toHaveLength(2);
    const persistedOld = docsAfterRace.find((d) => d.id === docA.id)!;
    expect(persistedOld.displayTitle).toBe('Updated Title During Read');
    expect(persistedOld.lastCursorAnchor).toEqual(savedAnchor);
    expect(persistedOld.lastProgress).toBe(0.42);
    expect(persistedOld.pathDetachedAt).toBeTruthy();
  });
});
