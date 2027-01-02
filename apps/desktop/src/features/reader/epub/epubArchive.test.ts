import { deflateRawSync } from 'node:zlib';

import { describe, expect, it, vi } from 'vitest';

import {
  awaitEpubBookReady,
  describeEpubOpenError,
  EpubOpenError,
  hasDrmEncryptionXml,
  inspectEpubArchive,
} from './epubArchive';

function buildZip(
  entries: readonly { name: string; content: string | Uint8Array; compress?: boolean }[],
): ArrayBuffer {
  const encoder = new TextEncoder();
  const parts: Uint8Array[] = [];
  const central: Uint8Array[] = [];
  let offset = 0;

  for (const entry of entries) {
    const nameBytes = encoder.encode(entry.name);
    const raw = typeof entry.content === 'string' ? encoder.encode(entry.content) : entry.content;
    const method = entry.compress ? 8 : 0;
    const data = entry.compress ? new Uint8Array(deflateRawSync(raw)) : raw;

    const local = new Uint8Array(30 + nameBytes.length);
    const lv = new DataView(local.buffer);
    lv.setUint32(0, 0x04034b50, true);
    lv.setUint16(4, 20, true);
    lv.setUint16(8, method, true);
    lv.setUint32(18, data.length, true);
    lv.setUint32(22, raw.length, true);
    lv.setUint16(26, nameBytes.length, true);
    local.set(nameBytes, 30);
    parts.push(local, data);

    const cd = new Uint8Array(46 + nameBytes.length);
    const cv = new DataView(cd.buffer);
    cv.setUint32(0, 0x02014b50, true);
    cv.setUint16(4, 20, true);
    cv.setUint16(6, 20, true);
    cv.setUint16(10, method, true);
    cv.setUint32(20, data.length, true);
    cv.setUint32(24, raw.length, true);
    cv.setUint16(28, nameBytes.length, true);
    cv.setUint32(42, offset, true);
    cd.set(nameBytes, 46);
    central.push(cd);

    offset += local.length + data.length;
  }

  const cdStart = offset;
  let cdSize = 0;
  for (const cd of central) {
    parts.push(cd);
    cdSize += cd.length;
  }
  const eocd = new Uint8Array(22);
  const ev = new DataView(eocd.buffer);
  ev.setUint32(0, 0x06054b50, true);
  ev.setUint16(8, entries.length, true);
  ev.setUint16(10, entries.length, true);
  ev.setUint32(12, cdSize, true);
  ev.setUint32(16, cdStart, true);
  parts.push(eocd);

  const total = parts.reduce((sum, p) => sum + p.length, 0);
  const out = new Uint8Array(total);
  let pos = 0;
  for (const p of parts) {
    out.set(p, pos);
    pos += p.length;
  }
  return out.buffer;
}

const VALID_CONTAINER =
  '<?xml version="1.0"?><container version="1.0" xmlns="urn:oasis:names:tc:opendocument:xmlns:container"><rootfiles><rootfile full-path="OEBPS/content.opf" media-type="application/oebps-package+xml"/></rootfiles></container>';

describe('epubArchive (#237)', () => {
  it('accepts a valid DRM-free EPUB archive (stored and deflated)', async () => {
    const stored = buildZip([
      { name: 'mimetype', content: 'application/epub+zip' },
      { name: 'META-INF/container.xml', content: VALID_CONTAINER },
    ]);
    await expect(inspectEpubArchive(stored)).resolves.toBeUndefined();

    const deflated = buildZip([
      { name: 'mimetype', content: 'application/epub+zip' },
      { name: 'META-INF/container.xml', content: VALID_CONTAINER, compress: true },
    ]);
    await expect(inspectEpubArchive(deflated)).resolves.toBeUndefined();
  });

  it('rejects random bytes, empty buffers, truncated ZIPs, and ZIPs missing container.xml', async () => {
    const randomBytes = new Uint8Array(4000);
    for (let i = 0; i < randomBytes.length; i += 1) randomBytes[i] = (i * 73) & 0xff;

    await expect(inspectEpubArchive(new ArrayBuffer(0))).rejects.toMatchObject({
      name: 'EpubOpenError',
      kind: 'invalid-epub',
    });
    await expect(inspectEpubArchive(randomBytes.buffer)).rejects.toMatchObject({
      name: 'EpubOpenError',
      kind: 'invalid-epub',
    });

    const valid = new Uint8Array(
      buildZip([
        { name: 'mimetype', content: 'application/epub+zip' },
        { name: 'META-INF/container.xml', content: VALID_CONTAINER },
      ]),
    );
    const truncated = valid.slice(0, Math.floor(valid.length / 2)).buffer;
    await expect(inspectEpubArchive(truncated)).rejects.toMatchObject({
      name: 'EpubOpenError',
      kind: 'invalid-epub',
    });

    const missingContainer = buildZip([{ name: 'mimetype', content: 'application/epub+zip' }]);
    await expect(inspectEpubArchive(missingContainer)).rejects.toMatchObject({
      name: 'EpubOpenError',
      kind: 'invalid-epub',
    });
  });

  it('detects DRM indicator files (Adobe rights.xml, Apple sinf.xml, Readium license.lcpl)', async () => {
    for (const drmFile of ['META-INF/rights.xml', 'META-INF/sinf.xml', 'META-INF/license.lcpl']) {
      const archive = buildZip([
        { name: 'mimetype', content: 'application/epub+zip' },
        { name: 'META-INF/container.xml', content: VALID_CONTAINER },
        { name: drmFile, content: '<drm/>' },
      ]);
      await expect(inspectEpubArchive(archive)).rejects.toMatchObject({
        name: 'EpubOpenError',
        kind: 'drm',
        message: 'This book is protected by DRM, and SynapseRead can only open DRM-free EPUBs.',
      });
    }
  });

  it('detects encrypted content documents in META-INF/encryption.xml while allowing font obfuscation', async () => {
    const drmEncryptionXml = `<?xml version="1.0" encoding="UTF-8"?>
<encryption xmlns="urn:oasis:names:tc:opendocument:xmlns:container"
            xmlns:enc="http://www.w3.org/2001/04/xmlenc#">
  <enc:EncryptedData>
    <enc:EncryptionMethod Algorithm="http://www.w3.org/2001/04/xmlenc#aes128-cbc"/>
    <enc:CipherData><enc:CipherReference URI="OEBPS/chapter1.xhtml"/></enc:CipherData>
  </enc:EncryptedData>
</encryption>`;

    expect(hasDrmEncryptionXml(drmEncryptionXml)).toBe(true);

    const drmArchive = buildZip([
      { name: 'mimetype', content: 'application/epub+zip' },
      { name: 'META-INF/container.xml', content: VALID_CONTAINER },
      { name: 'META-INF/encryption.xml', content: drmEncryptionXml, compress: true },
    ]);
    await expect(inspectEpubArchive(drmArchive)).rejects.toMatchObject({
      name: 'EpubOpenError',
      kind: 'drm',
    });

    // DRM-free books routinely obfuscate embedded fonts with IDPF or Adobe algorithms.
    const fontObfuscationXml = `<?xml version="1.0" encoding="UTF-8"?>
<encryption xmlns="urn:oasis:names:tc:opendocument:xmlns:container"
            xmlns:enc="http://www.w3.org/2001/04/xmlenc#">
  <enc:EncryptedData>
    <enc:EncryptionMethod Algorithm="http://www.idpf.org/2008/embedding"/>
    <enc:CipherData><enc:CipherReference URI="OEBPS/fonts/serif.otf"/></enc:CipherData>
  </enc:EncryptedData>
  <enc:EncryptedData>
    <enc:EncryptionMethod Algorithm="http://ns.adobe.com/pdf/enc#RC"/>
    <enc:CipherData><enc:CipherReference URI="OEBPS/fonts/italic.ttf"/></enc:CipherData>
  </enc:EncryptedData>
</encryption>`;

    expect(hasDrmEncryptionXml(fontObfuscationXml)).toBe(false);

    const fontArchive = buildZip([
      { name: 'mimetype', content: 'application/epub+zip' },
      { name: 'META-INF/container.xml', content: VALID_CONTAINER },
      { name: 'META-INF/encryption.xml', content: fontObfuscationXml, compress: true },
    ]);
    await expect(inspectEpubArchive(fontArchive)).resolves.toBeUndefined();
  });

  it('rejects awaitEpubBookReady on openFailed event, book.opened rejection, or timeout even if book.ready never settles', async () => {
    const never = new Promise<void>(() => undefined);

    // 1. openFailed event (epub.js emits this without rejecting book.ready)
    let listener: ((err: unknown) => void) | undefined;
    const off = vi.fn();
    const openFailedPromise = awaitEpubBookReady(
      {
        ready: never,
        on: (event, cb) => {
          if (event === 'openFailed') listener = cb;
        },
        off,
      },
      5000,
    );
    listener?.(new Error('Corrupt ZIP stream'));
    await expect(openFailedPromise).rejects.toMatchObject({
      name: 'EpubOpenError',
      kind: 'invalid-epub',
      technicalDetail: 'Corrupt ZIP stream',
    });
    expect(off).toHaveBeenCalledWith('openFailed', listener);

    // 2. book.opened rejection
    const openedReject = Promise.reject(new Error('No OPF found'));
    await expect(
      awaitEpubBookReady({ ready: never, opened: openedReject }, 5000),
    ).rejects.toMatchObject({
      name: 'EpubOpenError',
      kind: 'invalid-epub',
      technicalDetail: 'No OPF found',
    });

    // 3. Timeout backstop
    await expect(awaitEpubBookReady({ ready: never }, 20)).rejects.toMatchObject({
      name: 'EpubOpenError',
      kind: 'invalid-epub',
    });
  });

  it('describes EPUB open errors in plain language', () => {
    const drm = describeEpubOpenError(
      new EpubOpenError(
        'drm',
        'This book is protected by DRM, and SynapseRead can only open DRM-free EPUBs.',
        'Detected DRM metadata file: META-INF/rights.xml.',
      ),
    );
    expect(drm).toEqual({
      kind: 'drm',
      summary: 'This book is protected by DRM, and SynapseRead can only open DRM-free EPUBs.',
      technicalDetail: 'Detected DRM metadata file: META-INF/rights.xml.',
      canRelink: true,
    });

    const missing = describeEpubOpenError({ code: 'not_found', message: 'ENOENT' });
    expect(missing.kind).toBe('missing-file');
    expect(missing.canRelink).toBe(true);
  });
});
