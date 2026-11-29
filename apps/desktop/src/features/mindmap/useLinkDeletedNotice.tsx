import { type ReactNode, useEffect, useRef, useState } from 'react';

import { ReaderNotice } from '@/features/reader/ReaderNotice';
import { announceInLiveRegion } from '@/lib/liveRegion';
import { type DeletedEdgeSnapshot, useStudySyncStore } from '@/stores/useStudySyncStore';

export const LINK_DELETED_MESSAGE = 'Link deleted';

/**
 * A short "Link deleted · Undo" notice after any link deletion, whatever route
 * deleted it, so link removal is never silent (#183). Offers Undo only while
 * that link is still the deletion Undo would restore.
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
        if (state.deletedEdgeHistory !== previous.deletedEdgeHistory) {
          const snapshot = state.deletedEdgeHistory.at(-1);
          if (snapshot && !announced.current.has(snapshot)) {
            announced.current.add(snapshot);
            sequence.current += 1;
            setShown({ snapshot, key: sequence.current });
            return;
          }
          // Undone, rolled back, or overtaken: Undo no longer restores this link.
          setShown((current) => (current && current.snapshot === snapshot ? current : null));
          return;
        }
        if (state.undoableDeletions !== previous.undoableDeletions) {
          const latest = state.undoableDeletions.at(-1);
          if (state.undoableDeletions.length > 0 && latest?.kind !== 'edge') {
            setShown(null);
          }
        }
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
          setShown(null);
          void undoRemoveEdge();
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
