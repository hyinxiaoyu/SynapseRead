import { act, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import { createRef } from 'react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { LanImportConnectStep, useLanImportConnect } from '@/features/lanSync/LanImportConnectStep';
import { LanImportDialog } from '@/features/lanSync/LanImportDialog';
import { createMemoryBackend } from '@/lib/backend/memoryBackend';
import type { MemoryLanPeerBook } from '@/lib/backend/memoryLanPeer';
import type { StudyBackend } from '@/lib/backend/types';
import * as platformModule from '@/lib/platform';
import { createStudySyncStore, useStudySyncStore } from '@/stores/useStudySyncStore';
import type {
  BookImportDecision,
  Bookmark,
  LanImportPlanResult,
  StudyDocument,
} from '@/types/domain';

const initialStoreState = useStudySyncStore.getState();
const encode = (text: string) => new TextEncoder().encode(text);

function makeDoc(overrides: Partial<StudyDocument> & { id: string; title: string }): StudyDocument {
  return {
    filePath: `/docs/${overrides.id}.txt`,
    fileHash: `hash-${overrides.id}`,
    format: 'txt',
    encoding: 'utf-8',
    lastCursorAnchor: null,
    lastOpenedAt: null,
    createdAt: '2026-11-20T00:00:00.000Z',
    lastProgress: null,
    ...overrides,
  };
}

let unbindStore: (() => void) | null = null;

function bindTestStore(
  backend: StudyBackend = createMemoryBackend(),
  initialDocs: StudyDocument[] = [],
) {
  unbindStore?.();
  const temp = createStudySyncStore(backend);
  if (initialDocs.length > 0) {
    temp.setState({ documents: initialDocs });
  }
  useStudySyncStore.setState(temp.getState(), true);
  unbindStore = temp.subscribe((next) => {
    useStudySyncStore.setState(next);
  });
  return temp;
}

describe('LanImportDialog', () => {
  beforeEach(() => {
    bindTestStore();
  });

  afterEach(() => {
    unbindStore?.();
    unbindStore = null;
    vi.useRealTimers();
    vi.restoreAllMocks();
    useStudySyncStore.setState(initialStoreState, true);
    document.body.innerHTML = '';
  });

  it('validates connect form, strips spaces in code, single auto-retries lan_unreachable, and renders macOS vs non-macOS hints', async () => {
    vi.useFakeTimers();
    const platformSpy = vi.spyOn(platformModule, 'detectPlatform').mockReturnValue('mac');

    const backend = createMemoryBackend();
    const connectSpy = vi
      .spyOn(backend, 'lanImportConnect')
      .mockRejectedValueOnce({ code: 'lan_unreachable', message: 'connect timed out' })
      .mockRejectedValueOnce({ code: 'lan_unreachable', message: 'connect timed out' })
      .mockRejectedValueOnce({ code: 'lan_unreachable', message: 'connect timed out' })
      .mockResolvedValueOnce({
        sessionId: 'sess-1',
        address: '192.168.1.42:49319',
        idleTimeoutSeconds: 600,
        permissions: { positions: true, bookmarks: true },
      });
    vi.spyOn(backend, 'lanImportCatalog').mockResolvedValue([]);
    bindTestStore(backend);

    render(<LanImportDialog open onClose={() => undefined} />);

    // Initial focus goes to the IPv4 address field.
    expect(screen.getByTestId('lan-import-address-input')).toHaveFocus();

    // Empty validation.
    fireEvent.click(screen.getByTestId('lan-import-connect-submit'));
    expect(screen.getByTestId('lan-import-validation-error')).toHaveTextContent(
      'Enter the source device IPv4 address',
    );
    expect(connectSpy).not.toHaveBeenCalled();

    // Fill address + spaced code; whitespace is stripped automatically.
    fireEvent.change(screen.getByTestId('lan-import-address-input'), {
      target: { value: '192.168.1.42' },
    });
    fireEvent.change(screen.getByTestId('lan-import-code-input'), {
      target: { value: '123 456' },
    });
    expect(screen.getByTestId('lan-import-code-input')).toHaveValue('123456');

    fireEvent.click(screen.getByTestId('lan-import-connect-submit'));
    await act(async () => {
      await Promise.resolve();
    });

    // First failure with `lan_unreachable` schedules a single auto-retry after 250ms.
    expect(connectSpy).toHaveBeenCalledTimes(1);
    expect(screen.getByTestId('lan-import-auto-retrying')).toBeInTheDocument();

    await act(async () => {
      await vi.advanceTimersByTimeAsync(250);
    });

    // Exactly 1 auto-retry occurs, then settles on the error card with macOS guidance.
    expect(connectSpy).toHaveBeenCalledTimes(2);
    expect(screen.getByTestId('lan-import-connect-error')).toHaveAttribute(
      'data-error-code',
      'lan_unreachable',
    );
    expect(screen.getByTestId('lan-import-connect-error')).toHaveTextContent(
      'Local Network access',
    );

    // Verify non-macOS hides Local Network prompt.
    platformSpy.mockReturnValue('other');
    fireEvent.change(screen.getByTestId('lan-import-address-input'), {
      target: { value: '192.168.1.43' },
    });
    fireEvent.change(screen.getByTestId('lan-import-address-input'), {
      target: { value: '192.168.1.42' },
    });

    // Re-trigger via Retry after settling -> succeeds on its single auto-retry.
    fireEvent.click(screen.getByTestId('lan-import-connect-submit'));
    await act(async () => {
      await Promise.resolve();
    });
    expect(connectSpy).toHaveBeenCalledTimes(3);
    expect(screen.getByTestId('lan-import-auto-retrying')).toBeInTheDocument();

    await act(async () => {
      await vi.advanceTimersByTimeAsync(250);
    });
    expect(connectSpy).toHaveBeenCalledTimes(4);
    expect(screen.getByTestId('lan-import-session-address')).toHaveTextContent(
      '192.168.1.42:49319',
    );
  });

  it('never auto-retries auth or incompatible version errors and cleans up cancelled retry timer', async () => {
    vi.useFakeTimers();
    const backend = createMemoryBackend();
    const connectSpy = vi
      .spyOn(backend, 'lanImportConnect')
      .mockRejectedValueOnce({ code: 'lan_auth_invalid', message: 'Wrong pairing code' })
      .mockRejectedValueOnce({ code: 'lan_protocol_incompatible', message: 'Update app' })
      .mockRejectedValueOnce({ code: 'lan_unreachable', message: 'Unreachable' });
    bindTestStore(backend);

    render(<LanImportDialog open onClose={() => undefined} />);

    fireEvent.change(screen.getByTestId('lan-import-address-input'), {
      target: { value: '192.168.1.42' },
    });
    fireEvent.change(screen.getByTestId('lan-import-code-input'), {
      target: { value: '000000' },
    });
    fireEvent.click(screen.getByTestId('lan-import-connect-submit'));

    await act(async () => {
      await Promise.resolve();
      await vi.advanceTimersByTimeAsync(500);
    });
    expect(connectSpy).toHaveBeenCalledTimes(1);
    expect(screen.getByTestId('lan-import-connect-error')).toHaveAttribute(
      'data-error-code',
      'lan_auth_invalid',
    );
    expect(screen.getByTestId('lan-import-connect-retry')).toBeInTheDocument();

    // Protocol mismatch fails fast with no Retry button.
    fireEvent.click(screen.getByTestId('lan-import-connect-retry'));
    await act(async () => {
      await Promise.resolve();
      await vi.advanceTimersByTimeAsync(500);
    });
    expect(connectSpy).toHaveBeenCalledTimes(2);
    expect(screen.getByTestId('lan-import-connect-error')).toHaveAttribute(
      'data-error-code',
      'lan_protocol_incompatible',
    );
    expect(screen.queryByTestId('lan-import-connect-retry')).not.toBeInTheDocument();

    // Re-submit hits lan_unreachable and is cancelled during the 250ms auto-retry wait.
    fireEvent.change(screen.getByTestId('lan-import-code-input'), {
      target: { value: '123456' },
    });
    fireEvent.click(screen.getByTestId('lan-import-connect-submit'));
    await act(async () => {
      await Promise.resolve();
    });
    expect(connectSpy).toHaveBeenCalledTimes(3);
    expect(screen.getByTestId('lan-import-connect-cancel')).toBeInTheDocument();

    fireEvent.click(screen.getByTestId('lan-import-connect-cancel'));
    await act(async () => {
      await vi.advanceTimersByTimeAsync(500);
    });
    // Auto-retry never fired after Cancel.
    expect(connectSpy).toHaveBeenCalledTimes(3);
  });

  it('filters catalog, renders ineligible changed book without relink buttons, and blocks Escape while planning', async () => {
    const newBytes = encode('Fresh LAN Book content');
    const changedRemoteBytes = encode('Updated book v2 on peer');

    const peerBooks: MemoryLanPeerBook[] = [
      {
        bookId: 'book-fresh-new',
        title: 'Fresh Novel',
        format: 'txt',
        extension: 'txt',
        bytes: newBytes,
        fileAvailable: true,
        position: {
          anchor: { format: 'txt', startByteOffset: 10, endByteOffset: 10, lineIndex: 1 },
          progress: 0.25,
        },
        bookmarks: [
          {
            anchor: { format: 'txt', startByteOffset: 10, endByteOffset: 10, lineIndex: 1 },
            label: 'Chapter 1',
          },
        ],
      },
    ];

    const backend = createMemoryBackend({
      lanPeer: { books: peerBooks },
    });
    const dropped = await backend.dropFiles([
      new File([changedRemoteBytes], 'changed.txt', { type: 'text/plain' }),
    ]);
    const localChangedDoc = dropped.documents[0]!;
    peerBooks.push({
      bookId: localChangedDoc.fileHash,
      title: localChangedDoc.title,
      format: 'txt',
      extension: 'txt',
      bytes: changedRemoteBytes,
      fileAvailable: true,
    });

    // Inject `localFileChanged` on catalog classification as well to verify catalog UI handling.
    const originalCatalog = backend.lanImportCatalog.bind(backend);
    vi.spyOn(backend, 'lanImportCatalog').mockImplementation(async (sessionId) => {
      const items = await originalCatalog(sessionId);
      return items.map((item) =>
        item.bookId === localChangedDoc.fileHash
          ? { ...item, state: 'localFileChanged', eligible: false }
          : item,
      );
    });

    let resolvePlanGate!: () => void;
    const planGate = new Promise<void>((resolve) => {
      resolvePlanGate = resolve;
    });
    vi.spyOn(backend, 'lanImportPlan').mockImplementationOnce(async (_input, onProgress) => {
      onProgress({ completedBooks: 0, totalBooks: 1, bookId: 'book-fresh-new' });
      await planGate;
      return {
        planId: 'plan-1',
        summary: { books: [] },
        defaultDecisions: [],
      };
    });
    const cancelSpy = vi.spyOn(backend, 'lanImportCancel');
    const store = bindTestStore(backend, [localChangedDoc]);
    const onClose = vi.fn();

    render(<LanImportDialog open onClose={onClose} />);
    await act(async () => {
      await store.getState().connectLanImport('192.168.1.42', '123456');
    });

    const newBookId = 'book-fresh-new';
    expect(
      screen.getByTestId(`lan-import-catalog-row-${localChangedDoc.fileHash}`),
    ).toHaveAttribute('data-sync-state', 'localFileChanged');
    expect(
      screen.getByTestId(`lan-import-catalog-ineligible-${localChangedDoc.fileHash}`),
    ).toHaveTextContent('Local file changed. Open this book to resolve the change first.');
    expect(
      screen.getByTestId(`lan-import-catalog-checkbox-${localChangedDoc.fileHash}`),
    ).toBeDisabled();
    expect(screen.queryByRole('button', { name: /relink/i })).not.toBeInTheDocument();

    // Filter search narrows catalog cleanly.
    fireEvent.change(screen.getByTestId('lan-import-catalog-search'), {
      target: { value: 'Fresh' },
    });
    expect(
      screen.queryByTestId(`lan-import-catalog-row-${localChangedDoc.fileHash}`),
    ).not.toBeInTheDocument();
    expect(screen.getByTestId(`lan-import-catalog-row-${newBookId}`)).toBeInTheDocument();

    fireEvent.change(screen.getByTestId('lan-import-catalog-search'), {
      target: { value: '' },
    });

    // Select all eligible -> Review import enters planning state.
    fireEvent.click(screen.getByTestId('lan-import-catalog-select-all'));
    expect(screen.getByTestId(`lan-import-catalog-checkbox-${newBookId}`)).toBeChecked();

    fireEvent.click(screen.getByTestId('lan-import-review'));
    expect(await screen.findByTestId('lan-import-plan-progress')).toBeInTheDocument();

    // Escape and backdrop clicks are blocked during active planning (`R3-04`).
    fireEvent.keyDown(window, { key: 'Escape' });
    fireEvent.mouseDown(screen.getByTestId('lan-import-dialog-backdrop'));
    expect(onClose).not.toHaveBeenCalled();

    fireEvent.click(screen.getByTestId('lan-import-plan-cancel'));
    expect(cancelSpy).toHaveBeenCalledTimes(1);

    resolvePlanGate();
    await waitFor(() => {
      expect(screen.queryByTestId('lan-import-plan-progress')).not.toBeInTheDocument();
    });
  });

  it('enforces §2.3 preview dependencies, separate-version opt-in, bookmark pruning, and unmeasured EPUB label', () => {
    const epubDoc = makeDoc({
      id: 'doc-epub',
      title: 'Existing EPUB',
      format: 'epub',
      filePath: '/docs/existing.epub',
      fileHash: 'book-present',
      lastCursorAnchor: {
        format: 'epub',
        cfiRange: 'epubcfi(/6/4!/4/2)',
        chapterHref: 'ch1.xhtml',
      },
      lastProgress: null,
    });
    const missingDoc = makeDoc({
      id: 'doc-missing',
      title: 'Missing Book',
      filePath: '/docs/missing.txt',
      fileHash: 'book-missing',
    });

    const plan: LanImportPlanResult = {
      planId: 'plan-matrix',
      summary: {
        books: [
          {
            bookId: 'book-new',
            title: 'Brand New Book',
            format: 'txt',
            extension: 'txt',
            sizeBytes: 2048,
            state: 'new',
            eligible: true,
            needsFileDownload: true,
            localDocumentId: null,
            localTitle: null,
            position: {
              remoteAvailable: true,
              remoteProgress: 0.4,
              localHasPosition: false,
              localProgress: null,
              differs: true,
              defaultAdopt: true,
            },
            bookmarks: {
              newCount: 1,
              existingCount: 0,
              skippedCount: 0,
              entries: [
                {
                  index: 0,
                  label: 'Start Note',
                  createdAt: '2026-11-20T00:00:00.000Z',
                  status: { status: 'new' },
                },
              ],
              defaultImport: true,
            },
          },
          {
            bookId: 'book-present',
            title: 'Existing EPUB',
            format: 'epub',
            extension: 'epub',
            sizeBytes: 4096,
            state: 'alreadyPresent',
            eligible: true,
            needsFileDownload: false,
            localDocumentId: epubDoc.id,
            localTitle: epubDoc.title,
            position: {
              remoteAvailable: true,
              remoteProgress: null,
              localHasPosition: true,
              localProgress: null,
              differs: true,
              defaultAdopt: false,
            },
            bookmarks: {
              newCount: 2,
              existingCount: 1,
              skippedCount: 1,
              entries: [
                { index: 0, label: 'Ch 2', createdAt: null, status: { status: 'new' } },
                { index: 1, label: 'Ch 4', createdAt: null, status: { status: 'new' } },
                { index: 2, label: 'Intro', createdAt: null, status: { status: 'existing' } },
                {
                  index: 3,
                  label: 'Old Note',
                  createdAt: null,
                  status: { status: 'skipped', reason: { kind: 'formatMismatch' } },
                },
              ],
              defaultImport: true,
            },
          },
          {
            bookId: 'book-missing',
            title: 'Missing Book',
            format: 'txt',
            extension: 'txt',
            sizeBytes: 1024,
            state: 'missingFile',
            eligible: true,
            needsFileDownload: true,
            localDocumentId: missingDoc.id,
            localTitle: missingDoc.title,
            position: {
              remoteAvailable: false,
              remoteProgress: null,
              localHasPosition: false,
              localProgress: null,
              differs: false,
              defaultAdopt: false,
            },
            bookmarks: {
              newCount: 0,
              existingCount: 0,
              skippedCount: 0,
              entries: [],
              defaultImport: false,
            },
          },
          {
            bookId: 'book-alt',
            title: 'sample',
            format: 'txt',
            extension: 'txt',
            sizeBytes: 512,
            state: 'sameTitleDifferentVersion',
            eligible: true,
            needsFileDownload: true,
            localDocumentId: null,
            localTitle: null,
            position: {
              remoteAvailable: true,
              remoteProgress: 0.5,
              localHasPosition: false,
              localProgress: null,
              differs: true,
              defaultAdopt: true,
            },
            bookmarks: {
              newCount: 0,
              existingCount: 0,
              skippedCount: 0,
              entries: [],
              defaultImport: false,
            },
          },
        ],
      },
      defaultDecisions: [
        {
          bookId: 'book-new',
          importFile: true,
          importPosition: true,
          importBookmarks: true,
        },
        {
          bookId: 'book-present',
          importFile: false,
          importPosition: false,
          importBookmarks: true,
        },
        {
          bookId: 'book-missing',
          importFile: true,
          importPosition: false,
          importBookmarks: false,
        },
        {
          bookId: 'book-alt',
          importFile: false,
          importPosition: false,
          importBookmarks: false,
        },
      ],
    };

    const temp = bindTestStore(createMemoryBackend(), [epubDoc, missingDoc]);
    temp.setState({
      openDocumentIds: [epubDoc.id],
      lanImport: {
        phase: 'preview',
        session: {
          sessionId: 'sess-matrix',
          address: '192.168.1.42:49319',
          idleTimeoutSeconds: 600,
          permissions: { positions: true, bookmarks: true },
        },
        catalog: [],
        plan,
        planProgress: null,
        executionProgress: null,
        executionReport: null,
        activeOperationId: null,
        error: null,
      },
    });

    render(<LanImportDialog open onClose={() => undefined} />);

    // `new`: unchecking "Download book" clears and disables position + bookmarks.
    const newFileCb = screen.getByTestId('lan-import-file-checkbox-book-new');
    expect(newFileCb).toBeChecked();
    expect(screen.getByTestId('lan-import-position-checkbox-book-new')).toBeChecked();
    fireEvent.click(newFileCb);
    expect(screen.getByTestId('lan-import-position-checkbox-book-new')).not.toBeChecked();
    expect(screen.getByTestId('lan-import-position-checkbox-book-new')).toBeDisabled();
    expect(screen.getByTestId('lan-import-bookmarks-checkbox-book-new')).toBeDisabled();

    // `sameTitleDifferentVersion` starts unchecked and disables position until checked.
    const altFileCb = screen.getByTestId('lan-import-file-checkbox-book-alt');
    expect(altFileCb).not.toBeChecked();
    expect(screen.getByTestId('lan-import-position-checkbox-book-alt')).toBeDisabled();
    fireEvent.click(altFileCb);
    expect(screen.getByTestId('lan-import-position-checkbox-book-alt')).toBeEnabled();

    // `alreadyPresent` EPUB with unmeasured progress still displays `differs: true` summary and Keep yours.
    expect(screen.getByTestId('lan-import-file-status-book-present')).toHaveTextContent(
      'On this device — no file transfer needed',
    );
    expect(screen.getByTestId('lan-import-position-hint-book-present')).toHaveTextContent(
      'Keep yours',
    );
    expect(screen.getByTestId('lan-import-position-note-book-present')).toHaveTextContent(
      'Different reading position on source device',
    );
    // Open local document relabels checkbox & displays open-book flush warning once checked.
    const presentPosCb = screen.getByTestId('lan-import-position-checkbox-book-present');
    expect(presentPosCb.closest('label')).toHaveTextContent('Close and use source position');
    fireEvent.click(presentPosCb);
    expect(screen.getByTestId('lan-import-open-book-warning')).toHaveTextContent(
      '1 open book will close cleanly',
    );

    // Bookmark expander & individual bookmark deselection.
    const toggleBtn = screen.getByTestId('lan-import-bookmarks-toggle-book-present');
    expect(toggleBtn).toHaveAttribute('aria-expanded', 'false');
    fireEvent.click(toggleBtn);
    expect(toggleBtn).toHaveAttribute('aria-expanded', 'true');
    expect(screen.getByTestId('lan-import-bookmarks-list-book-present')).toHaveTextContent(
      'Already on device',
    );
    fireEvent.click(screen.getByTestId('lan-import-bookmark-checkbox-book-present-0'));
    expect(
      screen.getByTestId('lan-import-bookmarks-checkbox-book-present').closest('label'),
    ).toHaveTextContent('1 of 2 new selected');
  });

  it('closes open book before import, surfaces position conflict with 1-click override, handles mid-transfer cancel & retry, keeps session on Back to catalog, and supports Continue reading', async () => {
    const newBytes = encode('Brand New Chapter Book');
    const newBookId = 'book-brand-new-chapter';
    const sharedPresentBytes = encode('Shared Existing Book');

    const peerBooks: MemoryLanPeerBook[] = [];
    const backend = createMemoryBackend({
      lanPeer: { books: peerBooks },
    });
    const dropped = await backend.dropFiles([
      new File([sharedPresentBytes], 'existing-open.txt', { type: 'text/plain' }),
    ]);
    const rawDoc = dropped.documents[0]!;
    // Save a local cursor so §2.3 defaults to "Keep yours" (unchecked) until clicked.
    await backend.updateDocumentCursor(
      rawDoc.id,
      { format: 'txt', startByteOffset: 4, endByteOffset: 4, lineIndex: 0 },
      0.25,
    );
    const presentDoc: StudyDocument = {
      ...rawDoc,
      lastCursorAnchor: { format: 'txt', startByteOffset: 4, endByteOffset: 4, lineIndex: 0 },
      lastProgress: 0.25,
    };
    peerBooks.push(
      {
        bookId: newBookId,
        title: 'Brand New Chapter Book',
        format: 'txt',
        extension: 'txt',
        bytes: newBytes,
        fileAvailable: true,
        position: {
          anchor: { format: 'txt', startByteOffset: 8, endByteOffset: 8, lineIndex: 0 },
          progress: 0.5,
        },
        bookmarks: [
          {
            anchor: { format: 'txt', startByteOffset: 5, endByteOffset: 5, lineIndex: 0 },
            label: 'Remote Mark',
          },
        ],
      },
      {
        bookId: presentDoc.fileHash,
        title: 'Existing Open Book',
        format: 'txt',
        extension: 'txt',
        bytes: sharedPresentBytes,
        fileAvailable: true,
        position: {
          anchor: { format: 'txt', startByteOffset: 18, endByteOffset: 18, lineIndex: 0 },
          progress: 0.9,
        },
        bookmarks: [],
      },
    );

    const disconnectSpy = vi.spyOn(backend, 'lanImportDisconnect');
    const cancelSpy = vi.spyOn(backend, 'lanImportCancel');
    const executeSpy = vi.spyOn(backend, 'lanImportExecute');
    const origListDocs = backend.listDocuments.bind(backend);
    const origListBookmarks = backend.listBookmarks.bind(backend);
    let backendImportedDoc: StudyDocument | null = null;
    let backendImportedBookmark: Bookmark | null = null;
    vi.spyOn(backend, 'listDocuments').mockImplementation(async () => {
      const base = await origListDocs();
      return backendImportedDoc ? [...base, backendImportedDoc] : base;
    });
    vi.spyOn(backend, 'listBookmarks').mockImplementation(async () => {
      const base = await origListBookmarks();
      return backendImportedBookmark ? [...base, backendImportedBookmark] : base;
    });

    let gateTransfer!: () => void;
    let triggerConflictNext = true;

    const callOrder: string[] = [];
    const store = bindTestStore(backend, [presentDoc]);
    store.setState({ openDocumentIds: [presentDoc.id] });

    const originalCloseFlush = store.getState().closeDocumentAndFlush;
    const closeFlushSpy = vi.fn(async (docId: string) => {
      callOrder.push(`closeDocumentAndFlush:${docId}`);
      await originalCloseFlush(docId);
    });
    const reopenSpy = vi.fn(async () => undefined);
    store.setState({
      closeDocumentAndFlush: closeFlushSpy,
      reopenRecentDocument: reopenSpy,
    });

    executeSpy.mockImplementation(async (input, onProgress) => {
      callOrder.push(`lanImportExecute:${input.decisions.map((d) => d.bookId).join(',')}`);
      const hasOverride = input.decisions.some((d) => d.overridePositionConflict === true);

      if (triggerConflictNext && !hasOverride && input.decisions.length === 2) {
        triggerConflictNext = false;
        const pausePromise = new Promise<void>((resolve) => {
          gateTransfer = resolve;
        });
        onProgress({ phase: 'bookStarted', bookId: newBookId, bookIndex: 0, totalBooks: 2 });
        onProgress({
          phase: 'fileTransfer',
          bookId: newBookId,
          downloadedBytes: 11,
          totalBytes: newBytes.byteLength,
        });
        await pausePromise;

        return {
          books: [
            {
              bookId: newBookId,
              documentId: 'doc-new-imported',
              state: 'new',
              file: { status: 'applied' },
              position: { status: 'applied' },
              bookmarks: { status: 'applied' },
              bookmarkCounts: { inserted: 1, existing: 0, skipped: 0 },
            },
            {
              bookId: presentDoc.fileHash,
              documentId: presentDoc.id,
              state: 'alreadyPresent',
              file: { status: 'skipped', reason: 'alreadyPresent' },
              position: {
                status: 'conflict',
                code: 'lan_position_conflict',
                hasCurrentPosition: true,
                currentProgress: 0.72,
              },
              bookmarks: { status: 'skipped' },
              bookmarkCounts: { inserted: 0, existing: 0, skipped: 0 },
            },
          ],
          cancelled: false,
        };
      }

      if (hasOverride) {
        return {
          books: [
            {
              bookId: presentDoc.fileHash,
              documentId: presentDoc.id,
              state: 'alreadyPresent',
              file: { status: 'skipped' },
              position: { status: 'applied' },
              bookmarks: { status: 'skipped' },
              bookmarkCounts: { inserted: 0, existing: 0, skipped: 0 },
            },
          ],
          cancelled: false,
        };
      }

      // Subsequent batch for Cancel -> Retry test
      if (input.decisions.length === 1 && input.decisions[0]?.bookId === newBookId) {
        const secondCallIndex = executeSpy.mock.calls.length;
        if (secondCallIndex === 3) {
          onProgress({ phase: 'bookStarted', bookId: newBookId, bookIndex: 0, totalBooks: 1 });
          onProgress({
            phase: 'fileTransfer',
            bookId: newBookId,
            downloadedBytes: 5,
            totalBytes: newBytes.byteLength,
          });
          await new Promise<void>((resolve) => {
            gateTransfer = resolve;
          });
          return {
            books: [
              {
                bookId: newBookId,
                documentId: null,
                state: 'new',
                file: { status: 'cancelled' },
                position: { status: 'cancelled' },
                bookmarks: { status: 'cancelled' },
                bookmarkCounts: { inserted: 0, existing: 0, skipped: 0 },
              },
            ],
            cancelled: true,
          };
        }

        // Populate backend docs & bookmarks on retry so store live-refresh updates Recent & Bookmarks.
        backendImportedDoc = makeDoc({
          id: 'doc-new-imported',
          title: 'Brand New Chapter Book',
          filePath: '/managed/new.txt',
          fileHash: newBookId,
        });
        backendImportedBookmark = {
          id: 'bm-1',
          documentId: backendImportedDoc.id,
          anchor: { format: 'txt', startByteOffset: 5, endByteOffset: 5, lineIndex: 0 },
          label: 'Remote Mark',
          createdAt: '2026-11-23T00:00:00.000Z',
        };
        return {
          books: [
            {
              bookId: newBookId,
              documentId: backendImportedDoc.id,
              state: 'new',
              file: { status: 'applied' },
              position: { status: 'applied' },
              bookmarks: { status: 'applied' },
              bookmarkCounts: { inserted: 1, existing: 0, skipped: 0 },
            },
          ],
          cancelled: false,
        };
      }

      return { books: [], cancelled: false };
    });

    const onClose = vi.fn();
    render(<LanImportDialog open onClose={onClose} />);

    // Connect -> Catalog -> Plan both books -> Preview
    await act(async () => {
      await store.getState().connectLanImport('192.168.1.42', '123456');
    });
    fireEvent.click(screen.getByTestId('lan-import-catalog-select-all'));
    await act(async () => {
      fireEvent.click(screen.getByTestId('lan-import-review'));
    });

    // Enable position import for open book -> shows "Close and use source position"
    await waitFor(() => {
      expect(
        screen.getByTestId(`lan-import-position-checkbox-${presentDoc.fileHash}`),
      ).toBeInTheDocument();
    });
    fireEvent.click(screen.getByTestId(`lan-import-position-checkbox-${presentDoc.fileHash}`));

    // Start Batch 1 -> mid-transfer blocks Escape, backdrop click, and X close button
    fireEvent.click(screen.getByTestId('lan-import-start-execute'));
    expect(await screen.findByRole('progressbar')).toBeInTheDocument();

    fireEvent.keyDown(window, { key: 'Escape' });
    fireEvent.mouseDown(screen.getByTestId('lan-import-dialog-backdrop'));
    expect(onClose).not.toHaveBeenCalled();

    // Release transfer gate -> shows conflict + imported new book
    gateTransfer();
    expect(await screen.findByTestId('lan-import-results')).toBeInTheDocument();

    expect(callOrder[0]).toBe(`closeDocumentAndFlush:${presentDoc.id}`);
    expect(callOrder[1]).toContain('lanImportExecute:');

    const conflictBox = screen.getByTestId(`lan-import-conflict-${presentDoc.fileHash}`);
    expect(conflictBox).toHaveTextContent('72%');

    // Click 1-click "Replace with source position anyway"
    fireEvent.click(screen.getByTestId(`lan-import-conflict-override-${presentDoc.fileHash}`));
    await waitFor(() => {
      expect(
        screen.queryByTestId(`lan-import-conflict-${presentDoc.fileHash}`),
      ).not.toBeInTheDocument();
    });
    // First imported book stayed visible in merged report!
    expect(screen.getByTestId(`lan-import-continue-${newBookId}`)).toBeInTheDocument();

    // Back to catalog MUST NOT call lanImportDisconnect (`R3-09`)
    fireEvent.click(screen.getByTestId('lan-import-back-to-catalog'));
    await waitFor(() => {
      expect(screen.getByTestId('lan-import-catalog-list')).toBeInTheDocument();
    });
    expect(disconnectSpy).not.toHaveBeenCalled();

    // Plan only the new book -> start -> cancel mid-transfer -> Retry failed items
    fireEvent.click(screen.getByTestId('lan-import-catalog-clear'));
    fireEvent.click(screen.getByTestId(`lan-import-catalog-checkbox-${newBookId}`));
    await act(async () => {
      fireEvent.click(screen.getByTestId('lan-import-review'));
    });
    fireEvent.click(await screen.findByTestId('lan-import-start-execute'));
    expect(await screen.findByRole('progressbar')).toBeInTheDocument();

    fireEvent.click(screen.getByTestId('lan-import-cancel-transfer'));
    expect(cancelSpy).toHaveBeenCalled();
    gateTransfer();

    expect(await screen.findByTestId('lan-import-results-banner')).toHaveAttribute(
      'data-report-status',
      'cancelled',
    );
    fireEvent.click(screen.getByTestId('lan-import-retry-failed'));

    await waitFor(() => {
      expect(screen.getByTestId('lan-import-results-banner')).toHaveAttribute(
        'data-report-status',
        'completed',
      );
    });
    expect(
      store.getState().bookmarks.filter((b) => b.documentId === 'doc-new-imported'),
    ).toHaveLength(1);

    // Continue reading disconnects, closes dialog, and opens document cleanly
    fireEvent.click(screen.getByTestId(`lan-import-continue-${newBookId}`));
    await waitFor(() => {
      expect(disconnectSpy).toHaveBeenCalledTimes(1);
      expect(onClose).toHaveBeenCalledTimes(1);
      expect(reopenSpy).toHaveBeenCalledWith('doc-new-imported');
    });
  });

  it('Done disconnects and closes cleanly', async () => {
    const backend = createMemoryBackend({
      lanPeer: { books: [] },
    });
    const disconnectSpy = vi.spyOn(backend, 'lanImportDisconnect');
    const store = bindTestStore(backend);
    store.setState({
      lanImport: {
        phase: 'results',
        session: {
          sessionId: 'sess-done',
          address: '192.168.1.42:49319',
          idleTimeoutSeconds: 600,
          permissions: { positions: true, bookmarks: true },
        },
        catalog: [],
        plan: null,
        planProgress: null,
        executionProgress: null,
        executionReport: { books: [], cancelled: false },
        activeOperationId: null,
        error: null,
      },
    });
    const onClose = vi.fn();

    render(<LanImportDialog open onClose={onClose} />);
    fireEvent.click(screen.getByTestId('lan-import-done'));

    await waitFor(() => {
      expect(disconnectSpy).toHaveBeenCalledWith('sess-done');
      expect(onClose).toHaveBeenCalledTimes(1);
    });
  });

  it('preserves position conflict across bookmark-only retry, re-checks CAS on override, and saves final position (#169)', async () => {
    const bookBytes = encode('Shared Novel With Concurrent Position Edits');
    const syncedAnchor = {
      format: 'txt' as const,
      startByteOffset: 15,
      endByteOffset: 15,
      lineIndex: 2,
    };
    const peerBooks: MemoryLanPeerBook[] = [];
    const backend = createMemoryBackend({
      lanPeer: { books: peerBooks },
    });
    const dropped = await backend.dropFiles([
      new File([bookBytes], 'shared-novel.txt', { type: 'text/plain' }),
    ]);
    const localDoc = dropped.documents[0]!;
    await backend.updateDocumentCursor(
      localDoc.id,
      { format: 'txt', startByteOffset: 2, endByteOffset: 2, lineIndex: 0 },
      0.2,
    );
    const initialDoc: StudyDocument = {
      ...localDoc,
      lastCursorAnchor: { format: 'txt', startByteOffset: 2, endByteOffset: 2, lineIndex: 0 },
      lastProgress: 0.2,
    };
    peerBooks.push({
      bookId: localDoc.fileHash,
      title: 'Shared Novel With Concurrent Position Edits',
      format: 'txt',
      extension: 'txt',
      bytes: bookBytes,
      fileAvailable: true,
      position: { anchor: syncedAnchor, progress: 0.9 },
      bookmarks: [
        {
          anchor: { format: 'txt', startByteOffset: 5, endByteOffset: 8, lineIndex: 0 },
          label: 'Important Passage',
        },
      ],
    });

    const recordedDecisions: BookImportDecision[][] = [];
    let attempt = 0;
    const executeSpy = vi.spyOn(backend, 'lanImportExecute').mockImplementation(async (input) => {
      recordedDecisions.push(input.decisions.map((d) => ({ ...d })));
      attempt += 1;

      // Batch 1: position returns CAS conflict (61%), bookmarks write fails.
      if (attempt === 1) {
        return {
          books: [
            {
              bookId: localDoc.fileHash,
              documentId: localDoc.id,
              state: 'alreadyPresent',
              file: { status: 'skipped', reason: 'alreadyPresent' },
              position: {
                status: 'conflict',
                code: 'lan_position_conflict',
                hasCurrentPosition: true,
                currentProgress: 0.61,
              },
              bookmarks: {
                status: 'failed',
                error: { code: 'lan_disk_full', message: 'no space left' },
              },
              bookmarkCounts: { inserted: 0, existing: 0, skipped: 0 },
            },
          ],
          cancelled: false,
        };
      }

      // Batch 2 (Retry failed items): only bookmarks requested -> backend skips position, applies bookmark.
      if (attempt === 2) {
        return {
          books: [
            {
              bookId: localDoc.fileHash,
              documentId: localDoc.id,
              state: 'alreadyPresent',
              file: { status: 'skipped', reason: 'alreadyPresent' },
              position: { status: 'skipped' },
              bookmarks: { status: 'applied' },
              bookmarkCounts: { inserted: 1, existing: 0, skipped: 0 },
            },
          ],
          cancelled: false,
        };
      }

      // Batch 3 (First explicit position override): cursor moved again -> second CAS conflict (84%).
      if (attempt === 3) {
        return {
          books: [
            {
              bookId: localDoc.fileHash,
              documentId: localDoc.id,
              state: 'alreadyPresent',
              file: { status: 'skipped', reason: 'alreadyPresent' },
              position: {
                status: 'conflict',
                code: 'lan_position_conflict',
                hasCurrentPosition: true,
                currentProgress: 0.84,
              },
              bookmarks: { status: 'skipped' },
              bookmarkCounts: { inserted: 0, existing: 0, skipped: 0 },
            },
          ],
          cancelled: false,
        };
      }

      // Batch 4 (Second explicit position override): applies synced position into backend DB cleanly.
      await backend.updateDocumentCursor(localDoc.id, syncedAnchor, 0.9);
      return {
        books: [
          {
            bookId: localDoc.fileHash,
            documentId: localDoc.id,
            state: 'alreadyPresent',
            file: { status: 'skipped', reason: 'alreadyPresent' },
            position: { status: 'applied' },
            bookmarks: { status: 'skipped' },
            bookmarkCounts: { inserted: 0, existing: 0, skipped: 0 },
          },
        ],
        cancelled: false,
      };
    });

    const store = bindTestStore(backend, [initialDoc]);
    render(<LanImportDialog open onClose={() => undefined} />);

    await act(async () => {
      await store.getState().connectLanImport('192.168.1.42', '123456');
    });
    fireEvent.click(screen.getByTestId(`lan-import-catalog-checkbox-${localDoc.fileHash}`));
    await act(async () => {
      fireEvent.click(screen.getByTestId('lan-import-review'));
    });

    // Opt in to source position (bookmarks are already checked by default).
    fireEvent.click(await screen.findByTestId(`lan-import-position-checkbox-${localDoc.fileHash}`));
    fireEvent.click(screen.getByTestId('lan-import-start-execute'));

    // Step 1 result: conflict (61%) AND failed bookmarks + Retry failed items visible.
    expect(await screen.findByTestId(`lan-import-conflict-${localDoc.fileHash}`)).toHaveTextContent(
      '61%',
    );
    expect(screen.getByTestId(`lan-import-conflict-override-${localDoc.fileHash}`)).toBeEnabled();
    expect(screen.getByTestId('lan-import-retry-failed')).toBeEnabled();

    // Step 2: Retry ONLY failed bookmarks -> conflict (61%) MUST stay visible alongside Imported (+1)!
    fireEvent.click(screen.getByTestId('lan-import-retry-failed'));
    await waitFor(() => {
      expect(executeSpy).toHaveBeenCalledTimes(2);
    });
    const rowAfterRetry = screen.getByTestId('lan-import-result-row');
    expect(rowAfterRetry).toHaveTextContent('Bookmarks: Imported (+1)');
    expect(screen.getByTestId(`lan-import-conflict-${localDoc.fileHash}`)).toHaveTextContent('61%');
    expect(screen.getByTestId(`lan-import-conflict-override-${localDoc.fileHash}`)).toBeEnabled();
    expect(screen.queryByTestId('lan-import-retry-failed')).not.toBeInTheDocument();

    // Step 3: Explicit confirm hits a fresh conflict (84%) because local moved again.
    fireEvent.click(screen.getByTestId(`lan-import-conflict-override-${localDoc.fileHash}`));
    await waitFor(() => {
      expect(executeSpy).toHaveBeenCalledTimes(3);
      expect(screen.getByTestId(`lan-import-conflict-${localDoc.fileHash}`)).toHaveTextContent(
        '84%',
      );
    });
    expect(screen.getByTestId('lan-import-result-row')).toHaveTextContent(
      'Bookmarks: Imported (+1)',
    );

    // Step 4: Confirm again -> Position: Applied, Bookmarks preserved, backend cursor saved!
    fireEvent.click(screen.getByTestId(`lan-import-conflict-override-${localDoc.fileHash}`));
    await waitFor(() => {
      expect(executeSpy).toHaveBeenCalledTimes(4);
      expect(
        screen.queryByTestId(`lan-import-conflict-${localDoc.fileHash}`),
      ).not.toBeInTheDocument();
    });
    expect(screen.getByTestId('lan-import-result-row')).toHaveTextContent('Position: Applied');
    expect(screen.getByTestId('lan-import-result-row')).toHaveTextContent(
      'Bookmarks: Imported (+1)',
    );

    expect(recordedDecisions).toEqual([
      [
        {
          bookId: localDoc.fileHash,
          importFile: false,
          importPosition: true,
          importBookmarks: true,
          overridePositionConflict: false,
        },
      ],
      [
        {
          bookId: localDoc.fileHash,
          importFile: false,
          importPosition: false,
          importBookmarks: true,
          overridePositionConflict: false,
        },
      ],
      [
        {
          bookId: localDoc.fileHash,
          importFile: false,
          importPosition: true,
          importBookmarks: false,
          overridePositionConflict: true,
        },
      ],
      [
        {
          bookId: localDoc.fileHash,
          importFile: false,
          importPosition: true,
          importBookmarks: false,
          overridePositionConflict: true,
        },
      ],
    ]);

    const finalDoc = store.getState().documents.find((doc) => doc.id === localDoc.id);
    expect(finalDoc?.lastCursorAnchor).toEqual(syncedAnchor);
    expect(finalDoc?.lastProgress).toBe(0.9);
  });

  it('keeps Catalog Close in an explicit Disconnecting stage until disconnect settles and rejects second connection or Enter/Retry (#169)', async () => {
    let releaseDisconnect!: () => void;
    const disconnectGate = new Promise<void>((resolve) => {
      releaseDisconnect = resolve;
    });

    const backend = createMemoryBackend();
    const connectSpy = vi.spyOn(backend, 'lanImportConnect').mockResolvedValue({
      sessionId: 'sess-old',
      address: '192.168.1.42:49319',
      idleTimeoutSeconds: 600,
      permissions: { positions: true, bookmarks: true },
    });
    vi.spyOn(backend, 'lanImportCatalog').mockResolvedValue([]);
    const disconnectSpy = vi
      .spyOn(backend, 'lanImportDisconnect')
      .mockImplementation(() => disconnectGate);

    const store = bindTestStore(backend);
    const onClose = vi.fn();

    render(<LanImportDialog open onClose={onClose} />);
    fireEvent.change(screen.getByTestId('lan-import-address-input'), {
      target: { value: '192.168.1.42' },
    });
    fireEvent.change(screen.getByTestId('lan-import-code-input'), {
      target: { value: '123456' },
    });
    fireEvent.click(screen.getByTestId('lan-import-connect-submit'));
    await screen.findByTestId('lan-import-catalog-list');
    expect(connectSpy).toHaveBeenCalledTimes(1);

    // Click Close in Catalog while disconnect Promise is pending.
    const dialog = screen.getByTestId('lan-import-dialog');
    fireEvent.click(within(dialog).getByRole('button', { name: 'Close' }));

    expect(await screen.findByTestId('lan-import-disconnecting')).toHaveTextContent(
      'Disconnecting…',
    );
    expect(store.getState().lanImport.phase).toBe('disconnecting');
    expect(disconnectSpy).toHaveBeenCalledTimes(1);
    expect(disconnectSpy).toHaveBeenCalledWith('sess-old');
    expect(onClose).not.toHaveBeenCalled();

    // Attempts to close again, press Enter/Escape, click backdrop, or invoke connect/retry are blocked.
    const headerClose = screen.getByRole('button', { name: 'Close Import from Another Device' });
    expect(headerClose).toBeDisabled();
    fireEvent.click(headerClose);
    fireEvent.keyDown(window, { key: 'Escape' });
    fireEvent.mouseDown(screen.getByTestId('lan-import-dialog-backdrop'));
    fireEvent.keyDown(dialog, { key: 'Enter', code: 'Enter' });
    expect(screen.queryByTestId('lan-import-connect-submit')).not.toBeInTheDocument();
    expect(screen.queryByTestId('lan-import-connect-retry')).not.toBeInTheDocument();
    expect(await store.getState().connectLanImport('192.168.1.99:49319', '654321')).toBeNull();

    expect(connectSpy).toHaveBeenCalledTimes(1);
    expect(disconnectSpy).toHaveBeenCalledTimes(1);
    expect(onClose).not.toHaveBeenCalled();

    await act(async () => {
      releaseDisconnect();
      await disconnectGate;
    });

    await waitFor(() => {
      expect(onClose).toHaveBeenCalledTimes(1);
    });
    expect(connectSpy).toHaveBeenCalledTimes(1);
    expect(disconnectSpy).toHaveBeenCalledTimes(1);
    expect(store.getState().lanImport.session).toBeNull();
    expect(store.getState().lanImport.phase).toBe('idle');
  });

  it('waits for disconnect before closing on Done/Continue reading or unlocking Connect on Preview Disconnect & Results Reconnect (#169)', async () => {
    let releaseDisconnect!: () => void;
    const disconnectGate = () =>
      new Promise<void>((resolve) => {
        releaseDisconnect = resolve;
      });

    const backend = createMemoryBackend();
    const connectSpy = vi.spyOn(backend, 'lanImportConnect').mockResolvedValue({
      sessionId: 'sess-flow',
      address: '192.168.1.42:49319',
      idleTimeoutSeconds: 600,
      permissions: { positions: true, bookmarks: true },
    });
    const disconnectSpy = vi
      .spyOn(backend, 'lanImportDisconnect')
      .mockImplementation(disconnectGate);

    const importedDoc = makeDoc({ id: 'doc-continue', title: 'Imported Chronicle' });
    const store = bindTestStore(backend, [importedDoc]);
    const reopenSpy = vi.fn(async () => undefined);
    store.setState({ reopenRecentDocument: reopenSpy });
    useStudySyncStore.setState({ reopenRecentDocument: reopenSpy });

    // A. Results -> Continue reading waits for disconnect before closing and opening document.
    store.setState({
      lanImport: {
        phase: 'results',
        session: {
          sessionId: 'sess-flow',
          address: '192.168.1.42:49319',
          idleTimeoutSeconds: 600,
          permissions: { positions: true, bookmarks: true },
        },
        catalog: [
          {
            bookId: importedDoc.fileHash,
            title: importedDoc.title,
            format: 'txt',
            rawFormat: 'txt',
            extension: 'txt',
            sizeBytes: 12,
            fileAvailable: true,
            hasPosition: false,
            bookmarkCount: 0,
            state: 'alreadyPresent',
            eligible: true,
            needsFileDownload: false,
            localDocumentId: importedDoc.id,
            localTitle: importedDoc.title,
          },
        ],
        plan: null,
        planProgress: null,
        executionProgress: null,
        executionReport: {
          books: [
            {
              bookId: importedDoc.fileHash,
              documentId: importedDoc.id,
              state: 'new',
              file: { status: 'applied' },
              position: { status: 'skipped' },
              bookmarks: { status: 'skipped' },
              bookmarkCounts: { inserted: 0, existing: 0, skipped: 0 },
            },
          ],
          cancelled: false,
        },
        activeOperationId: null,
        error: null,
      },
    });
    const onCloseContinue = vi.fn();
    const viewA = render(<LanImportDialog open onClose={onCloseContinue} />);

    fireEvent.click(screen.getByTestId(`lan-import-continue-${importedDoc.fileHash}`));
    fireEvent.click(screen.getByTestId('lan-import-dialog'));
    fireEvent.keyDown(screen.getByTestId('lan-import-dialog'), { key: 'Enter', code: 'Enter' });
    expect(await screen.findByTestId('lan-import-disconnecting')).toBeInTheDocument();
    expect(onCloseContinue).not.toHaveBeenCalled();
    expect(reopenSpy).not.toHaveBeenCalled();
    expect(disconnectSpy).toHaveBeenCalledTimes(1);

    await act(async () => {
      releaseDisconnect();
    });
    await waitFor(() => {
      expect(onCloseContinue).toHaveBeenCalledTimes(1);
      expect(reopenSpy).toHaveBeenCalledWith(importedDoc.id);
    });
    expect(store.getState().lanImport.session).toBeNull();
    viewA.unmount();

    // B. Preview -> Disconnect stays in dialog under Disconnecting… until disconnect finishes,
    // refusing connect attempts until Connect unlocks again.
    disconnectSpy.mockClear();
    connectSpy.mockClear();
    store.setState({
      lanImport: {
        phase: 'preview',
        session: {
          sessionId: 'sess-preview',
          address: '192.168.1.42:49319',
          idleTimeoutSeconds: 600,
          permissions: { positions: true, bookmarks: true },
        },
        catalog: [],
        plan: { planId: 'plan-1', summary: { books: [] }, defaultDecisions: [] },
        planProgress: null,
        executionProgress: null,
        executionReport: null,
        activeOperationId: null,
        error: null,
      },
    });
    const onClosePreview = vi.fn();
    const viewB = render(<LanImportDialog open onClose={onClosePreview} />);

    fireEvent.click(screen.getByTestId('lan-import-preview-disconnect'));
    expect(await screen.findByTestId('lan-import-disconnecting')).toBeInTheDocument();
    expect(screen.queryByTestId('lan-import-connect-submit')).not.toBeInTheDocument();
    expect(await store.getState().connectLanImport('192.168.1.42:49319', '123456')).toBeNull();
    expect(connectSpy).toHaveBeenCalledTimes(0);

    await act(async () => {
      releaseDisconnect();
    });
    expect(await screen.findByTestId('lan-import-connect-submit')).toBeEnabled();
    expect(onClosePreview).not.toHaveBeenCalled();
    expect(disconnectSpy).toHaveBeenCalledTimes(1);
    viewB.unmount();

    // C. Results -> Reconnect and Results -> Done both wait for disconnect to finish.
    disconnectSpy.mockClear();
    store.setState({
      lanImport: {
        phase: 'results',
        session: {
          sessionId: 'sess-reconnect',
          address: '192.168.1.42:49319',
          idleTimeoutSeconds: 600,
          permissions: { positions: true, bookmarks: true },
        },
        catalog: [],
        plan: null,
        planProgress: null,
        executionProgress: null,
        executionReport: {
          books: [],
          cancelled: false,
          sessionError: { code: 'lan_source_stopped', message: 'stopped' },
        },
        activeOperationId: null,
        error: null,
      },
    });
    const onCloseResults = vi.fn();
    const viewC = render(<LanImportDialog open onClose={onCloseResults} />);
    fireEvent.click(screen.getByTestId('lan-import-reconnect'));
    expect(await screen.findByTestId('lan-import-disconnecting')).toBeInTheDocument();
    await act(async () => {
      releaseDisconnect();
    });
    expect(await screen.findByTestId('lan-import-connect-submit')).toBeEnabled();
    expect(disconnectSpy).toHaveBeenCalledTimes(1);
    expect(onCloseResults).not.toHaveBeenCalled();
    viewC.unmount();

    // Now test Results -> Done waits cleanly.
    disconnectSpy.mockClear();
    const onCloseDone = vi.fn();
    store.setState({
      lanImport: {
        phase: 'results',
        session: {
          sessionId: 'sess-done-wait',
          address: '192.168.1.42:49319',
          idleTimeoutSeconds: 600,
          permissions: { positions: true, bookmarks: true },
        },
        catalog: [],
        plan: null,
        planProgress: null,
        executionProgress: null,
        executionReport: {
          books: [],
          cancelled: false,
        },
        activeOperationId: null,
        error: null,
      },
    });
    const viewD = render(<LanImportDialog open onClose={onCloseDone} />);
    fireEvent.click(screen.getByTestId('lan-import-done'));
    expect(await screen.findByTestId('lan-import-disconnecting')).toBeInTheDocument();
    expect(onCloseDone).not.toHaveBeenCalled();
    await act(async () => {
      releaseDisconnect();
    });
    await waitFor(() => {
      expect(onCloseDone).toHaveBeenCalledTimes(1);
    });
    expect(disconnectSpy).toHaveBeenCalledTimes(1);
    viewD.unmount();
  });

  it('disables Connect, Retry, and Enter submit during disconnecting and prevents late connect resolution from restoring a session (#169)', async () => {
    // 1. Disconnecting phase disables Connect, Retry, and Enter form submission on Connect step.
    const backend = createMemoryBackend();
    const connectSpy = vi.spyOn(backend, 'lanImportConnect');
    const store = bindTestStore(backend);
    store.setState({
      lanImport: {
        phase: 'disconnecting',
        session: null,
        catalog: [],
        plan: null,
        planProgress: null,
        executionProgress: null,
        executionReport: null,
        activeOperationId: null,
        error: { code: 'lan_auth_invalid', message: 'Wrong code' },
      },
    });

    function ConnectStepHarness() {
      const controller = useLanImportConnect();
      const inputRef = createRef<HTMLInputElement>();
      return <LanImportConnectStep controller={controller} addressInputRef={inputRef} />;
    }

    const harnessView = render(<ConnectStepHarness />);
    expect(screen.getByTestId('lan-import-address-input')).toBeDisabled();
    expect(screen.getByTestId('lan-import-code-input')).toBeDisabled();
    const retryBtn = screen.getByTestId('lan-import-connect-retry');
    expect(retryBtn).toBeDisabled();
    fireEvent.click(retryBtn);
    fireEvent.submit(document.getElementById('lan-import-connect-form') as HTMLFormElement);
    expect(connectSpy).not.toHaveBeenCalled();
    harnessView.unmount();

    // 2. Late old `lanImportConnect` resolving during/after `disconnectLanImport` never leaves a stale session.
    let resolveLateConnect!: (session: {
      sessionId: string;
      address: string;
      idleTimeoutSeconds: number;
      permissions: { positions: boolean; bookmarks: boolean };
    }) => void;
    let releaseCancel!: (value: boolean) => void;
    connectSpy.mockReset();
    connectSpy.mockImplementationOnce(
      () =>
        new Promise((resolve) => {
          resolveLateConnect = resolve;
        }),
    );
    const cancelSpy = vi.spyOn(backend, 'lanImportCancel').mockImplementationOnce(
      () =>
        new Promise((resolve) => {
          releaseCancel = resolve;
        }),
    );
    const disconnectSpy = vi.spyOn(backend, 'lanImportDisconnect').mockResolvedValue(undefined);

    const lateStore = bindTestStore(backend);
    const onClose = vi.fn();
    render(<LanImportDialog open onClose={onClose} />);

    fireEvent.change(screen.getByTestId('lan-import-address-input'), {
      target: { value: '192.168.1.42' },
    });
    fireEvent.change(screen.getByTestId('lan-import-code-input'), {
      target: { value: '123456' },
    });
    fireEvent.click(screen.getByTestId('lan-import-connect-submit'));
    await waitFor(() => {
      expect(connectSpy).toHaveBeenCalledTimes(1);
    });

    fireEvent.click(screen.getByRole('button', { name: 'Close Import from Another Device' }));
    expect(await screen.findByTestId('lan-import-disconnecting')).toBeInTheDocument();
    expect(cancelSpy).toHaveBeenCalledTimes(1);
    expect(onClose).not.toHaveBeenCalled();

    // Late connect resolves while still disconnecting: must proactively disconnect orphan, keep disconnecting, then close to idle.
    await act(async () => {
      resolveLateConnect({
        sessionId: 'sess-late-orphan',
        address: '192.168.1.42:49319',
        idleTimeoutSeconds: 600,
        permissions: { positions: true, bookmarks: true },
      });
    });
    expect(disconnectSpy).toHaveBeenCalledWith('sess-late-orphan');
    expect(lateStore.getState().lanImport.session).toBeNull();
    expect(lateStore.getState().lanImport.phase).toBe('disconnecting');

    await act(async () => {
      releaseCancel(true);
    });
    await waitFor(() => {
      expect(onClose).toHaveBeenCalledTimes(1);
    });
    expect(lateStore.getState().lanImport.session).toBeNull();
    expect(lateStore.getState().lanImport.phase).toBe('idle');
    expect(connectSpy).toHaveBeenCalledTimes(1);
  });

  it('allows recovering a hidden AlreadyPresent synced book via LAN re-import even when position and bookmarks match (#225)', async () => {
    const payload = new TextEncoder().encode('Chapter 1\nSynced novel text\n');
    const anchor = {
      format: 'txt' as const,
      startByteOffset: 0,
      endByteOffset: 9,
      lineIndex: 0,
    };
    const backend = createMemoryBackend({
      library: {},
      lanPeer: {
        books: [
          {
            title: 'Hidden Synced Novel',
            format: 'txt',
            extension: 'txt',
            bytes: payload,
            position: { anchor, progress: 0.4 },
            bookmarks: [{ anchor, label: 'Opening', createdAt: '2026-11-20T00:00:00Z' }],
          },
        ],
      },
    });

    // Seed the managed book locally via initial LAN import (matching position + bookmark), then hide it from Recent.
    const store = bindTestStore(backend, []);
    await store.getState().initialize();
    await store.getState().connectLanImport('192.168.1.42', '123456');
    const bookHash = store.getState().lanImport.catalog[0]!.bookId;
    const initialPlan = await store.getState().planLanImport([bookHash]);
    expect(initialPlan).not.toBeNull();
    await store.getState().executeLanImport(initialPlan!.defaultDecisions);
    await store.getState().disconnectLanImport();

    const importedDoc = store.getState().documents.find((d) => d.fileHash === bookHash)!;
    expect(importedDoc.isManagedCopy).toBe(true);
    await store.getState().hideRecentDocument(importedDoc.id);
    expect(
      store.getState().documents.find((d) => d.id === importedDoc.id)?.hiddenFromRecentAt,
    ).toBeTruthy();

    render(<LanImportDialog open onClose={() => undefined} />);

    // Connect and verify catalog shows "Hidden from Recent" alongside "On this device".
    fireEvent.change(screen.getByTestId('lan-import-address-input'), {
      target: { value: '192.168.1.42' },
    });
    fireEvent.change(screen.getByTestId('lan-import-code-input'), {
      target: { value: '123456' },
    });
    fireEvent.click(screen.getByTestId('lan-import-connect-submit'));

    expect(await screen.findByTestId(`lan-import-catalog-hidden-${bookHash}`)).toHaveTextContent(
      'Hidden from Recent',
    );

    // Select the book and proceed to Preview.
    fireEvent.click(screen.getByTestId(`lan-import-catalog-checkbox-${bookHash}`));
    fireEvent.click(screen.getByTestId('lan-import-review'));

    // Preview enables Import via the Restore to Recent checkbox (0 file transfer).
    const restoreCheckbox = (await screen.findByTestId(
      `lan-import-restore-recent-checkbox-${bookHash}`,
    )) as HTMLInputElement;
    expect(restoreCheckbox.checked).toBe(true);
    expect(screen.getByTestId('lan-import-action-summary')).toHaveTextContent(
      'Restore 1 book to Recent',
    );
    expect(screen.getByTestId('lan-import-start-execute')).toBeEnabled();

    fireEvent.click(screen.getByTestId('lan-import-start-execute'));

    // Results screen shows Recent: Restored badge + Continue reading button, and store unhides it.
    expect(await screen.findByTestId(`lan-import-restored-badge-${bookHash}`)).toHaveTextContent(
      'Recent: Restored',
    );
    expect(screen.getByTestId(`lan-import-continue-${bookHash}`)).toBeInTheDocument();
    await waitFor(() => {
      const restored = store.getState().documents.find((d) => d.id === importedDoc.id);
      expect(restored?.hiddenFromRecentAt).toBeNull();
    });
  });

  it('surfaces blocked and retryable failed restore-only outcomes without showing Continue reading (#225)', async () => {
    const payloadA = new TextEncoder().encode('Book A removed before restore');
    const payloadB = new TextEncoder().encode('Book B transient restore write error');
    const baseBackend = createMemoryBackend({
      library: {},
      lanPeer: {
        books: [
          {
            title: 'Book A',
            format: 'txt',
            extension: 'txt',
            bytes: payloadA,
          },
          {
            title: 'Book B',
            format: 'txt',
            extension: 'txt',
            bytes: payloadB,
          },
        ],
      },
    });

    // Seed both managed books locally and hide them from Recent.
    const seedStore = bindTestStore(baseBackend, []);
    await seedStore.getState().initialize();
    await seedStore.getState().connectLanImport('192.168.1.42', '123456');
    const catalog = seedStore.getState().lanImport.catalog;
    const bookAHash = catalog.find((b) => b.title === 'Book A')!.bookId;
    const bookBHash = catalog.find((b) => b.title === 'Book B')!.bookId;
    const initialPlan = await seedStore.getState().planLanImport([bookAHash, bookBHash]);
    await seedStore.getState().executeLanImport(initialPlan!.defaultDecisions);
    await seedStore.getState().disconnectLanImport();

    const docA = seedStore.getState().documents.find((d) => d.fileHash === bookAHash)!;
    const docB = seedStore.getState().documents.find((d) => d.fileHash === bookBHash)!;
    await seedStore.getState().hideRecentDocument(docA.id);
    await seedStore.getState().hideRecentDocument(docB.id);

    // Intercept the first lanImportExecute so Book A is deleted right before execution (blocked)
    // and Book B hits a retryable write error on the first attempt, then succeeds on retry.
    let executeAttempt = 0;
    const submittedDecisions: Array<readonly { bookId: string; restoreToRecent?: boolean }[]> = [];
    const backend = {
      ...baseBackend,
      lanImportExecute: async (
        input: Parameters<typeof baseBackend.lanImportExecute>[0],
        onProgress: Parameters<typeof baseBackend.lanImportExecute>[1],
      ) => {
        executeAttempt += 1;
        submittedDecisions.push(input.decisions);
        if (executeAttempt === 1) {
          await baseBackend.deleteManagedDocumentCopy(docA.id);
          const real = await baseBackend.lanImportExecute(
            {
              ...input,
              decisions: input.decisions.filter((d) => d.bookId === bookAHash),
            },
            onProgress,
          );
          return {
            cancelled: false,
            books: [
              real.books[0]!,
              {
                bookId: bookBHash,
                documentId: docB.id,
                state: 'alreadyPresent' as const,
                file: { status: 'skipped' as const },
                position: { status: 'skipped' as const },
                bookmarks: { status: 'skipped' as const },
                bookmarkCounts: { inserted: 0, existing: 0, skipped: 0 },
                restoredToRecent: false,
                restoreToRecent: {
                  status: 'failed' as const,
                  error: { code: 'io', message: 'SQLite busy during restore' },
                },
              },
            ],
          };
        }
        return baseBackend.lanImportExecute(input, onProgress);
      },
    };

    const store = bindTestStore(backend, []);
    await store.getState().initialize();

    render(<LanImportDialog open onClose={() => undefined} />);

    fireEvent.change(screen.getByTestId('lan-import-address-input'), {
      target: { value: '192.168.1.42' },
    });
    fireEvent.change(screen.getByTestId('lan-import-code-input'), {
      target: { value: '123456' },
    });
    fireEvent.click(screen.getByTestId('lan-import-connect-submit'));

    fireEvent.click(await screen.findByTestId(`lan-import-catalog-checkbox-${bookAHash}`));
    fireEvent.click(screen.getByTestId(`lan-import-catalog-checkbox-${bookBHash}`));
    fireEvent.click(screen.getByTestId('lan-import-review'));

    fireEvent.click(await screen.findByTestId('lan-import-start-execute'));

    // Neither book succeeded: banner shows 0 succeeded, 2 not completed, and neither offers Continue reading.
    expect(await screen.findByTestId('lan-import-results-banner')).toHaveTextContent(
      '0 succeeded, 2 not completed.',
    );
    expect(screen.getByTestId(`lan-import-restore-outcome-badge-${bookAHash}`)).toHaveTextContent(
      'Recent: Blocked',
    );
    expect(screen.getByTestId(`lan-import-restore-outcome-badge-${bookBHash}`)).toHaveTextContent(
      'Recent: Failed',
    );
    expect(screen.queryByTestId(`lan-import-continue-${bookAHash}`)).not.toBeInTheDocument();
    expect(screen.queryByTestId(`lan-import-continue-${bookBHash}`)).not.toBeInTheDocument();
    const rowB = screen
      .getAllByTestId('lan-import-result-row')
      .find((el) => el.getAttribute('data-book-id') === bookBHash)!;
    expect(rowB).toHaveAttribute('data-book-status', 'attention');
    expect(rowB).toHaveTextContent('SQLite busy during restore');

    // Retry failed items retries ONLY Book B with restoreToRecent: true (not blocked Book A).
    fireEvent.click(screen.getByTestId('lan-import-retry-failed'));

    expect(await screen.findByTestId(`lan-import-restored-badge-${bookBHash}`)).toHaveTextContent(
      'Recent: Restored',
    );
    expect(screen.getByTestId('lan-import-results-banner')).toHaveTextContent(
      '1 succeeded, 1 not completed.',
    );
    expect(screen.getByTestId(`lan-import-continue-${bookBHash}`)).toBeInTheDocument();
    expect(screen.queryByTestId(`lan-import-continue-${bookAHash}`)).not.toBeInTheDocument();
    expect(screen.queryByTestId('lan-import-retry-failed')).not.toBeInTheDocument();
    expect(submittedDecisions[1]).toEqual([
      expect.objectContaining({ bookId: bookBHash, restoreToRecent: true }),
    ]);
  });

  it('blocks combined Use source position + Restore to Recent when annotated copy is deleted before write (#225)', async () => {
    const payload = new TextEncoder().encode('Line one\nLine two annotated book\n');
    const remoteAnchor = {
      format: 'txt' as const,
      startByteOffset: 0,
      endByteOffset: 8,
      lineIndex: 0,
    };
    const localAnchor = {
      format: 'txt' as const,
      startByteOffset: 0,
      endByteOffset: 4,
      lineIndex: 0,
    };
    const baseBackend = createMemoryBackend({
      library: {},
      lanPeer: {
        books: [
          {
            title: 'Annotated Hidden Book',
            format: 'txt',
            extension: 'txt',
            bytes: payload,
            position: { anchor: remoteAnchor, progress: 0.75 },
          },
        ],
      },
    });

    // Seed the managed book locally (file only, local progress 0.25), annotate it, and hide it.
    const seedStore = bindTestStore(baseBackend, []);
    await seedStore.getState().initialize();
    await seedStore.getState().connectLanImport('192.168.1.42', '123456');
    const bookHash = seedStore.getState().lanImport.catalog[0]!.bookId;
    const initialPlan = await seedStore.getState().planLanImport([bookHash]);
    await seedStore
      .getState()
      .executeLanImport(
        initialPlan!.defaultDecisions.map((d) => ({ ...d, importPosition: false })),
      );
    await seedStore.getState().disconnectLanImport();

    const doc = seedStore.getState().documents.find((d) => d.fileHash === bookHash)!;
    const notebookId = seedStore.getState().notebook!.id;
    await baseBackend.updateDocumentCursor(doc.id, localAnchor, 0.25);
    await baseBackend.createExcerpt({
      documentId: doc.id,
      notebookId,
      anchor: localAnchor,
      excerptText: 'Line',
      excerptImagePng: null,
      color: '#fde047',
      parentNodeId: null,
      posX: 0,
      posY: 0,
    });
    await seedStore.getState().hideRecentDocument(doc.id);

    // Delete the annotated managed copy right before lanImportExecute commits metadata writes.
    const backend = {
      ...baseBackend,
      lanImportExecute: async (
        input: Parameters<typeof baseBackend.lanImportExecute>[0],
        onProgress: Parameters<typeof baseBackend.lanImportExecute>[1],
      ) => {
        await baseBackend.deleteManagedDocumentCopy(doc.id);
        return baseBackend.lanImportExecute(input, onProgress);
      },
    };

    const store = bindTestStore(backend, []);
    await store.getState().initialize();

    render(<LanImportDialog open onClose={() => undefined} />);

    fireEvent.change(screen.getByTestId('lan-import-address-input'), {
      target: { value: '192.168.1.42' },
    });
    fireEvent.change(screen.getByTestId('lan-import-code-input'), {
      target: { value: '123456' },
    });
    fireEvent.click(screen.getByTestId('lan-import-connect-submit'));

    fireEvent.click(await screen.findByTestId(`lan-import-catalog-checkbox-${bookHash}`));
    fireEvent.click(screen.getByTestId('lan-import-review'));

    // Enable Use source position alongside Restore to Recent (which is pre-checked).
    const posCheckbox = (await screen.findByTestId(
      `lan-import-position-checkbox-${bookHash}`,
    )) as HTMLInputElement;
    if (!posCheckbox.checked) {
      fireEvent.click(posCheckbox);
    }
    const restoreCheckbox = screen.getByTestId(
      `lan-import-restore-recent-checkbox-${bookHash}`,
    ) as HTMLInputElement;
    expect(restoreCheckbox.checked).toBe(true);

    fireEvent.click(screen.getByTestId('lan-import-start-execute'));

    expect(await screen.findByTestId('lan-import-results-banner')).toHaveTextContent(
      '0 succeeded, 1 not completed.',
    );
    expect(screen.getByTestId(`lan-import-restore-outcome-badge-${bookHash}`)).toHaveTextContent(
      'Recent: Blocked',
    );
    expect(screen.queryByTestId(`lan-import-continue-${bookHash}`)).not.toBeInTheDocument();
    const row = screen.getByTestId('lan-import-result-row');
    expect(row).toHaveAttribute('data-book-status', 'attention');
    expect(row).toHaveTextContent('local file is missing on disk');

    // Local document remains hidden and retains its original 0.25 reading progress.
    const latestDoc = (await baseBackend.listDocuments()).find((d) => d.id === doc.id)!;
    expect(latestDoc.hiddenFromRecentAt).toBeTruthy();
    expect(latestDoc.lastProgress).toBe(0.25);
  });

  it('remembers recent source addresses on success, preserves custom port, deduplicates MRU order, and lets user review/edit before connecting (#243)', async () => {
    const backend = createMemoryBackend();
    const store = bindTestStore(backend);
    const onClose = vi.fn();

    const { rerender } = render(<LanImportDialog open onClose={onClose} />);

    // Failed connect (wrong code) must NOT add an address entry.
    fireEvent.change(screen.getByTestId('lan-import-address-input'), {
      target: { value: '192.168.1.90:49322' },
    });
    fireEvent.change(screen.getByTestId('lan-import-code-input'), {
      target: { value: '000000' },
    });
    fireEvent.click(screen.getByTestId('lan-import-connect-submit'));
    await screen.findByTestId('lan-import-connect-error');
    expect(await backend.lanImportListRecentAddresses()).toEqual([]);

    // Connect successfully to bare IPv4 (default port) -> recorded without port.
    fireEvent.change(screen.getByTestId('lan-import-address-input'), {
      target: { value: '192.168.1.42' },
    });
    fireEvent.change(screen.getByTestId('lan-import-code-input'), {
      target: { value: '123456' },
    });
    fireEvent.click(screen.getByTestId('lan-import-connect-submit'));
    await screen.findByTestId('lan-import-session-address');

    // Disconnect and connect to a custom port -> recorded with port preserved at top.
    await act(async () => {
      await store.getState().disconnectLanImport();
      await store.getState().connectLanImport('192.168.1.50:49321', '123456');
      await store.getState().disconnectLanImport();
    });

    // Reopen dialog: suggestions list appears on focus in MRU order with custom port preserved.
    rerender(<LanImportDialog open={false} onClose={onClose} />);
    rerender(<LanImportDialog open onClose={onClose} />);

    const suggestions = await screen.findByTestId('lan-import-address-suggestions');
    const items = within(suggestions).getAllByRole('option');
    expect(items.map((el) => el.textContent)).toEqual(['192.168.1.50:49321', '192.168.1.42']);

    // Escape closes suggestions first without dismissing the dialog.
    fireEvent.keyDown(window, { key: 'Escape' });
    expect(screen.queryByTestId('lan-import-address-suggestions')).not.toBeInTheDocument();
    expect(onClose).not.toHaveBeenCalled();

    // Open suggestions via toggle and select the second entry -> fills input without auto-submitting.
    fireEvent.click(screen.getByTestId('lan-import-address-suggestions-toggle'));
    fireEvent.click(screen.getByTestId('lan-import-address-suggestion-1'));
    const addressInput = screen.getByTestId('lan-import-address-input') as HTMLInputElement;
    expect(addressInput.value).toBe('192.168.1.42');
    expect(store.getState().lanImport.phase).toBe('idle');

    // User can edit the selected suggestion before connecting (explicit default port deduplicates).
    fireEvent.change(addressInput, { target: { value: '192.168.1.42:49319' } });
    fireEvent.change(screen.getByTestId('lan-import-code-input'), {
      target: { value: '123456' },
    });
    fireEvent.click(screen.getByTestId('lan-import-connect-submit'));
    await screen.findByTestId('lan-import-session-address');

    // Same endpoint moved to top without creating a duplicate, and stores zero credentials.
    const recent = await backend.lanImportListRecentAddresses();
    expect(recent.map((r) => r.address)).toEqual(['192.168.1.42:49319', '192.168.1.50:49321']);
    expect(JSON.stringify(recent)).not.toContain('123456');
  });

  it('supports opt-in code-free reconnect for trusted devices and restores code prompt when disallowed or IP reassigned (#244)', async () => {
    const { createMemoryBackendWithPreview } = await import('@/lib/backend/memoryBackend');
    const { backend, lan } = createMemoryBackendWithPreview();
    const store = bindTestStore(backend);

    const { rerender } = render(<LanImportDialog open onClose={() => undefined} />);

    // First-time device must enter a 6-digit code.
    fireEvent.change(screen.getByTestId('lan-import-address-input'), {
      target: { value: '192.168.1.42' },
    });
    fireEvent.click(screen.getByTestId('lan-import-connect-submit'));
    expect(screen.getByTestId('lan-import-validation-error')).toHaveTextContent(
      'Enter the 6-digit pairing code',
    );

    // Pair with valid 6-digit code.
    fireEvent.change(screen.getByTestId('lan-import-code-input'), {
      target: { value: '123456' },
    });
    fireEvent.click(screen.getByTestId('lan-import-connect-submit'));
    await screen.findByTestId('lan-import-session-address');

    // Disconnect and reopen: receiver has saved pairing, so blank code attempts trusted reconnect.
    await act(async () => {
      await store.getState().disconnectLanImport();
    });
    rerender(<LanImportDialog open={false} onClose={() => undefined} />);
    rerender(<LanImportDialog open onClose={() => undefined} />);

    await waitFor(() => {
      expect(screen.getByTestId('lan-import-code-input')).toHaveAttribute(
        'placeholder',
        'Optional if trusted',
      );
    });

    // Source has NOT enabled code-free reconnect yet -> returns `lan_code_required` and focuses code input.
    fireEvent.change(screen.getByTestId('lan-import-address-input'), {
      target: { value: '192.168.1.42' },
    });
    fireEvent.click(screen.getByTestId('lan-import-connect-submit'));
    const errCard = await screen.findByTestId('lan-import-connect-error');
    expect(errCard).toHaveAttribute('data-error-code', 'lan_code_required');
    expect(errCard).toHaveTextContent('Pairing code required');
    await waitFor(() => {
      expect(screen.getByTestId('lan-import-code-input')).toHaveFocus();
    });

    // Source opts in to code-free reconnect -> blank code connects directly to catalog!
    lan.setPeerTrustedReconnectAllowed(true);
    fireEvent.click(screen.getByTestId('lan-import-connect-submit'));
    await screen.findByTestId('lan-import-session-address');
    expect(store.getState().lanImport.session?.reconnectedWithoutCode).toBe(true);

    // Disconnect; simulate a different device taking the same IP (different sourceId) -> restores code prompt!
    await act(async () => {
      await store.getState().disconnectLanImport();
    });
    lan.setPeerSourceId('different-device-on-same-ip');
    rerender(<LanImportDialog open={false} onClose={() => undefined} />);
    rerender(<LanImportDialog open onClose={() => undefined} />);

    fireEvent.change(screen.getByTestId('lan-import-address-input'), {
      target: { value: '192.168.1.42' },
    });
    fireEvent.click(screen.getByTestId('lan-import-connect-submit'));
    expect(await screen.findByTestId('lan-import-connect-error')).toHaveAttribute(
      'data-error-code',
      'lan_code_required',
    );
  });

  it('commits recent source address history only after catalog reaches the UI without cancellation, decouples write errors, and flushes immediate close (#243)', async () => {
    let catalogGate: (() => Promise<void>) | null = null;
    const backend = createMemoryBackend({
      lanPeer: {
        initialRecentAddresses: [
          {
            endpoint: '192.168.1.10:49319',
            address: '192.168.1.10',
            lastConnectedAt: '2026-11-20T00:00:00.000Z',
          },
          {
            endpoint: '192.168.1.11:49320',
            address: '192.168.1.11:49320',
            lastConnectedAt: '2026-11-19T00:00:00.000Z',
          },
        ],
        onBeforeCatalog: async () => {
          if (catalogGate) {
            await catalogGate();
          }
        },
      },
    });
    const store = bindTestStore(backend);

    const expectedUnchanged = ['192.168.1.10', '192.168.1.11:49320'];

    // 1. Cancel before pairing completes -> history unchanged and order preserved.
    let rejectPendingConnect!: (err: unknown) => void;
    const connectSpy = vi.spyOn(backend, 'lanImportConnect').mockImplementationOnce(
      () =>
        new Promise((_, reject) => {
          rejectPendingConnect = reject;
        }),
    );
    const cancelSpy = vi.spyOn(backend, 'lanImportCancel');
    const catalogSpy = vi.spyOn(backend, 'lanImportCatalog');
    const commitSpy = vi.spyOn(backend, 'lanImportCommitRecentAddress');

    const beforePairPromise = store.getState().connectLanImport('192.168.1.71', '123456');
    await waitFor(() => expect(connectSpy).toHaveBeenCalledTimes(1));
    await store.getState().cancelLanImportOperation();
    rejectPendingConnect({ code: 'lan_cancelled', message: 'cancelled' });
    expect(await beforePairPromise).toBeNull();
    expect(commitSpy).not.toHaveBeenCalled();
    expect((await backend.lanImportListRecentAddresses()).map((r) => r.address)).toEqual(
      expectedUnchanged,
    );

    // 2. Pair succeeds, cancel DURING catalog processing -> connectLanImport returns null and
    //    new address is NOT written to history.
    connectSpy.mockRestore();
    const connectSpy2 = vi.spyOn(backend, 'lanImportConnect');
    let releaseCatalogGate!: () => void;
    let signalCatalogEntered!: () => void;
    const catalogEntered = new Promise<void>((resolve) => {
      signalCatalogEntered = resolve;
    });
    catalogGate = () => {
      signalCatalogEntered();
      return new Promise<void>((resolve) => {
        releaseCatalogGate = resolve;
      });
    };

    const duringCatalogPromise = store.getState().connectLanImport('192.168.1.72:49322', '123456');
    await catalogEntered;
    expect(store.getState().lanImport.phase).toBe('connecting');
    const sharedOpId = connectSpy2.mock.calls[0]?.[0].operationId;
    expect(sharedOpId).toBeTruthy();
    expect(catalogSpy).toHaveBeenLastCalledWith(expect.any(String), sharedOpId);

    cancelSpy.mockClear();
    expect(await store.getState().cancelLanImportOperation()).toBe(true);
    expect(cancelSpy).toHaveBeenCalledWith(sharedOpId);
    releaseCatalogGate();
    expect(await duringCatalogPromise).toBeNull();
    expect(store.getState().lanImport.phase).toBe('idle');
    expect(commitSpy).not.toHaveBeenCalled();
    expect((await backend.lanImportListRecentAddresses()).map((r) => r.address)).toEqual(
      expectedUnchanged,
    );

    // 3. Backend finishes catalog processing normally, but delivery of the catalog response to
    //    the UI is delayed; user closes/cancels while UI is still `connecting` -> connectLanImport
    //    returns null and new address is NOT written to history.
    catalogGate = null;
    const origCatalog = backend.lanImportCatalog.bind(backend);
    let releaseDelayedCatalogReply!: () => void;
    let signalBackendCatalogDone!: () => void;
    const backendCatalogDone = new Promise<void>((resolve) => {
      signalBackendCatalogDone = resolve;
    });
    catalogSpy.mockImplementationOnce(async (sessionId, opId) => {
      const result = await origCatalog(sessionId, opId);
      signalBackendCatalogDone();
      await new Promise<void>((resolve) => {
        releaseDelayedCatalogReply = resolve;
      });
      return result;
    });

    const delayedReplyConnect = store.getState().connectLanImport('192.168.1.75:49325', '123456');
    await backendCatalogDone;
    // Backend already finished catalog classification, yet UI is still `connecting` and
    // history MUST NOT contain the new address yet.
    expect(store.getState().lanImport.phase).toBe('connecting');
    expect((await backend.lanImportListRecentAddresses()).map((r) => r.address)).toEqual(
      expectedUnchanged,
    );
    const disconnectWhileDelayed = store.getState().disconnectLanImport();
    releaseDelayedCatalogReply();
    await disconnectWhileDelayed;
    expect(await delayedReplyConnect).toBeNull();
    expect(commitSpy).not.toHaveBeenCalled();
    expect((await backend.lanImportListRecentAddresses()).map((r) => r.address)).toEqual(
      expectedUnchanged,
    );

    // 4. First catalog load fails -> new address is NOT written to history.
    catalogSpy.mockRejectedValueOnce({
      code: 'lan_source_stopped',
      message: 'source stopped sharing',
    });
    expect(await store.getState().connectLanImport('192.168.1.73', '123456')).toBeNull();
    expect(commitSpy).not.toHaveBeenCalled();
    expect((await backend.lanImportListRecentAddresses()).map((r) => r.address)).toEqual(
      expectedUnchanged,
    );

    // 5. History commit failure is decoupled from catalog load: session stays open in `catalog`
    //    and is NOT disconnected.
    commitSpy.mockRejectedValueOnce({ code: 'internal', message: 'transient sqlite busy' });
    const sessionWithCommitFailure = await store
      .getState()
      .connectLanImport('192.168.1.76', '123456');
    expect(sessionWithCommitFailure).not.toBeNull();
    expect(store.getState().lanImport.phase).toBe('catalog');
    expect(store.getState().lanImport.error).toBeNull();
    expect((await backend.lanImportListRecentAddresses()).map((r) => r.address)).toEqual(
      expectedUnchanged,
    );
    await store.getState().disconnectLanImport();

    // 6. Catalog succeeds and user IMMEDIATELY closes while the recent-address commit is still
    //    in flight -> disconnect flushes commit before tearing down the session, so the new
    //    address IS persisted at index 0 preserving existing entries' order.
    const origCommit = backend.lanImportCommitRecentAddress.bind(backend);
    let releaseCommit!: () => void;
    let signalCommitStarted!: () => void;
    const commitStarted = new Promise<void>((resolve) => {
      signalCommitStarted = resolve;
    });
    commitSpy.mockImplementationOnce(async (sessionId, opId) => {
      signalCommitStarted();
      await new Promise<void>((resolve) => {
        releaseCommit = resolve;
      });
      return origCommit(sessionId, opId);
    });

    const immediateCloseConnect = store.getState().connectLanImport('192.168.1.74', '123456');
    await commitStarted;
    // UI already transitioned to `catalog` before commit settles.
    expect(store.getState().lanImport.phase).toBe('catalog');
    // User immediately closes the dialog while commit is still in flight.
    const immediateDisconnect = store.getState().disconnectLanImport();
    releaseCommit();
    await immediateDisconnect;
    expect(await immediateCloseConnect).not.toBeNull();
    expect((await backend.lanImportListRecentAddresses()).map((r) => r.address)).toEqual([
      '192.168.1.74',
      ...expectedUnchanged,
    ]);
  });

  it('expands all recent addresses on a single toggle click when input has zero matches (#243)', async () => {
    const backend = createMemoryBackend({
      lanPeer: {
        initialRecentAddresses: [
          {
            endpoint: '192.168.1.50:49321',
            address: '192.168.1.50:49321',
            lastConnectedAt: '2026-11-20T00:00:00.000Z',
          },
          {
            endpoint: '192.168.1.42:49319',
            address: '192.168.1.42',
            lastConnectedAt: '2026-11-19T00:00:00.000Z',
          },
        ],
      },
    });
    const store = bindTestStore(backend);
    const onClose = vi.fn();
    render(<LanImportDialog open onClose={onClose} />);

    // Wait for initial recent history load so the dropdown toggle appears.
    const toggle = await screen.findByTestId('lan-import-address-suggestions-toggle');
    const addressInput = screen.getByTestId('lan-import-address-input') as HTMLInputElement;

    // Type an address that matches zero history entries -> list collapses.
    fireEvent.change(addressInput, { target: { value: '10.99.99.99' } });
    expect(screen.queryByTestId('lan-import-address-suggestions')).not.toBeInTheDocument();
    expect(addressInput).toHaveAttribute('aria-expanded', 'false');

    // A SINGLE click on the toggle immediately opens all recent addresses.
    fireEvent.click(toggle);
    const suggestions = screen.getByTestId('lan-import-address-suggestions');
    expect(
      within(suggestions)
        .getAllByRole('option')
        .map((el) => el.textContent),
    ).toEqual(['192.168.1.50:49321', '192.168.1.42']);

    // Selecting an entry only fills the address input without connecting.
    fireEvent.click(screen.getByTestId('lan-import-address-suggestion-1'));
    expect(addressInput.value).toBe('192.168.1.42');
    expect(store.getState().lanImport.phase).toBe('idle');
    expect(screen.queryByTestId('lan-import-address-suggestions')).not.toBeInTheDocument();

    // Clicking toggle again opens full history; clicking once more collapses it.
    fireEvent.click(toggle);
    expect(screen.getByTestId('lan-import-address-suggestions')).toBeInTheDocument();
    fireEvent.click(toggle);
    expect(screen.queryByTestId('lan-import-address-suggestions')).not.toBeInTheDocument();

    // Opening via toggle then pressing Escape collapses the list without closing the dialog.
    fireEvent.click(toggle);
    expect(screen.getByTestId('lan-import-address-suggestions')).toBeInTheDocument();
    fireEvent.keyDown(window, { key: 'Escape' });
    expect(screen.queryByTestId('lan-import-address-suggestions')).not.toBeInTheDocument();
    expect(onClose).not.toHaveBeenCalled();
  });
});
