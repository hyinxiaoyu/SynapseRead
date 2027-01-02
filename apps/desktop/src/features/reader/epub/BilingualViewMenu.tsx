import { Check, Languages } from 'lucide-react';
import { type KeyboardEvent as ReactKeyboardEvent, useLayoutEffect, useRef } from 'react';

import { ToolbarButton } from '@/features/reader/ReaderToolbar';
import { useDismissOnOutside } from '@/features/reader/useDismissOnOutside';
import { cn } from '@/lib/utils';
import type { EpubBilingualView } from '@/types/domain';

import { formatBilingualLanguageName, normalizeEnabledSecondaryLanguages } from './bilingual';

const VIEW_OPTIONS: readonly { readonly value: EpubBilingualView; readonly label: string }[] = [
  { value: 'both', label: 'Both' },
  { value: 'original', label: 'Original' },
  { value: 'translation', label: 'Translation' },
];

export interface BilingualViewMenuProps {
  open: boolean;
  onToggle: () => void;
  onClose: () => void;
  view: EpubBilingualView;
  onViewChange: (view: EpubBilingualView) => void;
  secondaryLanguages: readonly string[];
  enabledSecondaryLanguages: readonly string[] | null;
  onEnabledSecondaryChange: (languages: readonly string[]) => void;
  disabled?: boolean;
}

/**
 * Toolbar menu for bilingual and multi-language EPUBs (#286):
 * lets the reader choose Both, Original, or Translation, and in books with
 * 3+ languages choose which translations to show by name.
 */
export function BilingualViewMenu({
  open,
  onToggle,
  onClose,
  view,
  onViewChange,
  secondaryLanguages,
  enabledSecondaryLanguages,
  onEnabledSecondaryChange,
  disabled = false,
}: BilingualViewMenuProps) {
  const rootRef = useRef<HTMLDivElement>(null);
  const menuRef = useRef<HTMLDivElement>(null);

  useDismissOnOutside(open, onClose, { rootRef });

  useLayoutEffect(() => {
    const panel = menuRef.current;
    const root = rootRef.current;
    if (!open || !panel || !root) return;
    const keepInViewport = () => {
      const right = root.getBoundingClientRect().right;
      const shift = Math.max(
        8 - right + panel.offsetWidth,
        Math.min(0, window.innerWidth - 8 - right),
      );
      panel.style.translate = `${shift}px`;
    };
    keepInViewport();
    window.addEventListener('resize', keepInViewport);
    return () => window.removeEventListener('resize', keepInViewport);
  }, [open]);

  const wasOpen = useRef(open);
  useLayoutEffect(() => {
    if (open === wasOpen.current) return;
    wasOpen.current = open;
    if (open) {
      const active =
        menuRef.current?.querySelector<HTMLElement>(
          '[role="menuitemradio"][aria-checked="true"]',
        ) ?? menuRef.current?.querySelector<HTMLElement>('[role^="menuitem"]');
      active?.focus();
    } else if (
      document.activeElement === null ||
      document.activeElement === document.body ||
      rootRef.current?.contains(document.activeElement)
    ) {
      rootRef.current?.querySelector<HTMLButtonElement>('button')?.focus();
    }
  }, [open]);

  const activeSecondary = normalizeEnabledSecondaryLanguages(
    secondaryLanguages,
    enabledSecondaryLanguages,
  );
  const activeSecondarySet = new Set(activeSecondary);
  const isTrilingual = secondaryLanguages.length >= 2;
  const hasFilteredTranslations =
    isTrilingual && activeSecondary.length < secondaryLanguages.length;

  const buttonLabel =
    view === 'original'
      ? 'Bilingual view: Original'
      : view === 'translation'
        ? 'Bilingual view: Translation'
        : 'Bilingual view: Both';

  const onMenuKeyDown = (event: ReactKeyboardEvent<HTMLDivElement>) => {
    const items = Array.from(
      menuRef.current?.querySelectorAll<HTMLElement>('[role^="menuitem"]:not(:disabled)') ?? [],
    );
    if (items.length === 0) return;
    const currentIndex = items.findIndex((item) => item === document.activeElement);
    if (event.key === 'ArrowDown') {
      event.preventDefault();
      items[(currentIndex + 1 + items.length) % items.length]?.focus();
    } else if (event.key === 'ArrowUp') {
      event.preventDefault();
      items[(currentIndex - 1 + items.length) % items.length]?.focus();
    } else if (event.key === 'Home') {
      event.preventDefault();
      items[0]?.focus();
    } else if (event.key === 'End') {
      event.preventDefault();
      items[items.length - 1]?.focus();
    } else if (event.key === 'Escape') {
      event.preventDefault();
      event.stopPropagation();
      onClose();
    }
  };

  return (
    <div ref={rootRef} className="relative">
      <ToolbarButton
        icon={Languages}
        label={buttonLabel}
        command="view.toggleTranslation"
        pressed={open || view !== 'both' || hasFilteredTranslations}
        testId="epub-translation-toggle"
        disabled={disabled}
        onClick={onToggle}
        ariaHasPopup="menu"
        ariaExpanded={open}
      />
      {open && (
        <div
          ref={menuRef}
          role="menu"
          aria-label="Bilingual view"
          data-testid="epub-bilingual-menu"
          data-reader-popover=""
          onKeyDown={onMenuKeyDown}
          className="absolute top-full right-0 z-50 mt-2 min-w-44 origin-top-right animate-in rounded-xl border bg-background p-1.5 text-foreground shadow-xl animation-duration-150 fade-in-0 slide-in-from-top-1 select-none zoom-in-[0.96] motion-reduce:animate-none"
        >
          {VIEW_OPTIONS.map((option) => {
            const checked = view === option.value;
            return (
              <button
                key={option.value}
                type="button"
                role="menuitemradio"
                aria-checked={checked}
                data-testid={`bilingual-view-${option.value}`}
                onClick={() => {
                  onViewChange(option.value);
                  onClose();
                }}
                className={cn(
                  'flex w-full items-center gap-2 rounded-lg px-2.5 py-1.5 text-left text-xs transition-colors hover:bg-accent focus-visible:bg-accent focus-visible:outline-none',
                  checked && 'font-medium text-foreground',
                )}
              >
                <span className="flex size-3.5 shrink-0 items-center justify-center">
                  {checked && <Check className="size-3.5" aria-hidden="true" />}
                </span>
                <span>{option.label}</span>
              </button>
            );
          })}
          {isTrilingual && (
            <>
              <div role="separator" className="my-1.5 h-px bg-border" />
              <div className="px-2.5 py-1 text-[11px] font-medium text-muted-foreground">
                Translations
              </div>
              {secondaryLanguages.map((lang) => {
                const checked = activeSecondarySet.has(lang);
                const soleRemaining = checked && activeSecondary.length <= 1;
                return (
                  <button
                    key={lang}
                    type="button"
                    role="menuitemcheckbox"
                    aria-checked={checked}
                    disabled={soleRemaining}
                    data-testid={`bilingual-lang-${lang}`}
                    onClick={() => {
                      if (soleRemaining) return;
                      const next = checked
                        ? activeSecondary.filter((item) => item !== lang)
                        : [...activeSecondary, lang];
                      onEnabledSecondaryChange(next);
                    }}
                    className={cn(
                      'flex w-full items-center gap-2 rounded-lg px-2.5 py-1.5 text-left text-xs transition-colors hover:bg-accent focus-visible:bg-accent focus-visible:outline-none',
                      soleRemaining && 'cursor-not-allowed opacity-60 hover:bg-transparent',
                    )}
                  >
                    <span className="flex size-3.5 shrink-0 items-center justify-center">
                      {checked && <Check className="size-3.5" aria-hidden="true" />}
                    </span>
                    <span>{formatBilingualLanguageName(lang)}</span>
                  </button>
                );
              })}
            </>
          )}
        </div>
      )}
    </div>
  );
}
