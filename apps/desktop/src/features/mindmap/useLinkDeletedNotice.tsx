import { type ReactNode, useEffect, useRef, useState } from 'react';

import { ReaderNotice } from '@/features/reader/ReaderNotice';
import { announceInLiveRegion } from '@/lib/liveRegion';
import {
  type DeletedEdgeSnapshot,
  type StudySyncState,
  useStudySyncStore,
} from '@/stores/useStudySyncStore';

export const LINK_DELETED_MESSAGE = 'Link deleted';

/**
 * Returns the confirmed deleted-edge snapshot sitting at the top of the global
 * undo stack, or `null` if the top entry is another kind, still pending backend
 * confirmation, or missing. Binding the notice to `snapshot.opId` prevents an
 * older notice's Undo button from claiming a newer edge deletion.
 */
function findTopConfirmedEdgeSnapshot(
  state: Pick<StudySyncState, 'undoableDeletions' | 'deletedEdgeHistory'>,
): DeletedEdgeSnapshot | null {
  const top = state.undoableDeletions.at(-1);
  if (top) {
    if (top.kind !== 'edge') return null;
    const match = state.deletedEdgeHistory.find((entry) =>
      entry.opId !== undefined ? entry.opId === top.opId : entry.edge.id === top.targetId,
    );
    return match && !match.pending ? match : null;
  }
  const latest = state.deletedEdgeHistory.at(-1);
  if (!latest || latest.opId !== undefined || latest.pending) return null;
  return latest;
}

/**
 * A short "Link deleted · Undo" notice after any link deletion, whatever route
 * deleted it, so link removal is never silent (#183). Offers Undo only while
 * that exact deletion (`opId`) is still the top entry Undo would restore.
 */
export function useLinkDeletedNotice(): { notice: ReactNode; liveRegion: ReactNode } {
  const undoRemoveEdge = useStudySyncStore((state) => state.undoRemoveEdge);
  const [shown, setShown] = useState<{ snapshot: DeletedEdgeSnapshot; key: number } | null>(null);
  const liveRegionRef = useRef<HTMLParagraphElement>(null);
  const sequence = useRef(0);
  const announced = useRef(new WeakSet<DeletedEdgeSnapshot>());

  useEffect(
    () =>
      useStudySyncStore.subscribe((state, previous) => {
        const historyChanged = state.deletedEdgeHistory !== previous.deletedEdgeHistory;
        const stackChanged = state.undoableDeletions !== previous.undoableDeletions;
        if (!historyChanged && !stackChanged) return;

        const topConfirmed = findTopConfirmedEdgeSnapshot(state);
        const supersededByNewerSuccess =
          topConfirmed?.opId !== undefined && state.lastConfirmedDeletionOpId > topConfirmed.opId;

        if (topConfirmed && !supersededByNewerSuccess && !announced.current.has(topConfirmed)) {
          announced.current.add(topConfirmed);
          // Mark older confirmed snapshots beneath this newly confirmed deletion as
          // superseded so undoing the newer deletion later does not announce an older
          // link as freshly deleted. Pending operations that fail never reach here.
          for (const entry of state.deletedEdgeHistory) {
            if (entry !== topConfirmed && !entry.pending) {
              announced.current.add(entry);
            }
          }
          sequence.current += 1;
          setShown({ snapshot: topConfirmed, key: sequence.current });
          return;
        }

        // Undone, rolled back, or overtaken (including by a newer queued edge deletion):
        // withdraw the stale notice immediately so Undo cannot target a different link.
        setShown((current) => {
          if (!current) return null;
          if (topConfirmed !== current.snapshot) return null;
          return current;
        });
      }),
    [],
  );

  const announcement = shown?.key;
  useEffect(() => {
    const region = liveRegionRef.current;
    if (!region || announcement === undefined) return;
    return announceInLiveRegion(region, LINK_DELETED_MESSAGE);
  }, [announcement]);

  const notice = shown ? (
    <ReaderNotice
      key={`link-deleted-${shown.key}`}
      tone="info"
      testId="link-deleted-notice"
      announce={false}
      action={{
        label: 'Undo',
        onClick: () => {
          const target = shown.snapshot;
          setShown(null);
          const latestState = useStudySyncStore.getState();
          if (findTopConfirmedEdgeSnapshot(latestState) !== target) return;
          if (target.opId !== undefined) {
            void undoRemoveEdge(target.opId);
          } else {
            void undoRemoveEdge();
          }
        },
      }}
      onDismiss={() => setShown(null)}
    >
      {LINK_DELETED_MESSAGE}
    </ReaderNotice>
  ) : null;

  const liveRegion = (
    <p
      ref={liveRegionRef}
      data-testid="link-deleted-status"
      role="status"
      aria-atomic="true"
      className="sr-only"
    />
  );

  return { notice, liveRegion };
}
