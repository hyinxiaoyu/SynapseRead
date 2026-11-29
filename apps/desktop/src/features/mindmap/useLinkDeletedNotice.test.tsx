import { act, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import { beforeEach, describe, expect, it, vi } from 'vitest';

import { type DeletedEdgeSnapshot, useStudySyncStore } from '@/stores/useStudySyncStore';

import { useLinkDeletedNotice } from './useLinkDeletedNotice';

const initialState = useStudySyncStore.getState();

const snapshot = (id: string, opId?: number): DeletedEdgeSnapshot => ({
  edge: {
    id: `edge-${id}`,
    notebookId: 'notebook',
    sourceNodeId: 'node-a',
    targetNodeId: 'node-b',
    label: null,
  },
  unnestedNodeId: null,
  ...(opId !== undefined ? { opId } : {}),
});

function Notices() {
  const { notice, liveRegion } = useLinkDeletedNotice();
  return (
    <>
      {notice}
      {liveRegion}
    </>
  );
}

const deleted = (entry: DeletedEdgeSnapshot) =>
  act(() =>
    useStudySyncStore.setState((state) => ({
      deletedEdgeHistory: [...state.deletedEdgeHistory, entry],
      ...(entry.opId !== undefined
        ? {
            undoableDeletions: [
              ...state.undoableDeletions.filter((item) => item.opId !== entry.opId),
              { opId: entry.opId, kind: 'edge' as const, targetId: entry.edge.id },
            ],
          }
        : {}),
    })),
  );

describe('useLinkDeletedNotice (#183)', () => {
  beforeEach(() => {
    useStudySyncStore.setState(initialState, true);
  });

  it('announces a link deletion through a live region that was mounted empty, and binds Undo to its opId', () => {
    const undoRemoveEdge = vi.fn(async () => null);
    useStudySyncStore.setState({ undoRemoveEdge });
    render(<Notices />);
    expect(screen.queryByTestId('link-deleted-notice')).toBeNull();
    const status = screen.getByTestId('link-deleted-status');
    expect(status).toHaveAttribute('role', 'status');
    expect(status).toHaveAttribute('aria-atomic', 'true');
    expect(status).toHaveTextContent('');

    deleted(snapshot('a', 7));
    const notice = screen.getByTestId('link-deleted-notice');
    expect(notice).toHaveTextContent('Link deleted');
    expect(screen.getByTestId('link-deleted-status')).toBe(status);
    expect(status).toHaveTextContent('Link deleted');
    expect(within(notice).queryByRole('status')).toBeNull();
    expect(screen.getAllByRole('status')).toEqual([status]);

    fireEvent.click(screen.getByRole('button', { name: 'Undo' }));
    expect(undoRemoveEdge).toHaveBeenCalledTimes(1);
    expect(undoRemoveEdge).toHaveBeenCalledWith(7);
    expect(notice).not.toBeInTheDocument();
  });

  it('withdraws Undo when undone, rolled back, or overtaken by a newer deletion (card or queued edge), and never re-announces', () => {
    render(<Notices />);
    const entryA = snapshot('a', 1);
    deleted(entryA);
    expect(screen.getByTestId('link-deleted-notice')).toBeInTheDocument();

    // Another deletion (card) overtakes this link in undoableDeletions.
    act(() =>
      useStudySyncStore.setState((state) => ({
        undoableDeletions: [
          ...state.undoableDeletions,
          { opId: 99, kind: 'card', targetId: 'card-x' },
        ],
      })),
    );
    expect(screen.queryByTestId('link-deleted-notice')).toBeNull();

    // A newer link deletion becomes the top entry -> notice appears for it.
    const entryB = snapshot('b', 100);
    deleted(entryB);
    expect(screen.getByTestId('link-deleted-notice')).toBeInTheDocument();

    // Another edge deletion queues ahead of B before writing its snapshot -> B's notice withdraws immediately.
    act(() =>
      useStudySyncStore.setState((state) => ({
        undoableDeletions: [
          ...state.undoableDeletions,
          { opId: 101, kind: 'edge', targetId: 'edge-c' },
        ],
      })),
    );
    expect(screen.queryByTestId('link-deleted-notice')).toBeNull();

    // Clearing history and re-inserting an already-announced snapshot (failed Undo rollback) does not re-announce.
    act(() =>
      useStudySyncStore.setState({
        deletedEdgeHistory: [],
        undoableDeletions: [{ opId: 1, kind: 'edge', targetId: 'edge-a' }],
      }),
    );
    act(() => useStudySyncStore.setState({ deletedEdgeHistory: [entryA] }));
    expect(screen.queryByTestId('link-deleted-notice')).toBeNull();
  });

  it('ignores an older snapshot arriving behind a newer queued edge deletion and keeps Undo bound to the newer opId', () => {
    const undoRemoveEdge = vi.fn(async () => null);
    useStudySyncStore.setState({ undoRemoveEdge });
    render(<Notices />);

    const entryA = snapshot('a', 10);
    const entryB = snapshot('b', 11);

    // Both A (10) and B (11) are queued; B is on top of undoableDeletions.
    act(() =>
      useStudySyncStore.setState({
        undoableDeletions: [
          { opId: 10, kind: 'edge', targetId: 'edge-a' },
          { opId: 11, kind: 'edge', targetId: 'edge-b' },
        ],
      }),
    );

    // Older snapshot A arrives first while B (11) is already on top -> must NOT show A's Undo.
    act(() => useStudySyncStore.setState({ deletedEdgeHistory: [entryA] }));
    expect(screen.queryByTestId('link-deleted-notice')).toBeNull();

    // Newer snapshot B arrives -> notice appears bound to opId 11.
    act(() => useStudySyncStore.setState({ deletedEdgeHistory: [entryA, entryB] }));
    expect(screen.getByTestId('link-deleted-notice')).toBeInTheDocument();

    // Clicking Undo passes B's opId (11) explicitly.
    fireEvent.click(screen.getByRole('button', { name: 'Undo' }));
    expect(undoRemoveEdge).toHaveBeenCalledTimes(1);
    expect(undoRemoveEdge).toHaveBeenCalledWith(11);

    // After B is undone and A returns to the top, A must NOT be re-announced as a new deletion.
    act(() =>
      useStudySyncStore.setState({
        undoableDeletions: [{ opId: 10, kind: 'edge', targetId: 'edge-a' }],
        deletedEdgeHistory: [entryA],
      }),
    );
    expect(screen.queryByTestId('link-deleted-notice')).toBeNull();
  });

  it('surfaces and announces A once if a newer queued edge delete B fails and rolls back before succeeding', async () => {
    const undoRemoveEdge = vi.fn(async () => null);
    useStudySyncStore.setState({ undoRemoveEdge });
    render(<Notices />);

    const status = screen.getByTestId('link-deleted-status');
    const seen: string[] = [];
    const observer = new MutationObserver(() => seen.push(status.textContent ?? ''));
    observer.observe(status, { childList: true, characterData: true, subtree: true });

    try {
      const entryA = snapshot('a', 20);
      const pendingB: DeletedEdgeSnapshot = { ...snapshot('b', 21), pending: true };

      // A (20) and B (21) are both queued; A succeeds while B is still pending on top.
      act(() =>
        useStudySyncStore.setState({
          undoableDeletions: [
            { opId: 20, kind: 'edge', targetId: 'edge-a' },
            { opId: 21, kind: 'edge', targetId: 'edge-b' },
          ],
          deletedEdgeHistory: [entryA],
          lastConfirmedDeletionOpId: 20,
        }),
      );
      expect(screen.queryByTestId('link-deleted-notice')).toBeNull();
      expect(seen).toEqual([]);

      // B enters optimistic pending state -> still must not announce or supersede A.
      act(() =>
        useStudySyncStore.setState({
          deletedEdgeHistory: [entryA, pendingB],
        }),
      );
      expect(screen.queryByTestId('link-deleted-notice')).toBeNull();
      expect(seen).toEqual([]);

      // B fails and rolls back -> A returns to the top and surfaces its notice + single announcement.
      act(() =>
        useStudySyncStore.setState({
          undoableDeletions: [{ opId: 20, kind: 'edge', targetId: 'edge-a' }],
          deletedEdgeHistory: [entryA],
        }),
      );
      expect(screen.getByTestId('link-deleted-notice')).toBeInTheDocument();
      await waitFor(() => expect(seen).toEqual(['Link deleted']));

      fireEvent.click(screen.getByRole('button', { name: 'Undo' }));
      expect(undoRemoveEdge).toHaveBeenCalledTimes(1);
      expect(undoRemoveEdge).toHaveBeenCalledWith(20);
    } finally {
      observer.disconnect();
    }
  });

  it('clears and repopulates the same live region for consecutive identical deletions', async () => {
    useStudySyncStore.setState({ undoRemoveEdge: vi.fn(async () => null) });
    render(<Notices />);
    const status = screen.getByTestId('link-deleted-status');
    const seen: string[] = [];
    const observer = new MutationObserver(() => seen.push(status.textContent ?? ''));
    observer.observe(status, { childList: true, characterData: true, subtree: true });
    try {
      deleted(snapshot('a', 1));
      await waitFor(() => expect(seen).toEqual(['Link deleted']));
      const first = screen.getByTestId('link-deleted-notice');

      deleted(snapshot('b', 2));
      await waitFor(() => expect(seen).toEqual(['Link deleted', '', 'Link deleted']));
      expect(first).not.toBeInTheDocument();

      fireEvent.click(screen.getByRole('button', { name: 'Undo' }));
      expect(screen.queryByTestId('link-deleted-notice')).toBeNull();
      deleted(snapshot('c', 3));
      await waitFor(() =>
        expect(seen).toEqual(['Link deleted', '', 'Link deleted', '', 'Link deleted']),
      );
      expect(screen.getByTestId('link-deleted-status')).toBe(status);
    } finally {
      observer.disconnect();
    }
  });

  it('closes on its close button', () => {
    render(<Notices />);
    deleted(snapshot('a', 1));
    fireEvent.click(screen.getByRole('button', { name: 'Close notice' }));
    expect(screen.queryByTestId('link-deleted-notice')).toBeNull();
  });
});
