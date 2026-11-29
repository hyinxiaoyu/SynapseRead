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
 * Returns whether `snapshot` is still the exact deletion sitting at the top of
 * the global undo stack. Binding the notice to `snapshot.opId` prevents an older
 * notice's Undo button from claiming a newer edge deletion that is already queued.
 */
function isSnapshotTopUndoable(
  state: Pick<StudySyncState, 'undoableDeletions' | 'deletedEdgeHistory'>,
  snapshot: DeletedEdgeSnapshot,
): boolean {
  const top = state.undoableDeletions.at(-1);
  if (top) {
    return (
      top.kind === 'edge' &&
      (snapshot.opId !== undefined ? top.opId === snapshot.opId : top.targetId === snapshot.edge.id)
    );
  }
  if (snapshot.opId !== undefined) return false;
  return state.deletedEdgeHistory.at(-1) === snapshot;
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

        if (historyChanged) {
          const latestSnapshot = state.deletedEdgeHistory.at(-1);
          // Mark any older snapshots inserted behind a newer deletion as already seen
          // so undoing the newer deletion later does not announce the older one as new.
          for (const entry of state.deletedEdgeHistory) {
            if (entry !== latestSnapshot) {
              announced.current.add(entry);
            }
          }
          if (latestSnapshot && !announced.current.has(latestSnapshot)) {
            announced.current.add(latestSnapshot);
            if (isSnapshotTopUndoable(state, latestSnapshot)) {
              sequence.current += 1;
              setShown({ snapshot: latestSnapshot, key: sequence.current });
              return;
            }
          }
        }

        // Undone, rolled back, or overtaken (including by a newer queued edge deletion):
        // withdraw the stale notice immediately so Undo cannot target a different link.
        setShown((current) => {
          if (!current) return null;
          if (!isSnapshotTopUndoable(state, current.snapshot)) return null;
          if (historyChanged && state.deletedEdgeHistory.at(-1) !== current.snapshot) {
            return null;
          }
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
          if (!isSnapshotTopUndoable(latestState, target)) return;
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
