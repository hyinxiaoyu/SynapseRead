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

const UNSUPPORTED_ENCRYPTION_RE =
  /\b(?:unknown encryption method|unsupported encryption algorithm|unsupported security handler|missing a cipher transform)\b/i;

const PARSER_CORRUPTION_RE =
  /\b(?:invalid pdf structure|the pdf file is empty|invalid root reference|bad xref)\b/i;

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

function errorDetails(error: unknown): string {
  if (
    typeof error === 'object' &&
    error !== null &&
    'details' in error &&
    typeof error.details === 'string'
  ) {
    return error.details;
  }
  return '';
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
 *
 * Structured transport/backend types and status codes take precedence so filenames
 * embedded in URLs (e.g. `encrypted-report.pdf`, `corruption-report.pdf`) cannot
 * misclassify a read failure as a PDF structure or encryption error.
 */
export function describePdfOpenError(error: unknown): PdfOpenErrorInfo {
  const name = errorName(error);
  const code = errorCode(error);
  const rawDetail = describeError(error).trim();
  const technicalDetail = rawDetail.length > 0 ? rawDetail : null;

  // 1. Structured missing-file and transport/read errors (never match URL text).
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

  // 2. Structured PDF parser exceptions (including worker FormatError wrapped in UnknownErrorException).
  const isParserException =
    name === 'InvalidPDFException' || name === 'FormatError' || name === 'UnknownErrorException';
  if (isParserException) {
    const parserDetails = errorDetails(error);
    const parserText = parserDetails ? `${rawDetail}\n${parserDetails}` : rawDetail;

    if (
      (name === 'FormatError' || name === 'UnknownErrorException') &&
      UNSUPPORTED_ENCRYPTION_RE.test(parserText)
    ) {
      return {
        kind: 'unsupported-encryption',
        summary: 'This PDF uses encryption that SynapseRead can’t open.',
        technicalDetail,
        canRelink: true,
      };
    }

    if (
      name === 'InvalidPDFException' ||
      name === 'FormatError' ||
      PARSER_CORRUPTION_RE.test(parserText) ||
      /^(?:FormatError|InvalidPDFException):/i.test(parserDetails.trim())
    ) {
      return {
        kind: 'invalid-pdf',
        summary: 'This file isn’t a readable PDF. It may be damaged or incomplete.',
        technicalDetail,
        canRelink: true,
      };
    }
  }

  return {
    kind: 'unknown',
    summary: 'SynapseRead couldn’t open this PDF.',
    technicalDetail,
    canRelink: false,
  };
}
