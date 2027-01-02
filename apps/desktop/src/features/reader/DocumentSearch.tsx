import { ChevronDown, ChevronUp, List, Search, X } from 'lucide-react';
import {
  type KeyboardEvent as ReactKeyboardEvent,
  useCallback,
  useEffect,
  useRef,
  useState,
} from 'react';

import { Button } from '@/components/ui/button';
import { commandTooltip } from '@/features/commands/commands';
import { ESCAPE_LAYER, useEscapeLayer } from '@/features/commands/escape';
import { useRovingList } from '@/features/reader/navigator/useRovingList';
import { cn } from '@/lib/utils';
import { useDismissOnOutside } from '@/features/reader/useDismissOnOutside';

export const SEARCH_HIGHLIGHT_ID = '__search_active__';
export const SEARCH_HIGHLIGHT_COLOR = '#fb923c';
/** Every other match, painted behind the active one; the id starts with `__`, so it is internal. */
export const SEARCH_MATCH_COLOR = '#fde68a';
export const SEARCH_MATCH_ID_PREFIX = '__search_match_';
export const searchMatchId = (index: number) => `${SEARCH_MATCH_ID_PREFIX}${index}__`;
/**
 * How long typing must pause before the document is scanned. A whole-file search
 * cannot be cancelled once it starts (TXT runs it synchronously), so every
 * keystroke would otherwise cost a full pass and a jump.
 */
export const SEARCH_DEBOUNCE_MS = 200;

export interface DocumentSearchResultItem {
  id: string;
  locationLabel: string;
  contextBefore: string;
  matchText: string;
  contextAfter: string;
}

export type DocumentSearchStatus = 'idle' | 'searching' | 'done' | 'cancelled' | 'error';

export { findSearchMatches, type SearchMatchRange, type SearchOptions } from './searchText';

const collapseWhitespace = (value: string) => value.replace(/\s+/g, ' ');

/** Context snippet around `[matchStart, matchEnd]` for search result lists. */
export function buildSearchSnippet(
  text: string,
  matchStart: number,
  matchEnd: number,
  radius = 36,
): { contextBefore: string; matchText: string; contextAfter: string } {
  const beforeStart = Math.max(0, matchStart - radius);
  const afterEnd = Math.min(text.length, matchEnd + radius);
  const rawBefore = collapseWhitespace(text.slice(beforeStart, matchStart)).trimStart();
  const rawAfter = collapseWhitespace(text.slice(matchEnd, afterEnd)).trimEnd();
  return {
    contextBefore: `${beforeStart > 0 ? '…' : ''}${rawBefore}`,
    matchText: collapseWhitespace(text.slice(matchStart, matchEnd)),
    contextAfter: `${rawAfter}${afterEnd < text.length ? '…' : ''}`,
  };
}

/**
 * Runs a search. Long documents report the matches found so far through
 * `onProgress` (each call carries every match up to that point), so results
 * appear while later pages are still being read; `signal` cancels.
 */
export interface SearchMatchOptions {
  caseSensitive: boolean;
  wholeWord: boolean;
  matchDiacritics: boolean;
}

export interface DocumentSearchTextCoverage {
  /** Total pages examined during the completed search. */
  totalPages: number;
  /** Pages that contained no searchable text (for example, image-only scanned PDF pages). */
  pagesWithoutText: number;
}

export type DocumentSearchOutcome<TMatch> =
  | readonly TMatch[]
  | {
      matches: readonly TMatch[];
      truncated?: boolean;
      textCoverage?: DocumentSearchTextCoverage;
      /** Matches found inside hidden bilingual translations (#285). */
      hiddenMatchCount?: number;
    };

export type RunDocumentSearch<TMatch> = (
  query: string,
  options: SearchMatchOptions,
  signal: AbortSignal,
  onProgress: (matchesSoFar: readonly TMatch[]) => void,
) => Promise<DocumentSearchOutcome<TMatch>> | DocumentSearchOutcome<TMatch>;

export interface UseDocumentSearchOptions<TMatch extends DocumentSearchResultItem> {
  isActive: boolean;
  runSearch: RunDocumentSearch<TMatch>;
  /**
   * Shows a match. `trip` changes when a new search runs, and not between the
   * steps of one search: a reader remembers one place per trip, not per match.
   */
  onNavigateToMatch: (match: TMatch, index: number, trip: number) => void;
  searchRevision?: unknown;
  /** How long typing must pause before the document is scanned. */
  debounceMs?: number;
  /**
   * The index of the first match at or after the reading position, or `-1` when
   * none of `matches` is. A search starts there and wraps to the first match only
   * once it has finished, so a match further on is never skipped. Only a reader
   * may compare positions.
   */
  findSearchStart?: (matches: readonly TMatch[]) => number;
  /**
   * Called when `searchRevision` changes; returning `true` causes the refreshed
   * search to jump to the first match (used by Find's "Show translation" action, #285).
   */
  consumeAutoNavigateOnRevision?: () => boolean;
}

export interface DocumentSearchController<TMatch extends DocumentSearchResultItem> {
  /** Bumped to move focus to the search field (⌘F). */
  focusNonce: number;
  query: string;
  /** A query is entered: results, the active match, and the sidebar list apply. */
  active: boolean;
  caseSensitive: boolean;
  wholeWord: boolean;
  matchDiacritics: boolean;
  status: DocumentSearchStatus;
  results: readonly TMatch[];
  truncated: boolean;
  textCoverage: DocumentSearchTextCoverage | null;
  /** Number of matches found in hidden bilingual translations on the completed search (#285). */
  hiddenMatchCount: number;
  activeIndex: number;
  activeMatch: TMatch | null;
  focusSearch: () => void;
  clearSearch: () => void;
  setQuery: (nextQuery: string) => void;
  /** ⌘E: searches for the selected text. */
  findSelection: (text: string) => void;
  toggleCaseSensitive: () => void;
  toggleWholeWord: () => void;
  toggleMatchDiacritics: () => void;
  cancelSearch: () => void;
  nextMatch: () => void;
  previousMatch: () => void;
  selectMatch: (index: number) => void;
  handleKeyDown: (event: KeyboardEvent) => boolean;
}

export function useDocumentSearch<TMatch extends DocumentSearchResultItem>({
  isActive,
  runSearch,
  onNavigateToMatch,
  searchRevision,
  debounceMs = SEARCH_DEBOUNCE_MS,
  findSearchStart,
  consumeAutoNavigateOnRevision,
}: UseDocumentSearchOptions<TMatch>): DocumentSearchController<TMatch> {
  const [focusNonce, setFocusNonce] = useState(0);
  const [query, setQueryState] = useState('');
  const [caseSensitive, setCaseSensitiveState] = useState(false);
  const [wholeWord, setWholeWordState] = useState(false);
  const [matchDiacritics, setMatchDiacriticsState] = useState(false);
  const [status, setStatus] = useState<DocumentSearchStatus>('idle');
  const [results, setResults] = useState<readonly TMatch[]>([]);
  const [truncated, setTruncated] = useState(false);
  const [textCoverage, setTextCoverage] = useState<DocumentSearchTextCoverage | null>(null);
  const [hiddenMatchCount, setHiddenMatchCount] = useState(0);
  const [activeIndex, setActiveIndex] = useState(-1);

  const abortRef = useRef<AbortController | null>(null);
  const runIdRef = useRef(0);
  /** Bumped per search run, so a reader records one history entry per search. */
  const tripRef = useRef(0);
  const debounceRef = useRef<number | null>(null);
  const latestRef = useRef({
    runSearch,
    onNavigateToMatch,
    findSearchStart,
    consumeAutoNavigateOnRevision,
    query,
    caseSensitive,
    wholeWord,
    matchDiacritics,
    status,
  });

  useEffect(() => {
    latestRef.current = {
      runSearch,
      onNavigateToMatch,
      findSearchStart,
      consumeAutoNavigateOnRevision,
      query,
      caseSensitive,
      wholeWord,
      matchDiacritics,
      status,
    };
  });

  /** The three matching switches, snapshotted for the search that is about to run. */
  const matchOptions = useCallback(
    (overrides: Partial<SearchMatchOptions> = {}): SearchMatchOptions => ({
      caseSensitive,
      wholeWord,
      matchDiacritics,
      ...overrides,
    }),
    [caseSensitive, wholeWord, matchDiacritics],
  );

  const cancelPending = useCallback(() => {
    if (debounceRef.current === null) return;
    window.clearTimeout(debounceRef.current);
    debounceRef.current = null;
  }, []);

  /** The match a search starts at, or null while that cannot be known yet. */
  const pickStart = useCallback((matches: readonly TMatch[], complete: boolean): number | null => {
    if (matches.length === 0) return null;
    const atOrAfter = latestRef.current.findSearchStart?.(matches) ?? 0;
    if (atOrAfter >= 0 && atOrAfter < matches.length) return atOrAfter;
    // Nothing at or after the reading position, so the search wraps to the start
    // of the document — but only once every match is known, or a match further on
    // would be skipped.
    return complete ? 0 : null;
  }, []);

  const executeSearch = useCallback(
    (nextQuery: string, nextOptions: SearchMatchOptions, autoNavigate: boolean) => {
      runIdRef.current += 1;
      const runId = runIdRef.current;
      abortRef.current?.abort();
      abortRef.current = null;

      if (nextQuery.trim() === '') {
        setStatus('idle');
        setResults([]);
        setTruncated(false);
        setTextCoverage(null);
        setHiddenMatchCount(0);
        setActiveIndex(-1);
        return;
      }

      if (autoNavigate) tripRef.current += 1;
      const trip = tripRef.current;
      const controller = new AbortController();
      abortRef.current = controller;
      setStatus('searching');
      setResults([]);
      setTruncated(false);
      setTextCoverage(null);
      setHiddenMatchCount(0);
      setActiveIndex(-1);

      const isCurrent = () => !controller.signal.aborted && runIdRef.current === runId;
      // The match the search starts at is shown as soon as it is found, not when
      // the last page is read.
      let navigated = false;
      const show = (matches: readonly TMatch[], complete: boolean) => {
        setResults(matches);
        if (navigated) return;
        const start = pickStart(matches, complete);
        if (start === null) return;
        const startMatch = matches[start];
        if (!startMatch) return;
        navigated = true;
        setActiveIndex(start);
        if (autoNavigate) latestRef.current.onNavigateToMatch(startMatch, start, trip);
      };

      Promise.resolve()
        .then(() =>
          latestRef.current.runSearch(nextQuery, nextOptions, controller.signal, (soFar) => {
            if (isCurrent()) show(soFar, false);
          }),
        )
        .then((outcome) => {
          if (!isCurrent()) return;
          abortRef.current = null;
          const matches = 'matches' in outcome ? outcome.matches : outcome;
          const isTruncated = 'matches' in outcome && Boolean(outcome.truncated);
          const coverage = 'matches' in outcome ? (outcome.textCoverage ?? null) : null;
          const hidden = 'matches' in outcome ? (outcome.hiddenMatchCount ?? 0) : 0;
          setTruncated(isTruncated);
          setTextCoverage(coverage);
          setHiddenMatchCount(hidden);
          show(matches, true);
          if (matches.length === 0) setActiveIndex(-1);
          setStatus('done');
        })
        .catch(() => {
          if (!isCurrent()) return;
          abortRef.current = null;
          setTruncated(false);
          setTextCoverage(null);
          setHiddenMatchCount(0);
          // Keep any matches already streamed via onProgress so partial results are not lost.
          setStatus('error');
        });
    },
    [pickStart],
  );

  const cancelSearch = useCallback(() => {
    const hadPending = debounceRef.current !== null;
    cancelPending();
    if (!abortRef.current && !hadPending) return;
    runIdRef.current += 1;
    abortRef.current?.abort();
    abortRef.current = null;
    setStatus('cancelled');
  }, [cancelPending]);

  const focusSearch = useCallback(() => {
    setFocusNonce((nonce) => nonce + 1);
  }, []);

  /** Runs a search once typing has paused, so a burst of keys scans once. */
  const searchSoon = useCallback(
    (nextQuery: string, nextOptions: SearchMatchOptions) => {
      cancelPending();
      if (debounceMs <= 0 || nextQuery.trim() === '') {
        executeSearch(nextQuery, nextOptions, true);
        return;
      }
      runIdRef.current += 1;
      abortRef.current?.abort();
      abortRef.current = null;
      setStatus('searching');
      setResults([]);
      setTruncated(false);
      setTextCoverage(null);
      setHiddenMatchCount(0);
      setActiveIndex(-1);
      debounceRef.current = window.setTimeout(() => {
        debounceRef.current = null;
        executeSearch(nextQuery, nextOptions, true);
      }, debounceMs);
    },
    [cancelPending, debounceMs, executeSearch],
  );

  const setQuery = useCallback(
    (nextQuery: string) => {
      setQueryState(nextQuery);
      searchSoon(nextQuery, matchOptions());
    },
    [matchOptions, searchSoon],
  );

  const clearSearch = useCallback(() => {
    cancelPending();
    setQueryState('');
    executeSearch('', matchOptions(), false);
  }, [cancelPending, executeSearch, matchOptions]);

  const findSelection = useCallback(
    (text: string) => {
      const trimmed = collapseWhitespace(text).trim();
      if (!trimmed) return;
      // An explicit command, not typing: it searches now.
      cancelPending();
      setQueryState(trimmed);
      executeSearch(trimmed, matchOptions(), true);
      focusSearch();
    },
    [cancelPending, executeSearch, focusSearch, matchOptions],
  );

  const toggleCaseSensitive = useCallback(() => {
    const next = !caseSensitive;
    setCaseSensitiveState(next);
    cancelPending();
    executeSearch(query, matchOptions({ caseSensitive: next }), true);
  }, [cancelPending, caseSensitive, executeSearch, matchOptions, query]);

  const toggleWholeWord = useCallback(() => {
    const next = !wholeWord;
    setWholeWordState(next);
    cancelPending();
    executeSearch(query, matchOptions({ wholeWord: next }), true);
  }, [cancelPending, executeSearch, matchOptions, query, wholeWord]);

  const toggleMatchDiacritics = useCallback(() => {
    const next = !matchDiacritics;
    setMatchDiacriticsState(next);
    cancelPending();
    executeSearch(query, matchOptions({ matchDiacritics: next }), true);
  }, [cancelPending, executeSearch, matchDiacritics, matchOptions, query]);

  const selectMatch = useCallback(
    (index: number) => {
      const target = results[index];
      if (!target) return;
      setActiveIndex(index);
      latestRef.current.onNavigateToMatch(target, index, tripRef.current);
    },
    [results],
  );

  const nextMatch = useCallback(() => {
    if (results.length === 0) return;
    const nextIndex = activeIndex < 0 ? 0 : (activeIndex + 1) % results.length;
    selectMatch(nextIndex);
  }, [activeIndex, results.length, selectMatch]);

  const previousMatch = useCallback(() => {
    if (results.length === 0) return;
    const prevIndex = activeIndex <= 0 ? results.length - 1 : (activeIndex - 1) % results.length;
    selectMatch(prevIndex);
  }, [activeIndex, results.length, selectMatch]);

  /** Esc outside the field: stops a running search, then clears the query. */
  const handleKeyDown = useCallback(
    (event: KeyboardEvent): boolean => {
      if (event.defaultPrevented) return false;
      if (event.key !== 'Escape' || event.metaKey || event.ctrlKey || event.altKey) return false;
      if (latestRef.current.query.trim() === '') return false;
      event.preventDefault();
      if (latestRef.current.status === 'searching') cancelSearch();
      else clearSearch();
      return true;
    },
    [cancelSearch, clearSearch],
  );

  useEscapeLayer(ESCAPE_LAYER.find, isActive ? handleKeyDown : null);

  // Cancel any in-flight search if the user switches away from this document tab.
  useEffect(() => {
    if (isActive) return;
    const hadPending = debounceRef.current !== null;
    cancelPending();
    if (!abortRef.current && !hadPending) return;
    runIdRef.current += 1;
    abortRef.current?.abort();
    abortRef.current = null;
    const timer = window.setTimeout(() => setStatus('cancelled'), 0);
    return () => window.clearTimeout(timer);
  }, [cancelPending, isActive]);

  // Re-run an active query when the underlying document model finishes loading more content.
  const prevRevision = useRef(searchRevision);
  useEffect(() => {
    if (prevRevision.current === searchRevision) return;
    prevRevision.current = searchRevision;
    if (latestRef.current.query.trim() === '' || debounceRef.current !== null) return;
    const autoNavigate = latestRef.current.consumeAutoNavigateOnRevision?.() ?? false;
    const timer = window.setTimeout(() => {
      executeSearch(latestRef.current.query, matchOptions(), autoNavigate);
    }, 0);
    return () => window.clearTimeout(timer);
  }, [executeSearch, matchOptions, searchRevision]);

  useEffect(
    () => () => {
      runIdRef.current += 1;
      abortRef.current?.abort();
      if (debounceRef.current !== null) window.clearTimeout(debounceRef.current);
    },
    [],
  );

  const active = query.trim() !== '';
  const activeMatch = active && activeIndex >= 0 ? (results[activeIndex] ?? null) : null;

  return {
    focusNonce,
    query,
    active,
    caseSensitive,
    wholeWord,
    matchDiacritics,
    status,
    results,
    truncated,
    textCoverage,
    hiddenMatchCount,
    activeIndex,
    activeMatch,
    focusSearch,
    clearSearch,
    setQuery,
    findSelection,
    toggleCaseSensitive,
    toggleWholeWord,
    toggleMatchDiacritics,
    cancelSearch,
    nextMatch,
    previousMatch,
    selectMatch,
    handleKeyDown,
  };
}

export function formatPagesWithoutText(count: number): string {
  return count === 1 ? '1 page has no text' : `${count} pages have no text`;
}

export function formatHiddenTranslationMatches(
  count: number,
  role: 'translation' | 'original' = 'translation',
): string {
  return role === 'original' ? `${count} in hidden original` : `${count} in hidden translation`;
}

export function searchStatusLabel(
  search: Pick<
    DocumentSearchController<DocumentSearchResultItem>,
    'active' | 'status' | 'results' | 'activeIndex'
  > & {
    truncated?: boolean;
    textCoverage?: DocumentSearchTextCoverage | null;
    hiddenMatchCount?: number;
  },
  hiddenMatchRole: 'translation' | 'original' = 'translation',
): string {
  if (!search.active) return '';
  const count = search.results.length;
  const position = `${Math.max(search.activeIndex, 0) + 1} of ${count}`;
  switch (search.status) {
    case 'idle':
      return '';
    case 'searching':
      return count > 0 ? `${position}…` : 'Searching…';
    case 'cancelled':
      return count > 0 ? `Search cancelled · ${count} found` : 'Search cancelled';
    case 'error':
      return count > 0 ? `Search failed · ${count} found` : 'Search failed';
    case 'done': {
      const coverage = search.textCoverage;
      const hasNoSearchableText = Boolean(
        coverage && coverage.totalPages > 0 && coverage.pagesWithoutText >= coverage.totalPages,
      );
      const partialNoTextCount =
        coverage && coverage.pagesWithoutText > 0 && !hasNoSearchableText
          ? coverage.pagesWithoutText
          : 0;
      const hiddenCount = search.hiddenMatchCount ?? 0;
      if (count === 0) {
        if (hasNoSearchableText) return 'No searchable text in this PDF';
        if (partialNoTextCount > 0) {
          return `No matches · ${formatPagesWithoutText(partialNoTextCount)}`;
        }
        if (hiddenCount > 0) {
          return `No matches · ${formatHiddenTranslationMatches(hiddenCount, hiddenMatchRole)}`;
        }
        return 'No matches';
      }
      const base = search.truncated ? `${position}+` : position;
      if (partialNoTextCount > 0) {
        return `${base} · ${formatPagesWithoutText(partialNoTextCount)}`;
      }
      return hiddenCount > 0
        ? `${base} · ${formatHiddenTranslationMatches(hiddenCount, hiddenMatchRole)}`
        : base;
    }
  }
}

/**
 * The one search field, in the toolbar's trailing group (Preview). It widens on
 * focus; the match count and Previous/Next sit inside it, and Match Case lives
 * in the field's menu. Results list in the Navigator sidebar, which the field's
 * list button opens: typing never opens or closes the sidebar by itself.
 */
export function ToolbarSearchField<TMatch extends DocumentSearchResultItem>({
  search,
  disabled = false,
  onReturnFocus,
  onShowResults,
  onShowHiddenMatches,
  hiddenMatchRole = 'translation',
}: {
  search: DocumentSearchController<TMatch>;
  disabled?: boolean;
  /** Esc gives focus back to the page. */
  onReturnFocus?: () => void;
  /** Opens the Navigator on this search's results. */
  onShowResults?: () => void;
  /** Reveals hidden bilingual passages and jumps to a match (#285, #286). */
  onShowHiddenMatches?: () => void;
  /** Whether hidden matches live in hidden translations or hidden originals (#286). */
  hiddenMatchRole?: 'translation' | 'original';
}) {
  const inputRef = useRef<HTMLInputElement>(null);
  const menuRef = useRef<HTMLDivElement>(null);
  const [menuOpen, setMenuOpen] = useState(false);

  useEffect(() => {
    if (search.focusNonce === 0) return;
    const input = inputRef.current;
    if (!input) return;
    input.focus();
    input.select();
  }, [search.focusNonce]);

  useDismissOnOutside(menuOpen, () => setMenuOpen(false), {
    rootRef: menuRef,
    stopPropagation: true,
  });

  const hasResults = search.results.length > 0;
  const searching = search.status === 'searching';
  const statusText = searchStatusLabel(search, hiddenMatchRole);
  const hasHiddenMatches =
    search.active && search.status === 'done' && (search.hiddenMatchCount ?? 0) > 0;
  const hasCoverageNotice =
    (search.active &&
      search.status === 'done' &&
      (search.textCoverage?.pagesWithoutText ?? 0) > 0) ||
    hasHiddenMatches;

  const onInputKeyDown = (event: ReactKeyboardEvent<HTMLInputElement>) => {
    if (event.key === 'Enter') {
      event.preventDefault();
      if (event.shiftKey) search.previousMatch();
      else search.nextMatch();
    } else if (event.key === 'Escape') {
      event.preventDefault();
      event.stopPropagation();
      search.clearSearch();
      inputRef.current?.blur();
      onReturnFocus?.();
    }
  };

  // The slot keeps its width while the field has focus; the field widens over the
  // controls to its left instead, so nothing in the toolbar moves on focus or blur
  // (a click that blurs the field must land where it was aimed).
  return (
    <div
      className={cn(
        'relative h-7 shrink-0 transition-[width] duration-150 motion-reduce:transition-none',
        search.active ? 'w-60' : 'w-40',
      )}
    >
      <div
        role="search"
        aria-label="Search document"
        data-testid="document-search-field"
        // What Find's commands change is shown here, so they wake a hidden toolbar.
        data-command="edit.find edit.findNext edit.findPrevious edit.useSelectionForFind"
        className={cn(
          'absolute inset-y-0 right-0 flex w-full items-center rounded-md border bg-background text-xs text-foreground transition-[width] duration-150 focus-within:z-20 focus-within:w-72 focus-within:shadow-md focus-within:ring-2 focus-within:ring-ring motion-reduce:transition-none',
          hasCoverageNotice && !hasHiddenMatches && 'w-80 focus-within:w-96',
          hasHiddenMatches && 'w-[28rem] focus-within:w-[32rem]',
          disabled && 'opacity-50',
        )}
      >
        <div ref={menuRef} className="relative flex shrink-0">
          <button
            type="button"
            aria-label="Search options"
            aria-haspopup="menu"
            aria-expanded={menuOpen}
            title="Search options"
            disabled={disabled}
            onMouseDown={(event) => event.preventDefault()}
            onClick={() => setMenuOpen((open) => !open)}
            className="flex h-6 items-center gap-0.5 rounded-l-md pr-0.5 pl-1.5 text-muted-foreground outline-none hover:text-foreground focus-visible:ring-2 focus-visible:ring-ring"
          >
            <Search className="size-3.5" />
            <ChevronDown className="size-2.5" />
          </button>
          {menuOpen && (
            <div
              role="menu"
              aria-label="Search options"
              data-reader-popover=""
              className="absolute top-full left-0 z-50 mt-1 min-w-48 origin-top-left animate-in rounded-md border bg-background p-1 text-xs shadow-lg animation-duration-150 fade-in-0 slide-in-from-top-1 zoom-in-[0.96] motion-reduce:animate-none"
            >
              {(
                [
                  ['Match case', search.caseSensitive, search.toggleCaseSensitive, 'Aa'],
                  ['Whole word', search.wholeWord, search.toggleWholeWord, 'W'],
                  ['Match diacritics', search.matchDiacritics, search.toggleMatchDiacritics, 'á'],
                ] as const
              ).map(([label, checked, toggle, hint]) => (
                <button
                  key={label}
                  type="button"
                  role="menuitemcheckbox"
                  aria-checked={checked}
                  onMouseDown={(event) => event.preventDefault()}
                  onClick={() => {
                    setMenuOpen(false);
                    toggle();
                  }}
                  className="flex w-full items-center justify-between gap-3 rounded px-2 py-1.5 text-left whitespace-nowrap outline-none hover:bg-accent focus-visible:bg-accent"
                >
                  <span>
                    {label} <span className="font-mono text-muted-foreground">{hint}</span>
                  </span>
                  {checked && <span aria-hidden="true">✓</span>}
                </button>
              ))}
            </div>
          )}
        </div>
        <input
          ref={inputRef}
          type="search"
          role="searchbox"
          aria-label="Search document"
          title={commandTooltip('Search', 'edit.find')}
          data-testid="search-input"
          data-command-scope="search"
          placeholder="Search"
          disabled={disabled}
          value={search.query}
          onChange={(event) => search.setQuery(event.target.value)}
          onKeyDown={onInputKeyDown}
          className="h-full min-w-0 flex-1 bg-transparent px-1 text-xs outline-none placeholder:text-muted-foreground [&::-webkit-search-cancel-button]:hidden"
        />
        <span
          role="status"
          aria-live="polite"
          data-testid="search-status"
          title={statusText || undefined}
          className={cn(
            'shrink-0 px-1 text-[11px] whitespace-nowrap text-muted-foreground tabular-nums',
            search.status === 'error' && 'text-destructive',
            !search.active && 'sr-only',
          )}
        >
          {statusText}
        </span>
        {hasHiddenMatches && onShowHiddenMatches && (
          <button
            type="button"
            data-testid="search-show-translation"
            onMouseDown={(event) => event.preventDefault()}
            onClick={onShowHiddenMatches}
            className="mx-0.5 shrink-0 rounded px-1.5 py-0.5 text-[11px] font-medium whitespace-nowrap text-primary outline-none hover:bg-accent focus-visible:ring-2 focus-visible:ring-ring"
          >
            {hiddenMatchRole === 'original' ? 'Show original' : 'Show translation'}
          </button>
        )}
        {search.active && (
          <>
            {onShowResults && (
              <Button
                variant="ghost"
                size="icon"
                className="size-5.5 shrink-0"
                aria-label="Show search results"
                title="Show search results"
                onMouseDown={(event) => event.preventDefault()}
                onClick={onShowResults}
              >
                <List />
              </Button>
            )}
            <Button
              variant="ghost"
              size="icon"
              className="size-5.5 shrink-0"
              aria-label="Previous match"
              title={commandTooltip('Previous match', 'edit.findPrevious')}
              disabled={!hasResults}
              onMouseDown={(event) => event.preventDefault()}
              onClick={search.previousMatch}
            >
              <ChevronUp />
            </Button>
            <Button
              variant="ghost"
              size="icon"
              className="size-5.5 shrink-0"
              aria-label="Next match"
              title={commandTooltip('Next match', 'edit.findNext')}
              disabled={!hasResults}
              onMouseDown={(event) => event.preventDefault()}
              onClick={search.nextMatch}
            >
              <ChevronDown />
            </Button>
            <Button
              variant="ghost"
              size="icon"
              className="mr-0.5 size-5.5 shrink-0"
              aria-label={searching ? 'Cancel search' : 'Clear search'}
              title={searching ? 'Cancel search' : 'Clear search'}
              onMouseDown={(event) => event.preventDefault()}
              onClick={() => {
                if (searching) {
                  search.cancelSearch();
                  return;
                }
                search.clearSearch();
                inputRef.current?.focus();
              }}
            >
              <X />
            </Button>
          </>
        )}
      </div>
    </div>
  );
}

/**
 * The Navigator's Search tab: every match with its context, grouped by chapter
 * or page where the format has them. Click or Return jumps.
 */
export function SearchResultsList<TMatch extends DocumentSearchResultItem>({
  search,
  grouped,
  onShowHiddenMatches,
  hiddenMatchRole = 'translation',
}: {
  search: DocumentSearchController<TMatch>;
  /** Group consecutive matches under their location (chapter, page). */
  grouped: boolean;
  /** Reveals hidden bilingual passages and jumps to a match (#285, #286). */
  onShowHiddenMatches?: () => void;
  /** Whether hidden matches live in hidden translations or hidden originals (#286). */
  hiddenMatchRole?: 'translation' | 'original';
}) {
  const roving = useRovingList(search.results.length);
  const searching = search.status === 'searching';
  const count = search.results.length;
  const coverage = search.status === 'done' ? search.textCoverage : null;
  const hiddenCount = search.status === 'done' ? (search.hiddenMatchCount ?? 0) : 0;
  const noSearchableText = Boolean(
    coverage && coverage.totalPages > 0 && coverage.pagesWithoutText >= coverage.totalPages,
  );
  const partialNoTextCount =
    coverage && coverage.pagesWithoutText > 0 && !noSearchableText ? coverage.pagesWithoutText : 0;

  let summary = search.truncated
    ? `${count}+ matches`
    : `${count} ${count === 1 ? 'match' : 'matches'}`;
  if (searching) summary = count > 0 ? `${count} so far…` : 'Searching…';
  else if (search.status === 'cancelled') summary = `Cancelled · ${summary}`;
  else if (search.status === 'error')
    summary = count > 0 ? `Search failed · ${summary}` : 'Search failed';
  else if (noSearchableText && count === 0) summary = 'No searchable text';

  const rows: { item: TMatch; index: number; groupStart: boolean }[] = search.results.map(
    (item, index) => ({
      item,
      index,
      groupStart: grouped && search.results[index - 1]?.locationLabel !== item.locationLabel,
    }),
  );

  return (
    <div className="flex min-h-0 flex-1 flex-col" data-testid="search-results-panel">
      <div className="flex h-7 shrink-0 items-center justify-between gap-2 border-b px-3 text-[11px] text-muted-foreground">
        <span className="truncate">
          {search.active ? (
            <>
              {summary} for “<span className="text-foreground">{search.query}</span>”
            </>
          ) : (
            'Type in the search field to find text.'
          )}
        </span>
        {searching && (
          <Button
            variant="ghost"
            size="sm"
            className="h-5 px-1.5 text-[11px]"
            onClick={search.cancelSearch}
          >
            Stop
          </Button>
        )}
      </div>
      {search.active && count === 0 && !searching ? (
        search.status === 'error' ? (
          <p data-testid="search-results-error" className="px-3 py-3 text-[13px] text-destructive">
            Search failed before completing. Try searching again.
          </p>
        ) : noSearchableText ? (
          <p
            data-testid="search-results-no-text"
            className="px-3 py-3 text-[13px] text-muted-foreground"
          >
            No searchable text in this PDF. It may be scanned — use{' '}
            {commandTooltip('Capture Area', 'edit.captureArea')} to excerpt part of a page.
          </p>
        ) : partialNoTextCount > 0 ? (
          <p
            data-testid="search-results-partial-no-text"
            className="px-3 py-3 text-[13px] text-muted-foreground"
          >
            No matches ({formatPagesWithoutText(partialNoTextCount)}). Check the spelling, or adjust
            Match Case, Whole Word, or Match Diacritics in the search field’s menu.
          </p>
        ) : hiddenCount > 0 ? (
          <div
            data-testid="search-results-hidden-translation"
            className="flex flex-col items-start gap-2 px-3 py-3 text-[13px] text-muted-foreground"
          >
            <p>No matches · {formatHiddenTranslationMatches(hiddenCount, hiddenMatchRole)}.</p>
            {onShowHiddenMatches && (
              <Button
                type="button"
                variant="outline"
                size="sm"
                data-testid="search-results-show-translation"
                className="h-7 px-2.5 text-xs"
                onClick={onShowHiddenMatches}
              >
                {hiddenMatchRole === 'original' ? 'Show original' : 'Show translation'}
              </Button>
            )}
          </div>
        ) : (
          <p className="px-3 py-3 text-[13px] text-muted-foreground">
            No matches. Check the spelling, or adjust Match Case, Whole Word, or Match Diacritics in
            the search field’s menu.
          </p>
        )
      ) : (
        <>
          {search.status === 'error' && count > 0 && (
            <p
              data-testid="search-results-error"
              className="border-b bg-destructive/10 px-3 py-1.5 text-[11px] text-destructive"
            >
              Search did not finish. Showing {count} {count === 1 ? 'match' : 'matches'} found
              before it failed.
            </p>
          )}
          {hiddenCount > 0 && !searching && (
            <div
              data-testid="search-results-hidden-translation"
              className="flex items-center justify-between gap-2 border-b bg-muted/40 px-3 py-1.5 text-[11px] text-muted-foreground"
            >
              <span>{formatHiddenTranslationMatches(hiddenCount, hiddenMatchRole)}.</span>
              {onShowHiddenMatches && (
                <button
                  type="button"
                  data-testid="search-results-show-translation"
                  onClick={onShowHiddenMatches}
                  className="shrink-0 font-medium text-primary hover:underline"
                >
                  {hiddenMatchRole === 'original' ? 'Show original' : 'Show translation'}
                </button>
              )}
            </div>
          )}
          {partialNoTextCount > 0 && !searching && (
            <p
              data-testid="search-results-partial-no-text"
              className="border-b bg-muted/40 px-3 py-1.5 text-[11px] text-muted-foreground"
            >
              {formatPagesWithoutText(partialNoTextCount)} and could not be searched.
            </p>
          )}
          {search.truncated && !searching && (
            <p
              data-testid="search-results-truncated"
              className="border-b bg-muted/40 px-3 py-1.5 text-[11px] text-muted-foreground"
            >
              Showing the first {count} matches. Refine your query to see more.
            </p>
          )}
          <ol
            {...roving.listProps}
            aria-label="Search results"
            data-testid="search-results"
            data-arrow-keys=""
            className="min-h-0 flex-1 overflow-y-auto py-1"
          >
            {rows.map(({ item, index, groupStart }) => {
              const active = index === search.activeIndex;
              return (
                <li key={item.id}>
                  {groupStart && (
                    <div
                      data-testid="search-result-location"
                      className="sticky top-0 z-10 truncate bg-background/95 px-3 pt-2 pb-1 text-[11px] font-semibold text-muted-foreground backdrop-blur-sm"
                    >
                      {item.locationLabel}
                    </div>
                  )}
                  <button
                    type="button"
                    data-roving-row=""
                    data-testid="search-result-item"
                    tabIndex={roving.tabIndexFor(index)}
                    aria-current={active ? 'location' : undefined}
                    onFocus={() => roving.onRowFocus(index)}
                    onKeyDown={(event) => roving.onRowKeyDown(event, index)}
                    onClick={() => search.selectMatch(index)}
                    className={cn(
                      'flex w-full flex-col gap-0.5 rounded-md px-3 py-1.5 text-left text-[13px] leading-snug outline-none focus-visible:ring-2 focus-visible:ring-ring focus-visible:ring-inset',
                      active ? 'bg-accent text-accent-foreground' : 'hover:bg-accent/60',
                    )}
                  >
                    {!grouped && (
                      <span
                        data-testid="search-result-location"
                        className="text-[11px] text-muted-foreground tabular-nums"
                      >
                        {item.locationLabel}
                      </span>
                    )}
                    <span data-testid="search-result-snippet" className="line-clamp-2 break-words">
                      {item.contextBefore}
                      <mark className="bg-transparent font-bold text-foreground">
                        {item.matchText}
                      </mark>
                      {item.contextAfter}
                    </span>
                  </button>
                </li>
              );
            })}
          </ol>
        </>
      )}
    </div>
  );
}
