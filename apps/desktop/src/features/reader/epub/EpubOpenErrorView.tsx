import { AlertTriangle, Link2 } from 'lucide-react';

import { Button } from '@/components/ui/button';
import { ReaderToolbar, ToolbarTitle } from '@/features/reader/ReaderToolbar';

import type { EpubOpenErrorInfo } from './epubArchive';

/** Plain-language error screen for damaged, unreadable, or DRM-protected EPUBs (#237). */
export function EpubOpenErrorView({
  documentStem,
  displayTitle,
  isActive,
  error,
  isRelinking,
  onRelinkFile,
  onCloseTab,
}: {
  documentStem: string;
  displayTitle: string;
  isActive: boolean;
  error: EpubOpenErrorInfo;
  isRelinking?: boolean | undefined;
  onRelinkFile?: (() => void) | undefined;
  onCloseTab?: (() => void) | undefined;
}) {
  const showRelink = error.canRelink && onRelinkFile !== undefined;
  return (
    <div className="flex h-full min-w-0 flex-col overflow-hidden">
      <ReaderToolbar
        isActive={isActive}
        center={<ToolbarTitle title={displayTitle} stem={documentStem} subtitle={null} />}
      />
      <div
        role="alert"
        data-testid="epub-open-error"
        data-error-kind={error.kind}
        className="flex flex-1 flex-col items-center justify-center gap-4 overflow-y-auto p-6 text-center text-sm"
      >
        <AlertTriangle aria-hidden="true" className="size-7 text-destructive" />
        <div className="max-w-md space-y-1.5">
          <h3 className="font-semibold text-foreground">Could not open {displayTitle}</h3>
          <p className="text-xs text-muted-foreground">{error.summary}</p>
        </div>
        {(showRelink || onCloseTab) && (
          <div className="flex flex-wrap items-center justify-center gap-2">
            {showRelink && (
              <Button
                size="sm"
                data-testid="epub-error-relink-button"
                disabled={isRelinking}
                onClick={onRelinkFile}
              >
                <Link2 />
                Relink file…
              </Button>
            )}
            {onCloseTab && (
              <Button
                variant="outline"
                size="sm"
                data-testid="epub-error-close-tab"
                onClick={onCloseTab}
              >
                Close tab
              </Button>
            )}
          </div>
        )}
        {error.technicalDetail && (
          <details
            data-testid="epub-error-details"
            className="w-full max-w-md rounded-md border bg-muted/20 px-3 py-2 text-left text-xs"
          >
            <summary className="cursor-pointer font-medium text-muted-foreground select-none hover:text-foreground">
              Technical details
            </summary>
            <p className="mt-1.5 font-mono text-[11px] break-words text-muted-foreground">
              {error.technicalDetail}
            </p>
          </details>
        )}
      </div>
    </div>
  );
}
