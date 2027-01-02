import { fireEvent, render, screen, waitFor } from '@testing-library/react';
import { createRef } from 'react';
import { afterEach, describe, expect, it, vi } from 'vitest';

import { ExternalLinkCard, type ExternalLinkTarget } from './ExternalLinkCard';

function setup(target: ExternalLinkTarget | null) {
  const boundsRef = createRef<HTMLDivElement>();
  const onDismiss = vi.fn();
  const onReturnFocus = vi.fn();
  const view = render(
    <div ref={boundsRef}>
      <ExternalLinkCard
        target={target}
        boundsRef={boundsRef}
        onDismiss={onDismiss}
        onReturnFocus={onReturnFocus}
      />
    </div>,
  );
  return { ...view, onDismiss, onReturnFocus };
}

describe('ExternalLinkCard', () => {
  afterEach(() => {
    vi.restoreAllMocks();
  });

  it('renders the full URL as plain text and copies the exact address on Copy Link', async () => {
    const writeText = vi.fn().mockResolvedValue(undefined);
    Object.defineProperty(navigator, 'clipboard', {
      configurable: true,
      value: { writeText },
    });

    const url = 'https://example.org/paper?x=<script>window.__extRan=1</script>';
    setup({ url, rect: { top: 80, left: 100, bottom: 96, right: 200 } });

    const card = screen.getByTestId('external-link-card');
    expect(card).toHaveAttribute('role', 'dialog');
    expect(card).toHaveAttribute('aria-label', 'External link');
    expect(screen.getByTestId('external-link-url').textContent).toBe(url);
    expect((window as unknown as { __extRan?: number }).__extRan).toBeUndefined();

    const copyBtn = screen.getByTestId('external-link-copy');
    await waitFor(() => expect(document.activeElement).toBe(copyBtn));
    fireEvent.click(copyBtn);

    await waitFor(() => expect(writeText).toHaveBeenCalledWith(url));
    await waitFor(() => expect(copyBtn).toHaveTextContent('Copied'));
    expect(screen.getByRole('status')).toHaveTextContent('Copied to clipboard');
  });

  it('labels mailto links as Email address and closes on Escape restoring trigger focus', async () => {
    const trigger = document.createElement('button');
    trigger.textContent = 'Email';
    document.body.append(trigger);
    try {
      const { onDismiss, onReturnFocus } = setup({
        url: 'mailto:author@example.org',
        rect: { top: 80, left: 100, bottom: 96, right: 160 },
        triggerElement: trigger,
      });

      expect(screen.getByTestId('external-link-card')).toHaveTextContent('Email address');
      const copyBtn = screen.getByTestId('external-link-copy');
      await waitFor(() => expect(document.activeElement).toBe(copyBtn));

      fireEvent.keyDown(copyBtn, { key: 'Escape' });
      expect(onDismiss).toHaveBeenCalledTimes(1);
      expect(document.activeElement).toBe(trigger);
      expect(onReturnFocus).not.toHaveBeenCalled();
    } finally {
      trigger.remove();
    }
  });

  it('falls back to onReturnFocus when closed with Escape and no triggerElement is provided', async () => {
    const { onDismiss, onReturnFocus } = setup({
      url: 'https://example.org',
      rect: { top: 80, left: 100, bottom: 96, right: 160 },
    });

    const copyBtn = screen.getByTestId('external-link-copy');
    await waitFor(() => expect(document.activeElement).toBe(copyBtn));

    fireEvent.keyDown(copyBtn, { key: 'Escape' });
    expect(onDismiss).toHaveBeenCalledTimes(1);
    expect(onReturnFocus).toHaveBeenCalledTimes(1);
  });

  it('uses restoreFocus on Escape and falls back to onReturnFocus when restoreFocus returns false', async () => {
    const restoreOk = vi.fn(() => true);
    const first = setup({
      url: 'https://example.org/second',
      rect: { top: 80, left: 100, bottom: 96, right: 160 },
      restoreFocus: restoreOk,
    });
    const firstCopyBtn = screen.getByTestId('external-link-copy');
    await waitFor(() => expect(document.activeElement).toBe(firstCopyBtn));

    fireEvent.keyDown(firstCopyBtn, { key: 'Escape' });
    expect(first.onDismiss).toHaveBeenCalledTimes(1);
    expect(restoreOk).toHaveBeenCalledTimes(1);
    expect(first.onReturnFocus).not.toHaveBeenCalled();
    first.unmount();

    const restoreUnloaded = vi.fn(() => false);
    const second = setup({
      url: 'https://example.org/unloaded',
      rect: { top: 80, left: 100, bottom: 96, right: 160 },
      restoreFocus: restoreUnloaded,
    });
    const secondCopyBtn = screen.getByTestId('external-link-copy');
    await waitFor(() => expect(document.activeElement).toBe(secondCopyBtn));

    fireEvent.keyDown(secondCopyBtn, { key: 'Escape' });
    expect(second.onDismiss).toHaveBeenCalledTimes(1);
    expect(restoreUnloaded).toHaveBeenCalledTimes(1);
    expect(second.onReturnFocus).toHaveBeenCalledTimes(1);
  });

  it('dismisses on outside pointerdown and outside scroll', () => {
    const { onDismiss } = setup({
      url: 'https://example.org',
      rect: { top: 80, left: 100, bottom: 96, right: 160 },
    });

    fireEvent.pointerDown(screen.getByTestId('external-link-url'));
    expect(onDismiss).not.toHaveBeenCalled();

    fireEvent.pointerDown(document.body);
    expect(onDismiss).toHaveBeenCalledTimes(1);

    fireEvent.scroll(window);
    expect(onDismiss).toHaveBeenCalledTimes(2);
  });
});
