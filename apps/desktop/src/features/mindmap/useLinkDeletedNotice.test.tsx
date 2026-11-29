import { act, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import { beforeEach, describe, expect, it, vi } from 'vitest';

import { type DeletedEdgeSnapshot, useStudySyncStore } from '@/stores/useStudySyncStore';

import { useLinkDeletedNotice } from './useLinkDeletedNotice';

const initialState = useStudySyncStore.getState();

const snapshot = (id: string): DeletedEdgeSnapshot => ({
  edge: {
    id: `edge-${id}`,
    notebookId: 'notebook',
    sourceNodeId: 'node-a',
    targetNodeId: 'node-b',
    label: null,
  },
  unnestedNodeId: null,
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
    })),
  );

describe('useLinkDeletedNotice (#183)', () => {
  beforeEach(() => {
    useStudySyncStore.setState(initialState, true);
  });

  it('announces a link deletion through a live region that was mounted empty, and offers Undo', () => {
    const undoRemoveEdge = vi.fn(async () => null);
    useStudySyncStore.setState({ undoRemoveEdge });
    render(<Notices />);
    expect(screen.queryByTestId('link-deleted-notice')).toBeNull();
    const status = screen.getByTestId('link-deleted-status');
    expect(status).toHaveAttribute('role', 'status');
    expect(status).toHaveAttribute('aria-atomic', 'true');
    expect(status).toHaveTextContent('');

    deleted(snapshot('a'));
    const notice = screen.getByTestId('link-deleted-notice');
    expect(notice).toHaveTextContent('Link deleted');
    expect(screen.getByTestId('link-deleted-status')).toBe(status);
    expect(status).toHaveTextContent('Link deleted');
    expect(within(notice).queryByRole('status')).toBeNull();
    expect(screen.getAllByRole('status')).toEqual([status]);

    fireEvent.click(screen.getByRole('button', { name: 'Undo' }));
    expect(undoRemoveEdge).toHaveBeenCalledTimes(1);
    expect(notice).not.toBeInTheDocument();
  });

  it('withdraws Undo when undone, rolled back, or overtaken by a newer deletion, and never re-announces', () => {
    render(<Notices />);
    const entry = snapshot('a');
    deleted(entry);
    expect(screen.getByTestId('link-deleted-notice')).toBeInTheDocument();

    // Another deletion overtakes this link in undoableDeletions.
    act(() =>
      useStudySyncStore.setState({
        undoableDeletions: [{ opId: 99, kind: 'card', targetId: 'card-x' }],
      }),
    );
    expect(screen.queryByTestId('link-deleted-notice')).toBeNull();

    // Clearing history and re-inserting the same snapshot (failed Undo rollback) does not re-announce.
    deleted(snapshot('b'));
    expect(screen.getByTestId('link-deleted-notice')).toBeInTheDocument();
    act(() => useStudySyncStore.setState({ deletedEdgeHistory: [] }));
    expect(screen.queryByTestId('link-deleted-notice')).toBeNull();

    deleted(entry);
    expect(screen.queryByTestId('link-deleted-notice')).toBeNull();
  });

  it('clears and repopulates the same live region for consecutive identical deletions', async () => {
    useStudySyncStore.setState({ undoRemoveEdge: vi.fn(async () => null) });
    render(<Notices />);
    const status = screen.getByTestId('link-deleted-status');
    const seen: string[] = [];
    const observer = new MutationObserver(() => seen.push(status.textContent ?? ''));
    observer.observe(status, { childList: true, characterData: true, subtree: true });
    try {
      deleted(snapshot('a'));
      await waitFor(() => expect(seen).toEqual(['Link deleted']));
      const first = screen.getByTestId('link-deleted-notice');

      deleted(snapshot('b'));
      await waitFor(() => expect(seen).toEqual(['Link deleted', '', 'Link deleted']));
      expect(first).not.toBeInTheDocument();

      fireEvent.click(screen.getByRole('button', { name: 'Undo' }));
      expect(screen.queryByTestId('link-deleted-notice')).toBeNull();
      deleted(snapshot('c'));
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
    deleted(snapshot('a'));
    fireEvent.click(screen.getByRole('button', { name: 'Close notice' }));
    expect(screen.queryByTestId('link-deleted-notice')).toBeNull();
  });
});
