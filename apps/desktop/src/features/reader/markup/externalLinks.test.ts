import { describe, expect, it } from 'vitest';

import { formatExternalLinkAriaLabel, sanitizeExternalUrl } from './externalLinks';

describe('sanitizeExternalUrl', () => {
  it('accepts http, https, and mailto URLs and preserves exact trimmed addresses', () => {
    expect(sanitizeExternalUrl('https://example.org/paper?id=1#sec-2')).toBe(
      'https://example.org/paper?id=1#sec-2',
    );
    expect(sanitizeExternalUrl('  http://example.org  ')).toBe('http://example.org');
    expect(sanitizeExternalUrl('HTTPS://Example.ORG/Path')).toBe('HTTPS://Example.ORG/Path');
    expect(sanitizeExternalUrl('mailto:author@example.org')).toBe('mailto:author@example.org');
    expect(sanitizeExternalUrl('mailto:author@example.org?subject=Paper')).toBe(
      'mailto:author@example.org?subject=Paper',
    );
  });

  it('rejects disallowed schemes, protocol-relative URLs, control chars, and invalid values', () => {
    for (const raw of [
      null,
      undefined,
      123,
      '',
      '   ',
      'javascript:alert(1)',
      'JAVASCRIPT:void(0)',
      'file:///etc/passwd',
      'data:text/html,<script>alert(1)</script>',
      'vbscript:msgbox(1)',
      'blob:https://example.org/123',
      'ftp://example.org/file.zip',
      'tel:+15551234567',
      '//cdn.example.org/script.js',
      'http://',
      'https://',
      'mailto:',
      'relative/chapter2.xhtml',
      '#footnote-1',
      'https://example.org/\nspoof',
      'https://example.org/\u0000bad',
    ]) {
      expect(sanitizeExternalUrl(raw), String(raw)).toBeNull();
    }
  });
});

describe('formatExternalLinkAriaLabel', () => {
  it('always includes the full URL without duplicating it', () => {
    expect(formatExternalLinkAriaLabel('https://example.org/paper', 'here')).toBe(
      'here (https://example.org/paper)',
    );
    expect(formatExternalLinkAriaLabel('https://example.org/paper', '  dataset\n  link  ')).toBe(
      'dataset link (https://example.org/paper)',
    );
    expect(
      formatExternalLinkAriaLabel('https://example.org/paper', 'https://example.org/paper'),
    ).toBe('https://example.org/paper');
    expect(formatExternalLinkAriaLabel('https://example.org/paper', '')).toBe(
      'External link: https://example.org/paper',
    );
    expect(formatExternalLinkAriaLabel('mailto:a@b.org')).toBe('External link: mailto:a@b.org');
  });
});
