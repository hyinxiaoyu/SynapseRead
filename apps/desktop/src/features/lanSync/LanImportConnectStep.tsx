import { ChevronDown, Loader2, ShieldAlert } from 'lucide-react';
import {
  type FormEvent,
  type KeyboardEvent,
  type RefObject,
  useCallback,
  useEffect,
  useMemo,
  useRef,
  useState,
} from 'react';

import { Button } from '@/components/ui/button';
import { Input } from '@/components/ui/input';
import { describeLanError } from '@/features/lanSync/lanSyncCopy';
import { useStudySyncStore } from '@/stores/useStudySyncStore';
import type { LanRecentSourceAddress } from '@/types/domain';

const AUTO_RETRY_DELAY_MS = 250;

export interface LanImportConnectController {
  address: string;
  code: string;
  recentAddresses: readonly LanRecentSourceAddress[];
  filteredSuggestions: readonly LanRecentSourceAddress[];
  hasSavedPairings: boolean;
  suggestionsOpen: boolean;
  activeSuggestionIndex: number;
  validationError: string | null;
  isAutoRetrying: boolean;
  isBusy: boolean;
  handleAddressChange: (next: string) => void;
  handleAddressFocus: () => void;
  handleAddressBlur: () => void;
  handleToggleSuggestions: () => void;
  handleSelectSuggestion: (selectedAddress: string) => void;
  handleAddressKeyDown: (event: KeyboardEvent<HTMLInputElement>) => void;
  dismissSuggestions: () => boolean;
  handleCodeChange: (next: string) => void;
  submit: () => Promise<void>;
  cancel: (options?: { cancelBackend?: boolean }) => void;
}

export function useLanImportConnect(): LanImportConnectController {
  const phase = useStudySyncStore((state) => state.lanImport.phase);
  const error = useStudySyncStore((state) => state.lanImport.error);
  const recentAddresses = useStudySyncStore((state) => state.lanRecentSourceAddresses);
  const hasSavedPairings = useStudySyncStore((state) => state.lanHasSavedPairings);
  const loadLanImportHistory = useStudySyncStore((state) => state.loadLanImportHistory);
  const connectLanImport = useStudySyncStore((state) => state.connectLanImport);
  const cancelLanImportOperation = useStudySyncStore((state) => state.cancelLanImportOperation);
  const clearLanImportError = useStudySyncStore((state) => state.clearLanImportError);

  const [address, setAddress] = useState('');
  const [code, setCode] = useState('');
  const [suggestionsOpen, setSuggestionsOpen] = useState(false);
  const [showAllSuggestions, setShowAllSuggestions] = useState(false);
  const [activeSuggestionIndex, setActiveSuggestionIndex] = useState(-1);
  const [validationError, setValidationError] = useState<string | null>(null);
  const [isAutoRetrying, setIsAutoRetrying] = useState(false);
  const [isSubmitting, setIsSubmitting] = useState(false);

  const retryTimerRef = useRef<number | undefined>(undefined);
  const retryResolveRef = useRef<(() => void) | null>(null);
  const cancelledRef = useRef(false);
  const submittingRef = useRef(false);
  const mountedRef = useRef(true);

  const settlePendingRetryWait = useCallback(() => {
    window.clearTimeout(retryTimerRef.current);
    retryTimerRef.current = undefined;
    const resolve = retryResolveRef.current;
    retryResolveRef.current = null;
    resolve?.();
  }, []);

  useEffect(() => {
    mountedRef.current = true;
    void loadLanImportHistory();
    return () => {
      mountedRef.current = false;
      cancelledRef.current = true;
      settlePendingRetryWait();
    };
  }, [loadLanImportHistory, settlePendingRetryWait]);

  const filteredSuggestions = useMemo(() => {
    if (showAllSuggestions) return recentAddresses;
    const query = address.trim().toLowerCase();
    if (query.length === 0) return recentAddresses;
    return recentAddresses.filter(
      (item) =>
        item.address.toLowerCase().includes(query) || item.endpoint.toLowerCase().includes(query),
    );
  }, [address, recentAddresses, showAllSuggestions]);

  const effectiveSuggestionsOpen = suggestionsOpen && filteredSuggestions.length > 0;

  const dismissSuggestions = useCallback((): boolean => {
    if (!effectiveSuggestionsOpen) return false;
    setSuggestionsOpen(false);
    setShowAllSuggestions(false);
    setActiveSuggestionIndex(-1);
    return true;
  }, [effectiveSuggestionsOpen]);

  const handleAddressChange = useCallback(
    (next: string) => {
      setAddress(next);
      setShowAllSuggestions(false);
      setSuggestionsOpen(true);
      setActiveSuggestionIndex(-1);
      setValidationError(null);
      if (error !== null) {
        clearLanImportError();
      }
    },
    [clearLanImportError, error],
  );

  const handleAddressFocus = useCallback(() => {
    setSuggestionsOpen(true);
    setActiveSuggestionIndex(-1);
  }, []);

  const handleAddressBlur = useCallback(() => {
    setSuggestionsOpen(false);
    setShowAllSuggestions(false);
    setActiveSuggestionIndex(-1);
  }, []);

  const handleToggleSuggestions = useCallback(() => {
    if (effectiveSuggestionsOpen) {
      setSuggestionsOpen(false);
      setShowAllSuggestions(false);
      setActiveSuggestionIndex(-1);
    } else {
      setSuggestionsOpen(true);
      setShowAllSuggestions(true);
      setActiveSuggestionIndex(-1);
    }
  }, [effectiveSuggestionsOpen]);

  const handleSelectSuggestion = useCallback(
    (selectedAddress: string) => {
      setAddress(selectedAddress);
      setSuggestionsOpen(false);
      setShowAllSuggestions(false);
      setActiveSuggestionIndex(-1);
      setValidationError(null);
      if (error !== null) {
        clearLanImportError();
      }
    },
    [clearLanImportError, error],
  );

  const handleAddressKeyDown = useCallback(
    (event: KeyboardEvent<HTMLInputElement>) => {
      if (recentAddresses.length === 0) return;
      if (event.key === 'ArrowDown') {
        event.preventDefault();
        if (!effectiveSuggestionsOpen) {
          setSuggestionsOpen(true);
          setShowAllSuggestions(filteredSuggestions.length === 0);
          setActiveSuggestionIndex(0);
          return;
        }
        setActiveSuggestionIndex((prev) =>
          filteredSuggestions.length === 0 ? -1 : (prev + 1) % filteredSuggestions.length,
        );
        return;
      }
      if (event.key === 'ArrowUp' && effectiveSuggestionsOpen) {
        event.preventDefault();
        setActiveSuggestionIndex((prev) =>
          filteredSuggestions.length === 0
            ? -1
            : prev <= 0
              ? filteredSuggestions.length - 1
              : prev - 1,
        );
        return;
      }
      if (event.key === 'Enter' && effectiveSuggestionsOpen && activeSuggestionIndex >= 0) {
        const chosen = filteredSuggestions[activeSuggestionIndex];
        if (chosen) {
          event.preventDefault();
          handleSelectSuggestion(chosen.address);
        }
      }
    },
    [
      activeSuggestionIndex,
      effectiveSuggestionsOpen,
      filteredSuggestions,
      handleSelectSuggestion,
      recentAddresses.length,
    ],
  );

  const handleCodeChange = useCallback(
    (next: string) => {
      setCode(next.replace(/\s+/g, ''));
      setValidationError(null);
      if (error !== null) {
        clearLanImportError();
      }
    },
    [clearLanImportError, error],
  );

  const cancel = useCallback(
    (options?: { cancelBackend?: boolean }) => {
      cancelledRef.current = true;
      submittingRef.current = false;
      settlePendingRetryWait();
      setIsAutoRetrying(false);
      setIsSubmitting(false);
      if (options?.cancelBackend ?? true) {
        void cancelLanImportOperation();
      }
    },
    [cancelLanImportOperation, settlePendingRetryWait],
  );

  const submit = useCallback(async () => {
    const storePhase = useStudySyncStore.getState().lanImport.phase;
    if (submittingRef.current || storePhase === 'connecting' || storePhase === 'disconnecting') {
      return;
    }

    const trimmedAddress = address.trim();
    const cleanedCode = code.replace(/\s+/g, '');

    if (trimmedAddress.length === 0) {
      setValidationError(
        'Enter the source device IPv4 address (for example, 192.168.1.42 or 192.168.1.42:49319).',
      );
      return;
    }

    const allowCodeFreeAttempt = cleanedCode.length === 0 && hasSavedPairings;
    if (!allowCodeFreeAttempt && !/^\d{6}$/.test(cleanedCode)) {
      setValidationError('Enter the 6-digit pairing code shown on the source device.');
      return;
    }

    const codeToSend = cleanedCode.length === 0 ? null : cleanedCode;

    submittingRef.current = true;
    setSuggestionsOpen(false);
    setShowAllSuggestions(false);
    setActiveSuggestionIndex(-1);
    setValidationError(null);
    clearLanImportError();
    settlePendingRetryWait();
    cancelledRef.current = false;
    setIsAutoRetrying(false);
    setIsSubmitting(true);

    try {
      const session = await connectLanImport(trimmedAddress, codeToSend);
      if (!mountedRef.current || cancelledRef.current || session !== null) {
        return;
      }

      const firstError = useStudySyncStore.getState().lanImport.error;
      if (firstError?.code !== 'lan_unreachable') {
        return;
      }

      // A single delayed retry smooths over transient mDNS/ARP wakeups on LAN,
      // while non-network errors (bad code, expired, incompatible, code required, etc.) fail fast.
      setIsAutoRetrying(true);
      await new Promise<void>((resolve) => {
        retryResolveRef.current = resolve;
        retryTimerRef.current = window.setTimeout(() => {
          retryTimerRef.current = undefined;
          if (!mountedRef.current || cancelledRef.current) {
            if (retryResolveRef.current === resolve) {
              retryResolveRef.current = null;
            }
            resolve();
            return;
          }
          void connectLanImport(trimmedAddress, codeToSend).finally(() => {
            if (mountedRef.current) {
              setIsAutoRetrying(false);
            }
            if (retryResolveRef.current === resolve) {
              retryResolveRef.current = null;
            }
            resolve();
          });
        }, AUTO_RETRY_DELAY_MS);
      });
    } finally {
      submittingRef.current = false;
      if (mountedRef.current) {
        setIsSubmitting(false);
      }
    }
  }, [
    address,
    clearLanImportError,
    code,
    connectLanImport,
    hasSavedPairings,
    settlePendingRetryWait,
  ]);

  const isDisconnecting = phase === 'disconnecting';
  const isBusy = phase === 'connecting' || isDisconnecting || isSubmitting || isAutoRetrying;

  return {
    address,
    code,
    recentAddresses,
    filteredSuggestions,
    hasSavedPairings,
    suggestionsOpen: effectiveSuggestionsOpen,
    activeSuggestionIndex,
    validationError,
    isAutoRetrying,
    isBusy,
    handleAddressChange,
    handleAddressFocus,
    handleAddressBlur,
    handleToggleSuggestions,
    handleSelectSuggestion,
    handleAddressKeyDown,
    dismissSuggestions,
    handleCodeChange,
    submit,
    cancel,
  };
}

export function LanImportConnectStep({
  controller,
  addressInputRef,
}: {
  controller: LanImportConnectController;
  addressInputRef: RefObject<HTMLInputElement | null>;
}) {
  const error = useStudySyncStore((state) => state.lanImport.error);
  const clearLanImportError = useStudySyncStore((state) => state.clearLanImportError);
  const codeInputRef = useRef<HTMLInputElement>(null);

  const errorPresentation = error && !controller.isAutoRetrying ? describeLanError(error) : null;

  useEffect(() => {
    if (error?.code === 'lan_code_required' && !controller.isBusy) {
      codeInputRef.current?.focus();
    }
  }, [controller.isBusy, error]);

  const handleSubmit = (event: FormEvent<HTMLFormElement>) => {
    event.preventDefault();
    if (!controller.isBusy) {
      void controller.submit();
    }
  };

  const suggestionsListId = 'lan-import-address-suggestions';
  const activeOptionId =
    controller.suggestionsOpen && controller.activeSuggestionIndex >= 0
      ? `lan-import-address-option-${controller.activeSuggestionIndex}`
      : undefined;

  return (
    <form id="lan-import-connect-form" className="space-y-4 text-sm" onSubmit={handleSubmit}>
      <div
        role="note"
        data-testid="lan-import-trust-warning"
        className="flex items-start gap-2 rounded-md border border-amber-600/40 bg-amber-500/10 p-3 text-xs text-amber-950 dark:text-amber-100"
      >
        <ShieldAlert className="mt-0.5 size-4 shrink-0" />
        <div className="space-y-0.5">
          <p className="font-semibold">Only connect to a trusted device on your local network</p>
          <p>
            SynapseRead transfers books, reading positions, and bookmarks unencrypted over local
            Wi-Fi or Ethernet. Never enter a code from a device you do not control.
          </p>
        </div>
      </div>

      {controller.isAutoRetrying && (
        <div
          role="status"
          data-testid="lan-import-auto-retrying"
          className="flex items-center gap-2 rounded-md border bg-muted/40 px-3 py-2 text-xs text-foreground"
        >
          <Loader2 className="size-3.5 animate-spin motion-reduce:animate-none" />
          <span>Source device did not respond yet — retrying connection once…</span>
        </div>
      )}

      {controller.validationError && (
        <div
          role="alert"
          data-testid="lan-import-validation-error"
          className="rounded-md border border-red-600/40 bg-red-500/10 px-3 py-2 text-xs font-medium text-red-900 dark:text-red-100"
        >
          {controller.validationError}
        </div>
      )}

      {errorPresentation && error && (
        <div
          role="alert"
          data-testid="lan-import-connect-error"
          data-error-code={error.code}
          className="space-y-2 rounded-md border border-red-600/40 bg-red-500/10 p-3 text-xs"
        >
          <div className="flex items-start justify-between gap-2">
            <p className="font-semibold text-red-900 dark:text-red-100">
              {errorPresentation.title}
            </p>
            <button
              type="button"
              className="text-foreground underline hover:opacity-80"
              onClick={clearLanImportError}
            >
              Dismiss
            </button>
          </div>
          <p className="text-foreground">{errorPresentation.detail}</p>
          {errorPresentation.hints.length > 0 && (
            <ul className="list-disc space-y-1 pl-4 text-foreground">
              {errorPresentation.hints.map((hint) => (
                <li key={hint}>{hint}</li>
              ))}
            </ul>
          )}
          {errorPresentation.canRetry && (
            <div className="pt-1">
              <Button
                type="button"
                variant="outline"
                size="sm"
                data-testid="lan-import-connect-retry"
                disabled={controller.isBusy}
                onClick={() => void controller.submit()}
              >
                Retry
              </Button>
            </div>
          )}
        </div>
      )}

      <div className="grid gap-4 sm:grid-cols-2">
        <div className="space-y-1.5">
          <label
            htmlFor="lan-import-address-input"
            className="block text-xs font-medium text-foreground"
          >
            Source device address
          </label>
          <div className="relative flex items-center">
            <Input
              ref={addressInputRef}
              id="lan-import-address-input"
              data-testid="lan-import-address-input"
              type="text"
              role="combobox"
              aria-autocomplete="list"
              aria-expanded={controller.suggestionsOpen}
              aria-controls={controller.suggestionsOpen ? suggestionsListId : undefined}
              aria-activedescendant={activeOptionId}
              inputMode="url"
              autoComplete="off"
              spellCheck={false}
              placeholder="192.168.1.42 or 192.168.1.42:49319"
              className={controller.recentAddresses.length > 0 ? 'pr-8' : undefined}
              disabled={controller.isBusy}
              value={controller.address}
              onFocus={controller.handleAddressFocus}
              onBlur={controller.handleAddressBlur}
              onKeyDown={controller.handleAddressKeyDown}
              onChange={(event) => controller.handleAddressChange(event.target.value)}
            />
            {controller.recentAddresses.length > 0 && (
              <button
                type="button"
                tabIndex={-1}
                aria-label="Toggle recent source addresses"
                data-testid="lan-import-address-suggestions-toggle"
                disabled={controller.isBusy}
                className="absolute right-1.5 inline-flex size-6 items-center justify-center rounded text-muted-foreground hover:bg-accent hover:text-foreground disabled:opacity-50"
                onMouseDown={(event) => {
                  event.preventDefault();
                }}
                onClick={() => {
                  addressInputRef.current?.focus();
                  controller.handleToggleSuggestions();
                }}
              >
                <ChevronDown className="size-3.5" aria-hidden="true" />
              </button>
            )}
          </div>
          {controller.suggestionsOpen && (
            <ul
              id={suggestionsListId}
              role="listbox"
              aria-label="Recently used source addresses"
              data-testid="lan-import-address-suggestions"
              className="max-h-36 divide-y overflow-y-auto rounded-md border bg-background text-xs shadow-sm"
            >
              {controller.filteredSuggestions.map((entry, index) => {
                const isActive = index === controller.activeSuggestionIndex;
                return (
                  <li
                    key={entry.endpoint}
                    id={`lan-import-address-option-${index}`}
                    role="option"
                    aria-selected={isActive}
                    data-testid={`lan-import-address-suggestion-${index}`}
                    data-address={entry.address}
                    className={
                      isActive
                        ? 'cursor-pointer bg-accent px-3 py-1.5 font-mono text-accent-foreground'
                        : 'cursor-pointer px-3 py-1.5 font-mono text-foreground hover:bg-accent/60'
                    }
                    onMouseDown={(event) => {
                      event.preventDefault();
                    }}
                    onClick={() => {
                      controller.handleSelectSuggestion(entry.address);
                      addressInputRef.current?.focus();
                    }}
                  >
                    {entry.address}
                  </li>
                );
              })}
            </ul>
          )}
          <p className="text-xs text-muted-foreground">
            Private IPv4 address (and optional port) shown in the other device&apos;s Share dialog.
          </p>
        </div>

        <div className="space-y-1.5">
          <label
            htmlFor="lan-import-code-input"
            className="block text-xs font-medium text-foreground"
          >
            6-digit pairing code
          </label>
          <Input
            ref={codeInputRef}
            id="lan-import-code-input"
            data-testid="lan-import-code-input"
            type="text"
            inputMode="numeric"
            autoComplete="one-time-code"
            placeholder={controller.hasSavedPairings ? 'Optional if trusted' : '123456'}
            className="font-mono tracking-widest"
            disabled={controller.isBusy}
            value={controller.code}
            onChange={(event) => controller.handleCodeChange(event.target.value)}
          />
          <p className="text-xs text-muted-foreground">
            {controller.hasSavedPairings
              ? 'Leave blank to reconnect to a trusted device, or enter a 6-digit code.'
              : 'Spaces are ignored automatically. Locks after 5 wrong attempts.'}
          </p>
        </div>
      </div>

      {/* Hidden submit button enables Enter-to-submit inside the form even though visible controls sit in the dialog footer. */}
      <button type="submit" hidden aria-hidden="true" tabIndex={-1} />
    </form>
  );
}

export function LanImportConnectFooter({
  controller,
  onClose,
}: {
  controller: LanImportConnectController;
  onClose: () => void;
}) {
  const isDisconnecting = useStudySyncStore((state) => state.lanImport.phase === 'disconnecting');

  return (
    <>
      <span className="text-xs text-muted-foreground">
        {isDisconnecting
          ? 'Disconnecting from source device…'
          : controller.isBusy
            ? controller.isAutoRetrying
              ? 'Retrying connection…'
              : 'Pairing with source device…'
            : controller.hasSavedPairings
              ? 'Select or enter a source address. Leave code blank for a trusted device.'
              : 'Enter the address and code shown on the sharing device.'}
      </span>
      <div className="flex items-center gap-2">
        {isDisconnecting ? (
          <Button type="button" variant="outline" size="sm" disabled>
            Disconnecting…
          </Button>
        ) : controller.isBusy ? (
          <Button
            type="button"
            variant="outline"
            size="sm"
            data-testid="lan-import-connect-cancel"
            onClick={() => controller.cancel()}
          >
            Cancel
          </Button>
        ) : (
          <>
            <Button
              type="button"
              variant="outline"
              size="sm"
              data-testid="lan-import-connect-close"
              onClick={onClose}
            >
              Cancel
            </Button>
            <Button
              type="button"
              size="sm"
              data-testid="lan-import-connect-submit"
              disabled={controller.isBusy}
              onClick={() => void controller.submit()}
            >
              Connect
            </Button>
          </>
        )}
      </div>
    </>
  );
}
