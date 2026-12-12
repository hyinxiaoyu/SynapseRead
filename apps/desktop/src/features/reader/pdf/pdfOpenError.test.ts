import { describe, expect, it } from 'vitest';

import { describePdfOpenError } from './pdfOpenError';

describe('describePdfOpenError', () => {
  it('explains invalid and empty PDFs in plain words and allows relinking', () => {
    const invalid = new Error('Invalid PDF structure.');
    invalid.name = 'InvalidPDFException';
    expect(describePdfOpenError(invalid)).toEqual({
      kind: 'invalid-pdf',
      summary: 'This file isn’t a readable PDF. It may be damaged or incomplete.',
      technicalDetail: 'Invalid PDF structure.',
      canRelink: true,
    });

    const empty = new Error('The PDF file is empty, i.e. its size is zero bytes.');
    empty.name = 'InvalidPDFException';
    expect(describePdfOpenError(empty).kind).toBe('invalid-pdf');

    const wrappedFormatError = Object.assign(new Error('Invalid XRef table'), {
      name: 'UnknownErrorException',
      details: 'FormatError: Invalid XRef table',
    });
    expect(describePdfOpenError(wrappedFormatError)).toMatchObject({
      kind: 'invalid-pdf',
      canRelink: true,
      technicalDetail: 'Invalid XRef table',
    });
  });

  it('classifies HTTP 403 ResponseExceptions consistently regardless of filename keywords (#201)', () => {
    const urls = [
      'http://asset.localhost/files/report.pdf',
      'http://asset.localhost/files/encrypted-report.pdf',
      'http://asset.localhost/files/corruption-report.pdf',
    ];

    for (const url of urls) {
      const message = `Unexpected server response (403) while retrieving PDF "${url}".`;
      const responseError = Object.assign(new Error(message), {
        name: 'ResponseException',
        status: 403,
        missing: false,
      });
      expect(describePdfOpenError(responseError)).toEqual({
        kind: 'unreadable-file',
        summary:
          'This PDF file could not be read. Check that the file is accessible, or relink to another copy.',
        technicalDetail: message,
        canRelink: true,
      });
    }
  });

  it('recognizes missing files from pdf.js ResponseException and IPC errors even when paths contain keywords', () => {
    const missingResponse = Object.assign(
      new Error(
        'Unexpected server response (404) while retrieving PDF "http://asset.localhost/encrypted-corruption.pdf".',
      ),
      { name: 'ResponseException', status: 404, missing: true },
    );
    expect(describePdfOpenError(missingResponse)).toEqual({
      kind: 'missing-file',
      summary:
        'This PDF could not be found at its saved location. It may have been moved, renamed, or deleted.',
      technicalDetail:
        'Unexpected server response (404) while retrieving PDF "http://asset.localhost/encrypted-corruption.pdf".',
      canRelink: true,
    });

    expect(
      describePdfOpenError({ code: 'not_found', message: '/docs/encrypted-report.pdf missing' }),
    ).toMatchObject({
      kind: 'missing-file',
      canRelink: true,
      technicalDetail: '/docs/encrypted-report.pdf missing',
    });
  });

  it('explains unreadable I/O and non-404 response errors with relink enabled', () => {
    expect(
      describePdfOpenError({
        code: 'io',
        message: 'permission denied reading /docs/corruption-report.pdf',
      }),
    ).toMatchObject({
      kind: 'unreadable-file',
      canRelink: true,
      technicalDetail: 'permission denied reading /docs/corruption-report.pdf',
    });

    const serverError = Object.assign(new Error('Unexpected server response (500)'), {
      name: 'ResponseException',
      status: 500,
      missing: false,
    });
    expect(describePdfOpenError(serverError)).toMatchObject({
      kind: 'unreadable-file',
      canRelink: true,
    });
  });

  it('explains unsupported encryption parser errors clearly', () => {
    const unknownMethod = Object.assign(new Error('unknown encryption method'), {
      name: 'UnknownErrorException',
      details: 'FormatError: unknown encryption method',
    });
    expect(describePdfOpenError(unknownMethod)).toEqual({
      kind: 'unsupported-encryption',
      summary: 'This PDF uses encryption that SynapseRead can’t open.',
      technicalDetail: 'unknown encryption method',
      canRelink: true,
    });

    const unsupportedAlgorithm = Object.assign(new Error('unsupported encryption algorithm'), {
      name: 'FormatError',
    });
    expect(describePdfOpenError(unsupportedAlgorithm).kind).toBe('unsupported-encryption');

    const unsupportedHandler = Object.assign(new Error('Unsupported security handler: FooDRM'), {
      name: 'UnknownErrorException',
    });
    expect(describePdfOpenError(unsupportedHandler)).toEqual({
      kind: 'unsupported-encryption',
      summary: 'This PDF uses encryption that SynapseRead can’t open.',
      technicalDetail: 'Unsupported security handler: FooDRM',
      canRelink: true,
    });
  });

  it('falls back to a generic plain-language message without relink for unknown errors', () => {
    expect(describePdfOpenError(new Error('Worker crashed unexpectedly'))).toEqual({
      kind: 'unknown',
      summary: 'SynapseRead couldn’t open this PDF.',
      technicalDetail: 'Worker crashed unexpectedly',
      canRelink: false,
    });

    expect(
      describePdfOpenError(new Error('Unexpected failure while opening encrypted-corruption.pdf')),
    ).toEqual({
      kind: 'unknown',
      summary: 'SynapseRead couldn’t open this PDF.',
      technicalDetail: 'Unexpected failure while opening encrypted-corruption.pdf',
      canRelink: false,
    });
  });
});
