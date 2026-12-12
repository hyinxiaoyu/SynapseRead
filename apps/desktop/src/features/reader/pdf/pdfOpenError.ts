import { describeError } from '@/lib/utils';

export type PdfOpenErrorKind =
  'invalid-pdf' | 'missing-file' | 'unreadable-file' | 'unsupported-encryption' | 'unknown';

export interface PdfOpenErrorInfo {
  kind: PdfOpenErrorKind;
  /** Plain-language message shown directly to the reader. */
  summary: string;
  /** Underlying technical error message, kept secondary. */
  technicalDetail: string | null;
  /** True when relinking to another file on disk can recover from this error. */
  canRelink: boolean;
}

function errorName(error: unknown): string {
  if (error instanceof Error) return error.name;
  if (typeof error === 'object' && error !== null && 'name' in error) {
    return String(error.name);
  }
  return '';
}

function errorCode(error: unknown): string | null {
  if (
    typeof error === 'object' &&
    error !== null &&
    'code' in error &&
    typeof error.code === 'string'
  ) {
    return error.code;
  }
  return null;
}

function isMissingResponse(error: unknown): boolean {
  if (typeof error !== 'object' || error === null) return false;
  if ('missing' in error && error.missing === true) return true;
  if ('status' in error && error.status === 404) return true;
  return false;
}

/**
 * Translates pdf.js and file-loading exceptions into plain-language guidance while
 * preserving the raw error message as a secondary technical detail (#201).
 */
export function describePdfOpenError(error: unknown): PdfOpenErrorInfo {
  const name = errorName(error);
  const code = errorCode(error);
  const rawDetail = describeError(error).trim();
  const technicalDetail = rawDetail.length > 0 ? rawDetail : null;

  if (
    name === 'MissingPDFException' ||
    (name === 'ResponseException' && isMissingResponse(error)) ||
    code === 'not_found' ||
    code === 'source_changed'
  ) {
    return {
      kind: 'missing-file',
      summary:
        'This PDF could not be found at its saved location. It may have been moved, renamed, or deleted.',
      technicalDetail,
      canRelink: true,
    };
  }

  if (
    name === 'InvalidPDFException' ||
    name === 'FormatError' ||
    /invalid pdf|pdf file is empty|not a valid pdf|corrupt/i.test(rawDetail)
  ) {
    return {
      kind: 'invalid-pdf',
      summary: 'This file isn’t a readable PDF. It may be damaged or incomplete.',
      technicalDetail,
      canRelink: true,
    };
  }

  if (/encrypt|security handler|cipher/i.test(rawDetail)) {
    return {
      kind: 'unsupported-encryption',
      summary: 'This PDF uses encryption that SynapseRead can’t open.',
      technicalDetail,
      canRelink: true,
    };
  }

  if (
    name === 'ResponseException' ||
    name === 'UnexpectedResponseException' ||
    code === 'io' ||
    code === 'is_directory' ||
    code === 'unsupported_format'
  ) {
    return {
      kind: 'unreadable-file',
      summary:
        'This PDF file could not be read. Check that the file is accessible, or relink to another copy.',
      technicalDetail,
      canRelink: true,
    };
  }

  return {
    kind: 'unknown',
    summary: 'SynapseRead couldn’t open this PDF.',
    technicalDetail,
    canRelink: false,
  };
}
