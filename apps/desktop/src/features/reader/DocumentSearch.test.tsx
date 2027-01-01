import { act, render, renderHook, screen, waitFor } from '@testing-library/react';
import { useRef, useState } from 'react';
import { describe, expect, it, vi } from 'vitest';

import {
  type DocumentSearchResultItem,
  type RunDocumentSearch,
  SearchResultsList,
  searchStatusLabel,
  ToolbarSearchField,
  useDocumentSearch,
} from './DocumentSearch';

const match = (id: string): DocumentSearchResultItem => ({
  id,
  locationLabel: `Page ${id}`,
  contextBefore: '',
  matchText: 'fox',
  contextAfter: '',
});

describe('useDocumentSearch', () => {
  it('streams results in and shows the match a search starts at before it finishes', async () => {
    let finish: (() => void) | undefined;
    const runSearch: RunDocumentSearch<DocumentSearchResultItem> = async (
      _query,
      _options,
      _signal,
      onProgress,
    ) => {
      onProgress([match('1')]);
      await new Promise<void>((resolve) => {
        finish = resolve;
      });
      return [match('1'), match('2')];
    };
    const onNavigateToMatch = vi.fn();
    const { result } = renderHook(() =>
      useDocumentSearch({ isActive: true, runSearch, onNavigateToMatch, debounceMs: 0 }),
    );

    act(() => result.current.setQuery('fox'));
    await waitFor(() => expect(result.current.results).toHaveLength(1));
    expect(result.current.status).toBe('searching');
    expect(onNavigateToMatch).toHaveBeenCalledWith(match('1'), 0, expect.any(Number));
    expect(searchStatusLabel(result.current)).toBe('1 of 1…');

    await act(async () => finish?.());
    await waitFor(() => expect(result.current.status).toBe('done'));
    expect(result.current.results).toHaveLength(2);
    expect(onNavigateToMatch).toHaveBeenCalledTimes(1);
    expect(searchStatusLabel(result.current)).toBe('1 of 2');
  });

  it('scans once typing pauses, not on every keystroke, and reports searching while waiting', async () => {
    const runSearch = vi.fn(() => [match('1')]);
    const { result } = renderHook(() =>
      useDocumentSearch({ isActive: true, runSearch, onNavigateToMatch: vi.fn() }),
    );

    act(() => result.current.setQuery('f'));
    act(() => result.current.setQuery('fo'));
    act(() => result.current.setQuery('fox'));
    // The field shows every keystroke; while typing pauses, status is searching (never "No matches").
    expect(result.current.query).toBe('fox');
    expect(result.current.status).toBe('searching');
    expect(searchStatusLabel(result.current)).toBe('Searching…');
    expect(runSearch).not.toHaveBeenCalled();

    await waitFor(() => expect(runSearch).toHaveBeenCalledTimes(1));
    expect(runSearch).toHaveBeenCalledWith(
      'fox',
      { caseSensitive: false, wholeWord: false, matchDiacritics: false },
      expect.anything(),
      expect.any(Function),
    );
  });

  it('reruns the query with Whole Word and Match Diacritics toggles', async () => {
    const runSearch = vi.fn(() => [match('1')]);
    const { result } = renderHook(() =>
      useDocumentSearch({
        isActive: true,
        runSearch,
        onNavigateToMatch: vi.fn(),
        debounceMs: 0,
      }),
    );

    act(() => result.current.setQuery('fox'));
    await waitFor(() => expect(result.current.status).toBe('done'));

    act(() => result.current.toggleWholeWord());
    expect(result.current.wholeWord).toBe(true);
    await waitFor(() =>
      expect(runSearch).toHaveBeenLastCalledWith(
        'fox',
        { caseSensitive: false, wholeWord: true, matchDiacritics: false },
        expect.anything(),
        expect.any(Function),
      ),
    );

    act(() => result.current.toggleMatchDiacritics());
    expect(result.current.matchDiacritics).toBe(true);
    await waitFor(() =>
      expect(runSearch).toHaveBeenLastCalledWith(
        'fox',
        { caseSensitive: false, wholeWord: true, matchDiacritics: true },
        expect.anything(),
        expect.any(Function),
      ),
    );
  });

  it('starts at the first match at or after the reading position', async () => {
    const all = [match('1'), match('2'), match('3')];
    const onNavigateToMatch = vi.fn();
    const { result } = renderHook(() =>
      useDocumentSearch({
        isActive: true,
        runSearch: () => all,
        onNavigateToMatch,
        debounceMs: 0,
        // The reading position sits between the first and second match.
        findSearchStart: (found) => found.findIndex((item) => item.id >= '2'),
      }),
    );

    act(() => result.current.setQuery('fox'));
    await waitFor(() => expect(result.current.status).toBe('done'));
    expect(result.current.activeIndex).toBe(1);
    expect(result.current.activeMatch).toEqual(match('2'));
    expect(onNavigateToMatch).toHaveBeenCalledWith(match('2'), 1, expect.any(Number));
  });

  it('wraps to the first match only once the search has finished', async () => {
    let finish: (() => void) | undefined;
    const runSearch: RunDocumentSearch<DocumentSearchResultItem> = async (
      _query,
      _options,
      _signal,
      onProgress,
    ) => {
      onProgress([match('1')]);
      await new Promise<void>((resolve) => {
        finish = resolve;
      });
      return [match('1'), match('2')];
    };
    const onNavigateToMatch = vi.fn();
    const { result } = renderHook(() =>
      useDocumentSearch({
        isActive: true,
        runSearch,
        onNavigateToMatch,
        debounceMs: 0,
        // Nothing is at or after the reading position, so the search must wrap.
        findSearchStart: () => -1,
      }),
    );

    act(() => result.current.setQuery('fox'));
    await waitFor(() => expect(result.current.results).toHaveLength(1));
    // A match further on could still arrive, so the view has not moved yet.
    expect(onNavigateToMatch).not.toHaveBeenCalled();

    await act(async () => finish?.());
    await waitFor(() => expect(result.current.status).toBe('done'));
    expect(result.current.activeIndex).toBe(0);
    expect(onNavigateToMatch).toHaveBeenCalledWith(match('1'), 0, expect.any(Number));
  });

  it('keeps one trip across the steps of a search and background revisions, and starts a new one per search', async () => {
    const onNavigateToMatch = vi.fn();
    let revision = 1;
    const { result, rerender } = renderHook(() =>
      useDocumentSearch({
        isActive: true,
        runSearch: () => [match('1'), match('2')],
        onNavigateToMatch,
        debounceMs: 0,
        searchRevision: revision,
      }),
    );

    act(() => result.current.setQuery('fox'));
    await waitFor(() => expect(result.current.status).toBe('done'));
    const trip = onNavigateToMatch.mock.calls[0]?.[2];
    expect(trip).toEqual(expect.any(Number));

    act(() => result.current.nextMatch());
    expect(onNavigateToMatch).toHaveBeenLastCalledWith(match('2'), 1, trip);
    act(() => result.current.previousMatch());
    expect(onNavigateToMatch).toHaveBeenLastCalledWith(match('1'), 0, trip);

    // Background searchRevision refresh must not start a new trip.
    revision = 2;
    rerender();
    await act(async () => {
      await new Promise((resolve) => window.setTimeout(resolve, 10));
    });
    await waitFor(() => expect(result.current.status).toBe('done'));
    act(() => result.current.nextMatch());
    expect(onNavigateToMatch).toHaveBeenLastCalledWith(match('2'), 1, trip);

    act(() => result.current.setQuery('foxy'));
    await waitFor(() => expect(result.current.status).toBe('done'));
    expect(onNavigateToMatch.mock.calls.at(-1)?.[2]).not.toBe(trip);
  });

  it('keeps what it found when cancelled, and aborts the run', async () => {
    let signal: AbortSignal | undefined;
    const runSearch: RunDocumentSearch<DocumentSearchResultItem> = (
      _query,
      _options,
      abort,
      onProgress,
    ) => {
      signal = abort;
      onProgress([match('1')]);
      return new Promise(() => undefined);
    };
    const { result } = renderHook(() =>
      useDocumentSearch({ isActive: true, runSearch, onNavigateToMatch: vi.fn(), debounceMs: 0 }),
    );
    act(() => result.current.setQuery('fox'));
    await waitFor(() => expect(result.current.results).toHaveLength(1));
    act(() => result.current.cancelSearch());
    expect(signal?.aborted).toBe(true);
    expect(searchStatusLabel(result.current)).toBe('Search cancelled · 1 found');
  });

  it('searches for the selected text at once, and clears with an empty label', async () => {
    const runSearch = vi.fn(() => [match('1')]);
    const { result } = renderHook(() =>
      useDocumentSearch({ isActive: true, runSearch, onNavigateToMatch: vi.fn() }),
    );
    act(() => result.current.findSelection('  quick\n brown  '));
    expect(result.current.query).toBe('quick brown');
    expect(result.current.focusNonce).toBe(1);
    // An explicit command does not wait for a typing pause.
    await act(async () => undefined);
    expect(runSearch).toHaveBeenCalledTimes(1);
    await waitFor(() => expect(result.current.status).toBe('done'));

    act(() => result.current.clearSearch());
    expect(result.current.active).toBe(false);
    expect(result.current.activeMatch).toBeNull();
    expect(searchStatusLabel(result.current)).toBe('');
  });

  it('tracks and formats truncated search results', async () => {
    const { result } = renderHook(() =>
      useDocumentSearch({
        isActive: true,
        runSearch: () => ({ matches: [match('1'), match('2')], truncated: true }),
        onNavigateToMatch: vi.fn(),
        debounceMs: 0,
      }),
    );

    act(() => result.current.setQuery('fox'));
    await waitFor(() => expect(result.current.status).toBe('done'));
    expect(result.current.truncated).toBe(true);
    expect(searchStatusLabel(result.current)).toBe('1 of 2+');
  });

  it('reports "No matches" when a search finishes successfully with zero matches', async () => {
    const { result } = renderHook(() =>
      useDocumentSearch({
        isActive: true,
        runSearch: async () => [],
        onNavigateToMatch: vi.fn(),
        debounceMs: 0,
      }),
    );

    act(() => result.current.setQuery('missing'));
    await waitFor(() => expect(result.current.status).toBe('done'));
    expect(result.current.results).toEqual([]);
    expect(result.current.activeIndex).toBe(-1);
    expect(result.current.activeMatch).toBeNull();
    expect(searchStatusLabel(result.current)).toBe('No matches');
  });

  it('distinguishes a failure before the first result from zero matches', async () => {
    const { result } = renderHook(() =>
      useDocumentSearch({
        isActive: true,
        runSearch: async () => {
          throw new Error('page read failed');
        },
        onNavigateToMatch: vi.fn(),
        debounceMs: 0,
      }),
    );

    act(() => result.current.setQuery('fox'));
    await waitFor(() => expect(result.current.status).toBe('error'));
    expect(result.current.results).toEqual([]);
    expect(result.current.activeIndex).toBe(-1);
    expect(result.current.activeMatch).toBeNull();
    expect(searchStatusLabel(result.current)).toBe('Search failed');
    expect(searchStatusLabel(result.current)).not.toBe('No matches');
  });

  it('keeps partial results and reports failure when a search fails after progress', async () => {
    let failSearch: ((error: Error) => void) | undefined;
    const runSearch: RunDocumentSearch<DocumentSearchResultItem> = async (
      _query,
      _options,
      _signal,
      onProgress,
    ) => {
      onProgress([match('1'), match('2')]);
      await new Promise<void>((_resolve, reject) => {
        failSearch = reject;
      });
      return [match('1'), match('2')];
    };
    const onNavigateToMatch = vi.fn();
    const { result } = renderHook(() =>
      useDocumentSearch({ isActive: true, runSearch, onNavigateToMatch, debounceMs: 0 }),
    );

    act(() => result.current.setQuery('fox'));
    await waitFor(() => expect(result.current.results).toHaveLength(2));
    expect(result.current.status).toBe('searching');
    expect(result.current.activeIndex).toBe(0);

    await act(async () => failSearch?.(new Error('chapter 3 failed')));
    await waitFor(() => expect(result.current.status).toBe('error'));
    expect(result.current.results).toEqual([match('1'), match('2')]);
    expect(result.current.activeIndex).toBe(0);
    expect(result.current.activeMatch).toEqual(match('1'));
    expect(result.current.truncated).toBe(false);
    expect(searchStatusLabel(result.current)).toBe('Search failed · 2 found');

    // Kept partial results remain navigable.
    act(() => result.current.nextMatch());
    expect(result.current.activeIndex).toBe(1);
    expect(result.current.activeMatch).toEqual(match('2'));
    expect(onNavigateToMatch).toHaveBeenLastCalledWith(match('2'), 1, expect.any(Number));
  });

  it('does not display an error when a cancelled request later rejects', async () => {
    let rejectRun: ((error: Error) => void) | undefined;
    const runSearch: RunDocumentSearch<DocumentSearchResultItem> = (
      _query,
      _options,
      _signal,
      onProgress,
    ) => {
      onProgress([match('1')]);
      return new Promise<readonly DocumentSearchResultItem[]>((_resolve, reject) => {
        rejectRun = reject;
      });
    };
    const { result } = renderHook(() =>
      useDocumentSearch({ isActive: true, runSearch, onNavigateToMatch: vi.fn(), debounceMs: 0 }),
    );

    act(() => result.current.setQuery('fox'));
    await waitFor(() => expect(result.current.results).toHaveLength(1));

    act(() => result.current.cancelSearch());
    expect(result.current.status).toBe('cancelled');

    await act(async () => {
      rejectRun?.(new Error('aborted'));
      await Promise.resolve();
    });
    expect(result.current.status).toBe('cancelled');
    expect(result.current.results).toEqual([match('1')]);
    expect(searchStatusLabel(result.current)).toBe('Search cancelled · 1 found');
  });

  it('does not display an error from a replaced or cleared request that rejects later', async () => {
    let rejectFirst: ((error: Error) => void) | undefined;
    let rejectSecond: ((error: Error) => void) | undefined;
    const runSearch: RunDocumentSearch<DocumentSearchResultItem> = (query) => {
      if (query === 'first') {
        return new Promise<readonly DocumentSearchResultItem[]>((_resolve, reject) => {
          rejectFirst = reject;
        });
      }
      if (query === 'second') {
        return Promise.resolve([match('2')]);
      }
      return new Promise<readonly DocumentSearchResultItem[]>((_resolve, reject) => {
        rejectSecond = reject;
      });
    };
    const { result } = renderHook(() =>
      useDocumentSearch({ isActive: true, runSearch, onNavigateToMatch: vi.fn(), debounceMs: 0 }),
    );

    act(() => result.current.setQuery('first'));
    await waitFor(() => expect(rejectFirst).toBeDefined());

    act(() => result.current.setQuery('second'));
    await waitFor(() => expect(result.current.status).toBe('done'));
    expect(result.current.results).toEqual([match('2')]);

    // Stale rejection from the replaced query must not overwrite the newer completed search.
    await act(async () => {
      rejectFirst?.(new Error('stale request failed'));
      await Promise.resolve();
    });
    expect(result.current.status).toBe('done');
    expect(result.current.results).toEqual([match('2')]);
    expect(searchStatusLabel(result.current)).toBe('1 of 1');

    // Clearing a query before its request rejects must leave the controller idle.
    act(() => result.current.setQuery('third'));
    await waitFor(() => expect(rejectSecond).toBeDefined());
    act(() => result.current.clearSearch());
    await act(async () => {
      rejectSecond?.(new Error('cleared request failed'));
      await Promise.resolve();
    });
    expect(result.current.status).toBe('idle');
    expect(result.current.active).toBe(false);
    expect(searchStatusLabel(result.current)).toBe('');
  });

  it('renders failure states distinctly in the toolbar status and results list', async () => {
    let failSearch: ((error: Error) => void) | undefined;
    const runSearch: RunDocumentSearch<DocumentSearchResultItem> = (
      query,
      _options,
      _signal,
      onProgress,
    ) => {
      if (query === 'fail-early') {
        return Promise.reject(new Error('boom'));
      }
      onProgress([match('1')]);
      return new Promise<readonly DocumentSearchResultItem[]>((_resolve, reject) => {
        failSearch = reject;
      });
    };

    function Harness() {
      const search = useDocumentSearch({
        isActive: true,
        runSearch,
        onNavigateToMatch: vi.fn(),
        debounceMs: 0,
      });
      return (
        <>
          <ToolbarSearchField search={search} />
          <SearchResultsList search={search} grouped={false} />
          <button type="button" onClick={() => search.setQuery('fail-early')}>
            Run early failure
          </button>
          <button type="button" onClick={() => search.setQuery('fail-late')}>
            Run late failure
          </button>
        </>
      );
    }

    render(<Harness />);

    act(() => screen.getByText('Run early failure').click());
    await waitFor(() =>
      expect(screen.getByTestId('search-status')).toHaveTextContent('Search failed'),
    );
    expect(screen.getByTestId('search-results-error')).toHaveTextContent(
      'Search failed before completing',
    );
    expect(screen.queryByText(/No matches/)).toBeNull();

    act(() => screen.getByText('Run late failure').click());
    await waitFor(() => expect(screen.getAllByTestId('search-result-item')).toHaveLength(1));
    await act(async () => failSearch?.(new Error('late boom')));
    await waitFor(() =>
      expect(screen.getByTestId('search-status')).toHaveTextContent('Search failed · 1 found'),
    );
    expect(screen.getByTestId('search-results-error')).toHaveTextContent('Search did not finish');
    expect(screen.getAllByTestId('search-result-item')).toHaveLength(1);
  });

  it('reports no searchable text and partial unsearchable pages distinctly in status and results (#216)', async () => {
    const runSearch: RunDocumentSearch<DocumentSearchResultItem> = (query) => {
      if (query === 'all-empty') {
        return {
          matches: [],
          textCoverage: { totalPages: 4, pagesWithoutText: 4 },
        };
      }
      if (query === 'mixed-miss-plural') {
        return {
          matches: [],
          textCoverage: { totalPages: 15, pagesWithoutText: 12 },
        };
      }
      if (query === 'mixed-miss-singular') {
        return {
          matches: [],
          textCoverage: { totalPages: 3, pagesWithoutText: 1 },
        };
      }
      if (query === 'mixed-hit') {
        return {
          matches: [match('1'), match('2')],
          truncated: false,
          textCoverage: { totalPages: 5, pagesWithoutText: 2 },
        };
      }
      return {
        matches: [],
        textCoverage: { totalPages: 5, pagesWithoutText: 0 },
      };
    };

    function Harness() {
      const search = useDocumentSearch({
        isActive: true,
        runSearch,
        onNavigateToMatch: vi.fn(),
        debounceMs: 0,
      });
      return (
        <>
          <ToolbarSearchField search={search} />
          <SearchResultsList search={search} grouped={false} />
          <button type="button" onClick={() => search.setQuery('all-empty')}>
            All empty
          </button>
          <button type="button" onClick={() => search.setQuery('mixed-miss-plural')}>
            Mixed miss plural
          </button>
          <button type="button" onClick={() => search.setQuery('mixed-miss-singular')}>
            Mixed miss singular
          </button>
          <button type="button" onClick={() => search.setQuery('mixed-hit')}>
            Mixed hit
          </button>
          <button type="button" onClick={() => search.setQuery('normal-miss')}>
            Normal miss
          </button>
        </>
      );
    }

    render(<Harness />);

    act(() => screen.getByText('All empty').click());
    await waitFor(() =>
      expect(screen.getByTestId('search-status')).toHaveTextContent(
        'No searchable text in this PDF',
      ),
    );
    expect(screen.getByTestId('search-results-no-text')).toHaveTextContent(
      /No searchable text in this PDF.*Capture Area/,
    );
    expect(screen.queryByText(/Check the spelling/)).toBeNull();

    act(() => screen.getByText('Mixed miss plural').click());
    await waitFor(() =>
      expect(screen.getByTestId('search-status')).toHaveTextContent(
        'No matches · 12 pages have no text',
      ),
    );
    expect(screen.getByTestId('search-results-partial-no-text')).toHaveTextContent(
      /12 pages have no text/,
    );

    act(() => screen.getByText('Mixed miss singular').click());
    await waitFor(() =>
      expect(screen.getByTestId('search-status')).toHaveTextContent(
        'No matches · 1 page has no text',
      ),
    );
    expect(screen.getByTestId('search-results-partial-no-text')).toHaveTextContent(
      /1 page has no text/,
    );

    act(() => screen.getByText('Mixed hit').click());
    await waitFor(() =>
      expect(screen.getByTestId('search-status')).toHaveTextContent(
        '1 of 2 · 2 pages have no text',
      ),
    );
    expect(screen.getByTestId('search-results-partial-no-text')).toHaveTextContent(
      '2 pages have no text and could not be searched.',
    );

    act(() => screen.getByText('Normal miss').click());
    await waitFor(() =>
      expect(screen.getByTestId('search-status')).toHaveTextContent('No matches'),
    );
    expect(screen.getByTestId('search-status').textContent).toBe('No matches');
  });

  it('reports hidden bilingual translation matches and invokes Show translation to reveal and jump (#285)', async () => {
    const onShowHidden = vi.fn();
    const onNavigate = vi.fn();
    let hidden = true;
    const runSearch: RunDocumentSearch<DocumentSearchResultItem> = (query) => {
      if (query === 'hidden-only') {
        return hidden
          ? { matches: [], hiddenMatchCount: 240 }
          : { matches: [match('h1'), match('h2')] };
      }
      if (query === 'mixed') {
        return hidden
          ? { matches: [match('o1'), match('o2')], hiddenMatchCount: 5 }
          : { matches: [match('o1'), match('o2'), match('h1')] };
      }
      return [];
    };

    function Harness() {
      const [rev, setRev] = useState(0);
      const navNext = useRef(false);
      const search = useDocumentSearch({
        isActive: true,
        runSearch,
        onNavigateToMatch: onNavigate,
        debounceMs: 0,
        searchRevision: rev,
        consumeAutoNavigateOnRevision: () => {
          if (!navNext.current) return false;
          navNext.current = false;
          return true;
        },
      });
      const showHidden = () => {
        onShowHidden();
        hidden = false;
        navNext.current = true;
        setRev((r) => r + 1);
      };
      return (
        <>
          <ToolbarSearchField search={search} onShowHiddenMatches={showHidden} />
          <SearchResultsList search={search} grouped={false} onShowHiddenMatches={showHidden} />
          <button type="button" onClick={() => search.setQuery('hidden-only')}>
            Hidden only
          </button>
          <button type="button" onClick={() => search.setQuery('mixed')}>
            Mixed
          </button>
        </>
      );
    }

    render(<Harness />);

    act(() => screen.getByText('Mixed').click());
    await waitFor(() =>
      expect(screen.getByTestId('search-status')).toHaveTextContent(
        '1 of 2 · 5 in hidden translation',
      ),
    );
    expect(screen.getByTestId('search-show-translation')).toHaveTextContent('Show translation');
    expect(screen.getByTestId('search-results-hidden-translation')).toHaveTextContent(
      '5 in hidden translation.',
    );

    onNavigate.mockClear();
    act(() => screen.getByText('Hidden only').click());
    await waitFor(() =>
      expect(screen.getByTestId('search-status')).toHaveTextContent(
        'No matches · 240 in hidden translation',
      ),
    );
    expect(screen.getByTestId('search-results-hidden-translation')).toHaveTextContent(
      'No matches · 240 in hidden translation.',
    );

    act(() => screen.getByTestId('search-show-translation').click());
    expect(onShowHidden).toHaveBeenCalledTimes(1);
    await waitFor(() => expect(screen.getByTestId('search-status')).toHaveTextContent('1 of 2'));
    expect(onNavigate).toHaveBeenCalledWith(match('h1'), 0, expect.any(Number));
  });
});
