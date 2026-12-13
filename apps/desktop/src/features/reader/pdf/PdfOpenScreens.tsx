import { AlertTriangle, Eye, EyeOff, Link2, Lock } from 'lucide-react';
import { type FormEvent, useEffect, useRef, useState } from 'react';

import { Button } from '@/components/ui/button';
import { Input } from '@/components/ui/input';
import { ReaderToolbar } from '@/features/reader/ReaderToolbar';

import type { PdfPasswordReason } from './pdfEngine';
import type { PdfOpenErrorInfo } from './pdfOpenError';

function PdfStatusToolbar({
  isActive,
  documentStem,
  displayTitle,
}: {
  isActive: boolean;
  documentStem: string;
  displayTitle: string;
}) {
  return (
    <ReaderToolbar
      isActive={isActive}
      center={
        <div className="flex min-w-0 flex-col items-center leading-tight">
          <span
            data-testid="reader-toolbar-title"
            data-document-stem={documentStem}
            className="max-w-full truncate text-xs font-semibold"
          >
            {displayTitle}
          </span>
        </div>
      }
    />
  );
}

/**
 * In-tab password prompt for encrypted PDFs (#201). The password lives only in
 * local component state while this form is mounted and is never persisted.
 */
export function PdfPasswordPrompt({
  documentId,
  documentStem,
  displayTitle,
  isActive,
  reason,
  attemptSeq,
  onSubmitPassword,
  onCloseTab,
}: {
  documentId: string;
  documentStem: string;
  displayTitle: string;
  isActive: boolean;
  reason: PdfPasswordReason;
  attemptSeq: number;
  onSubmitPassword: (password: string) => void;
  onCloseTab?: (() => void) | undefined;
}) {
  const [password, setPassword] = useState('');
  const [showPassword, setShowPassword] = useState(false);
  const [submittingAttempt, setSubmittingAttempt] = useState<number | null>(null);
  const inputRef = useRef<HTMLInputElement | null>(null);

  const isSubmitting = submittingAttempt === attemptSeq;
  const isIncorrect = reason === 'incorrect-password' && !isSubmitting;
  const inputId = `pdf-password-input-${documentId}`;
  const errorId = `pdf-password-error-${documentId}`;

  useEffect(() => {
    if (!isActive || isSubmitting) return;
    const input = inputRef.current;
    if (!input) return;
    input.focus();
    if (reason === 'incorrect-password') {
      input.select();
    }
  }, [isActive, isSubmitting, reason, attemptSeq]);

  const handleSubmit = (event: FormEvent<HTMLFormElement>) => {
    event.preventDefault();
    if (isSubmitting || password.length === 0) return;
    setSubmittingAttempt(attemptSeq);
    onSubmitPassword(password);
  };

  return (
    <div className="flex h-full min-w-0 flex-col overflow-hidden">
      <PdfStatusToolbar
        isActive={isActive}
        documentStem={documentStem}
        displayTitle={displayTitle}
      />
      <div
        data-testid="pdf-password-prompt"
        data-password-reason={reason}
        className="flex flex-1 flex-col items-center justify-center gap-4 overflow-y-auto p-6 text-center text-sm"
      >
        <Lock aria-hidden="true" className="size-7 text-muted-foreground" />
        <div className="max-w-md space-y-1.5">
          <h3 className="font-semibold text-foreground">{displayTitle} is protected</h3>
          <p className="text-xs text-muted-foreground">Enter its password to open it.</p>
        </div>
        <form onSubmit={handleSubmit} className="w-full max-w-xs space-y-3">
          <div className="space-y-1.5 text-left">
            <label htmlFor={inputId} className="sr-only">
              Password
            </label>
            <div className="relative">
              <Input
                ref={inputRef}
                id={inputId}
                data-testid="pdf-password-input"
                type={showPassword ? 'text' : 'password'}
                autoComplete="off"
                spellCheck={false}
                placeholder="Password"
                aria-label="PDF password"
                aria-invalid={isIncorrect}
                aria-describedby={isIncorrect ? errorId : undefined}
                value={password}
                disabled={isSubmitting}
                onChange={(event) => setPassword(event.target.value)}
                className="pr-9"
              />
              <button
                type="button"
                aria-label={showPassword ? 'Hide password' : 'Show password'}
                aria-pressed={showPassword}
                disabled={isSubmitting}
                onClick={() => setShowPassword((current) => !current)}
                className="absolute top-1/2 right-1.5 inline-flex size-7 -translate-y-1/2 items-center justify-center rounded-sm text-muted-foreground transition-colors hover:text-foreground focus-visible:ring-2 focus-visible:ring-ring focus-visible:outline-none disabled:pointer-events-none disabled:opacity-50"
              >
                {showPassword ? (
                  <EyeOff aria-hidden="true" className="size-4" />
                ) : (
                  <Eye aria-hidden="true" className="size-4" />
                )}
              </button>
            </div>
            {isIncorrect && (
              <p
                id={errorId}
                role="alert"
                data-testid="pdf-password-error"
                className="text-xs text-destructive"
              >
                Incorrect password. Try again.
              </p>
            )}
          </div>
          <div className="flex flex-wrap items-center justify-center gap-2">
            <Button
              type="submit"
              size="sm"
              data-testid="pdf-password-submit"
              disabled={isSubmitting || password.length === 0}
            >
              {isSubmitting ? 'Opening…' : 'Open'}
            </Button>
            {onCloseTab && (
              <Button
                variant="outline"
                size="sm"
                data-testid="pdf-password-close-tab"
                onClick={onCloseTab}
              >
                Close tab
              </Button>
            )}
          </div>
        </form>
      </div>
    </div>
  );
}

/** Plain-language error screen for PDFs that fail to open (#201). */
export function PdfOpenErrorView({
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
  error: PdfOpenErrorInfo;
  isRelinking?: boolean | undefined;
  onRelinkFile?: (() => void) | undefined;
  onCloseTab?: (() => void) | undefined;
}) {
  const showRelink = error.canRelink && onRelinkFile !== undefined;
  return (
    <div className="flex h-full min-w-0 flex-col overflow-hidden">
      <PdfStatusToolbar
        isActive={isActive}
        documentStem={documentStem}
        displayTitle={displayTitle}
      />
      <div
        role="alert"
        data-testid="pdf-open-error"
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
                data-testid="pdf-error-relink-button"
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
                data-testid="pdf-error-close-tab"
                onClick={onCloseTab}
              >
                Close tab
              </Button>
            )}
          </div>
        )}
        {error.technicalDetail && (
          <details
            data-testid="pdf-error-details"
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
