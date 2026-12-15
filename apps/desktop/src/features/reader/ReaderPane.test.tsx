import { act, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { useEffect, useRef } from 'react';
import { beforeEach, describe, expect, it, vi } from 'vitest';

import { commandState, forgetRecentCommandRuns, runCommand } from '@/features/commands/registry';
import { useFocusPageOnActivate } from '@/features/reader/focusPage';
import { ReaderNotice, ReaderPopoverLayer } from '@/features/reader/ReaderNotice';
import type * as BackendModule from '@/lib/backend';
import type { StudyBackend } from '@/lib/backend';
import { createMemoryBackend } from '@/lib/backend/memoryBackend';
import { createStudySyncStore, useStudySyncStore } from '@/stores/useStudySyncStore';
import type { AnchorLocation, DocumentViewerProps } from '@/types/domain';

import { describeResumeLocation, ReaderPane } from './ReaderPane';

const backendHolder = vi.hoisted(() => ({ current: null as StudyBackend | null }));
const unmountCursorByDoc = new Map<string, AnchorLocation>();

vi.mock('@/lib/backend', async (importOriginal) => {
  const actual = await importOriginal<typeof BackendModule>();
  return {
    ...actual,
    createDefaultBackend: () => {
      const backend = actual.createDefaultBackend();
      backendHolder.current = backend;
      return backend;
    },
  };
});

/**
 * These tests are about the tab commands, so a small stand-in fulfils the viewer
 * contract; each real engine has its own tests.
 */
function FakeViewer({ document, isActive, chromeHidden, onCursorChange }: DocumentViewerProps) {
  const pageRef = useRef<HTMLDivElement>(null);
  const onCursorChangeRef = useRef(onCursorChange);
  useEffect(() => {
    onCursorChangeRef.current = onCursorChange;
  }, [onCursorChange]);
  useEffect(
    () => () => {
      const anchor = unmountCursorByDoc.get(document.id);
      if (anchor) onCursorChangeRef.current(anchor, 0.9);
    },
    [document.id],
  );
  useFocusPageOnActivate(pageRef, isActive);
  return (
    <div ref={pageRef} data-testid={`fake-viewer-${document.id}`} tabIndex={-1}>
      <ReaderPopoverLayer hidden={Boolean(chromeHidden)}>
        <ReaderNotice
          tone="warning"
          testId={`viewer-warning-${document.id}`}
          onDismiss={() => undefined}
        >
          Warning for {document.title}
        </ReaderNotice>
      </ReaderPopoverLayer>
    </div>
  );
}

vi.mock('@/features/reader/viewerRegistry', () => ({
  viewerRegistry: new Proxy({}, { get: () => FakeViewer }),
}));

const initialState = useStudySyncStore.getState();

const press = (key: string, code: string, modifiers: KeyboardEventInit = {}) => {
  act(() => {
    window.dispatchEvent(
      new KeyboardEvent('keydown', { key, code, cancelable: true, bubbles: true, ...modifiers }),
    );
  });
};

/** Drops plain-text files, which the memory backend takes without reading fixtures. */
const openDocuments = (names: readonly string[]) => {
  // Distinct bytes: the memory backend dedupes files by hash.
  const files = names.map((name) => new File([`text:${name}`], name, { type: 'text/plain' }));
  act(() => {
    useStudySyncStore.setState({ error: null });
  });
  return useStudySyncStore.getState().dropFiles(files);
};

describe('ReaderPane tab commands', () => {
  beforeEach(() => {
    unmountCursorByDoc.clear();
    const store = useStudySyncStore.getState();
    for (const id of [...store.openDocumentIds]) store.closeDocument(id);
    useStudySyncStore.setState(initialState, true);
  });

  it('turns to the next and previous tab, wrapping around the ends', async () => {
    await openDocuments(['a.txt', 'b.txt', 'c.txt']);
    const store = useStudySyncStore.getState;
    const ids = store().openDocumentIds;
    const [first, second, third] = ids;
    render(<ReaderPane />);
    expect(store().activeDocumentId).toBe(third);
    expect(screen.getByRole('tab', { name: 'c' })).toHaveAttribute('aria-selected', 'true');

    press(']', 'BracketRight', { metaKey: true, shiftKey: true });
    expect(store().activeDocumentId).toBe(first);

    press('[', 'BracketLeft', { metaKey: true, shiftKey: true });
    expect(store().activeDocumentId).toBe(third);

    press('[', 'BracketLeft', { metaKey: true, shiftKey: true });
    expect(store().activeDocumentId).toBe(second);
  });

  it('gives the page the keyboard when a document opens', async () => {
    await openDocuments(['a.txt']);
    const documentId = useStudySyncStore.getState().activeDocumentId;
    render(<ReaderPane />);
    await waitFor(() => expect(screen.getByTestId(`fake-viewer-${documentId}`)).toHaveFocus());
  });

  it('keeps the arrow keys in the tablist while tabs are stepped through', async () => {
    await openDocuments(['a.txt', 'b.txt', 'c.txt']);
    const store = useStudySyncStore.getState;
    const [first, second, third] = store().openDocumentIds;
    render(<ReaderPane />);
    expect(store().activeDocumentId).toBe(third);

    const activeTab = screen.getByRole('tab', { name: 'c' });
    activeTab.focus();
    fireEvent.keyDown(activeTab, { key: 'ArrowRight' });
    // Wrapping to the first tab keeps the keyboard in the tablist, not the page.
    expect(store().activeDocumentId).toBe(first);
    await waitFor(() => expect(screen.getByRole('tab', { name: 'a' })).toHaveFocus());
    expect(screen.getByTestId(`fake-viewer-${first}`)).not.toHaveFocus();

    // A second arrow moves to the next tab, as the WAI-ARIA tabs pattern expects.
    fireEvent.keyDown(screen.getByRole('tab', { name: 'a' }), { key: 'ArrowRight' });
    expect(store().activeDocumentId).toBe(second);
    expect(screen.getByRole('tab', { name: 'b' })).toHaveFocus();
  });

  it('hands the keyboard to the page when a tab is clicked with the pointer (#50)', async () => {
    await openDocuments(['a.txt', 'b.txt']);
    const store = useStudySyncStore.getState;
    const [first, second] = store().openDocumentIds;
    render(<ReaderPane />);
    await waitFor(() => expect(screen.getByTestId(`fake-viewer-${second}`)).toHaveFocus());

    // Even if keyboard focus was previously inside the tablist, clicking an inactive tab
    // prevents pointer focus on `[role="tab"]` so the newly shown page receives focus.
    screen.getByRole('tab', { name: 'b' }).focus();
    const firstTab = screen.getByRole('tab', { name: 'a' });
    const downPrevented = !fireEvent.mouseDown(firstTab, { button: 0 });
    expect(downPrevented).toBe(true);
    fireEvent.click(firstTab);

    expect(store().activeDocumentId).toBe(first);
    await waitFor(() => expect(screen.getByTestId(`fake-viewer-${first}`)).toHaveFocus());
  });

  it('hands the keyboard back to the page when the already-active tab is clicked (#64)', async () => {
    await openDocuments(['a.txt', 'b.txt']);
    const store = useStudySyncStore.getState;
    const [, second] = store().openDocumentIds;
    render(<ReaderPane />);
    const activePage = screen.getByTestId(`fake-viewer-${second}`);
    await waitFor(() => expect(activePage).toHaveFocus());

    // Non-primary mouse buttons do not cancel mousedown or blur active controls.
    const activeTab = screen.getByRole('tab', { name: 'b' });
    activeTab.focus();
    expect(fireEvent.mouseDown(activeTab, { button: 2 })).toBe(true);
    expect(activeTab).toHaveFocus();

    // Keyboard activation (click without primary mousedown) keeps focus in the tablist.
    fireEvent.click(activeTab);
    expect(activeTab).toHaveFocus();

    // Primary pointer click on the already-active tab blurs `[role="tab"]` and focuses the page.
    expect(fireEvent.mouseDown(activeTab, { button: 0 })).toBe(false);
    fireEvent.click(activeTab);
    await waitFor(() => expect(activePage).toHaveFocus());

    // Clicking the already-active tab from toolbar/MindMap focus also returns focus to the page.
    screen.getByRole('button', { name: 'Open' }).focus();
    expect(screen.getByRole('button', { name: 'Open' })).toHaveFocus();
    fireEvent.mouseDown(activeTab, { button: 0 });
    fireEvent.click(activeTab);
    await waitFor(() => expect(activePage).toHaveFocus());
  });

  it('flushes editable onBlur handlers and focuses the active page on pointer tab switch or close', async () => {
    await openDocuments(['a.txt', 'b.txt', 'c.txt']);
    const store = useStudySyncStore.getState;
    const [first, , third] = store().openDocumentIds;
    const commits: string[] = [];

    render(
      <div>
        <input
          aria-label="Inspector title"
          onBlur={() => {
            commits.push(`input:${store().activeDocumentId ?? 'none'}`);
          }}
        />
        <textarea
          aria-label="Annotation note"
          onBlur={() => {
            commits.push(`textarea:${store().activeDocumentId ?? 'none'}`);
          }}
        />
        <ReaderPane />
      </div>,
    );
    await waitFor(() => expect(screen.getByTestId(`fake-viewer-${third}`)).toHaveFocus());

    // Clicking an inactive tab while an `<input>` is focused commits `onBlur` before switching
    // `activeDocumentId`, then focuses the newly active reading page.
    const input = screen.getByRole('textbox', { name: 'Inspector title' });
    input.focus();
    expect(input).toHaveFocus();
    const firstTab = screen.getByRole('tab', { name: 'a' });
    fireEvent.mouseDown(firstTab, { button: 0 });
    expect(commits).toEqual([`input:${third}`]);
    fireEvent.click(firstTab);
    expect(store().activeDocumentId).toBe(first);
    await waitFor(() => expect(screen.getByTestId(`fake-viewer-${first}`)).toHaveFocus());

    // Clicking Close on an inactive tab while a `<textarea>` is focused commits `onBlur`
    // and returns focus to the active reading page instead of stranding on `document.body`.
    const textarea = screen.getByRole('textbox', { name: 'Annotation note' });
    textarea.focus();
    expect(textarea).toHaveFocus();
    const closeSecond = screen.getByRole('button', { name: 'Close b' });
    fireEvent.mouseDown(closeSecond, { button: 0 });
    expect(commits).toEqual([`input:${third}`, `textarea:${first}`]);
    fireEvent.click(closeSecond);
    expect(store().openDocumentIds).toEqual([first, third]);
    expect(store().activeDocumentId).toBe(first);
    await waitFor(() => expect(screen.getByTestId(`fake-viewer-${first}`)).toHaveFocus());

    // Closing an inactive tab after keyboard focus was in the tablist also hands focus to the page.
    screen.getByRole('tab', { name: 'a' }).focus();
    const closeThird = screen.getByRole('button', { name: 'Close c' });
    fireEvent.mouseDown(closeThird, { button: 0 });
    fireEvent.click(closeThird);
    expect(store().openDocumentIds).toEqual([first]);
    await waitFor(() => expect(screen.getByTestId(`fake-viewer-${first}`)).toHaveFocus());
  });

  it('switches tabs via keyboard ⇧⌘] without blurring or stealing focus from an input', async () => {
    await openDocuments(['a.txt', 'b.txt']);
    const store = useStudySyncStore.getState;
    const [first, second] = store().openDocumentIds;
    const onBlur = vi.fn();

    render(
      <div>
        <input aria-label="Note draft" onBlur={onBlur} />
        <ReaderPane />
      </div>,
    );
    await waitFor(() => expect(screen.getByTestId(`fake-viewer-${second}`)).toHaveFocus());

    const input = screen.getByRole('textbox', { name: 'Note draft' });
    input.focus();
    expect(input).toHaveFocus();

    press(']', 'BracketRight', { metaKey: true, shiftKey: true });
    expect(store().activeDocumentId).toBe(first);
    expect(onBlur).not.toHaveBeenCalled();
    expect(input).toHaveFocus();

    forgetRecentCommandRuns();
    act(() => {
      runCommand('window.nextTab', 'menu');
    });
    expect(store().activeDocumentId).toBe(second);
    expect(onBlur).not.toHaveBeenCalled();
    expect(input).toHaveFocus();
  });

  it('reopens the closed tab with Reopen Closed Tab, once', async () => {
    await openDocuments(['a.txt', 'b.txt']);
    const store = useStudySyncStore.getState;
    const [first, second] = store().openDocumentIds;
    render(<ReaderPane />);

    press('w', 'KeyW', { metaKey: true });
    expect(store().openDocumentIds).toEqual([first]);
    expect(store().closedDocumentIds).toEqual([second]);
    expect(commandState('file.reopenClosedTab').enabled).toBe(true);

    press('t', 'KeyT', { metaKey: true, shiftKey: true });
    await waitFor(() => expect(store().openDocumentIds).toEqual([first, second]));
    expect(store().activeDocumentId).toBe(second);
    expect(store().closedDocumentIds).toEqual([]);
    expect(commandState('file.reopenClosedTab').enabled).toBe(false);

    press('t', 'KeyT', { metaKey: true, shiftKey: true });
    await waitFor(() => expect(store().openDocumentIds).toEqual([first, second]));
  });

  it('names the picker formats in the empty state and labels Markdown in Recent (#99)', async () => {
    await openDocuments(['README.md', 'notes.txt']);
    const store = useStudySyncStore.getState;
    expect(store().documents.map((document) => document.format)).toEqual(['txt', 'txt']);
    for (const id of [...store().openDocumentIds]) act(() => store().closeDocument(id));
    render(<ReaderPane />);

    expect(
      screen.getByText('Open a PDF, EPUB, TXT, or Markdown file to start reading.'),
    ).toBeInTheDocument();
    const recent = screen.getByTestId('empty-state-recent-documents');
    const labels = [...recent.querySelectorAll('[data-testid="recent-document-item"] > span')].map(
      (badge) => badge.textContent,
    );
    expect(labels.toSorted()).toEqual(['Markdown', 'TXT']);
  });

  it('bounds Continue reading in a safe scroll container and expands all 50 recent entries (#126)', async () => {
    const names = Array.from(
      { length: 50 },
      (_, index) => `overflow-book-${String(index + 1).padStart(2, '0')}.txt`,
    );
    await openDocuments(names);
    const store = useStudySyncStore.getState;
    for (const id of [...store().openDocumentIds]) act(() => store().closeDocument(id));

    render(<ReaderPane />);

    const emptyWrapper = screen.getByTestId('reader-empty-state');
    expect(emptyWrapper).toHaveClass('h-full', 'overflow-y-auto');
    expect(
      screen.getByText('Open a PDF, EPUB, TXT, or Markdown file to start reading.'),
    ).toBeInTheDocument();

    const recentRegion = screen.getByTestId('empty-state-recent-documents');
    const list = recentRegion.querySelector('[data-testid="recent-documents-list"]');
    expect(list).toHaveClass('max-h-[min(28rem,60vh)]', 'overflow-y-auto');

    const initialTitles = [
      ...recentRegion.querySelectorAll('[data-testid="recent-document-item"] p.font-medium'),
    ].map((node) => node.textContent);
    expect(initialTitles).toEqual([
      'overflow-book-50',
      'overflow-book-49',
      'overflow-book-48',
      'overflow-book-47',
      'overflow-book-46',
      'overflow-book-45',
      'overflow-book-44',
      'overflow-book-43',
    ]);

    const showAll = screen.getByTestId('recent-documents-show-all');
    expect(showAll).toHaveTextContent('Show all (50)');
    fireEvent.click(showAll);

    expect(screen.queryByTestId('recent-documents-show-all')).not.toBeInTheDocument();
    const expandedTitles = [
      ...recentRegion.querySelectorAll('[data-testid="recent-document-item"] p.font-medium'),
    ].map((node) => node.textContent);
    expect(expandedTitles).toHaveLength(50);
    expect(expandedTitles[0]).toBe('overflow-book-50');
    expect(expandedTitles[49]).toBe('overflow-book-01');
  });

  it('removes entries from empty state and popover while preserving study records and moving focus (#126)', async () => {
    await openDocuments(['recent-one.txt', 'recent-two.txt', 'recent-three.txt']);
    const store = useStudySyncStore.getState;
    const [firstId, secondId, thirdId] = store().openDocumentIds as [string, string, string];
    await store().addBookmark(
      secondId,
      { format: 'txt', startByteOffset: 0, endByteOffset: 4, lineIndex: 0 },
      'Keep bookmark',
    );
    for (const id of [...store().openDocumentIds]) act(() => store().closeDocument(id));

    const backend = backendHolder.current!;
    const hideSpy = vi.spyOn(backend, 'hideDocumentFromRecent');

    render(<ReaderPane />);

    // Recency order: three (idx 0), two (idx 1), one (idx 2).
    const removeButtons = screen.getAllByTestId('recent-document-remove');
    expect(removeButtons).toHaveLength(3);
    removeButtons[1]!.focus();
    fireEvent.click(removeButtons[1]!);

    await waitFor(() => expect(hideSpy).toHaveBeenCalledWith(secondId));
    await waitFor(() => expect(screen.getAllByTestId('recent-document-item')).toHaveLength(2));
    // Focus moves to the row that slid into index 1 (`recent-one`).
    expect(
      screen
        .getAllByTestId('recent-document-item')
        .find((el) => el.getAttribute('data-document-id') === firstId),
    ).toHaveFocus();
    // Study records (bookmarks) stay untouched.
    expect(store().bookmarks.some((bm) => bm.documentId === secondId)).toBe(true);

    // Removing the last visible row moves focus to the previous row (`recent-three`).
    const remainingRemove = screen.getAllByTestId('recent-document-remove');
    remainingRemove[1]!.focus();
    fireEvent.click(remainingRemove[1]!);
    await waitFor(() => expect(screen.getAllByTestId('recent-document-item')).toHaveLength(1));
    expect(
      screen
        .getAllByTestId('recent-document-item')
        .find((el) => el.getAttribute('data-document-id') === thirdId),
    ).toHaveFocus();

    // Reopening restores the hidden document back to Recent.
    await act(async () => {
      await store().reopenRecentDocument(secondId);
    });
    expect(store().openDocumentIds).toEqual([secondId]);

    // While a tab is open, the Recent popover shows both restored docs and keeps open on removal.
    fireEvent.click(screen.getByTestId('recent-documents-toggle'));
    const popover = screen.getByTestId('recent-documents-menu');
    expect(popover.querySelectorAll('[data-testid="recent-document-item"]')).toHaveLength(2);
    const popoverRemoves = popover.querySelectorAll('[data-testid="recent-document-remove"]');
    fireEvent.click(popoverRemoves[0]!);
    await waitFor(() =>
      expect(popover.querySelectorAll('[data-testid="recent-document-item"]')).toHaveLength(1),
    );
    expect(screen.getByTestId('recent-documents-menu')).toBeInTheDocument();

    hideSpy.mockRestore();
  });

  it('disambiguates same-named tabs, shows hover and focus tooltips, and updates names on metadata title (#129)', async () => {
    const now = '2026-01-01T00:00:00Z';
    act(() => {
      useStudySyncStore.setState({
        documents: [
          {
            id: 'doc-epub',
            title: 'sample',
            displayTitle: null,
            filePath: '/a/sample.epub',
            fileHash: 'hash-epub',
            format: 'epub',
            encoding: 'utf-8',
            lastCursorAnchor: null,
            lastOpenedAt: now,
            createdAt: now,
          },
          {
            id: 'doc-pdf',
            title: 'sample',
            displayTitle: null,
            filePath: '/b/sample.pdf',
            fileHash: 'hash-pdf',
            format: 'pdf',
            encoding: 'utf-8',
            lastCursorAnchor: null,
            lastOpenedAt: now,
            createdAt: now,
          },
        ],
        openDocumentIds: ['doc-epub', 'doc-pdf'],
        activeDocumentId: 'doc-epub',
        documentSourceStatuses: {
          'doc-epub': {
            documentId: 'doc-epub',
            state: 'ok',
            currentFileHash: 'hash-epub',
            fileSizeBytes: null,
          },
          'doc-pdf': {
            documentId: 'doc-pdf',
            state: 'ok',
            currentFileHash: 'hash-pdf',
            fileSizeBytes: null,
          },
        },
        pdfLayouts: {
          'doc-pdf': {
            displayMode: 'single',
            zoomMode: 'fit-width',
            scale: 1,
            rotation: 0,
            coverPageAlone: false,
          },
        },
      });
    });

    render(<ReaderPane />);

    const epubTab = screen.getByRole('tab', { name: 'sample · EPUB' });
    const pdfTab = screen.getByRole('tab', { name: 'sample · PDF' });
    expect(epubTab).toHaveAttribute('title', 'sample\nsample.epub');
    expect(pdfTab).toHaveAttribute('title', 'sample\nsample.pdf');
    expect(epubTab.querySelector('[data-testid="tab-label-suffix"]')).toHaveTextContent('· EPUB');
    expect(pdfTab.querySelector('[data-testid="tab-label-suffix"]')).toHaveTextContent('· PDF');

    // Focusing a tab with the keyboard renders a portal tooltip and wires aria-describedby.
    act(() => {
      epubTab.focus();
    });
    const tooltip = screen.getByRole('tooltip');
    expect(tooltip).toHaveTextContent('sample');
    expect(tooltip).toHaveTextContent('sample.epub');
    expect(epubTab).toHaveAttribute('aria-describedby', tooltip.id);

    act(() => {
      epubTab.blur();
    });
    expect(screen.queryByRole('tooltip')).not.toBeInTheDocument();

    // Reporting a metadata title updates the tab, close button, tooltip, and Recent entry.
    const backend = backendHolder.current!;
    const setTitleSpy = vi.spyOn(backend, 'setDocumentDisplayTitle').mockResolvedValueOnce({
      ...useStudySyncStore.getState().documents[0]!,
      displayTitle: 'SynapseRead EPUB fixture',
    });
    await act(async () => {
      await useStudySyncStore
        .getState()
        .reportDocumentTitle('doc-epub', 'SynapseRead EPUB fixture', 'hash-epub');
    });

    const renamedTab = screen.getByRole('tab', { name: 'SynapseRead EPUB fixture' });
    expect(renamedTab.querySelector('[data-testid="tab-label-suffix"]')).toBeNull();
    expect(renamedTab).toHaveAttribute('title', 'SynapseRead EPUB fixture\nsample.epub');
    expect(
      screen.getByRole('button', { name: 'Close SynapseRead EPUB fixture' }),
    ).toBeInTheDocument();

    fireEvent.click(screen.getByTestId('recent-documents-toggle'));
    expect(screen.getByTestId('recent-documents-menu')).toHaveTextContent(
      'SynapseRead EPUB fixture',
    );
    setTitleSpy.mockRestore();
  });

  it('renders compact distinct suffixes and preserves full accessible names for long-titled Chinese PDF tabs (#129)', () => {
    const longTitle =
      'A remarkably long document title that keeps going well past any tab width limit';
    const now = '2026-04-01T10:00:00Z';
    act(() => {
      useStudySyncStore.setState({
        documents: [
          {
            id: 'doc-txt',
            title: longTitle,
            displayTitle: null,
            filePath: `/dropped/${longTitle}.txt`,
            fileHash: 'hash-txt',
            format: 'txt',
            encoding: 'utf-8',
            lastCursorAnchor: null,
            lastOpenedAt: now,
            createdAt: now,
          },
          {
            id: 'doc-pdf-1',
            title: '读书读书读书读甲',
            displayTitle: longTitle,
            filePath: '/dropped/读书读书读书读甲.pdf',
            fileHash: 'hash-pdf-1',
            format: 'pdf',
            encoding: 'utf-8',
            lastCursorAnchor: null,
            lastOpenedAt: now,
            createdAt: now,
          },
          {
            id: 'doc-pdf-2',
            title: '读书读书读书读乙',
            displayTitle: longTitle,
            filePath: '/dropped/读书读书读书读乙.pdf',
            fileHash: 'hash-pdf-2',
            format: 'pdf',
            encoding: 'utf-8',
            lastCursorAnchor: null,
            lastOpenedAt: now,
            createdAt: now,
          },
        ],
        openDocumentIds: ['doc-txt', 'doc-pdf-1', 'doc-pdf-2'],
        activeDocumentId: 'doc-txt',
        documentSourceStatuses: {
          'doc-txt': {
            documentId: 'doc-txt',
            state: 'ok',
            currentFileHash: 'hash-txt',
            fileSizeBytes: null,
          },
          'doc-pdf-1': {
            documentId: 'doc-pdf-1',
            state: 'ok',
            currentFileHash: 'hash-pdf-1',
            fileSizeBytes: null,
          },
          'doc-pdf-2': {
            documentId: 'doc-pdf-2',
            state: 'ok',
            currentFileHash: 'hash-pdf-2',
            fileSizeBytes: null,
          },
        },
        pdfLayouts: {
          'doc-pdf-1': {
            displayMode: 'single',
            zoomMode: 'fit-width',
            scale: 1,
            rotation: 0,
            coverPageAlone: false,
          },
          'doc-pdf-2': {
            displayMode: 'single',
            zoomMode: 'fit-width',
            scale: 1,
            rotation: 0,
            coverPageAlone: false,
          },
        },
      });
    });

    render(<ReaderPane />);

    const txtTab = screen.getByRole('tab', { name: `${longTitle} · TXT` });
    const pdfTab1 = screen.getByRole('tab', {
      name: `${longTitle} · PDF · 读书读书读书读甲.pdf`,
    });
    const pdfTab2 = screen.getByRole('tab', {
      name: `${longTitle} · PDF · 读书读书读书读乙.pdf`,
    });
    expect(txtTab.querySelector('[data-testid="tab-label-suffix"]')).toHaveTextContent('· TXT');
    expect(pdfTab1.querySelector('[data-testid="tab-label-suffix"]')).toHaveTextContent('· PDF');
    expect(pdfTab2.querySelector('[data-testid="tab-label-suffix"]')).toHaveTextContent(
      '· PDF (2)',
    );
    expect(pdfTab1).toHaveAttribute('title', `${longTitle}\n读书读书读书读甲.pdf`);
    expect(pdfTab2).toHaveAttribute('title', `${longTitle}\n读书读书读书读乙.pdf`);
    expect(screen.getAllByRole('button', { name: `Close ${longTitle}` })).toHaveLength(3);
  });

  it('wraps unbroken long filenames and clamps/repositions the keyboard tab tooltip on scroll (#129)', async () => {
    const unbroken = 'W'.repeat(150);
    await openDocuments([`${unbroken}.txt`]);
    const docId = useStudySyncStore.getState().openDocumentIds[0]!;

    const origInnerWidthDesc = Object.getOwnPropertyDescriptor(window, 'innerWidth');
    let tabLeft = 720;
    const rectSpy = vi
      .spyOn(HTMLElement.prototype, 'getBoundingClientRect')
      .mockImplementation(function (this: HTMLElement) {
        if (this.id === `reader-tab-${docId}`) {
          return {
            left: tabLeft,
            top: 8,
            right: tabLeft + 166,
            bottom: 36,
            width: 166,
            height: 28,
            x: tabLeft,
            y: 8,
            toJSON: () => ({}),
          } as DOMRect;
        }
        if (this.getAttribute('role') === 'tooltip') {
          return {
            left: 0,
            top: 0,
            right: 384,
            bottom: 80,
            width: 384,
            height: 80,
            x: 0,
            y: 0,
            toJSON: () => ({}),
          } as DOMRect;
        }
        return {
          left: 0,
          top: 0,
          right: 0,
          bottom: 0,
          width: 0,
          height: 0,
          x: 0,
          y: 0,
          toJSON: () => ({}),
        } as DOMRect;
      });
    Object.defineProperty(window, 'innerWidth', {
      configurable: true,
      writable: true,
      value: 960,
    });

    try {
      render(<ReaderPane />);
      const tab = screen.getByRole('tab', { name: unbroken });
      act(() => {
        tab.focus();
      });

      const tooltip = screen.getByRole('tooltip');
      expect(tooltip).toHaveClass(
        'whitespace-pre-line',
        '[overflow-wrap:anywhere]',
        'max-w-[min(24rem,calc(100vw-16px))]',
      );
      expect(tooltip.textContent).toBe(`${unbroken}\n${unbroken}.txt`);
      // 960 - 384 - 8 = 568px
      expect(tooltip.style.left).toBe('568px');
      expect(tooltip.style.top).toBe('40px');

      tabLeft = 310;
      act(() => {
        fireEvent.scroll(screen.getByRole('tablist'));
      });
      expect(tooltip.style.left).toBe('310px');
    } finally {
      rectSpy.mockRestore();
      if (origInnerWidthDesc) {
        Object.defineProperty(window, 'innerWidth', origInnerWidthDesc);
      }
    }
  });

  it('hands focus to the ninth entry when Show all is activated with the keyboard (#126)', async () => {
    const names = Array.from(
      { length: 12 },
      (_, index) => `expand-focus-${String(index + 1).padStart(2, '0')}.txt`,
    );
    await openDocuments(names);
    const store = useStudySyncStore.getState;
    for (const id of [...store().openDocumentIds]) act(() => store().closeDocument(id));

    render(<ReaderPane />);

    const showAll = screen.getByTestId('recent-documents-show-all');
    showAll.focus();
    expect(showAll).toHaveFocus();
    act(() => {
      showAll.click();
    });

    expect(screen.queryByTestId('recent-documents-show-all')).not.toBeInTheDocument();
    const list = screen
      .getByTestId('empty-state-recent-documents')
      .querySelector('[data-testid="recent-documents-list"]')!;
    const items = list.querySelectorAll<HTMLButtonElement>('[data-testid="recent-document-item"]');
    expect(items).toHaveLength(12);
    // 12..05 are indices 0..7; the 9th entry (index 8) is expand-focus-04.
    const ninthItem = items[8]!;
    expect(ninthItem).toHaveTextContent('expand-focus-04');
    expect(document.activeElement).toBe(ninthItem);

    // Tab order after the 9th item reaches its Remove button, then the 10th item.
    const buttons = [...list.querySelectorAll<HTMLButtonElement>('button')];
    const ninthPos = buttons.indexOf(ninthItem);
    expect(buttons[ninthPos + 1]).toHaveAttribute('data-testid', 'recent-document-remove');
    expect(buttons[ninthPos + 1]).toHaveAttribute(
      'aria-label',
      'Remove expand-focus-04 from Recent',
    );
    expect(buttons[ninthPos + 2]).toBe(items[9]);
  });

  it('keeps Recent lists, backend state, and progress consistent when Remove and Reopen race (#126)', async () => {
    const progressAnchor: AnchorLocation = {
      format: 'txt',
      startByteOffset: 0,
      endByteOffset: 4,
      lineIndex: 0,
    };

    const assertListsAndBackend = async (
      docId: string,
      expectedVisible: boolean,
      expectedProgress: number | null,
    ) => {
      const emptyIds = [
        ...screen
          .getByTestId('empty-state-recent-documents')
          .querySelectorAll('[data-testid="recent-document-item"]'),
      ].map((el) => el.getAttribute('data-document-id'));
      expect(emptyIds.includes(docId)).toBe(expectedVisible);

      fireEvent.click(screen.getByTestId('recent-documents-toggle'));
      const menu = screen.getByTestId('recent-documents-menu');
      const popoverIds = [...menu.querySelectorAll('[data-testid="recent-document-item"]')].map(
        (el) => el.getAttribute('data-document-id'),
      );
      expect(popoverIds.includes(docId)).toBe(expectedVisible);
      fireEvent.click(screen.getByTestId('recent-documents-toggle'));

      const storeDoc = useStudySyncStore.getState().documents.find((d) => d.id === docId)!;
      expect(storeDoc.lastProgress ?? null).toBe(expectedProgress);
      const backendDoc = (await backendHolder.current!.listDocuments()).find(
        (d) => d.id === docId,
      )!;
      expect(backendDoc.lastProgress ?? null).toBe(expectedProgress);
      expect(
        backendDoc.hiddenFromRecentAt !== null && backendDoc.hiddenFromRecentAt !== undefined,
      ).toBe(!expectedVisible);
    };

    // 1. Late Remove response after Reopen must not re-hide the reopened document.
    await openDocuments(['race1-keep.txt', 'race1-target.txt']);
    const store = useStudySyncStore.getState;
    const [, target1] = store().openDocumentIds as [string, string];
    for (const id of [...store().openDocumentIds]) act(() => store().closeDocument(id));

    const backend = backendHolder.current!;
    const origHide1 = backend.hideDocumentFromRecent.bind(backend);
    let releaseHide1!: () => void;
    const hideGate1 = new Promise<void>((resolve) => {
      releaseHide1 = resolve;
    });
    const hideSpy1 = vi
      .spyOn(backend, 'hideDocumentFromRecent')
      .mockImplementationOnce(async (id) => {
        const row = await origHide1(id);
        await hideGate1;
        return row;
      });

    const view = render(<ReaderPane />);
    const targetRowRemove = screen
      .getByTestId('empty-state-recent-documents')
      .querySelectorAll<HTMLButtonElement>('[data-testid="recent-document-remove"]')[0]!;
    fireEvent.click(targetRowRemove);
    await waitFor(() => expect(hideSpy1).toHaveBeenCalledWith(target1));

    await act(async () => {
      await store().reopenRecentDocument(target1);
    });
    act(() => store().closeDocument(target1));
    releaseHide1();
    await act(async () => {
      await new Promise((resolve) => setTimeout(resolve, 0));
    });

    await assertListsAndBackend(target1, true, null);
    hideSpy1.mockRestore();
    view.unmount();

    // 2. Late Reopen response after Remove must not make the removed document reappear.
    for (const id of [...store().openDocumentIds]) act(() => store().closeDocument(id));
    useStudySyncStore.setState(initialState, true);
    await openDocuments(['race2-keep.txt', 'race2-target.txt']);
    const [, target2] = store().openDocumentIds as [string, string];
    for (const id of [...store().openDocumentIds]) act(() => store().closeDocument(id));

    const origTouch2 = backend.touchDocumentOpened.bind(backend);
    let releaseTouch2!: () => void;
    const touchGate2 = new Promise<void>((resolve) => {
      releaseTouch2 = resolve;
    });
    const touchSpy2 = vi
      .spyOn(backend, 'touchDocumentOpened')
      .mockImplementationOnce(async (id) => {
        const row = await origTouch2(id);
        await touchGate2;
        return row;
      });

    const view2 = render(<ReaderPane />);
    let reopenPromise!: Promise<void>;
    act(() => {
      reopenPromise = store().reopenRecentDocument(target2);
    });
    await waitFor(() => expect(touchSpy2).toHaveBeenCalledWith(target2));
    await act(async () => {
      await store().hideRecentDocument(target2);
    });
    releaseTouch2();
    await act(async () => {
      await reopenPromise;
    });
    act(() => store().closeDocument(target2));

    await assertListsAndBackend(target2, false, null);
    touchSpy2.mockRestore();
    view2.unmount();

    // 3. Delayed Remove response must not overwrite reading progress (0.5) updated meanwhile.
    for (const id of [...store().openDocumentIds]) act(() => store().closeDocument(id));
    useStudySyncStore.setState(initialState, true);
    await openDocuments(['race3-keep.txt', 'race3-target.txt']);
    const [, target3] = store().openDocumentIds as [string, string];
    for (const id of [...store().openDocumentIds]) act(() => store().closeDocument(id));

    const origHide3 = backend.hideDocumentFromRecent.bind(backend);
    let releaseHide3!: () => void;
    const hideGate3 = new Promise<void>((resolve) => {
      releaseHide3 = resolve;
    });
    const hideSpy3 = vi
      .spyOn(backend, 'hideDocumentFromRecent')
      .mockImplementationOnce(async (id) => {
        const row = await origHide3(id);
        await hideGate3;
        return row;
      });

    render(<ReaderPane />);
    let hidePromise3!: Promise<void>;
    act(() => {
      hidePromise3 = store().hideRecentDocument(target3);
    });
    await waitFor(() => expect(hideSpy3).toHaveBeenCalledWith(target3));

    act(() => {
      store().reportCursor(target3, progressAnchor, 0.5);
    });
    await act(async () => {
      await store().flushCursorWrites(target3);
    });

    releaseHide3();
    await act(async () => {
      await hidePromise3;
    });

    await assertListsAndBackend(target3, false, 0.5);
    hideSpy3.mockRestore();
  });

  it('converges Recent lists, backend state, and progress across overlapping picker, cancelled relink, and failed hide (#126)', async () => {
    const progressAnchor: AnchorLocation = {
      format: 'txt',
      startByteOffset: 0,
      endByteOffset: 4,
      lineIndex: 0,
    };

    const assertListsAndBackend = async (
      docId: string,
      expectedVisible: boolean,
      expectedProgress: number | null,
    ) => {
      const emptyIds = [
        ...screen
          .getByTestId('empty-state-recent-documents')
          .querySelectorAll('[data-testid="recent-document-item"]'),
      ].map((el) => el.getAttribute('data-document-id'));
      expect(emptyIds.includes(docId)).toBe(expectedVisible);

      fireEvent.click(screen.getByTestId('recent-documents-toggle'));
      const menu = screen.getByTestId('recent-documents-menu');
      const popoverIds = [...menu.querySelectorAll('[data-testid="recent-document-item"]')].map(
        (el) => el.getAttribute('data-document-id'),
      );
      expect(popoverIds.includes(docId)).toBe(expectedVisible);
      fireEvent.click(screen.getByTestId('recent-documents-toggle'));

      const storeDoc = useStudySyncStore.getState().documents.find((d) => d.id === docId)!;
      expect(storeDoc.lastProgress ?? null).toBe(expectedProgress);
      const backendDoc = (await backendHolder.current!.listDocuments()).find(
        (d) => d.id === docId,
      )!;
      expect(backendDoc.lastProgress ?? null).toBe(expectedProgress);
      expect(
        backendDoc.hiddenFromRecentAt !== null && backendDoc.hiddenFromRecentAt !== undefined,
      ).toBe(!expectedVisible);
    };

    // 1. Open file picker -> Remove book -> Pick that file & finish registration.
    await openDocuments(['overlap1-keep.txt', 'overlap1-target.txt']);
    const store = useStudySyncStore.getState;
    const [, target1] = store().openDocumentIds as [string, string];
    for (const id of [...store().openDocumentIds]) act(() => store().closeDocument(id));

    const backend = backendHolder.current!;
    let releasePicker!: () => void;
    const pickerGate = new Promise<void>((resolve) => {
      releasePicker = resolve;
    });
    const pickSpy = vi.spyOn(backend, 'pickDocument').mockImplementationOnce(async () => {
      await pickerGate;
      const pickedFile = new File(['text:overlap1-target.txt'], 'overlap1-target.txt', {
        type: 'text/plain',
      });
      const { documents, detachedDocumentIds } = await backend.dropFiles([pickedFile]);
      return documents[0]
        ? {
            document: documents[0],
            ...(detachedDocumentIds ? { detachedDocumentIds } : {}),
          }
        : null;
    });

    const view1 = render(<ReaderPane />);
    let openPromise!: Promise<void>;
    act(() => {
      openPromise = store().openDocument();
    });
    await waitFor(() => expect(pickSpy).toHaveBeenCalledTimes(1));

    await act(async () => {
      await store().hideRecentDocument(target1);
    });
    act(() => {
      store().reportCursor(target1, progressAnchor, 0.5);
    });
    await act(async () => {
      await store().flushCursorWrites(target1);
    });

    releasePicker();
    await act(async () => {
      await openPromise;
    });
    act(() => store().closeDocument(target1));

    await assertListsAndBackend(target1, true, 0.5);
    pickSpy.mockRestore();
    view1.unmount();

    // 2. Remove committed (response delayed) -> Initiate & cancel relink -> Remove response returns.
    for (const id of [...store().openDocumentIds]) act(() => store().closeDocument(id));
    useStudySyncStore.setState(initialState, true);
    await openDocuments(['overlap2-keep.txt', 'overlap2-target.txt']);
    const [, target2] = store().openDocumentIds as [string, string];
    for (const id of [...store().openDocumentIds]) act(() => store().closeDocument(id));

    const origHide2 = backend.hideDocumentFromRecent.bind(backend);
    let releaseHide2!: () => void;
    const hideGate2 = new Promise<void>((resolve) => {
      releaseHide2 = resolve;
    });
    const hideSpy2 = vi
      .spyOn(backend, 'hideDocumentFromRecent')
      .mockImplementationOnce(async (id) => {
        const row = await origHide2(id);
        await hideGate2;
        return row;
      });
    const relinkSpy2 = vi.spyOn(backend, 'relinkDocument').mockResolvedValueOnce(null);

    const view2 = render(<ReaderPane />);
    let hidePromise2!: Promise<void>;
    act(() => {
      hidePromise2 = store().hideRecentDocument(target2);
    });
    await waitFor(() => expect(hideSpy2).toHaveBeenCalledWith(target2));

    await act(async () => {
      const relinked = await store().relinkDocument(target2);
      expect(relinked).toBeNull();
    });
    act(() => {
      store().reportCursor(target2, progressAnchor, 0.5);
    });
    await act(async () => {
      await store().flushCursorWrites(target2);
    });

    releaseHide2();
    await act(async () => {
      await hidePromise2;
    });

    await assertListsAndBackend(target2, false, 0.5);
    hideSpy2.mockRestore();
    relinkSpy2.mockRestore();
    view2.unmount();

    // 3. Reopen committed (response delayed) -> Subsequent hide fails -> Reopen response returns.
    for (const id of [...store().openDocumentIds]) act(() => store().closeDocument(id));
    useStudySyncStore.setState(initialState, true);
    await openDocuments(['overlap3-keep.txt', 'overlap3-target.txt']);
    const [, target3] = store().openDocumentIds as [string, string];
    for (const id of [...store().openDocumentIds]) act(() => store().closeDocument(id));
    await act(async () => {
      await store().hideRecentDocument(target3);
    });

    const origTouch3 = backend.touchDocumentOpened.bind(backend);
    let releaseTouch3!: () => void;
    const touchGate3 = new Promise<void>((resolve) => {
      releaseTouch3 = resolve;
    });
    const touchSpy3 = vi
      .spyOn(backend, 'touchDocumentOpened')
      .mockImplementationOnce(async (id) => {
        const row = await origTouch3(id);
        await touchGate3;
        return row;
      });
    const hideFailSpy3 = vi
      .spyOn(backend, 'hideDocumentFromRecent')
      .mockRejectedValueOnce(new Error('database locked'));

    render(<ReaderPane />);
    let reopenPromise3!: Promise<void>;
    act(() => {
      reopenPromise3 = store().reopenRecentDocument(target3);
    });
    await waitFor(() => expect(touchSpy3).toHaveBeenCalledWith(target3));

    await act(async () => {
      await store().hideRecentDocument(target3);
    });
    expect(store().error).toContain('database locked');

    act(() => {
      store().reportCursor(target3, progressAnchor, 0.5);
    });
    await act(async () => {
      await store().flushCursorWrites(target3);
    });

    releaseTouch3();
    await act(async () => {
      await reopenPromise3;
    });
    act(() => store().closeDocument(target3));

    await assertListsAndBackend(target3, true, 0.5);
    touchSpy3.mockRestore();
    hideFailSpy3.mockRestore();
  });

  it('syncs Recent state when reopenRecentDocument fails source verification in either completion order (#126)', async () => {
    const progressAnchor: AnchorLocation = {
      format: 'txt',
      startByteOffset: 0,
      endByteOffset: 4,
      lineIndex: 0,
    };

    const assertListsAndBackend = async (
      docId: string,
      expectedVisible: boolean,
      expectedProgress: number | null,
    ) => {
      const emptyIds = [
        ...screen
          .getByTestId('empty-state-recent-documents')
          .querySelectorAll('[data-testid="recent-document-item"]'),
      ].map((el) => el.getAttribute('data-document-id'));
      expect(emptyIds.includes(docId)).toBe(expectedVisible);

      fireEvent.click(screen.getByTestId('recent-documents-toggle'));
      const menu = screen.getByTestId('recent-documents-menu');
      const popoverIds = [...menu.querySelectorAll('[data-testid="recent-document-item"]')].map(
        (el) => el.getAttribute('data-document-id'),
      );
      expect(popoverIds.includes(docId)).toBe(expectedVisible);
      fireEvent.click(screen.getByTestId('recent-documents-toggle'));

      const storeDoc = useStudySyncStore.getState().documents.find((d) => d.id === docId)!;
      expect(storeDoc.lastProgress ?? null).toBe(expectedProgress);
      const backendDoc = (await backendHolder.current!.listDocuments()).find(
        (d) => d.id === docId,
      )!;
      expect(backendDoc.lastProgress ?? null).toBe(expectedProgress);
      expect(
        backendDoc.hiddenFromRecentAt !== null && backendDoc.hiddenFromRecentAt !== undefined,
      ).toBe(!expectedVisible);
    };

    // 1. Verify fails before pending touchDocumentOpened commits, with concurrent hide in between.
    await openDocuments(['verify-order1-keep.txt', 'verify-order1-target.txt']);
    const store = useStudySyncStore.getState;
    const [, target1] = store().openDocumentIds as [string, string];
    for (const id of [...store().openDocumentIds]) act(() => store().closeDocument(id));

    const backend = backendHolder.current!;
    const origTouch1 = backend.touchDocumentOpened.bind(backend);
    let releaseTouch1!: () => void;
    const touchGate1 = new Promise<void>((resolve) => {
      releaseTouch1 = resolve;
    });
    const touchSpy1 = vi
      .spyOn(backend, 'touchDocumentOpened')
      .mockImplementationOnce(async (id) => {
        await touchGate1;
        return origTouch1(id);
      });
    let releaseVerify1!: () => void;
    const verifyGate1 = new Promise<void>((resolve) => {
      releaseVerify1 = resolve;
    });
    const verifySpy1 = vi
      .spyOn(backend, 'verifyDocumentSource')
      .mockImplementationOnce(async () => {
        await verifyGate1;
        throw new Error('source unreadable');
      });

    const view1 = render(<ReaderPane />);
    let reopenPromise1!: Promise<void>;
    act(() => {
      reopenPromise1 = store().reopenRecentDocument(target1);
    });
    await waitFor(() => {
      expect(touchSpy1).toHaveBeenCalledWith(target1);
      expect(verifySpy1).toHaveBeenCalledWith(target1);
    });

    await act(async () => {
      await store().hideRecentDocument(target1);
    });
    act(() => {
      store().reportCursor(target1, progressAnchor, 0.5);
    });
    await act(async () => {
      await store().flushCursorWrites(target1);
    });

    // Reject verification while touchDocumentOpened is still pending, then let touch commit.
    releaseVerify1();
    await act(async () => {
      await Promise.resolve();
    });
    releaseTouch1();
    await act(async () => {
      await reopenPromise1;
    });

    expect(store().error).toContain('source unreadable');
    expect(store().openDocumentIds).not.toContain(target1);
    await assertListsAndBackend(target1, true, 0.5);
    touchSpy1.mockRestore();
    verifySpy1.mockRestore();
    view1.unmount();

    // 2a. touchDocumentOpened commits first on a hidden doc (no overlap), then verification fails.
    for (const id of [...store().openDocumentIds]) act(() => store().closeDocument(id));
    useStudySyncStore.setState(initialState, true);
    await openDocuments(['verify-order2a-keep.txt', 'verify-order2a-target.txt']);
    const [, target2a] = store().openDocumentIds as [string, string];
    for (const id of [...store().openDocumentIds]) act(() => store().closeDocument(id));
    await act(async () => {
      await store().hideRecentDocument(target2a);
    });
    act(() => {
      store().reportCursor(target2a, progressAnchor, 0.5);
    });
    await act(async () => {
      await store().flushCursorWrites(target2a);
    });

    const origTouch2a = backend.touchDocumentOpened.bind(backend);
    let touchCommitted2a = false;
    const touchSpy2a = vi
      .spyOn(backend, 'touchDocumentOpened')
      .mockImplementationOnce(async (id) => {
        const updated = await origTouch2a(id);
        touchCommitted2a = true;
        return updated;
      });
    let releaseVerify2a!: () => void;
    const verifyGate2a = new Promise<void>((resolve) => {
      releaseVerify2a = resolve;
    });
    const verifySpy2a = vi
      .spyOn(backend, 'verifyDocumentSource')
      .mockImplementationOnce(async () => {
        await verifyGate2a;
        throw new Error('verify failed after touch');
      });

    const view2a = render(<ReaderPane />);
    let reopenPromise2a!: Promise<void>;
    act(() => {
      reopenPromise2a = store().reopenRecentDocument(target2a);
    });
    await waitFor(() => expect(touchCommitted2a).toBe(true));

    releaseVerify2a();
    await act(async () => {
      await reopenPromise2a;
    });

    expect(store().error).toContain('verify failed after touch');
    expect(store().openDocumentIds).not.toContain(target2a);
    await assertListsAndBackend(target2a, true, 0.5);
    touchSpy2a.mockRestore();
    verifySpy2a.mockRestore();
    view2a.unmount();

    // 2b. touchDocumentOpened commits first, concurrent hide commits second, then verification fails.
    for (const id of [...store().openDocumentIds]) act(() => store().closeDocument(id));
    useStudySyncStore.setState(initialState, true);
    await openDocuments(['verify-order2b-keep.txt', 'verify-order2b-target.txt']);
    const [, target2b] = store().openDocumentIds as [string, string];
    for (const id of [...store().openDocumentIds]) act(() => store().closeDocument(id));

    const origTouch2b = backend.touchDocumentOpened.bind(backend);
    let touchCommitted2b = false;
    const touchSpy2b = vi
      .spyOn(backend, 'touchDocumentOpened')
      .mockImplementationOnce(async (id) => {
        const updated = await origTouch2b(id);
        touchCommitted2b = true;
        return updated;
      });
    let releaseVerify2b!: () => void;
    const verifyGate2b = new Promise<void>((resolve) => {
      releaseVerify2b = resolve;
    });
    const verifySpy2b = vi
      .spyOn(backend, 'verifyDocumentSource')
      .mockImplementationOnce(async () => {
        await verifyGate2b;
        throw new Error('verify failed after overlap');
      });

    render(<ReaderPane />);
    let reopenPromise2b!: Promise<void>;
    act(() => {
      reopenPromise2b = store().reopenRecentDocument(target2b);
    });
    await waitFor(() => expect(touchCommitted2b).toBe(true));

    await act(async () => {
      await store().hideRecentDocument(target2b);
    });
    act(() => {
      store().reportCursor(target2b, progressAnchor, 0.5);
    });
    await act(async () => {
      await store().flushCursorWrites(target2b);
    });

    releaseVerify2b();
    await act(async () => {
      await reopenPromise2b;
    });

    expect(store().error).toContain('verify failed after overlap');
    expect(store().openDocumentIds).not.toContain(target2b);
    await assertListsAndBackend(target2b, false, 0.5);
    touchSpy2b.mockRestore();
    verifySpy2b.mockRestore();
  });

  it('reconciles deferred Recent state after document lock release in either completion order (#126)', async () => {
    const importedAnchor: AnchorLocation = {
      format: 'txt',
      startByteOffset: 4,
      endByteOffset: 10,
      lineIndex: 0,
    };

    const assertListsAndBackend = async (
      docId: string,
      expectedVisible: boolean,
      expectedProgress: number | null,
      expectedAnchor: AnchorLocation,
    ) => {
      const emptyIds = [
        ...screen
          .getByTestId('empty-state-recent-documents')
          .querySelectorAll('[data-testid="recent-document-item"]'),
      ].map((el) => el.getAttribute('data-document-id'));
      expect(emptyIds.includes(docId)).toBe(expectedVisible);

      fireEvent.click(screen.getByTestId('recent-documents-toggle'));
      const menu = screen.getByTestId('recent-documents-menu');
      const popoverIds = [...menu.querySelectorAll('[data-testid="recent-document-item"]')].map(
        (el) => el.getAttribute('data-document-id'),
      );
      expect(popoverIds.includes(docId)).toBe(expectedVisible);
      fireEvent.click(screen.getByTestId('recent-documents-toggle'));

      const storeDoc = useStudySyncStore.getState().documents.find((d) => d.id === docId)!;
      expect(storeDoc.lastProgress ?? null).toBe(expectedProgress);
      expect(storeDoc.lastCursorAnchor).toEqual(expectedAnchor);
      const backendDoc = (await backendHolder.current!.listDocuments()).find(
        (d) => d.id === docId,
      )!;
      expect(backendDoc.lastProgress ?? null).toBe(expectedProgress);
      expect(backendDoc.lastCursorAnchor).toEqual(expectedAnchor);
      expect(
        backendDoc.hiddenFromRecentAt !== null && backendDoc.hiddenFromRecentAt !== undefined,
      ).toBe(!expectedVisible);
    };

    // 1. Recent op finishes while locked (outer lock + nested closeDocumentAndFlush + refreshDocument),
    //    then final lock release triggers deferred reconciliation without reopening the tab or clobbering progress.
    await openDocuments(['lock-order1-keep.txt', 'lock-order1-target.txt']);
    const store = useStudySyncStore.getState;
    const [, target1] = store().openDocumentIds as [string, string];
    for (const id of [...store().openDocumentIds]) act(() => store().closeDocument(id));

    const backend = backendHolder.current!;
    const origTouch1 = backend.touchDocumentOpened.bind(backend);
    let touchCommitted1 = false;
    const touchSpy1 = vi
      .spyOn(backend, 'touchDocumentOpened')
      .mockImplementationOnce(async (id) => {
        const updated = await origTouch1(id);
        touchCommitted1 = true;
        return updated;
      });
    const origVerify1 = backend.verifyDocumentSource.bind(backend);
    let releaseVerify1!: () => void;
    const verifyGate1 = new Promise<void>((resolve) => {
      releaseVerify1 = resolve;
    });
    const verifySpy1 = vi
      .spyOn(backend, 'verifyDocumentSource')
      .mockImplementationOnce(async (id) => {
        await verifyGate1;
        return origVerify1(id);
      });

    const view1 = render(<ReaderPane />);
    let reopenPromise1!: Promise<void>;
    act(() => {
      reopenPromise1 = store().reopenRecentDocument(target1);
    });
    await waitFor(() => expect(touchCommitted1).toBe(true));

    await act(async () => {
      await store().hideRecentDocument(target1);
    });

    let releaseLock1!: () => void;
    act(() => {
      releaseLock1 = store().lockDocument(target1);
    });
    await act(async () => {
      await store().closeDocumentAndFlush(target1);
    });
    expect(store().lockedDocumentIds).toContain(target1);
    expect(store().openDocumentIds).not.toContain(target1);

    releaseVerify1();
    await act(async () => {
      await reopenPromise1;
    });
    expect(store().openDocumentIds).not.toContain(target1);

    await backend.updateDocumentCursor(target1, importedAnchor, 0.85);
    await act(async () => {
      await store().refreshDocument(target1);
    });
    expect(store().documents.find((d) => d.id === target1)?.lastProgress).toBe(0.85);

    act(() => {
      releaseLock1();
    });
    await waitFor(() => {
      const doc = store().documents.find((d) => d.id === target1);
      expect(doc?.hiddenFromRecentAt).toBeTruthy();
    });

    expect(store().lockedDocumentIds).not.toContain(target1);
    expect(store().openDocumentIds).not.toContain(target1);
    await assertListsAndBackend(target1, false, 0.85, importedAnchor);
    touchSpy1.mockRestore();
    verifySpy1.mockRestore();
    view1.unmount();

    // 2. Final lock releases while reopenRecentDocument is still active, then reopenRecentDocument drains and reconciles.
    useStudySyncStore.setState(initialState, true);
    await openDocuments(['lock-order2-keep.txt', 'lock-order2-target.txt']);
    const [, target2] = store().openDocumentIds as [string, string];
    for (const id of [...store().openDocumentIds]) act(() => store().closeDocument(id));

    const origTouch2 = backend.touchDocumentOpened.bind(backend);
    let touchCommitted2 = false;
    const touchSpy2 = vi
      .spyOn(backend, 'touchDocumentOpened')
      .mockImplementationOnce(async (id) => {
        const updated = await origTouch2(id);
        touchCommitted2 = true;
        return updated;
      });
    const origVerify2 = backend.verifyDocumentSource.bind(backend);
    let releaseVerify2!: () => void;
    const verifyGate2 = new Promise<void>((resolve) => {
      releaseVerify2 = resolve;
    });
    const verifySpy2 = vi
      .spyOn(backend, 'verifyDocumentSource')
      .mockImplementationOnce(async (id) => {
        await verifyGate2;
        return origVerify2(id);
      });

    render(<ReaderPane />);
    let reopenPromise2!: Promise<void>;
    act(() => {
      reopenPromise2 = store().reopenRecentDocument(target2);
    });
    await waitFor(() => expect(touchCommitted2).toBe(true));

    await act(async () => {
      await store().hideRecentDocument(target2);
    });

    let releaseLock2!: () => void;
    act(() => {
      releaseLock2 = store().lockDocument(target2);
    });
    await act(async () => {
      await store().closeDocumentAndFlush(target2);
    });
    await backend.updateDocumentCursor(target2, importedAnchor, 0.85);
    await act(async () => {
      await store().refreshDocument(target2);
    });

    act(() => {
      releaseLock2();
    });
    expect(store().lockedDocumentIds).not.toContain(target2);

    releaseVerify2();
    await act(async () => {
      await reopenPromise2;
    });

    expect(store().openDocumentIds).not.toContain(target2);
    await assertListsAndBackend(target2, false, 0.85, importedAnchor);
    touchSpy2.mockRestore();
    verifySpy2.mockRestore();
  });

  it('stacks workspace notices into the active viewer popover layer and follows tab switches', async () => {
    await openDocuments(['a.txt', 'b.txt']);
    const store = useStudySyncStore.getState;
    const [first, second] = store().openDocumentIds;
    render(
      <ReaderPane
        notice={
          <ReaderNotice tone="info" testId="excerpt-added-notice" onDismiss={() => undefined}>
            Added to MindMap
          </ReaderNotice>
        }
      />,
    );

    const excerptNotice = screen.getByTestId('excerpt-added-notice');
    const secondWarning = screen.getByTestId(`viewer-warning-${second}`);
    expect(excerptNotice.parentElement).toBe(secondWarning.parentElement);

    fireEvent.click(screen.getByRole('tab', { name: 'a' }));
    const firstWarning = screen.getByTestId(`viewer-warning-${first}`);
    expect(screen.getByTestId('excerpt-added-notice').parentElement).toBe(
      firstWarning.parentElement,
    );
  });

  it('closeDocumentAndFlush waits for mounted viewer unmount cursor write via sibling UnmountSentinel (T-31, R3-06)', async () => {
    await openDocuments(['flush-target.txt']);
    const store = useStudySyncStore.getState;
    const docId = store().activeDocumentId as string;
    const finalAnchor: AnchorLocation = {
      format: 'txt',
      startByteOffset: 2,
      endByteOffset: 6,
      lineIndex: 0,
    };
    unmountCursorByDoc.set(docId, finalAnchor);

    render(<ReaderPane />);
    expect(screen.getByTestId(`fake-viewer-${docId}`)).toBeInTheDocument();

    const backend = backendHolder.current!;
    let resolveCursorWrite!: () => void;
    const delayedWrite = new Promise<void>((resolve) => {
      resolveCursorWrite = resolve;
    });
    const updateSpy = vi.spyOn(backend, 'updateDocumentCursor').mockReturnValueOnce(delayedWrite);

    let settled = false;
    let flushPromise!: Promise<void>;
    act(() => {
      flushPromise = store()
        .closeDocumentAndFlush(docId)
        .then(() => {
          settled = true;
        });
    });

    // React has committed the unmount: <Viewer> cleanup fired onCursorChange before <UnmountSentinel>.
    await waitFor(() => expect(updateSpy).toHaveBeenCalledWith(docId, finalAnchor, 0.9));
    expect(screen.queryByTestId(`fake-viewer-${docId}`)).not.toBeInTheDocument();
    expect(settled).toBe(false);

    // Resolving the delayed IPC write unblocks closeDocumentAndFlush.
    resolveCursorWrite();
    await act(async () => {
      await flushPromise;
    });
    expect(settled).toBe(true);
    updateSpy.mockRestore();
  });

  it('concurrent closeDocumentAndFlush calls both wait for viewer unmount and delayed cursor write', async () => {
    await openDocuments(['concurrent-flush.txt']);
    const store = useStudySyncStore.getState;
    const docId = store().activeDocumentId as string;
    const finalAnchor: AnchorLocation = {
      format: 'txt',
      startByteOffset: 4,
      endByteOffset: 10,
      lineIndex: 0,
    };
    unmountCursorByDoc.set(docId, finalAnchor);

    render(<ReaderPane />);
    expect(screen.getByTestId(`fake-viewer-${docId}`)).toBeInTheDocument();

    const backend = backendHolder.current!;
    let resolveCursorWrite!: () => void;
    const delayedWrite = new Promise<void>((resolve) => {
      resolveCursorWrite = resolve;
    });
    const updateSpy = vi.spyOn(backend, 'updateDocumentCursor').mockReturnValueOnce(delayedWrite);

    let firstSettled = false;
    let secondSettled = false;
    let firstFlush!: Promise<void>;
    let secondFlush!: Promise<void>;
    act(() => {
      firstFlush = store()
        .closeDocumentAndFlush(docId)
        .then(() => {
          firstSettled = true;
        });
      // Second call runs while openDocumentIds already dropped docId, before React unmounts <Viewer>.
      secondFlush = store()
        .closeDocumentAndFlush(docId)
        .then(() => {
          secondSettled = true;
        });
    });

    await waitFor(() => expect(updateSpy).toHaveBeenCalledWith(docId, finalAnchor, 0.9));
    expect(screen.queryByTestId(`fake-viewer-${docId}`)).not.toBeInTheDocument();
    expect(firstSettled).toBe(false);
    expect(secondSettled).toBe(false);
    expect(store().lockedDocumentIds).toContain(docId);

    resolveCursorWrite();
    await act(async () => {
      await Promise.all([firstFlush, secondFlush]);
    });
    expect(firstSettled).toBe(true);
    expect(secondSettled).toBe(true);
    expect(store().lockedDocumentIds).not.toContain(docId);
    updateSpy.mockRestore();
  });

  it('skips unmount wait when SourceRecoveryDialog is showing and restores Viewer on refreshDocument (T-31, T-32)', async () => {
    await openDocuments(['missing-file.txt']);
    const store = useStudySyncStore.getState;
    const docId = store().activeDocumentId as string;
    const originalDoc = store().documents.find((d) => d.id === docId)!;

    act(() => {
      useStudySyncStore.setState((state) => ({
        documentSourceStatuses: {
          ...state.documentSourceStatuses,
          [docId]: {
            documentId: docId,
            state: 'missing',
            currentFileHash: null,
            fileSizeBytes: null,
          },
        },
      }));
    });

    render(<ReaderPane />);
    expect(screen.getByTestId('source-recovery-dialog')).toBeInTheDocument();
    expect(screen.queryByTestId(`fake-viewer-${docId}`)).not.toBeInTheDocument();

    // Refreshing with a restored filePath transitions cleanly from SourceRecoveryDialog back to <Viewer>.
    const backend = backendHolder.current!;
    const listSpy = vi
      .spyOn(backend, 'listDocuments')
      .mockResolvedValueOnce([{ ...originalDoc, filePath: '/restored/missing-file.txt' }]);
    await act(async () => {
      await store().refreshDocument(docId);
    });
    listSpy.mockRestore();

    expect(screen.queryByTestId('source-recovery-dialog')).not.toBeInTheDocument();
    expect(screen.getByTestId(`fake-viewer-${docId}`)).toBeInTheDocument();
    expect(store().relinkedNonceByDocumentId[docId]).toBe(1);

    // Put back into missing state and verify closeDocumentAndFlush resolves without hanging.
    act(() => {
      useStudySyncStore.setState((state) => ({
        documentSourceStatuses: {
          ...state.documentSourceStatuses,
          [docId]: {
            documentId: docId,
            state: 'missing',
            currentFileHash: null,
            fileSizeBytes: null,
          },
        },
      }));
    });
    expect(screen.getByTestId('source-recovery-dialog')).toBeInTheDocument();

    await act(async () => {
      await store().closeDocumentAndFlush(docId);
    });
    expect(store().openDocumentIds).not.toContain(docId);
  });

  it('explains changed-file recovery in plain words with highlight, bookmark, and card counts (#181)', async () => {
    const store = useStudySyncStore.getState;
    await act(() => store().initialize());
    await openDocuments(['course-notes.txt']);
    const docId = store().activeDocumentId as string;

    // Create 2 highlights (1 of which backs a MindMap card) and 1 bookmark.
    store().setSelection({
      documentId: docId,
      anchor: { format: 'txt', startByteOffset: 0, endByteOffset: 5, lineIndex: 0 },
      text: 'Alpha',
      imagePng: null,
    });
    await act(() => store().createAnnotationFromSelection());
    store().setSelection({
      documentId: docId,
      anchor: { format: 'txt', startByteOffset: 6, endByteOffset: 11, lineIndex: 1 },
      text: 'Bravo',
      imagePng: null,
    });
    await act(() => store().excerptSelection());
    await act(() =>
      store().addBookmark(
        docId,
        { format: 'txt', startByteOffset: 0, endByteOffset: 5, lineIndex: 0 },
        'Line 1 · Alpha',
      ),
    );

    act(() => {
      useStudySyncStore.setState((state) => ({
        documentSourceStatuses: {
          ...state.documentSourceStatuses,
          [docId]: {
            documentId: docId,
            state: 'changed',
            currentFileHash: 'different-hash',
            fileSizeBytes: 120,
          },
        },
      }));
    });

    render(<ReaderPane />);
    const dialog = screen.getByTestId('source-recovery-dialog');
    expect(dialog).toHaveTextContent(/2 highlights, 1 bookmark, and 1 card/i);
    expect(dialog).toHaveTextContent(
      /Use updated file keeps everything and checks each highlight/i,
    );
    expect(dialog).toHaveTextContent(/marked for review/i);
    expect(dialog).not.toHaveTextContent(/SHA-256/i);
    expect(screen.getByTestId('confirm-changed-file-button')).toBeInTheDocument();
    expect(screen.getByTestId('relink-file-button')).toBeInTheDocument();
  });

  it('scrolls the active tab wrapper into view without stealing focus across activation paths (#200)', async () => {
    const scrolledTabStems: string[] = [];
    const scrollIntoViewMock = vi.fn(function (
      this: Element,
      arg?: boolean | ScrollIntoViewOptions,
    ) {
      expect(arg).toEqual({ block: 'nearest', inline: 'nearest' });
      const stem = this.getAttribute('data-document-stem');
      if (stem) scrolledTabStems.push(stem);
    });
    const origScrollIntoView = HTMLElement.prototype.scrollIntoView;
    HTMLElement.prototype.scrollIntoView = scrollIntoViewMock;

    try {
      await openDocuments(['alpha.txt', 'bravo.txt', 'charlie.txt', 'delta.txt']);
      const store = useStudySyncStore.getState;
      const [alphaId, bravoId, , deltaId] = store().openDocumentIds;
      render(
        <div>
          <input aria-label="External field" />
          <ReaderPane />
        </div>,
      );

      // Initial mount scrolls the active tab (delta) into view.
      expect(scrolledTabStems.at(-1)).toBe('delta');

      // Keyboard Next/Previous Tab keeps focus on an input while scrolling the newly active tab.
      const input = screen.getByRole('textbox', { name: 'External field' });
      input.focus();
      expect(input).toHaveFocus();
      scrolledTabStems.length = 0;

      press(']', 'BracketRight', { metaKey: true, shiftKey: true });
      expect(store().activeDocumentId).toBe(alphaId);
      expect(scrolledTabStems.at(-1)).toBe('alpha');
      expect(input).toHaveFocus();

      press('[', 'BracketLeft', { metaKey: true, shiftKey: true });
      expect(store().activeDocumentId).toBe(deltaId);
      expect(scrolledTabStems.at(-1)).toBe('delta');
      expect(input).toHaveFocus();

      // Reopen Closed Tab scrolls the restored tab into view.
      scrolledTabStems.length = 0;
      press('w', 'KeyW', { metaKey: true });
      expect(store().activeDocumentId).not.toBe(deltaId);
      press('t', 'KeyT', { metaKey: true, shiftKey: true });
      await waitFor(() => expect(store().activeDocumentId).toBe(deltaId));
      expect(scrolledTabStems.at(-1)).toBe('delta');

      // Jump to source targeting an inactive tab activates and scrolls it into view.
      scrolledTabStems.length = 0;
      act(() => {
        useStudySyncStore.setState({
          activeDocumentId: bravoId!,
          jumpRequest: {
            documentId: bravoId!,
            anchor: { format: 'txt', startByteOffset: 0, endByteOffset: 5, lineIndex: 0 },
            annotationId: 'ann-jump',
            nonce: 1,
          },
        });
      });
      expect(scrolledTabStems.at(-1)).toBe('bravo');

      // Jump to source targeting the already-active tab still re-scrolls it into view.
      scrolledTabStems.length = 0;
      act(() => {
        useStudySyncStore.setState({
          jumpRequest: {
            documentId: bravoId!,
            anchor: { format: 'txt', startByteOffset: 0, endByteOffset: 5, lineIndex: 0 },
            annotationId: 'ann-jump-2',
            nonce: 2,
          },
        });
      });
      expect(scrolledTabStems.at(-1)).toBe('bravo');

      // Reopening via Recent scrolls the target tab into view.
      scrolledTabStems.length = 0;
      act(() => {
        useStudySyncStore.setState((state) => ({
          documents: state.documents.map((doc) => ({
            ...doc,
            lastOpenedAt: '2026-01-01T00:00:00Z',
          })),
        }));
      });
      fireEvent.click(screen.getByTestId('recent-documents-toggle'));
      const recentAlpha = screen
        .getAllByTestId('recent-document-item')
        .find((el) => el.getAttribute('data-document-id') === alphaId);
      expect(recentAlpha).toBeDefined();
      fireEvent.click(recentAlpha!);
      await waitFor(() => expect(store().activeDocumentId).toBe(alphaId));
      expect(scrolledTabStems.at(-1)).toBe('alpha');

      // Arrow keys within the tablist keep focus inside the tablist and scroll the target tab.
      scrolledTabStems.length = 0;
      const alphaTab = screen.getByRole('tab', { name: 'alpha' });
      alphaTab.focus();
      fireEvent.keyDown(alphaTab, { key: 'End' });
      expect(store().activeDocumentId).toBe(deltaId);
      expect(screen.getByRole('tab', { name: 'delta' })).toHaveFocus();
      expect(scrolledTabStems.at(-1)).toBe('delta');
    } finally {
      HTMLElement.prototype.scrollIntoView = origScrollIntoView;
    }
  });

  it('shows overflow indicators and lets the pointer reach and close overflowing tabs (#200)', async () => {
    await openDocuments(['same.txt', 'same.md', 'third.txt', 'fourth.txt']);
    const store = useStudySyncStore.getState;
    const [firstId, , thirdId, fourthId] = store().openDocumentIds;
    render(<ReaderPane />);

    const tablist = screen.getByRole('tablist', { name: 'Open documents' });
    const mockClientWidth = 200;
    let mockScrollWidth = 600;
    let mockScrollLeft = 0;
    Object.defineProperties(tablist, {
      clientWidth: { configurable: true, get: () => mockClientWidth },
      scrollWidth: { configurable: true, get: () => mockScrollWidth },
      scrollLeft: {
        configurable: true,
        get: () => mockScrollLeft,
        set: (value: number) => {
          mockScrollLeft = Math.max(0, Math.min(value, mockScrollWidth - mockClientWidth));
        },
      },
    });

    // At scrollLeft = 0 with overflow to the right: right fade + overflow toggle appear.
    fireEvent.scroll(tablist);
    expect(screen.queryByTestId('tab-overflow-fade-left')).not.toBeInTheDocument();
    expect(screen.getByTestId('tab-overflow-fade-right')).toBeInTheDocument();
    const overflowToggle = screen.getByTestId('tab-overflow-toggle');

    // Vertical wheel over the overflowing strip scrolls sideways.
    fireEvent.wheel(tablist, { deltaY: 120, deltaX: 0 });
    expect(mockScrollLeft).toBe(120);
    fireEvent.scroll(tablist);
    expect(screen.getByTestId('tab-overflow-fade-left')).toBeInTheDocument();
    expect(screen.getByTestId('tab-overflow-fade-right')).toBeInTheDocument();

    // Open the overflow menu: lists all open documents using the same disambiguated labels as tabs.
    fireEvent.click(overflowToggle);
    const menu = screen.getByTestId('tab-overflow-menu');
    expect(menu).toBeInTheDocument();
    const menuItems = screen.getAllByTestId('tab-overflow-item');
    expect(menuItems.map((el) => el.getAttribute('aria-label'))).toEqual([
      'same · TXT',
      'same · Markdown',
      'third',
      'fourth',
    ]);

    // Clicking an overflowed document activates it, closes the menu, and focuses the active page.
    fireEvent.mouseDown(menuItems[0]!, { button: 0 });
    fireEvent.click(menuItems[0]!);
    expect(store().activeDocumentId).toBe(firstId);
    expect(screen.queryByTestId('tab-overflow-menu')).not.toBeInTheDocument();
    await waitFor(() => expect(screen.getByTestId(`fake-viewer-${firstId}`)).toHaveFocus());

    // Reopen the menu and close an off-screen tab with the pointer without scrolling the strip.
    fireEvent.click(screen.getByTestId('tab-overflow-toggle'));
    const overflowCloseButtons = screen.getAllByTestId('tab-overflow-close');
    const closeFourthInMenu = overflowCloseButtons.find(
      (btn) => btn.getAttribute('aria-label') === 'Close fourth',
    );
    expect(closeFourthInMenu).toBeDefined();
    fireEvent.mouseDown(closeFourthInMenu!, { button: 0 });
    fireEvent.click(closeFourthInMenu!);
    expect(store().openDocumentIds).not.toContain(fourthId);
    expect(store().openDocumentIds).toContain(thirdId);
    // Still overflowing -> menu stays open so more tabs can be reached/closed.
    expect(screen.getByTestId('tab-overflow-menu')).toBeInTheDocument();

    // Pressing Escape while focus is inside the overflow menu restores focus to All open tabs.
    const remainingItems = screen.getAllByTestId('tab-overflow-item');
    remainingItems[0]!.focus();
    expect(remainingItems[0]).toHaveFocus();
    press('Escape', 'Escape');
    expect(screen.queryByTestId('tab-overflow-menu')).not.toBeInTheDocument();
    expect(screen.getByTestId('tab-overflow-toggle')).toHaveFocus();

    // Outside pointer press dismisses the overflow menu without stealing focus from another control.
    fireEvent.click(screen.getByTestId('tab-overflow-toggle'));
    expect(screen.getByTestId('tab-overflow-menu')).toBeInTheDocument();
    const openButton = screen.getByRole('button', { name: 'Open' });
    openButton.focus();
    fireEvent.pointerDown(openButton);
    expect(screen.queryByTestId('tab-overflow-menu')).not.toBeInTheDocument();
    expect(openButton).toHaveFocus();

    // Keyboard Close inside the overflow menu moves focus to a remaining row while still overflowing.
    fireEvent.click(screen.getByTestId('tab-overflow-toggle'));
    const kbCloseButtons = screen.getAllByTestId('tab-overflow-close');
    const closeSecondBtn = kbCloseButtons.find(
      (btn) => btn.getAttribute('aria-label') === 'Close same · Markdown',
    );
    expect(closeSecondBtn).toBeDefined();
    closeSecondBtn!.focus();
    expect(closeSecondBtn).toHaveFocus();
    fireEvent.click(closeSecondBtn!);
    expect(screen.getByTestId('tab-overflow-menu')).toBeInTheDocument();
    const afterKbCloseItems = screen.getAllByTestId('tab-overflow-item');
    expect(afterKbCloseItems.map((el) => el.getAttribute('aria-label'))).toEqual(['same', 'third']);
    expect(afterKbCloseItems[1]).toHaveFocus();

    // Keyboard Close that eliminates overflow moves focus to the active tab in the strip (not BODY).
    const closeThirdBtn = screen
      .getAllByTestId('tab-overflow-close')
      .find((btn) => btn.getAttribute('aria-label') === 'Close third');
    expect(closeThirdBtn).toBeDefined();
    closeThirdBtn!.focus();
    mockScrollLeft = 0;
    mockScrollWidth = 180;
    fireEvent.click(closeThirdBtn!);
    expect(screen.queryByTestId('tab-overflow-menu')).not.toBeInTheDocument();
    expect(screen.queryByTestId('tab-overflow-toggle')).not.toBeInTheDocument();
    expect(screen.queryByTestId('tab-overflow-fade-left')).not.toBeInTheDocument();
    expect(screen.queryByTestId('tab-overflow-fade-right')).not.toBeInTheDocument();
    expect(screen.getByRole('tab', { name: 'same' })).toHaveFocus();
  });

  it('lists hidden differing PDF layout fields (saved custom zoom and cover page) and handles both choices and cancel (#214)', async () => {
    const setupPdfConflict = async (
      originalLayout: {
        displayMode: 'continuous' | 'single' | 'two-page';
        zoomMode: 'fit-width' | 'fit-page' | 'actual-size' | 'custom';
        scale: number;
        rotation: 0 | 90 | 180 | 270;
        coverPageAlone: boolean;
      },
      duplicateLayout: {
        displayMode: 'continuous' | 'single' | 'two-page';
        zoomMode: 'fit-width' | 'fit-page' | 'actual-size' | 'custom';
        scale: number;
        rotation: 0 | 90 | 180 | 270;
        coverPageAlone: boolean;
      },
    ) => {
      const { createMemoryBackend } = await import('@/lib/backend/memoryBackend');
      const { createStudySyncStore } = await import('@/stores/useStudySyncStore');
      const bytesV1 = new TextEncoder().encode('%PDF-1.4\npaper-v1');
      const bytesV2 = new TextEncoder().encode('%PDF-1.4\npaper-v2');
      let paperBytes = bytesV1;
      let seedBytes = bytesV2;
      const customBackend = createMemoryBackend({
        library: {
          '/docs/paper.pdf': () => Promise.resolve(paperBytes),
          '/docs/seed.pdf': () => Promise.resolve(seedBytes),
        },
      });
      const customStore = createStudySyncStore(customBackend);
      await customStore.getState().initialize();
      await customStore.getState().openDocument(); // paper.pdf (v1)
      const paperId = customStore.getState().activeDocumentId as string;
      await customStore.getState().savePdfLayout(paperId, originalLayout);
      await customStore.getState().addBookmark(
        paperId,
        {
          format: 'pdf',
          pageIndex: 0,
          rects: [{ x: 0.1, y: 0.1, width: 0.2, height: 0.05 }],
        },
        'Page 1',
      );

      // Seed an empty same-source duplicate holding v2 and `duplicateLayout`.
      await customStore.getState().openDocument(); // seed.pdf (v2)
      const dupId = customStore.getState().activeDocumentId as string;
      paperBytes = bytesV2;
      await customStore.getState().openDocument(); // paper.pdf -> moves dupId to /docs/paper.pdf
      await customStore.getState().savePdfLayout(dupId, duplicateLayout);

      // Reopen `/docs/paper.pdf` -> selects bookmarked `paperId` on `changed`.
      seedBytes = new TextEncoder().encode('%PDF-1.4\nseed-other');
      await customStore.getState().openDocument(); // seed.pdf
      await customStore.getState().openDocument(); // paper.pdf
      expect(customStore.getState().activeDocumentId).toBe(paperId);
      expect(customStore.getState().documentSourceStatuses[paperId]?.state).toBe('changed');

      return { customBackend, customStore, paperId, dupId };
    };

    const bindStore = (customStore: typeof useStudySyncStore) => {
      // Sync the default store singleton to `customStore` while testing `ReaderPane`.
      useStudySyncStore.setState(customStore.getState(), true);
      const unsub = customStore.subscribe((next) => {
        useStudySyncStore.setState(next, true);
      });
      return unsub;
    };

    // Case 1: Only saved custom zoom differs (`125%` vs `200%`) under `Continuous · Fit width`.
    // Verify diff panel, distinct button summaries, Cancel, Keep original, and Use copy's layout.
    const scaleOriginal = {
      displayMode: 'continuous' as const,
      zoomMode: 'fit-width' as const,
      scale: 1.25,
      rotation: 0 as const,
      coverPageAlone: false,
    };
    const scaleDuplicate = {
      displayMode: 'continuous' as const,
      zoomMode: 'fit-width' as const,
      scale: 2,
      rotation: 0 as const,
      coverPageAlone: false,
    };

    {
      const { customBackend, customStore, paperId, dupId } = await setupPdfConflict(
        scaleOriginal,
        scaleDuplicate,
      );
      const unsub = bindStore(customStore);
      const view = render(<ReaderPane />);
      try {
        fireEvent.click(screen.getByTestId('confirm-changed-file-button'));
        await waitFor(() =>
          expect(screen.getByTestId('relink-layout-conflict-dialog')).toBeInTheDocument(),
        );
        const scaleDiff = screen.getByTestId('relink-layout-diff-scale');
        expect(scaleDiff.textContent).toContain('Saved custom zoom');
        expect(scaleDiff.textContent).toContain('125%');
        expect(scaleDiff.textContent).toContain('200%');
        expect(screen.queryByTestId('relink-layout-diff-coverPageAlone')).not.toBeInTheDocument();

        const keepOrigBtn = screen.getByTestId('relink-keep-original-layout');
        const keepDupBtn = screen.getByTestId('relink-keep-duplicate-layout');
        expect(keepOrigBtn.textContent).toContain('Custom zoom 125%');
        expect(keepDupBtn.textContent).toContain('Custom zoom 200%');
        expect(keepOrigBtn.textContent).not.toBe(keepDupBtn.textContent);

        // Cancel leaves both documents and saved layouts intact.
        fireEvent.click(screen.getByTestId('relink-cancel-layout-choice'));
        await waitFor(() =>
          expect(screen.queryByTestId('relink-layout-conflict-dialog')).not.toBeInTheDocument(),
        );
        expect((await customBackend.listDocuments()).some((d) => d.id === dupId)).toBe(true);
        expect((await customBackend.getPdfLayout(paperId)).scale).toBe(1.25);
        expect((await customBackend.getPdfLayout(dupId)).scale).toBe(2);

        // Re-open conflict and choose Keep original -> keeps 125% and removes duplicate.
        fireEvent.click(screen.getByTestId('confirm-changed-file-button'));
        await waitFor(() =>
          expect(screen.getByTestId('relink-keep-original-layout')).toBeInTheDocument(),
        );
        fireEvent.click(screen.getByTestId('relink-keep-original-layout'));
        await waitFor(() =>
          expect(screen.queryByTestId('source-recovery-dialog')).not.toBeInTheDocument(),
        );
        expect(await customBackend.getPdfLayout(paperId)).toEqual(scaleOriginal);
        expect((await customBackend.listDocuments()).some((d) => d.id === dupId)).toBe(false);
      } finally {
        view.unmount();
        unsub();
      }
    }

    {
      const { customBackend, customStore, paperId, dupId } = await setupPdfConflict(
        scaleOriginal,
        scaleDuplicate,
      );
      const unsub = bindStore(customStore);
      const view = render(<ReaderPane />);
      try {
        fireEvent.click(screen.getByTestId('confirm-changed-file-button'));
        await waitFor(() =>
          expect(screen.getByTestId('relink-keep-duplicate-layout')).toBeInTheDocument(),
        );
        // Choosing Use copy's layout persists 200% onto the original and removes duplicate.
        fireEvent.click(screen.getByTestId('relink-keep-duplicate-layout'));
        await waitFor(() =>
          expect(screen.queryByTestId('source-recovery-dialog')).not.toBeInTheDocument(),
        );
        expect(await customBackend.getPdfLayout(paperId)).toEqual(scaleDuplicate);
        expect((await customBackend.listDocuments()).some((d) => d.id === dupId)).toBe(false);
      } finally {
        view.unmount();
        unsub();
      }
    }

    // Case 2: Only `coverPageAlone` differs (`true` vs `false`) under `Continuous · Fit width`.
    const coverOriginal = {
      displayMode: 'continuous' as const,
      zoomMode: 'fit-width' as const,
      scale: 1,
      rotation: 0 as const,
      coverPageAlone: true,
    };
    const coverDuplicate = {
      displayMode: 'continuous' as const,
      zoomMode: 'fit-width' as const,
      scale: 1,
      rotation: 0 as const,
      coverPageAlone: false,
    };

    {
      const { customBackend, customStore, paperId, dupId } = await setupPdfConflict(
        coverOriginal,
        coverDuplicate,
      );
      const unsub = bindStore(customStore);
      const view = render(<ReaderPane />);
      try {
        fireEvent.click(screen.getByTestId('confirm-changed-file-button'));
        await waitFor(() =>
          expect(screen.getByTestId('relink-layout-conflict-dialog')).toBeInTheDocument(),
        );
        const coverDiff = screen.getByTestId('relink-layout-diff-coverPageAlone');
        expect(coverDiff.textContent).toContain('Cover page alone');
        expect(coverDiff.textContent).toContain('On');
        expect(coverDiff.textContent).toContain('Off');
        expect(screen.queryByTestId('relink-layout-diff-scale')).not.toBeInTheDocument();

        const keepOrigBtn = screen.getByTestId('relink-keep-original-layout');
        const keepDupBtn = screen.getByTestId('relink-keep-duplicate-layout');
        expect(keepOrigBtn.textContent).toContain('Cover page alone: On');
        expect(keepDupBtn.textContent).toContain('Cover page alone: Off');

        // Mutate the duplicate layout while the dialog is open: clicking Use copy's layout
        // must NOT commit the unseen layout; it refreshes the dialog with a notice instead.
        await customBackend.savePdfLayout(dupId, {
          ...coverDuplicate,
          scale: 1.5,
        });
        fireEvent.click(keepDupBtn);
        await waitFor(() =>
          expect(screen.getByTestId('relink-layout-conflict-refreshed')).toBeInTheDocument(),
        );
        expect(screen.getByTestId('relink-layout-diff-scale').textContent).toContain('150%');
        expect((await customBackend.listDocuments()).some((d) => d.id === dupId)).toBe(true);

        // Cancel leaves both intact.
        fireEvent.click(screen.getByTestId('relink-cancel-layout-choice'));
        await waitFor(() =>
          expect(screen.queryByTestId('relink-layout-conflict-dialog')).not.toBeInTheDocument(),
        );
        expect(await customBackend.getPdfLayout(paperId)).toEqual(coverOriginal);
        expect((await customBackend.listDocuments()).some((d) => d.id === dupId)).toBe(true);

        // Restore `coverDuplicate`, re-open, and choose Keep original -> keeps `coverPageAlone: true`.
        await customBackend.savePdfLayout(dupId, coverDuplicate);
        fireEvent.click(screen.getByTestId('confirm-changed-file-button'));
        await waitFor(() =>
          expect(screen.getByTestId('relink-keep-original-layout')).toBeInTheDocument(),
        );
        fireEvent.click(screen.getByTestId('relink-keep-original-layout'));
        await waitFor(() =>
          expect(screen.queryByTestId('source-recovery-dialog')).not.toBeInTheDocument(),
        );
        expect(await customBackend.getPdfLayout(paperId)).toEqual(coverOriginal);
        expect((await customBackend.listDocuments()).some((d) => d.id === dupId)).toBe(false);
      } finally {
        view.unmount();
        unsub();
      }
    }

    {
      const { customBackend, customStore, paperId, dupId } = await setupPdfConflict(
        coverOriginal,
        coverDuplicate,
      );
      const unsub = bindStore(customStore);
      const view = render(<ReaderPane />);
      try {
        fireEvent.click(screen.getByTestId('confirm-changed-file-button'));
        await waitFor(() =>
          expect(screen.getByTestId('relink-keep-duplicate-layout')).toBeInTheDocument(),
        );
        // Choosing Use copy's layout persists `coverPageAlone: false` and removes duplicate.
        fireEvent.click(screen.getByTestId('relink-keep-duplicate-layout'));
        await waitFor(() =>
          expect(screen.queryByTestId('source-recovery-dialog')).not.toBeInTheDocument(),
        );
        expect(await customBackend.getPdfLayout(paperId)).toEqual(coverDuplicate);
        expect((await customBackend.listDocuments()).some((d) => d.id === dupId)).toBe(false);
      } finally {
        view.unmount();
        unsub();
      }
    }
  });

  it('disables confirm and cancel controls while a layout conflict confirmation is in flight and blocks duplicate submits (#214)', async () => {
    const { createMemoryBackend } = await import('@/lib/backend/memoryBackend');
    const { createStudySyncStore } = await import('@/stores/useStudySyncStore');

    const originalLayout = {
      displayMode: 'continuous' as const,
      zoomMode: 'fit-width' as const,
      scale: 1,
      rotation: 0 as const,
      coverPageAlone: false,
    };
    const duplicateLayout = {
      displayMode: 'two-page' as const,
      zoomMode: 'fit-width' as const,
      scale: 1,
      rotation: 90 as const,
      coverPageAlone: false,
    };

    const setupConflict = async () => {
      const bytesV1 = new TextEncoder().encode('%PDF-1.4\npaper-v1');
      const bytesV2 = new TextEncoder().encode('%PDF-1.4\npaper-v2');
      let paperBytes = bytesV1;
      let seedBytes = bytesV2;
      const customBackend = createMemoryBackend({
        library: {
          '/docs/paper.pdf': () => Promise.resolve(paperBytes),
          '/docs/seed.pdf': () => Promise.resolve(seedBytes),
        },
      });
      const customStore = createStudySyncStore(customBackend);
      await customStore.getState().initialize();
      await customStore.getState().openDocument(); // paper.pdf (v1)
      const paperId = customStore.getState().activeDocumentId as string;
      await customStore.getState().savePdfLayout(paperId, originalLayout);
      await customStore.getState().addBookmark(
        paperId,
        {
          format: 'pdf',
          pageIndex: 0,
          rects: [{ x: 0.1, y: 0.1, width: 0.2, height: 0.05 }],
        },
        'Page 1',
      );
      await customStore.getState().openDocument(); // seed.pdf (v2)
      const dupId = customStore.getState().activeDocumentId as string;
      paperBytes = bytesV2;
      await customStore.getState().openDocument(); // paper.pdf -> dupId
      await customStore.getState().savePdfLayout(dupId, duplicateLayout);
      seedBytes = new TextEncoder().encode('%PDF-1.4\nseed-other');
      await customStore.getState().openDocument(); // seed.pdf
      await customStore.getState().openDocument(); // paper.pdf
      expect(customStore.getState().activeDocumentId).toBe(paperId);
      expect(customStore.getState().documentSourceStatuses[paperId]?.state).toBe('changed');
      return { customBackend, customStore, paperId, dupId };
    };

    const bindStore = (customStore: typeof useStudySyncStore) => {
      useStudySyncStore.setState(customStore.getState(), true);
      return customStore.subscribe((next) => {
        useStudySyncStore.setState(next, true);
      });
    };

    // 1) Pre-submit Cancel leaves both documents and layouts intact; in-flight submit
    //    disables all three buttons and ignores cancel / duplicate submit until resolved.
    {
      const { customBackend, customStore, paperId, dupId } = await setupConflict();
      const unsub = bindStore(customStore);
      const view = render(<ReaderPane />);
      try {
        fireEvent.click(screen.getByTestId('confirm-changed-file-button'));
        await waitFor(() =>
          expect(screen.getByTestId('relink-layout-conflict-dialog')).toBeInTheDocument(),
        );

        // Cancel before submitting keeps both records and both layouts intact.
        fireEvent.click(screen.getByTestId('relink-cancel-layout-choice'));
        await waitFor(() =>
          expect(screen.queryByTestId('relink-layout-conflict-dialog')).not.toBeInTheDocument(),
        );
        expect((await customBackend.listDocuments()).map((d) => d.id)).toEqual(
          expect.arrayContaining([paperId, dupId]),
        );
        expect(await customBackend.getPdfLayout(paperId)).toEqual(originalLayout);
        expect(await customBackend.getPdfLayout(dupId)).toEqual(duplicateLayout);

        // Re-open conflict dialog, then defer the real backend resolution call.
        fireEvent.click(screen.getByTestId('confirm-changed-file-button'));
        await waitFor(() =>
          expect(screen.getByTestId('relink-keep-duplicate-layout')).toBeInTheDocument(),
        );

        const origRelink = customBackend.relinkDocument.bind(customBackend);
        let releaseConfirm!: () => void;
        const confirmGate = new Promise<void>((resolve) => {
          releaseConfirm = resolve;
        });
        const relinkSpy = vi
          .spyOn(customBackend, 'relinkDocument')
          .mockImplementationOnce(async (id, confirmInPlace, resolution) => {
            await confirmGate;
            return origRelink(id, confirmInPlace, resolution);
          });

        fireEvent.click(screen.getByTestId('relink-keep-duplicate-layout'));

        await waitFor(() =>
          expect(screen.getByTestId('relink-layout-conflict-dialog')).toHaveAttribute(
            'aria-busy',
            'true',
          ),
        );
        expect(screen.getByTestId('relink-layout-conflict-busy')).toBeInTheDocument();
        const keepOrigBtn = screen.getByTestId('relink-keep-original-layout');
        const keepDupBtn = screen.getByTestId('relink-keep-duplicate-layout');
        const cancelBtn = screen.getByTestId('relink-cancel-layout-choice');
        expect(keepOrigBtn).toBeDisabled();
        expect(keepDupBtn).toBeDisabled();
        expect(cancelBtn).toBeDisabled();

        // Attempting Cancel or duplicate confirmation (both via UI clicks and store actions)
        // while the request is in flight must not dismiss the dialog or send a second request.
        fireEvent.click(cancelBtn);
        fireEvent.click(keepOrigBtn);
        fireEvent.click(keepDupBtn);
        customStore.getState().cancelRelinkLayoutConflict(paperId);
        const dupCall = await customStore.getState().relinkDocument(paperId, true);
        expect(dupCall).toBeNull();
        expect(relinkSpy).toHaveBeenCalledTimes(1);
        expect(screen.getByTestId('relink-layout-conflict-dialog')).toBeInTheDocument();

        // Release the in-flight request -> commits cleanly and enters reader.
        releaseConfirm();
        await waitFor(() =>
          expect(screen.queryByTestId('source-recovery-dialog')).not.toBeInTheDocument(),
        );
        expect(await customBackend.getPdfLayout(paperId)).toEqual(duplicateLayout);
        expect((await customBackend.listDocuments()).some((d) => d.id === dupId)).toBe(false);
        expect(customStore.getState().relinkingDocumentIds[paperId]).toBeUndefined();
      } finally {
        view.unmount();
        unsub();
      }
    }

    // 2) When a delayed confirmation returns a refreshed conflict or fails, controls re-enable
    //    and a failure re-verifies the source without deleting the duplicate.
    {
      const { customBackend, customStore, paperId, dupId } = await setupConflict();
      const unsub = bindStore(customStore);
      const view = render(<ReaderPane />);
      try {
        fireEvent.click(screen.getByTestId('confirm-changed-file-button'));
        await waitFor(() =>
          expect(screen.getByTestId('relink-keep-duplicate-layout')).toBeInTheDocument(),
        );

        // Mutate `dupId` so the delayed submit returns an updated conflict -> controls re-enable.
        const origRelink = customBackend.relinkDocument.bind(customBackend);
        let releaseRefresh!: () => void;
        const refreshGate = new Promise<void>((resolve) => {
          releaseRefresh = resolve;
        });
        vi.spyOn(customBackend, 'relinkDocument').mockImplementationOnce(
          async (id, confirmInPlace, resolution) => {
            await refreshGate;
            return origRelink(id, confirmInPlace, resolution);
          },
        );
        await customBackend.savePdfLayout(dupId, { ...duplicateLayout, rotation: 180 });
        fireEvent.click(screen.getByTestId('relink-keep-duplicate-layout'));
        await waitFor(() =>
          expect(screen.getByTestId('relink-cancel-layout-choice')).toBeDisabled(),
        );
        releaseRefresh();
        await waitFor(() =>
          expect(screen.getByTestId('relink-layout-conflict-refreshed')).toBeInTheDocument(),
        );
        expect(screen.getByTestId('relink-keep-original-layout')).toBeEnabled();
        expect(screen.getByTestId('relink-keep-duplicate-layout')).toBeEnabled();
        expect(screen.getByTestId('relink-cancel-layout-choice')).toBeEnabled();

        // Now reject the next confirmation (simulating file replaced after hashing):
        // controls recover, source is re-verified, and both docs & layouts stay intact.
        let releaseFail!: () => void;
        const failGate = new Promise<void>((resolve) => {
          releaseFail = resolve;
        });
        const verifySpy = vi.spyOn(customBackend, 'verifyDocumentSource');
        vi.spyOn(customBackend, 'relinkDocument').mockImplementationOnce(async () => {
          await failGate;
          throw new Error(
            'the file changed on disk while confirming — please verify and try again',
          );
        });
        fireEvent.click(screen.getByTestId('relink-keep-duplicate-layout'));
        await waitFor(() =>
          expect(screen.getByTestId('relink-cancel-layout-choice')).toBeDisabled(),
        );
        releaseFail();
        await waitFor(() =>
          expect(screen.queryByTestId('relink-layout-conflict-dialog')).not.toBeInTheDocument(),
        );
        await waitFor(() => expect(verifySpy).toHaveBeenCalledWith(paperId));
        expect(screen.getByTestId('confirm-changed-file-button')).toBeEnabled();
        expect(customStore.getState().error).toContain('the file changed on disk while confirming');
        expect((await customBackend.listDocuments()).some((d) => d.id === dupId)).toBe(true);
        expect(await customBackend.getPdfLayout(paperId)).toEqual(originalLayout);
      } finally {
        view.unmount();
        unsub();
      }
    }
  });

  it('dismisses the Recent documents menu on outside pointerdown, keeps inside clicks working, and restores focus on Escape (#229)', async () => {
    await openDocuments(['alpha.txt', 'bravo.txt']);
    const store = useStudySyncStore.getState;
    const [alphaId] = store().openDocumentIds;
    act(() => {
      useStudySyncStore.setState((state) => ({
        documents: state.documents.map((doc) => ({
          ...doc,
          lastOpenedAt: '2026-01-01T00:00:00Z',
        })),
      }));
    });
    render(<ReaderPane />);

    const recentToggle = screen.getByTestId('recent-documents-toggle');
    fireEvent.click(recentToggle);
    const menu = screen.getByTestId('recent-documents-menu');
    expect(menu).toBeInTheDocument();

    // Pointer press inside the menu keeps it open so inner interactions (such as Remove from Recent) work.
    const removeButtons = screen.getAllByTestId('recent-document-remove');
    expect(removeButtons.length).toBe(2);
    fireEvent.pointerDown(removeButtons[0]!);
    expect(screen.getByTestId('recent-documents-menu')).toBeInTheDocument();
    fireEvent.click(removeButtons[0]!);
    await waitFor(() => expect(screen.getAllByTestId('recent-document-item')).toHaveLength(1));
    expect(screen.getByTestId('recent-documents-menu')).toBeInTheDocument();

    // Pressing Escape while focus is inside the menu closes it and restores focus to the Recent button.
    const remainingItem = screen.getByTestId('recent-document-item');
    remainingItem.focus();
    expect(remainingItem).toHaveFocus();
    press('Escape', 'Escape');
    expect(screen.queryByTestId('recent-documents-menu')).not.toBeInTheDocument();
    expect(recentToggle).toHaveFocus();

    // Pointer press on the toggle itself while open does not prematurely dismiss before click toggles it closed.
    fireEvent.click(recentToggle);
    expect(screen.getByTestId('recent-documents-menu')).toBeInTheDocument();
    fireEvent.pointerDown(recentToggle);
    expect(screen.getByTestId('recent-documents-menu')).toBeInTheDocument();
    fireEvent.click(recentToggle);
    expect(screen.queryByTestId('recent-documents-menu')).not.toBeInTheDocument();

    // Pointer press outside the menu (on the document viewer or another toolbar button) dismisses it.
    fireEvent.click(recentToggle);
    expect(screen.getByTestId('recent-documents-menu')).toBeInTheDocument();
    const viewer = screen.getByTestId(`fake-viewer-${alphaId}`);
    fireEvent.pointerDown(viewer);
    expect(screen.queryByTestId('recent-documents-menu')).not.toBeInTheDocument();

    fireEvent.click(recentToggle);
    expect(screen.getByTestId('recent-documents-menu')).toBeInTheDocument();
    const openButton = screen.getByRole('button', { name: 'Open' });
    openButton.focus();
    fireEvent.pointerDown(openButton);
    expect(screen.queryByTestId('recent-documents-menu')).not.toBeInTheDocument();
    expect(openButton).toHaveFocus();
  });

  it('surfaces hidden managed-library books for offline recovery and safe disk-space deletion (#225)', async () => {
    const syncedBytes = new TextEncoder().encode('Synced book content');
    const annotatedBytes = new TextEncoder().encode('Annotated synced content');
    const backend = createMemoryBackend({
      library: {
        '/library/aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa.txt':
          syncedBytes,
        '/library/bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb.txt':
          annotatedBytes,
      },
    });
    const customStore = createStudySyncStore(backend);
    const unsub = customStore.subscribe((next) => {
      useStudySyncStore.setState(next);
    });
    useStudySyncStore.setState(customStore.getState(), true);
    const store = () => customStore.getState();

    try {
      await store().initialize();

      // Open both managed-library books and close their tabs so empty state renders.
      await store().openDocument();
      const firstId = store().activeDocumentId!;
      await store().openDocument();
      const secondId = store().activeDocumentId!;
      expect(store().documents.find((d) => d.id === firstId)?.isManagedCopy).toBe(true);
      expect(store().documents.find((d) => d.id === secondId)?.isManagedCopy).toBe(true);

      // Add a highlight/excerpt to the second managed book.
      const notebookId = store().notebook!.id;
      await backend.createExcerpt({
        documentId: secondId,
        notebookId,
        anchor: { format: 'txt', startByteOffset: 0, endByteOffset: 9, lineIndex: 0 },
        excerptText: 'Annotated',
        excerptImagePng: null,
        color: '#fde047',
        parentNodeId: null,
        posX: 0,
        posY: 0,
      });
      const refreshedGraph = await backend.loadNotebookGraph(notebookId);
      customStore.setState({
        annotations: refreshedGraph.annotations,
        cards: refreshedGraph.cards,
      });

      store().closeDocument(firstId);
      store().closeDocument(secondId);

      render(<ReaderPane />);

      // Hide both managed books from Recent: the Hidden synced books section stays reachable even with 0 visible recent docs.
      const removeButtons = screen.getAllByTestId('recent-document-remove');
      fireEvent.click(removeButtons[0]!);
      await waitFor(() => expect(screen.getAllByTestId('recent-document-item')).toHaveLength(1));
      fireEvent.click(screen.getByTestId('recent-document-remove'));

      await waitFor(() =>
        expect(screen.getByTestId('hidden-synced-documents-section')).toBeInTheDocument(),
      );
      expect(screen.getByTestId('hidden-synced-documents-toggle')).toHaveTextContent(
        'Hidden synced books (2)',
      );
      expect(screen.getAllByTestId('hidden-synced-document-item')).toHaveLength(2);

      // Restore the first book directly to Recent without opening a tab.
      const restoreBtn = screen
        .getAllByTestId('hidden-synced-document-restore')
        .find((el) => el.getAttribute('data-document-id') === firstId)!;
      fireEvent.click(restoreBtn);
      await waitFor(() =>
        expect(store().documents.find((d) => d.id === firstId)?.hiddenFromRecentAt).toBeNull(),
      );
      expect(store().openDocumentIds).toEqual([]);

      // Delete the unannotated managed copy via confirmation dialog: removes document completely.
      const deleteFirstBtn = screen
        .getAllByTestId('recent-document-delete-copy')
        .find((el) => el.getAttribute('data-document-id') === firstId)!;
      fireEvent.click(deleteFirstBtn);
      expect(screen.getByTestId('delete-managed-copy-dialog')).toBeInTheDocument();
      fireEvent.click(screen.getByTestId('delete-managed-copy-confirm'));
      await waitFor(() => expect(store().documents.some((d) => d.id === firstId)).toBe(false));

      // Delete the annotated managed copy: confirmation notes highlights are preserved, row stays intact while file becomes missing.
      const deleteSecondBtn = screen
        .getAllByTestId('hidden-synced-document-delete')
        .find((el) => el.getAttribute('data-document-id') === secondId)!;
      fireEvent.click(deleteSecondBtn);
      const dialog = screen.getByTestId('delete-managed-copy-dialog');
      expect(dialog).toHaveTextContent('1 highlight or note and MindMap cards will be kept');
      fireEvent.click(screen.getByTestId('delete-managed-copy-confirm'));

      await waitFor(() => expect(store().documentSourceStatuses[secondId]?.state).toBe('missing'));
      expect(store().documents.some((d) => d.id === secondId)).toBe(true);
      expect(store().annotations).toHaveLength(1);
      expect(store().cards).toHaveLength(1);
    } finally {
      unsub();
    }
  });

  it('traps focus in the delete local copy confirmation dialog and restores focus from both empty-state and Recent popover entries (#225)', async () => {
    const firstBytes = new TextEncoder().encode('First managed copy');
    const secondBytes = new TextEncoder().encode('Second managed copy');
    const baseBackend = createMemoryBackend({
      library: {
        '/library/1111111111111111111111111111111111111111111111111111111111111111.txt': firstBytes,
        '/library/2222222222222222222222222222222222222222222222222222222222222222.txt':
          secondBytes,
      },
    });
    let releaseDeferredDelete: (() => void) | null = null;
    let holdNextDelete = false;
    const backend = {
      ...baseBackend,
      deleteManagedDocumentCopy: async (documentId: string) => {
        if (holdNextDelete) {
          holdNextDelete = false;
          await new Promise<void>((resolve) => {
            releaseDeferredDelete = resolve;
          });
        }
        return baseBackend.deleteManagedDocumentCopy(documentId);
      },
    };

    const customStore = createStudySyncStore(backend);
    const unsub = customStore.subscribe((next) => {
      useStudySyncStore.setState(next);
    });
    useStudySyncStore.setState(customStore.getState(), true);
    const store = () => customStore.getState();

    try {
      await store().initialize();
      await store().openDocument();
      const firstId = store().activeDocumentId!;
      await store().openDocument();
      const secondId = store().activeDocumentId!;
      store().closeDocument(firstId);
      store().closeDocument(secondId);

      render(<ReaderPane />);

      // 1) Empty-state entry point: opening focuses Cancel, Tab/Shift+Tab stays trapped,
      //    and Escape restores focus to the triggering delete button.
      const emptyStateDeleteFirst = screen
        .getAllByTestId('recent-document-delete-copy')
        .find((el) => el.getAttribute('data-document-id') === firstId)!;
      emptyStateDeleteFirst.focus();
      expect(emptyStateDeleteFirst).toHaveFocus();
      fireEvent.click(emptyStateDeleteFirst);

      const dialog = screen.getByTestId('delete-managed-copy-dialog');
      const cancelBtn = screen.getByTestId('delete-managed-copy-cancel');
      const confirmBtn = screen.getByTestId('delete-managed-copy-confirm');
      const closeBtn = screen.getByRole('button', { name: 'Close Delete local synced copy?' });
      expect(cancelBtn).toHaveFocus();

      // Forward Tab from confirm wraps to close button; Shift+Tab from close wraps to confirm.
      confirmBtn.focus();
      fireEvent.keyDown(window, { key: 'Tab' });
      expect(closeBtn).toHaveFocus();
      fireEvent.keyDown(window, { key: 'Tab', shiftKey: true });
      expect(confirmBtn).toHaveFocus();
      expect(dialog.contains(document.activeElement)).toBe(true);

      fireEvent.keyDown(window, { key: 'Escape' });
      expect(screen.queryByTestId('delete-managed-copy-dialog')).not.toBeInTheDocument();
      expect(emptyStateDeleteFirst).toHaveFocus();

      // 2) Pending deletion locks Escape; completing deletion removes the row and focuses a
      //    remaining empty-state Recent item instead of dropping focus to document.body.
      holdNextDelete = true;
      fireEvent.click(emptyStateDeleteFirst);
      expect(screen.getByTestId('delete-managed-copy-cancel')).toHaveFocus();
      fireEvent.click(screen.getByTestId('delete-managed-copy-confirm'));

      await waitFor(() => expect(releaseDeferredDelete).not.toBeNull());
      fireEvent.keyDown(window, { key: 'Escape' });
      expect(screen.getByTestId('delete-managed-copy-dialog')).toBeInTheDocument();

      releaseDeferredDelete!();
      await waitFor(() =>
        expect(screen.queryByTestId('delete-managed-copy-dialog')).not.toBeInTheDocument(),
      );
      const remainingItem = screen.getByTestId('recent-document-item');
      expect(remainingItem.getAttribute('data-document-id')).toBe(secondId);
      await waitFor(() => expect(remainingItem).toHaveFocus());

      // 3) Recent popover entry point: Escape restores focus to the Recent toggle button;
      //    deleting the last remaining book falls back to the Open button.
      const recentToggle = screen.getByTestId('recent-documents-toggle');
      fireEvent.click(recentToggle);
      const popover = screen.getByTestId('recent-documents-menu');
      const popoverDeleteBtn = popover.querySelector<HTMLButtonElement>(
        `[data-testid="recent-document-delete-copy"][data-document-id="${secondId}"]`,
      )!;
      popoverDeleteBtn.focus();
      fireEvent.click(popoverDeleteBtn);

      expect(screen.getByTestId('delete-managed-copy-cancel')).toHaveFocus();
      fireEvent.keyDown(window, { key: 'Escape' });
      expect(screen.queryByTestId('delete-managed-copy-dialog')).not.toBeInTheDocument();
      expect(recentToggle).toHaveFocus();

      // Re-open from popover and confirm deleting the very last book -> Recent button unmounts
      // and focus lands cleanly on Open rather than document.body.
      fireEvent.click(recentToggle);
      const popoverDeleteAgain = screen
        .getByTestId('recent-documents-menu')
        .querySelector<HTMLButtonElement>(
          `[data-testid="recent-document-delete-copy"][data-document-id="${secondId}"]`,
        )!;
      popoverDeleteAgain.focus();
      fireEvent.click(popoverDeleteAgain);
      expect(screen.getByTestId('delete-managed-copy-cancel')).toHaveFocus();
      fireEvent.click(screen.getByTestId('delete-managed-copy-confirm'));

      await waitFor(() =>
        expect(screen.queryByTestId('delete-managed-copy-dialog')).not.toBeInTheDocument(),
      );
      expect(screen.queryByTestId('recent-documents-toggle')).not.toBeInTheDocument();
      await waitFor(() => expect(screen.getByRole('button', { name: 'Open' })).toHaveFocus());
    } finally {
      unsub();
    }
  });

  it('preserves undoable last-annotation history, capture, and card links across Delete local copy (#225)', async () => {
    const firstBytes = new TextEncoder().encode('First synced book with capture');
    const secondBytes = new TextEncoder().encode('Second synced book with note');
    const capturePng = 'iVBORw0KGgo=';
    const backend = createMemoryBackend({
      library: {
        '/library/cccccccccccccccccccccccccccccccccccccccccccccccccccccccccccccccc.txt': firstBytes,
        '/library/dddddddddddddddddddddddddddddddddddddddddddddddddddddddddddddddd.txt':
          secondBytes,
      },
    });
    const customStore = createStudySyncStore(backend);
    const unsub = customStore.subscribe((next) => {
      useStudySyncStore.setState(next);
    });
    useStudySyncStore.setState(customStore.getState(), true);
    const store = () => customStore.getState();

    try {
      await store().initialize();
      await store().openDocument();
      const firstId = store().activeDocumentId!;
      await store().openDocument();
      const secondId = store().activeDocumentId!;
      const notebookId = store().notebook!.id;

      const excerpt1 = await backend.createExcerpt({
        documentId: firstId,
        notebookId,
        anchor: { format: 'txt', startByteOffset: 0, endByteOffset: 12, lineIndex: 0 },
        excerptText: 'First synced',
        excerptImagePng: capturePng,
        color: '#fde047',
        parentNodeId: null,
        posX: 0,
        posY: 0,
      });
      const excerpt2 = await backend.createExcerpt({
        documentId: secondId,
        notebookId,
        anchor: { format: 'txt', startByteOffset: 0, endByteOffset: 13, lineIndex: 0 },
        excerptText: 'Second synced',
        excerptImagePng: null,
        color: '#fde047',
        parentNodeId: null,
        posX: 200,
        posY: 0,
      });
      const refreshedGraph = await backend.loadNotebookGraph(notebookId);
      customStore.setState({
        annotations: refreshedGraph.annotations,
        cards: refreshedGraph.cards,
        nodes: refreshedGraph.nodes,
      });

      // Delete the last annotation on Book 1, then delete Book 2's annotation (both undoable).
      await store().removeAnnotation(excerpt1.annotation.id);
      await store().removeAnnotation(excerpt2.annotation.id);
      expect(store().annotations).toHaveLength(0);

      // Confirm Delete local copy on Book 1 while its last annotation is still undoable.
      store().closeDocument(firstId);
      store().closeDocument(secondId);
      render(<ReaderPane />);

      const deleteFirstBtn = screen
        .getAllByTestId('recent-document-delete-copy')
        .find((el) => el.getAttribute('data-document-id') === firstId)!;
      fireEvent.click(deleteFirstBtn);
      fireEvent.click(screen.getByTestId('delete-managed-copy-confirm'));

      await waitFor(() => expect(store().documentSourceStatuses[firstId]?.state).toBe('missing'));
      expect(store().documents.some((d) => d.id === firstId)).toBe(true);

      // Undo restores Book 2's annotation, then Undo again restores Book 1's annotation, capture, and card link.
      await store().undoRemoveAnnotation();
      expect(store().annotations.map((a) => a.id)).toEqual([excerpt2.annotation.id]);

      await store().undoRemoveAnnotation();
      expect(store().error).toBeNull();
      const restoredAnn1 = store().annotations.find((a) => a.id === excerpt1.annotation.id);
      expect(restoredAnn1).toBeDefined();
      expect(restoredAnn1?.excerptImagePath).toBe(excerpt1.annotation.excerptImagePath);
      const restoredCard1 = store().cards.find((c) => c.id === excerpt1.card.id);
      expect(restoredCard1?.annotationIds).toContain(excerpt1.annotation.id);
    } finally {
      unsub();
    }
  });

  it('offers "Open as a new document" on changed files, keeps old records in Recent as missing, and hides it when missing (#234)', async () => {
    const bytesA = new TextEncoder().encode('Paper A original text\n');
    const bytesB = new TextEncoder().encode('Paper B unrelated text\n');
    const customBackend = createMemoryBackend();
    const customStore = createStudySyncStore(customBackend);
    await customStore.getState().initialize();
    const unsub = customStore.subscribe((next) => useStudySyncStore.setState(next));
    useStudySyncStore.setState(customStore.getState());
    const view = render(<ReaderPane />);
    try {
      // 1. Drop `paper.txt` (Paper A) and create a highlight/card + bookmark on it.
      await act(async () => {
        await customStore
          .getState()
          .dropFiles([new File([bytesA], 'paper.txt', { type: 'text/plain' })]);
      });
      const docAId = customStore.getState().activeDocumentId!;
      await act(async () => {
        customStore.getState().setSelection({
          documentId: docAId,
          anchor: { format: 'txt', startByteOffset: 0, endByteOffset: 7, lineIndex: 0 },
          text: 'Paper A',
          imagePng: null,
        });
        await customStore.getState().excerptSelection();
        await customStore
          .getState()
          .addBookmark(
            docAId,
            { format: 'txt', startByteOffset: 0, endByteOffset: 7, lineIndex: 0 },
            'Line 1',
          );
      });

      // 2. Drop unrelated `paper.txt` (Paper B): shows `changed` recovery dialog with
      //    "Use updated file", "Open as a new document", and "Relink file…".
      await act(async () => {
        await customStore
          .getState()
          .dropFiles([new File([bytesB], 'paper.txt', { type: 'text/plain' })]);
      });

      const changedDialog = await screen.findByTestId('source-recovery-dialog');
      expect(changedDialog).toHaveAttribute('data-source-state', 'changed');
      expect(changedDialog).toHaveTextContent(/Open as a new document/i);
      expect(screen.getByTestId('confirm-changed-file-button')).toBeInTheDocument();
      const openAsNewBtn = screen.getByTestId('open-as-new-document-button');
      expect(openAsNewBtn).toBeInTheDocument();

      // 3. Click "Open as a new document": recovery dialog closes and the new document opens.
      fireEvent.click(openAsNewBtn);
      await waitFor(() =>
        expect(screen.queryByTestId('source-recovery-dialog')).not.toBeInTheDocument(),
      );
      const docBId = customStore.getState().activeDocumentId!;
      expect(docBId).not.toBe(docAId);
      expect(
        customStore.getState().annotations.filter((a) => a.documentId === docAId),
      ).toHaveLength(1);
      expect(
        customStore.getState().annotations.filter((a) => a.documentId === docBId),
      ).toHaveLength(0);

      // 4. Reopening the old document from Recent shows `missing` recovery dialog with
      //    "Relink file…" and WITHOUT "Use updated file" or "Open as a new document".
      await act(async () => {
        await customStore.getState().reopenRecentDocument(docAId);
      });
      const missingDialog = await screen.findByTestId('source-recovery-dialog');
      expect(missingDialog).toHaveAttribute('data-source-state', 'missing');
      expect(missingDialog).toHaveTextContent(/could not be found at its original location/i);
      expect(screen.getByTestId('relink-file-button')).toBeInTheDocument();
      expect(screen.queryByTestId('confirm-changed-file-button')).not.toBeInTheDocument();
      expect(screen.queryByTestId('open-as-new-document-button')).not.toBeInTheDocument();
    } finally {
      view.unmount();
      unsub();
    }
  });
});

describe('describeResumeLocation', () => {
  const base = {
    id: 'doc',
    title: 'Book',
    filePath: '/books/book.epub',
    fileHash: 'hash',
    format: 'epub',
    encoding: 'utf-8',
    createdAt: '2026-01-01T00:00:00Z',
  } as const;
  const epub = {
    format: 'epub',
    cfiRange: 'epubcfi(/6/4!/4/2)',
    chapterHref: 'OEBPS/one.xhtml',
  } as const;

  it('says how far into an EPUB the reader is once the book was measured (#52)', () => {
    expect(describeResumeLocation({ ...base, lastCursorAnchor: null })).toBe('Start reading');
    expect(describeResumeLocation({ ...base, lastCursorAnchor: epub })).toBe('Continue reading');
    expect(describeResumeLocation({ ...base, lastCursorAnchor: epub, lastProgress: null })).toBe(
      'Continue reading',
    );
    expect(describeResumeLocation({ ...base, lastCursorAnchor: epub, lastProgress: 0.226 })).toBe(
      'Continue reading · 23%',
    );
  });

  it('adds the percentage after a place a reader can name', () => {
    const txt = {
      ...base,
      format: 'txt',
      lastCursorAnchor: { format: 'txt', startByteOffset: 0, endByteOffset: 4, lineIndex: 29 },
    } as const;
    expect(describeResumeLocation(txt)).toBe('Continue reading · Line 30');
    expect(describeResumeLocation({ ...txt, lastProgress: 0.5 })).toBe(
      'Continue reading · Line 30 · 50%',
    );
  });
});
