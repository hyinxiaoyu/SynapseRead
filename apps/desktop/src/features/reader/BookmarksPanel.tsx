import { BookmarkCheck, BookmarkPlus } from 'lucide-react';
import { useCallback, useEffect, useRef, useState } from 'react';

import { commandDefinition, formatShortcut } from '@/features/commands/commands';
import {
  formatShortDate,
  NavigatorEmptyState,
  RowDeleteButton,
  rowClassName,
} from '@/features/reader/navigator/parts';
import { isDeleteKey, useRovingList } from '@/features/reader/navigator/useRovingList';
import { ToolbarButton } from '@/features/reader/ReaderToolbar';
import {
  type AnchorOf,
  type Bookmark,
  bookmarkLocationKey,
  defaultBookmarkLabel,
  type DocumentFormat,
} from '@/types/domain';

export interface UseBookmarksOptions<F extends DocumentFormat> {
  documentId: string;
  documentFileHash?: string | undefined;
  bookmarks?: readonly Bookmark[] | undefined;
  onAddBookmark?:
    ((anchor: AnchorOf<F>, label?: string, sourceFileHash?: string) => void) | undefined;
  onRemoveBookmark?: ((bookmarkId: string) => void) | undefined;
  onRestoreBookmark?:
    ((bookmarkId: string) => void | Promise<Bookmark | null | boolean>) | undefined;
  getCurrentLocation: () => { anchor: AnchorOf<F>; label: string } | null;
  isActiveBookmark?: (bookmark: Bookmark) => boolean;
  isStaleBookmark?: (bookmark: Bookmark) => boolean;
  isNeedsReviewBookmark?: (bookmark: Bookmark) => boolean;
  onSelectBookmark: (bookmark: Bookmark) => void;
}

export interface BookmarksController {
  bookmarks: readonly Bookmark[];
  isCurrentBookmarked: boolean;
  /** A removed bookmark can be put back (⌘Z). */
  canUndoRemove: boolean;
  toggleCurrentBookmark: () => void;
  selectBookmark: (bookmark: Bookmark) => void;
  removeBookmark: (bookmarkId: string) => void;
  undoRemove: () => void;
  isBookmarkActive: (bookmark: Bookmark) => boolean;
  isBookmarkStale: (bookmark: Bookmark) => boolean;
  isBookmarkNeedsReview?: (bookmark: Bookmark) => boolean;
}

export function useBookmarksController<F extends DocumentFormat>({
  documentId,
  documentFileHash,
  bookmarks,
  onAddBookmark,
  onRemoveBookmark,
  onRestoreBookmark,
  getCurrentLocation,
  isActiveBookmark,
  isStaleBookmark,
  isNeedsReviewBookmark,
  onSelectBookmark,
}: UseBookmarksOptions<F>): BookmarksController {
  const [localBookmarks, setLocalBookmarks] = useState<Bookmark[]>([]);
  const effectiveBookmarks = bookmarks ?? localBookmarks;

  const isBookmarkStale = useCallback(
    (bookmark: Bookmark): boolean => (isStaleBookmark ? isStaleBookmark(bookmark) : false),
    [isStaleBookmark],
  );

  const isBookmarkNeedsReview = useCallback(
    (bookmark: Bookmark): boolean =>
      isNeedsReviewBookmark ? isNeedsReviewBookmark(bookmark) : false,
    [isNeedsReviewBookmark],
  );

  const isBookmarkActive = useCallback(
    (bookmark: Bookmark): boolean => {
      // A bookmark needing review belongs to an older/unverified file version and
      // must never be treated as the active bookmark for the current page (#181).
      if (isBookmarkNeedsReview(bookmark)) return false;
      if (isActiveBookmark) return isActiveBookmark(bookmark);
      const current = getCurrentLocation();
      if (!current) return false;
      return bookmarkLocationKey(bookmark.anchor) === bookmarkLocationKey(current.anchor);
    },
    [getCurrentLocation, isActiveBookmark, isBookmarkNeedsReview],
  );

  const currentMatchedBookmark = effectiveBookmarks.find((bookmark) => isBookmarkActive(bookmark));
  const isCurrentBookmarked = currentMatchedBookmark !== undefined;

  const addBookmark = useCallback(
    (anchor: AnchorOf<F>, label?: string) => {
      if (onAddBookmark) {
        onAddBookmark(anchor, label, documentFileHash);
        return;
      }
      const key = bookmarkLocationKey(anchor);
      const hashKey = documentFileHash ?? '';
      const resolvedLabel = label?.trim() || defaultBookmarkLabel(anchor);
      setLocalBookmarks((prev) => {
        const existing = prev.find(
          (candidate) =>
            bookmarkLocationKey(candidate.anchor) === key &&
            (candidate.sourceFileHash ?? '') === hashKey,
        );
        if (existing) {
          return prev.map((candidate) =>
            candidate.id === existing.id
              ? {
                  ...candidate,
                  anchor,
                  label: resolvedLabel,
                  ...(documentFileHash !== undefined ? { sourceFileHash: documentFileHash } : {}),
                }
              : candidate,
          );
        }
        return [
          ...prev,
          {
            id: crypto.randomUUID(),
            documentId,
            anchor,
            label: resolvedLabel,
            sourceFileHash: documentFileHash ?? null,
            createdAt: new Date().toISOString(),
          },
        ];
      });
    },
    [documentFileHash, documentId, onAddBookmark],
  );

  const [removed, setRemoved] = useState<readonly Bookmark[]>([]);
  const mountedRef = useRef(true);
  const restoringIdRef = useRef<string | null>(null);
  useEffect(() => {
    mountedRef.current = true;
    return () => {
      mountedRef.current = false;
    };
  }, []);

  // Any bookmark that came back via delete rollback is no longer undoable.
  const undoableRemoved = removed.filter(
    (item) => !effectiveBookmarks.some((live) => live.id === item.id),
  );

  const removeBookmark = useCallback(
    (bookmarkId: string) => {
      const target = effectiveBookmarks.find((candidate) => candidate.id === bookmarkId);
      if (target) {
        setRemoved((prev) => [...prev.filter((item) => item.id !== target.id), target]);
      }
      if (onRemoveBookmark) {
        onRemoveBookmark(bookmarkId);
        return;
      }
      setLocalBookmarks((prev) => prev.filter((candidate) => candidate.id !== bookmarkId));
    },
    [effectiveBookmarks, onRemoveBookmark],
  );

  // Restores the original bookmark record including its original `sourceFileHash` (#181).
  // Keeps the entry on the undo stack until backend restore succeeds so failures and
  // conflicts remain retryable.
  const undoRemove = useCallback(() => {
    const last = undoableRemoved.at(-1);
    if (!last || restoringIdRef.current === last.id) return;
    if (onRestoreBookmark) {
      const result = onRestoreBookmark(last.id);
      if (
        result !== null &&
        (typeof result === 'object' || typeof result === 'function') &&
        'then' in result &&
        typeof result.then === 'function'
      ) {
        restoringIdRef.current = last.id;
        void result.then(
          (resolved) => {
            if (restoringIdRef.current === last.id) restoringIdRef.current = null;
            if (!mountedRef.current) return;
            if (resolved) {
              setRemoved((prev) => prev.filter((item) => item.id !== last.id));
            }
          },
          () => {
            if (restoringIdRef.current === last.id) restoringIdRef.current = null;
          },
        );
        return;
      }
      setRemoved((prev) => prev.filter((item) => item.id !== last.id));
      return;
    }
    if (onAddBookmark) {
      // Fallback for callers that wire `onAddBookmark` without `onRestoreBookmark`:
      // never re-stamp a needs-review bookmark with the current file hash.
      if (!isBookmarkNeedsReview(last)) {
        setRemoved((prev) => prev.filter((item) => item.id !== last.id));
        onAddBookmark(
          last.anchor as AnchorOf<F>,
          last.label,
          last.sourceFileHash ?? documentFileHash,
        );
      }
      return;
    }
    const key = bookmarkLocationKey(last.anchor);
    const hashKey = last.sourceFileHash ?? '';
    const hasConflict = localBookmarks.some(
      (candidate) =>
        candidate.id !== last.id &&
        bookmarkLocationKey(candidate.anchor) === key &&
        (candidate.sourceFileHash ?? '') === hashKey,
    );
    if (hasConflict) return;
    setRemoved((prev) => prev.filter((item) => item.id !== last.id));
    setLocalBookmarks((prev) => [...prev.filter((candidate) => candidate.id !== last.id), last]);
  }, [
    documentFileHash,
    isBookmarkNeedsReview,
    localBookmarks,
    onAddBookmark,
    onRestoreBookmark,
    undoableRemoved,
  ]);

  const toggleCurrentBookmark = useCallback(() => {
    const existing = effectiveBookmarks.find((bookmark) => isBookmarkActive(bookmark));
    if (existing) {
      removeBookmark(existing.id);
      return;
    }
    const current = getCurrentLocation();
    if (!current) return;
    addBookmark(current.anchor, current.label);
  }, [addBookmark, effectiveBookmarks, getCurrentLocation, isBookmarkActive, removeBookmark]);

  return {
    bookmarks: effectiveBookmarks,
    isCurrentBookmarked,
    canUndoRemove: undoableRemoved.length > 0,
    toggleCurrentBookmark,
    selectBookmark: onSelectBookmark,
    removeBookmark,
    undoRemove,
    isBookmarkActive,
    isBookmarkStale,
    isBookmarkNeedsReview,
  };
}

export function BookmarkToggleButton({
  bookmarked,
  disabled = false,
  onToggle,
}: {
  bookmarked: boolean;
  disabled?: boolean;
  onToggle: () => void;
}) {
  return (
    <ToolbarButton
      icon={bookmarked ? BookmarkCheck : BookmarkPlus}
      label="Bookmark current location"
      command="bookmarks.toggle"
      pressed={bookmarked}
      testId="toggle-bookmark-button"
      disabled={disabled}
      onClick={onToggle}
    />
  );
}

function bookmarkShortcut(): string {
  const { shortcut } = commandDefinition('bookmarks.toggle');
  return shortcut ? formatShortcut(shortcut) : '';
}

/** The Navigator's Bookmarks tab. */
export function BookmarksList({
  controller,
  filter,
  onRemoved,
}: {
  controller: BookmarksController;
  filter: string;
  /** Told after a row is deleted, so ⌘Z knows what to restore. */
  onRemoved?: () => void;
}) {
  const needle = filter.trim().toLowerCase();
  const shown = needle
    ? controller.bookmarks.filter((bookmark) => bookmark.label.toLowerCase().includes(needle))
    : controller.bookmarks;
  const roving = useRovingList(shown.length);

  if (controller.bookmarks.length === 0) {
    return (
      <NavigatorEmptyState testId="bookmarks-empty" title="No bookmarks yet">
        Press {bookmarkShortcut()} to bookmark this page.
      </NavigatorEmptyState>
    );
  }
  if (shown.length === 0) {
    return <NavigatorEmptyState title="No matching bookmarks" />;
  }

  const remove = (bookmark: Bookmark, index: number, from: HTMLElement) => {
    roving.refocusAfterRemoval(from, index);
    controller.removeBookmark(bookmark.id);
    onRemoved?.();
  };

  const needsReviewCount = controller.bookmarks.filter((bookmark) =>
    Boolean(controller.isBookmarkNeedsReview?.(bookmark)),
  ).length;

  return (
    <div className="flex min-h-0 flex-1 flex-col">
      {needsReviewCount > 0 && (
        <div className="flex h-7 shrink-0 items-center gap-1.5 border-b px-3 text-[11px] text-muted-foreground">
          <span data-testid="bookmarks-count">
            {controller.bookmarks.length}{' '}
            {controller.bookmarks.length === 1 ? 'bookmark' : 'bookmarks'}
          </span>
          <span
            data-testid="bookmarks-needs-review-count"
            className="shrink-0 rounded border border-destructive/40 bg-background px-1.5 text-[10px] font-medium text-destructive"
          >
            {needsReviewCount} {needsReviewCount === 1 ? 'needs' : 'need'} review
          </span>
        </div>
      )}
      <ol
        {...roving.listProps}
        aria-label="Bookmarks"
        data-testid="bookmarks-list"
        data-arrow-keys=""
        className="min-h-0 flex-1 overflow-y-auto px-1.5 py-1"
      >
        {shown.map((bookmark, index) => {
          const active = controller.isBookmarkActive(bookmark);
          const needsReview = controller.isBookmarkNeedsReview?.(bookmark) ?? false;
          const stale = controller.isBookmarkStale(bookmark);
          return (
            <li
              key={bookmark.id}
              data-testid="bookmark-item"
              className="group/row flex items-center gap-0.5"
            >
              <button
                type="button"
                data-roving-row=""
                data-testid="bookmark-jump-button"
                tabIndex={roving.tabIndexFor(index)}
                aria-current={active ? 'location' : undefined}
                aria-keyshortcuts="Backspace"
                title={bookmark.label}
                onFocus={() => roving.onRowFocus(index)}
                onClick={() => controller.selectBookmark(bookmark)}
                onKeyDown={(event) => {
                  if (roving.onRowKeyDown(event, index)) return;
                  if (isDeleteKey(event)) {
                    event.preventDefault();
                    remove(bookmark, index, event.currentTarget);
                  }
                }}
                className={rowClassName(active)}
              >
                <span className="flex min-w-0 items-center gap-1.5">
                  <span
                    data-testid="bookmark-label"
                    className={`line-clamp-2 min-w-0 break-words ${active ? 'font-semibold' : ''}`}
                  >
                    {bookmark.label}
                  </span>
                  {needsReview ? (
                    <span
                      data-testid="bookmark-needs-review"
                      className="shrink-0 rounded border border-destructive/40 bg-background px-1.5 py-0.5 text-[10px] font-medium text-destructive"
                    >
                      Needs review
                    </span>
                  ) : (
                    stale && (
                      <span
                        data-testid="bookmark-stale"
                        className="shrink-0 rounded border border-destructive/40 bg-background px-1.5 py-0.5 text-[10px] font-medium text-destructive"
                      >
                        Stale
                      </span>
                    )
                  )}
                </span>
                <span className="text-[11px] text-muted-foreground">
                  {formatShortDate(bookmark.createdAt)}
                </span>
              </button>
              <RowDeleteButton
                label={`Remove bookmark ${bookmark.label}`}
                testId="bookmark-remove-button"
                onDelete={(from) => remove(bookmark, index, from)}
              />
            </li>
          );
        })}
      </ol>
    </div>
  );
}
