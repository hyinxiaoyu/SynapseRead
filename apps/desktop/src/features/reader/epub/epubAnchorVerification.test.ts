import { describe, expect, it, vi } from 'vitest';

import type { EpubHandle, EpubSearchOptions } from './epubEngine';
import { findEpubReanchorSuggestion } from './epubAnchorVerification';

describe('findEpubReanchorSuggestion (#285)', () => {
  it('passes includeHiddenBilingual=true so highlights in hidden translations still get re-anchoring suggestions', async () => {
    const receivedOptions: (EpubSearchOptions | undefined)[] = [];
    const targetCfi = 'epubcfi(/6/2!/4/4/1:0,/4/4/1:10)';
    const handle: Pick<
      EpubHandle,
      'chapterCount' | 'spineIndexOf' | 'searchChapter' | 'resolveCfiText'
    > = {
      chapterCount: 1,
      spineIndexOf: () => 0,
      searchChapter: vi.fn(async (_chapterIndex, _query, options?: EpubSearchOptions) => {
        receivedOptions.push(options);
        if (!options?.includeHiddenBilingual) return [];
        return [
          {
            id: 'epub-0-0',
            cfiRange: targetCfi,
            chapterHref: 'OEBPS/chapter1.xhtml',
            chapterIndex: 0,
            locationLabel: 'Chapter 1',
            contextBefore: '',
            matchText: '明亮的轨道信标指引船只',
            contextAfter: '穿越寂静的海峡。',
          },
        ];
      }),
      resolveCfiText: vi.fn(async (cfiRange: string) =>
        cfiRange === targetCfi ? '明亮的轨道信标指引船只' : null,
      ),
    };

    const suggestion = await findEpubReanchorSuggestion(
      handle as EpubHandle,
      {
        format: 'epub',
        cfiRange: 'epubcfi(/6/2!/4/99/1:0)',
        chapterHref: 'OEBPS/chapter1.xhtml',
      },
      '明亮的轨道信标指引船只',
      () => false,
    );

    expect(receivedOptions[0]).toMatchObject({ includeHiddenBilingual: true });
    expect(suggestion).toEqual({
      anchor: {
        format: 'epub',
        cfiRange: targetCfi,
        chapterHref: 'OEBPS/chapter1.xhtml',
      },
      locationLabel: 'Chapter 1',
      matchedText: '明亮的轨道信标指引船只',
      exact: true,
    });
  });
});
