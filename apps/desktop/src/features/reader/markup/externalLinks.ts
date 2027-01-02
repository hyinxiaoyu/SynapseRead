const ALLOWED_EXTERNAL_PROTOCOLS = new Set(['http:', 'https:', 'mailto:']);

function hasControlChar(value: string): boolean {
  for (let index = 0; index < value.length; index += 1) {
    const code = value.charCodeAt(index);
    if (code <= 0x1f || code === 0x7f) return true;
  }
  return false;
}

/**
 * Validates a document-supplied external link target (#236).
 *
 * Accepts only `http:`, `https:`, and `mailto:` URLs; rejects `javascript:`,
 * `file:`, `data:`, `blob:`, protocol-relative (`//`), control characters, and
 * malformed strings. Returns the trimmed URL string as written so copying puts
 * the exact address from the document onto the clipboard.
 */
export function sanitizeExternalUrl(raw: unknown): string | null {
  if (typeof raw !== 'string') return null;
  const trimmed = raw.trim();
  if (!trimmed || trimmed.startsWith('//') || hasControlChar(trimmed)) return null;
  try {
    const parsed = new URL(trimmed);
    if (!ALLOWED_EXTERNAL_PROTOCOLS.has(parsed.protocol)) return null;
    if (parsed.protocol === 'http:' || parsed.protocol === 'https:') {
      if (!parsed.hostname) return null;
    } else if (parsed.protocol === 'mailto:') {
      if (!parsed.pathname && !parsed.search) return null;
    }
    return trimmed;
  } catch {
    return null;
  }
}

/**
 * Builds an accessible name for an external link that always includes its full address.
 */
export function formatExternalLinkAriaLabel(url: string, visibleText?: string | null): string {
  const cleanLabel = (visibleText ?? '').replace(/\s+/g, ' ').trim();
  if (!cleanLabel) return `External link: ${url}`;
  if (cleanLabel.includes(url)) return cleanLabel;
  return `${cleanLabel} (${url})`;
}
