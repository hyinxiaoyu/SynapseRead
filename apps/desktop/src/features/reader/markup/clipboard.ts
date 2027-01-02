/**
 * Copies plain text to the system clipboard, falling back to a hidden readonly
 * textarea when the async Clipboard API is unavailable or denied.
 */
export async function copyPlainText(text: string): Promise<boolean> {
  try {
    if (typeof navigator !== 'undefined' && navigator.clipboard?.writeText) {
      await navigator.clipboard.writeText(text);
      return true;
    }
  } catch {
    // Fall back to execCommand when Clipboard API rejects or is unavailable.
  }
  if (typeof document.execCommand !== 'function') return false;
  const field = document.createElement('textarea');
  field.value = text;
  field.setAttribute('readonly', '');
  field.setAttribute('aria-hidden', 'true');
  field.setAttribute('data-synapse-copy-buffer', 'true');
  field.style.position = 'fixed';
  field.style.top = '0';
  field.style.left = '-9999px';
  field.style.opacity = '0';
  field.style.pointerEvents = 'none';
  const previousFocus =
    document.activeElement instanceof HTMLElement ? document.activeElement : null;
  document.body.append(field);
  try {
    field.focus({ preventScroll: true });
    field.select();
    field.setSelectionRange(0, text.length);
    return Boolean(document.execCommand('copy'));
  } catch {
    return false;
  } finally {
    field.remove();
    if (
      previousFocus &&
      previousFocus !== document.body &&
      previousFocus !== document.documentElement
    ) {
      previousFocus.focus({ preventScroll: true });
    }
  }
}
