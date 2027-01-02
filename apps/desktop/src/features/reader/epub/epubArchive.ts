import { describeError } from '@/lib/utils';

export type EpubOpenErrorKind =
  'drm' | 'invalid-epub' | 'missing-file' | 'unreadable-file' | 'unknown';

export interface EpubOpenErrorInfo {
  kind: EpubOpenErrorKind;
  /** Plain-language message shown directly to the reader. */
  summary: string;
  /** Underlying technical error message, kept secondary. */
  technicalDetail: string | null;
  /** True when relinking to another file on disk can recover from this error. */
  canRelink: boolean;
}

export class EpubOpenError extends Error {
  readonly kind: EpubOpenErrorKind;
  readonly technicalDetail: string | null;

  constructor(kind: EpubOpenErrorKind, message: string, technicalDetail?: string | null) {
    super(message);
    this.name = 'EpubOpenError';
    this.kind = kind;
    this.technicalDetail = technicalDetail ?? null;
  }
}

/** Font obfuscation algorithms permitted in DRM-free EPUBs (#237). */
const FONT_OBFUSCATION_ALGORITHMS = new Set([
  'http://www.idpf.org/2008/embedding',
  'http://ns.adobe.com/pdf/enc#rc',
]);

/** Archive entries whose presence unconditionally identifies a DRM scheme (#237). */
const DRM_INDICATOR_PATHS = new Set([
  'meta-inf/rights.xml',
  'meta-inf/sinf.xml',
  'meta-inf/license.lcpl',
]);

const EOCD_SIGNATURE = 0x06054b50;
const CENTRAL_DIR_SIGNATURE = 0x02014b50;
const LOCAL_FILE_SIGNATURE = 0x04034b50;
const ZIP64_EOCD_LOCATOR_SIGNATURE = 0x07064b50;
const ZIP64_EOCD_SIGNATURE = 0x06064b50;
const MAX_EOCD_COMMENT = 65535;
const MAX_ARCHIVE_ENTRIES = 65536;
const MAX_METADATA_XML_BYTES = 4 * 1024 * 1024;
const DEFAULT_OPEN_TIMEOUT_MS = 15_000;

interface ZipEntry {
  name: string;
  normalizedName: string;
  compressionMethod: number;
  compressedSize: number;
  uncompressedSize: number;
  localHeaderOffset: number;
}

function normalizeZipPath(raw: string): string {
  return raw.replaceAll('\\', '/').replace(/^\/+/, '').toLowerCase();
}

function readUint64LeAsNumber(view: DataView, offset: number): number | null {
  const low = view.getUint32(offset, true);
  const high = view.getUint32(offset + 4, true);
  if (high > 0x1fffff) return null;
  return high * 0x100000000 + low;
}

function parseZipDirectory(bytes: Uint8Array): ZipEntry[] {
  if (bytes.byteLength < 22) {
    throw new EpubOpenError(
      'invalid-epub',
      "This file isn't a readable EPUB. It may be damaged or incomplete.",
      'EPUB archive is truncated or empty.',
    );
  }
  const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  const minOffset = Math.max(0, bytes.byteLength - 22 - MAX_EOCD_COMMENT);
  let eocdOffset = -1;
  for (let pos = bytes.byteLength - 22; pos >= minOffset; pos -= 1) {
    if (view.getUint32(pos, true) !== EOCD_SIGNATURE) continue;
    const commentLength = view.getUint16(pos + 20, true);
    if (pos + 22 + commentLength === bytes.byteLength) {
      eocdOffset = pos;
      break;
    }
  }
  if (eocdOffset < 0) {
    throw new EpubOpenError(
      'invalid-epub',
      "This file isn't a readable EPUB. It may be damaged or incomplete.",
      'ZIP end-of-central-directory record not found.',
    );
  }

  let entryCount = view.getUint16(eocdOffset + 10, true);
  let cdSize = view.getUint32(eocdOffset + 12, true);
  let cdOffset = view.getUint32(eocdOffset + 16, true);

  if (
    (entryCount === 0xffff || cdSize === 0xffffffff || cdOffset === 0xffffffff) &&
    eocdOffset >= 20 &&
    view.getUint32(eocdOffset - 20, true) === ZIP64_EOCD_LOCATOR_SIGNATURE
  ) {
    const zip64Offset = readUint64LeAsNumber(view, eocdOffset - 12);
    if (
      zip64Offset === null ||
      zip64Offset + 56 > bytes.byteLength ||
      view.getUint32(zip64Offset, true) !== ZIP64_EOCD_SIGNATURE
    ) {
      throw new EpubOpenError(
        'invalid-epub',
        "This file isn't a readable EPUB. It may be damaged or incomplete.",
        'Invalid ZIP64 central directory header.',
      );
    }
    const z64Entries = readUint64LeAsNumber(view, zip64Offset + 32);
    const z64Size = readUint64LeAsNumber(view, zip64Offset + 40);
    const z64CdOffset = readUint64LeAsNumber(view, zip64Offset + 48);
    if (z64Entries === null || z64Size === null || z64CdOffset === null) {
      throw new EpubOpenError(
        'invalid-epub',
        "This file isn't a readable EPUB. It may be damaged or incomplete.",
        'ZIP64 central directory dimensions exceed safe integer range.',
      );
    }
    entryCount = z64Entries;
    cdSize = z64Size;
    cdOffset = z64CdOffset;
  }

  if (
    entryCount === 0 ||
    entryCount > MAX_ARCHIVE_ENTRIES ||
    cdOffset + cdSize > eocdOffset ||
    cdOffset < 0
  ) {
    throw new EpubOpenError(
      'invalid-epub',
      "This file isn't a readable EPUB. It may be damaged or incomplete.",
      'ZIP central directory is out of bounds or empty.',
    );
  }

  const decoder = new TextDecoder('utf-8', { fatal: false });
  const entries: ZipEntry[] = [];
  let cursor = cdOffset;
  const cdEnd = cdOffset + cdSize;

  for (let i = 0; i < entryCount; i += 1) {
    if (cursor + 46 > cdEnd || view.getUint32(cursor, true) !== CENTRAL_DIR_SIGNATURE) {
      throw new EpubOpenError(
        'invalid-epub',
        "This file isn't a readable EPUB. It may be damaged or incomplete.",
        'Corrupt ZIP central directory entry.',
      );
    }
    const compressionMethod = view.getUint16(cursor + 10, true);
    const compressedSize = view.getUint32(cursor + 20, true);
    const uncompressedSize = view.getUint32(cursor + 24, true);
    const fileNameLen = view.getUint16(cursor + 28, true);
    const extraLen = view.getUint16(cursor + 30, true);
    const commentLen = view.getUint16(cursor + 32, true);
    const localHeaderOffset = view.getUint32(cursor + 42, true);
    const nameStart = cursor + 46;
    const nameEnd = nameStart + fileNameLen;
    if (nameEnd + extraLen + commentLen > cdEnd) {
      throw new EpubOpenError(
        'invalid-epub',
        "This file isn't a readable EPUB. It may be damaged or incomplete.",
        'ZIP central directory entry exceeds bounds.',
      );
    }
    const name = decoder.decode(bytes.subarray(nameStart, nameEnd));
    entries.push({
      name,
      normalizedName: normalizeZipPath(name),
      compressionMethod,
      compressedSize,
      uncompressedSize,
      localHeaderOffset,
    });
    cursor = nameEnd + extraLen + commentLen;
  }

  return entries;
}

async function inflateRaw(compressed: Uint8Array): Promise<Uint8Array> {
  if (typeof DecompressionStream !== 'function') {
    throw new Error('DecompressionStream is unavailable.');
  }
  const stream = new DecompressionStream('deflate-raw');
  const writer = stream.writable.getWriter();
  const copy = new Uint8Array(compressed.byteLength);
  copy.set(compressed);
  const writePromise = writer.write(copy).then(() => writer.close());
  const chunks: Uint8Array[] = [];
  const reader = stream.readable.getReader();
  let total = 0;
  try {
    for (;;) {
      const { value, done } = await reader.read();
      if (done) break;
      total += value.byteLength;
      if (total > MAX_METADATA_XML_BYTES) {
        await reader.cancel();
        throw new Error('EPUB metadata XML exceeds size limit.');
      }
      chunks.push(value);
    }
    await writePromise;
  } finally {
    reader.releaseLock();
  }
  const output = new Uint8Array(total);
  let offset = 0;
  for (const chunk of chunks) {
    output.set(chunk, offset);
    offset += chunk.byteLength;
  }
  return output;
}

async function readZipEntryText(bytes: Uint8Array, entry: ZipEntry): Promise<string> {
  if (entry.uncompressedSize > MAX_METADATA_XML_BYTES) {
    throw new EpubOpenError(
      'invalid-epub',
      "This file isn't a readable EPUB. It may be damaged or incomplete.",
      `Archive entry ${entry.name} is unexpectedly large.`,
    );
  }
  const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  const local = entry.localHeaderOffset;
  if (local + 30 > bytes.byteLength || view.getUint32(local, true) !== LOCAL_FILE_SIGNATURE) {
    throw new EpubOpenError(
      'invalid-epub',
      "This file isn't a readable EPUB. It may be damaged or incomplete.",
      `Invalid local header for ${entry.name}.`,
    );
  }
  const localNameLen = view.getUint16(local + 26, true);
  const localExtraLen = view.getUint16(local + 28, true);
  const dataStart = local + 30 + localNameLen + localExtraLen;
  const dataEnd = dataStart + entry.compressedSize;
  if (dataEnd > bytes.byteLength) {
    throw new EpubOpenError(
      'invalid-epub',
      "This file isn't a readable EPUB. It may be damaged or incomplete.",
      `Compressed data for ${entry.name} is truncated.`,
    );
  }
  const payload = bytes.subarray(dataStart, dataEnd);
  let rawBytes: Uint8Array;
  if (entry.compressionMethod === 0) {
    rawBytes = payload;
  } else if (entry.compressionMethod === 8) {
    try {
      rawBytes = await inflateRaw(payload);
    } catch (cause) {
      throw new EpubOpenError(
        'invalid-epub',
        "This file isn't a readable EPUB. It may be damaged or incomplete.",
        `Could not decompress ${entry.name}: ${describeError(cause)}`,
      );
    }
  } else {
    throw new EpubOpenError(
      'invalid-epub',
      "This file isn't a readable EPUB. It may be damaged or incomplete.",
      `Unsupported ZIP compression method ${entry.compressionMethod} for ${entry.name}.`,
    );
  }
  return new TextDecoder('utf-8', { fatal: false }).decode(rawBytes);
}

/**
 * Inspects `META-INF/encryption.xml` to distinguish DRM content encryption from
 * standard DRM-free font obfuscation (IDPF / Adobe font mangling, #237).
 */
export function hasDrmEncryptionXml(xml: string): boolean {
  const trimmed = xml.trim();
  if (!trimmed) return false;
  if (typeof DOMParser !== 'undefined') {
    const doc = new DOMParser().parseFromString(trimmed, 'application/xml');
    if (doc.querySelector('parsererror') === null) {
      const encryptedNodes = Array.from(doc.getElementsByTagName('*')).filter(
        (el) => el.localName.toLowerCase() === 'encrypteddata',
      );
      for (const encrypted of encryptedNodes) {
        const methodEl = Array.from(encrypted.getElementsByTagName('*')).find(
          (el) => el.localName.toLowerCase() === 'encryptionmethod',
        );
        const algorithm = methodEl?.getAttribute('Algorithm')?.trim().toLowerCase() ?? '';
        if (FONT_OBFUSCATION_ALGORITHMS.has(algorithm)) {
          continue;
        }
        return true;
      }
      return false;
    }
  }
  // Fallback when DOMParser is unavailable or XML has non-fatal quirks.
  const blocks = trimmed.match(/<(?:\w+:)?EncryptedData\b[\s\S]*?<\/(?:\w+:)?EncryptedData>/gi);
  if (!blocks) return false;
  for (const block of blocks) {
    const algMatch = /<(?:\w+:)?EncryptionMethod\b[^>]*\bAlgorithm\s*=\s*["']([^"']+)["']/i.exec(
      block,
    );
    const algorithm = (algMatch?.[1] ?? '').trim().toLowerCase();
    if (FONT_OBFUSCATION_ALGORITHMS.has(algorithm)) continue;
    return true;
  }
  return false;
}

/**
 * Validates that `buffer` is a structurally intact, DRM-free EPUB archive before
 * handing it to epub.js (#237).
 */
export async function inspectEpubArchive(buffer: ArrayBuffer): Promise<void> {
  const bytes = new Uint8Array(buffer);
  const entries = parseZipDirectory(bytes);

  const byPath = new Map<string, ZipEntry>();
  for (const entry of entries) {
    byPath.set(entry.normalizedName, entry);
  }

  const containerEntry = byPath.get('meta-inf/container.xml');
  if (!containerEntry) {
    throw new EpubOpenError(
      'invalid-epub',
      "This file isn't a readable EPUB. It may be damaged or incomplete.",
      'Missing META-INF/container.xml in EPUB archive.',
    );
  }

  const containerXml = await readZipEntryText(bytes, containerEntry);
  if (!/rootfile\b/i.test(containerXml) || !/full-path\s*=/i.test(containerXml)) {
    throw new EpubOpenError(
      'invalid-epub',
      "This file isn't a readable EPUB. It may be damaged or incomplete.",
      'META-INF/container.xml does not declare a valid package rootfile.',
    );
  }

  for (const drmPath of DRM_INDICATOR_PATHS) {
    if (byPath.has(drmPath)) {
      throw new EpubOpenError(
        'drm',
        'This book is protected by DRM, and SynapseRead can only open DRM-free EPUBs.',
        `Detected DRM metadata file: ${byPath.get(drmPath)?.name ?? drmPath}.`,
      );
    }
  }

  const encryptionEntry = byPath.get('meta-inf/encryption.xml');
  if (encryptionEntry) {
    const encryptionXml = await readZipEntryText(bytes, encryptionEntry);
    if (hasDrmEncryptionXml(encryptionXml)) {
      throw new EpubOpenError(
        'drm',
        'This book is protected by DRM, and SynapseRead can only open DRM-free EPUBs.',
        'META-INF/encryption.xml declares encrypted content documents.',
      );
    }
  }
}

interface ReadyRaceBook {
  ready: Promise<unknown>;
  opened?: Promise<unknown>;
  on?: (event: string, listener: (err: unknown) => void) => void;
  off?: (event: string, listener: (err: unknown) => void) => void;
}

/**
 * Awaits `book.ready` while also catching `book.opened` rejections, `openFailed`
 * events (which epub.js emits without rejecting `ready`), and a timeout backstop (#237).
 */
export async function awaitEpubBookReady(
  book: ReadyRaceBook,
  timeoutMs = DEFAULT_OPEN_TIMEOUT_MS,
): Promise<void> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  let onOpenFailed: ((err: unknown) => void) | undefined;

  try {
    await new Promise<void>((resolve, reject) => {
      let settled = false;
      const finishResolve = () => {
        if (settled) return;
        settled = true;
        resolve();
      };
      const finishReject = (cause: unknown) => {
        if (settled) return;
        settled = true;
        if (cause instanceof EpubOpenError) {
          reject(cause);
          return;
        }
        const detail = describeError(cause).trim() || null;
        reject(
          new EpubOpenError(
            'invalid-epub',
            "This file isn't a readable EPUB. It may be damaged or incomplete.",
            detail,
          ),
        );
      };

      onOpenFailed = (err: unknown) => {
        finishReject(err ?? new Error('epub.js emitted openFailed'));
      };
      book.on?.('openFailed', onOpenFailed);

      if (book.opened && typeof book.opened.then === 'function') {
        book.opened.catch(finishReject);
      }

      timer = setTimeout(() => {
        finishReject(
          new EpubOpenError(
            'invalid-epub',
            "This file isn't a readable EPUB. It may be damaged or incomplete.",
            `Timed out waiting for EPUB archive to open (${timeoutMs} ms).`,
          ),
        );
      }, timeoutMs);

      Promise.resolve(book.ready).then(finishResolve, finishReject);
    });
  } finally {
    if (timer !== undefined) clearTimeout(timer);
    if (onOpenFailed) book.off?.('openFailed', onOpenFailed);
  }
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

/**
 * Translates EPUB opening and file-loading errors into plain-language guidance
 * consistent with `describePdfOpenError` (#237).
 */
export function describeEpubOpenError(error: unknown): EpubOpenErrorInfo {
  if (error instanceof EpubOpenError) {
    return {
      kind: error.kind,
      summary: error.message,
      technicalDetail: error.technicalDetail,
      canRelink: true,
    };
  }

  const code = errorCode(error);
  const rawDetail = describeError(error).trim();
  const technicalDetail = rawDetail.length > 0 ? rawDetail : null;

  if (code === 'not_found' || code === 'source_changed') {
    return {
      kind: 'missing-file',
      summary:
        'This EPUB could not be found at its saved location. It may have been moved, renamed, or deleted.',
      technicalDetail,
      canRelink: true,
    };
  }

  if (code === 'io' || code === 'is_directory' || code === 'unsupported_format') {
    return {
      kind: 'unreadable-file',
      summary:
        'This EPUB file could not be read. Check that the file is accessible, or relink to another copy.',
      technicalDetail,
      canRelink: true,
    };
  }

  return {
    kind: 'invalid-epub',
    summary: "This file isn't a readable EPUB. It may be damaged or incomplete.",
    technicalDetail,
    canRelink: true,
  };
}
