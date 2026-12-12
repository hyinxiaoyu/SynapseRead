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
  });

  it('recognizes missing files from pdf.js ResponseException and IPC errors', () => {
    const missingResponse = Object.assign(
      new Error('Unexpected server response (404) while retrieving PDF'),
      { name: 'ResponseException', status: 404, missing: true },
    );
    expect(describePdfOpenError(missingResponse)).toEqual({
      kind: 'missing-file',
      summary:
        'This PDF could not be found at its saved location. It may have been moved, renamed, or deleted.',
      technicalDetail: 'Unexpected server response (404) while retrieving PDF',
      canRelink: true,
    });

    expect(describePdfOpenError({ code: 'not_found', message: 'file missing' })).toMatchObject({
      kind: 'missing-file',
      canRelink: true,
      technicalDetail: 'file missing',
    });
  });

  it('explains unreadable I/O and non-404 response errors with relink enabled', () => {
    expect(describePdfOpenError({ code: 'io', message: 'permission denied' })).toMatchObject({
      kind: 'unreadable-file',
      canRelink: true,
      technicalDetail: 'permission denied',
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

  it('explains unsupported encryption errors clearly', () => {
    const unsupported = new Error('Unsupported security handler: FooDRM');
    unsupported.name = 'UnknownErrorException';
    expect(describePdfOpenError(unsupported)).toEqual({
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
  });
});
