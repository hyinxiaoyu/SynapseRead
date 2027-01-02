import { describe, expect, it } from 'vitest';

import {
  formatExternalLinkAriaLabel,
  resolvePdfExternalUrl,
  sanitizeExternalUrl,
} from './externalLinks';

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

describe('resolvePdfExternalUrl', () => {
  it('preserves the verbatim PDF URI when pdf.js normalized url resolves to the same address', () => {
    expect(resolvePdfExternalUrl('https://example.org/', 'https://EXAMPLE.org:443')).toBe(
      'https://EXAMPLE.org:443',
    );
    expect(
      resolvePdfExternalUrl(
        'http://example.org/Path?A=1#B',
        '  HTTP://EXAMPLE.ORG:80/Path?A=1#B  ',
      ),
    ).toBe('HTTP://EXAMPLE.ORG:80/Path?A=1#B');
    expect(resolvePdfExternalUrl('mailto:Author@EXAMPLE.org', 'mailto:Author@EXAMPLE.org')).toBe(
      'mailto:Author@EXAMPLE.org',
    );
  });

  it('falls back to the normalized url when unsafeUrl is scheme-less or differs canonically', () => {
    expect(resolvePdfExternalUrl('http://www.example.org/paper', 'www.example.org/paper')).toBe(
      'http://www.example.org/paper',
    );
    expect(resolvePdfExternalUrl('https://example.org/other', 'https://example.org/first')).toBe(
      'https://example.org/other',
    );
  });

  it('rejects missing or disallowed normalized URLs even if unsafeUrl is present', () => {
    expect(resolvePdfExternalUrl(undefined, 'https://example.org/only-unsafe')).toBeNull();
    expect(resolvePdfExternalUrl('javascript:alert(1)', 'javascript:alert(1)')).toBeNull();
    expect(resolvePdfExternalUrl('file:///etc/passwd', 'file:///etc/passwd')).toBeNull();
    expect(resolvePdfExternalUrl('ftp://example.org/a', 'ftp://example.org/a')).toBeNull();
  });
});
