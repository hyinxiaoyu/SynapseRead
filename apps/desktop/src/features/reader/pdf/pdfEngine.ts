import {
  getDocument,
  GlobalWorkerOptions,
  PasswordResponses,
  PDFWorker,
  TextLayer,
  type PDFDocumentProxy,
} from 'pdfjs-dist/legacy/build/pdf.mjs';
import workerUrl from 'pdfjs-dist/legacy/build/pdf.worker.min.mjs?url';

import { resolvePdfExternalUrl } from '@/features/reader/markup/externalLinks';
import { normalizeMetadataTitle } from '@/lib/documentTitles';
import type { DocumentSource, NormalizedRect } from '@/types/domain';

import {
  canvasRegion,
  getBoundedLru,
  MAX_CACHED_ANNOTATION_PAGES,
  MAX_CACHED_TEXT_PAGES,
  mergeLineRects,
  normalizeBoxes,
  normalizePdfRotation,
  type PdfRotation,
  setBoundedLru,
} from './pdfGeometry';

// The legacy build because the modern one needs newer WebKit than we target: see
// `docs/adr/0004-pdfjs-worker-csp.md`, which also explains everything else here.
GlobalWorkerOptions.workerSrc = workerUrl;

const assetUrl = (directory: string) => new URL(`pdfjs/${directory}/`, document.baseURI).href;

export interface PageSize {
  width: number;
  height: number;
}

export interface PdfOutlineItem {
  id: string;
  title: string;
  pageIndex: number | null;
  children: readonly PdfOutlineItem[];
}

export interface PdfTextRun {
  text: string;
  rect: NormalizedRect;
  /**
   * Per-code-point normalized bounding boxes measured from the real pdf.js
   * `.textLayer` DOM so proportional fonts and `scaleX` transforms are exact (#181).
   * `null` entries denote zero-width code points.
   */
  charRects?: readonly (NormalizedRect | null)[];
  hasEOL?: boolean;
  /**
   * Set when a subsequent DOM text node contained whitespace whose client rects
   * were empty, so word boundaries are preserved between adjacent runs (#181).
   */
  followedBySpace?: boolean;
}

export interface PdfPageText {
  pageIndex: number;
  runs: readonly PdfTextRun[];
  /**
   * `true` when `runs` were measured from pdf.js's real `.textLayer` DOM with
   * per-glyph `charRects`; `false` when `getPageText` fell back to
   * `page.getTextContent()` estimation (still usable for Find, never trusted for
   * cross-version anchor verification or re-anchoring, #181).
   */
  hasGlyphGeometry?: boolean;
}

export interface PdfInternalLink {
  id: string;
  rect: NormalizedRect;
  targetPageIndex: number;
  /** Where the destination points within the target page, `0` its top to `1` its bottom. */
  targetFraction?: number;
  title?: string;
}

export interface PdfExternalLink {
  id: string;
  rect: NormalizedRect;
  url: string;
  title?: string;
}

export type PdfSupportedEmbeddedSubtype =
  | 'Highlight'
  | 'Text'
  | 'FreeText'
  | 'Underline'
  | 'StrikeOut'
  | 'Squiggly'
  | 'Square'
  | 'Circle'
  | 'Ink'
  | 'Line'
  | 'Polygon'
  | 'PolyLine'
  | 'Caret'
  | 'Stamp'
  | 'FileAttachment';

export interface PdfEmbeddedAnnotation {
  id: string;
  subtype: PdfSupportedEmbeddedSubtype;
  rects: readonly NormalizedRect[];
  contents: string;
  author?: string;
  color: string;
}

export interface PdfPageAnnotations {
  links: readonly PdfInternalLink[];
  externalLinks?: readonly PdfExternalLink[];
  embeddedAnnotations: readonly PdfEmbeddedAnnotation[];
  unsupportedSubtypes: readonly string[];
  /** Intrinsic PDF page `/Rotate` normalized to 0 | 90 | 180 | 270 (#228). */
  pageRotate?: PdfRotation;
}

export interface Cancellable {
  promise: Promise<unknown>;
  cancel(): void;
}

/** The whole of what the reader needs from pdf.js; nothing else imports it. */
export interface PdfDocumentHandle {
  readonly pageCount: number;
  /** False if pdf.js fell back to parsing on the main thread. */
  readonly usesRealWorker: boolean;
  /** Embedded PDF outline tree, or an empty array when the document has none. */
  getOutline?(): Promise<readonly PdfOutlineItem[]>;
  /** Printed page labels (`/PageLabels`), one per page, or null when the document has none. */
  getPageLabels?(): Promise<readonly string[] | null>;
  /** Normalized metadata title (`Info.Title` or XMP `dc:title`), or null if absent/placeholder. */
  getMetadataTitle?(): Promise<string | null>;
  /** Extracted text runs and normalized rects for a page, whether rendered or not. */
  getPageText?(pageIndex: number): Promise<PdfPageText>;
  /** Lightweight text extraction for document-wide search without DOM layout measurement. */
  getPageSearchText?(pageIndex: number): Promise<PdfPageText>;
  /** Internal links, visible embedded annotations, and disclosed unsupported subtypes on a page. */
  getPageAnnotations?(pageIndex: number): Promise<PdfPageAnnotations>;
  /** Size in CSS pixels at scale 1, including the page's user unit. */
  pageSize(pageIndex: number): Promise<PageSize>;
  renderPage(
    pageIndex: number,
    canvas: HTMLCanvasElement,
    scale: number,
    rotation?: PdfRotation,
  ): Cancellable;
  renderTextLayer(
    pageIndex: number,
    container: HTMLElement,
    scale: number,
    rotation?: PdfRotation,
  ): Cancellable;
  destroy(): void;
}

interface RawOutlineNode {
  title?: string;
  dest?: unknown;
  items?: readonly RawOutlineNode[];
}

interface PdfDestination {
  pageIndex: number;
  /** The destination's top edge in PDF user space, when the destination names one. */
  top: number | null;
}

/**
 * The vertical coordinate of an explicit destination, or null when it names no
 * position (For example `Fit`, which shows the whole page).
 */
function destinationTop(dest: readonly unknown[]): number | null {
  const zoom = dest[1];
  const name =
    typeof zoom === 'string'
      ? zoom
      : typeof zoom === 'object' && zoom !== null && 'name' in zoom
        ? (zoom as { name?: unknown }).name
        : null;
  // The arguments follow the zoom name: XYZ takes [left, top, zoom], FitH/FitBH
  // take [top], and FitR takes [left, bottom, right, top].
  if (name === 'XYZ' && typeof dest[3] === 'number') return dest[3];
  if ((name === 'FitH' || name === 'FitBH') && typeof dest[2] === 'number') return dest[2];
  if (name === 'FitR' && typeof dest[5] === 'number') return dest[5];
  return null;
}

async function resolveDestination(
  pdf: PDFDocumentProxy,
  dest: unknown,
): Promise<PdfDestination | null> {
  try {
    const resolved = typeof dest === 'string' ? await pdf.getDestination(dest) : dest;
    if (!Array.isArray(resolved) || resolved.length === 0) return null;
    const target = resolved[0] as unknown;
    let pageIndex: number | null = null;
    if (
      typeof target === 'number' &&
      Number.isInteger(target) &&
      target >= 0 &&
      target < pdf.numPages
    ) {
      pageIndex = target;
    } else if (typeof target === 'object' && target !== null) {
      const index = await pdf.getPageIndex(
        target as Parameters<PDFDocumentProxy['getPageIndex']>[0],
      );
      pageIndex = index >= 0 && index < pdf.numPages ? index : null;
    }
    if (pageIndex === null) return null;
    return { pageIndex, top: destinationTop(resolved) };
  } catch {
    return null;
  }
}

/**
 * A destination's vertical position as a fraction of the target page, so a jump
 * can show the linked passage rather than the top of its page.
 */
async function destinationFraction(
  pdf: PDFDocumentProxy,
  target: PdfDestination,
): Promise<number | null> {
  if (target.top === null) return null;
  try {
    const page = await pdf.getPage(target.pageIndex + 1);
    const viewport = page.getViewport({ scale: 1 });
    if (viewport.height <= 0) return null;
    const [, y] = viewport.convertToViewportPoint(0, target.top);
    return Math.min(Math.max(y / viewport.height, 0), 1);
  } catch {
    return null;
  }
}

async function mapPdfOutline(
  pdf: PDFDocumentProxy,
  nodes: readonly RawOutlineNode[],
  prefix = 'outline',
): Promise<PdfOutlineItem[]> {
  const items: PdfOutlineItem[] = [];
  for (let index = 0; index < nodes.length; index += 1) {
    const node = nodes[index];
    if (!node) continue;
    const id = `${prefix}-${index}`;
    const destination = await resolveDestination(pdf, node.dest);
    const pageIndex = destination?.pageIndex ?? null;
    const children = node.items ? await mapPdfOutline(pdf, node.items, id) : [];
    items.push({
      id,
      title: (node.title ?? '').trim() || `Section ${index + 1}`,
      pageIndex,
      children,
    });
  }
  return items;
}

/** Extracts text runs via `page.getTextContent()` without offscreen DOM layout. */
async function extractFastPageText(pdf: PDFDocumentProxy, pageIndex: number): Promise<PdfPageText> {
  const page = await pdf.getPage(pageIndex + 1);
  const viewport = page.getViewport({ scale: 1 });
  const content = await page.getTextContent();
  const pageBox = { left: 0, top: 0, width: viewport.width, height: viewport.height };
  const runs: PdfTextRun[] = [];
  for (const raw of content.items) {
    if (!('str' in raw) || typeof raw.str !== 'string') continue;
    if (raw.str.length === 0) {
      if (raw.hasEOL && runs.length > 0) {
        runs[runs.length - 1]!.hasEOL = true;
      }
      continue;
    }
    if (raw.str.trim().length === 0) {
      if (runs.length > 0) {
        runs[runs.length - 1]!.followedBySpace = true;
        if (raw.hasEOL) runs[runs.length - 1]!.hasEOL = true;
      }
      continue;
    }
    const transform = Array.isArray(raw.transform)
      ? (raw.transform as number[])
      : [1, 0, 0, 1, 0, 0];
    const tx = transform[4] ?? 0;
    const ty = transform[5] ?? 0;
    const fontHeight = Math.abs(
      raw.height || Math.hypot(transform[2] ?? 0, transform[3] ?? 0) || 12,
    );
    const itemWidth = Math.abs(raw.width || fontHeight * raw.str.length * 0.5);
    const [vx1 = 0, vy1 = 0] = viewport.convertToViewportPoint(tx, ty - fontHeight * 0.2);
    const [vx2 = 0, vy2 = 0] = viewport.convertToViewportPoint(
      tx + itemWidth,
      ty + fontHeight * 0.85,
    );
    const left = Math.min(vx1, vx2);
    const top = Math.min(vy1, vy2);
    const width = Math.max(Math.abs(vx2 - vx1), 1);
    const height = Math.max(Math.abs(vy2 - vy1), 2);
    const [rect] = normalizeBoxes([{ left, top, width, height }], pageBox);
    if (rect) {
      runs.push({
        text: raw.str,
        rect,
        ...(raw.hasEOL ? { hasEOL: true } : {}),
      });
    }
  }
  return { pageIndex, runs, hasGlyphGeometry: false };
}

/**
 * Measures real per-character bounding boxes from pdf.js's rendered `.textLayer`
 * so proportional font metrics and CSS `scaleX` transforms match what the user
 * actually sees and selects on screen (#181). Returns `null` when DOM layout is
 * unavailable (e.g. headless jsdom), allowing callers to fall back to text content.
 */
async function measureTextLayerRuns(
  page: Awaited<ReturnType<PDFDocumentProxy['getPage']>>,
  viewport: ReturnType<Awaited<ReturnType<PDFDocumentProxy['getPage']>>['getViewport']>,
): Promise<PdfTextRun[] | null> {
  if (typeof document === 'undefined' || !document.body) return null;
  const host = document.createElement('div');
  host.className = 'pdf-page';
  host.style.cssText = [
    'position: fixed',
    'left: -100000px',
    'top: 0',
    `width: ${viewport.width}px`,
    `height: ${viewport.height}px`,
    '--scale-factor: 1',
    'visibility: hidden',
    'pointer-events: none',
  ].join(';');
  const layerContainer = document.createElement('div');
  layerContainer.className = 'textLayer';
  host.append(layerContainer);
  document.body.append(host);

  try {
    const layer = new TextLayer({
      textContentSource: page.streamTextContent({ includeMarkedContent: true }),
      container: layerContainer,
      viewport,
    });
    await layer.render();

    const pageBox = host.getBoundingClientRect();
    if (pageBox.width <= 0 || pageBox.height <= 0) return null;

    const runs: PdfTextRun[] = [];
    const walker = document.createTreeWalker(
      layerContainer,
      NodeFilter.SHOW_TEXT | NodeFilter.SHOW_ELEMENT,
    );
    const range = document.createRange();

    for (let node = walker.nextNode(); node; node = walker.nextNode()) {
      if (node.nodeType === Node.ELEMENT_NODE) {
        if ((node as Element).tagName === 'BR' && runs.length > 0) {
          runs[runs.length - 1]!.hasEOL = true;
        }
        continue;
      }
      const textNode = node as Text;
      if (textNode.data.length === 0) continue;
      if (textNode.parentElement?.classList.contains('endOfContent')) continue;

      range.selectNodeContents(textNode);
      const runBoxes = mergeLineRects(normalizeBoxes(range.getClientRects(), pageBox));
      const runRect = runBoxes[0];
      if (!runRect) {
        // Do not silently omit a visible text node — fall back to getTextContent() with
        // `hasGlyphGeometry: false` so Find keeps full text and anchor verification stays safe.
        if (textNode.data.trim().length > 0) return null;
        if (/\s/.test(textNode.data) && runs.length > 0) {
          runs[runs.length - 1]!.followedBySpace = true;
        }
        continue;
      }

      const charRects: (NormalizedRect | null)[] = [];
      let utf16Offset = 0;
      for (const ch of textNode.data) {
        const nextOffset = utf16Offset + ch.length;
        range.setStart(textNode, utf16Offset);
        range.setEnd(textNode, nextOffset);
        const charBoxes = mergeLineRects(normalizeBoxes(range.getClientRects(), pageBox));
        charRects.push(charBoxes[0] ?? null);
        utf16Offset = nextOffset;
      }

      runs.push({
        text: textNode.data,
        rect: runRect,
        charRects,
      });
    }

    return runs.length > 0 ? runs : null;
  } catch {
    return null;
  } finally {
    host.remove();
  }
}

/** Runs `render` once the page has loaded, unless already cancelled. */
function cancellableOnPage(
  document: PDFDocumentProxy,
  pageIndex: number,
  render: (page: Awaited<ReturnType<PDFDocumentProxy['getPage']>>) => Cancellable,
): Cancellable {
  let cancelled = false;
  let inner: Cancellable | null = null;
  return {
    promise: document.getPage(pageIndex + 1).then((page) => {
      if (cancelled) return undefined;
      inner = render(page);
      return inner.promise;
    }),
    cancel() {
      cancelled = true;
      inner?.cancel();
    },
  };
}

export type PdfPasswordReason = 'need-password' | 'incorrect-password';

export interface OpenPdfDocumentOptions {
  /**
   * Called when pdf.js needs a password to decrypt the document.
   * Invoke `submitPassword` with the entered password to retry in the same worker.
   */
  onPassword?: (submitPassword: (password: string) => void, reason: PdfPasswordReason) => void;
  /** Aborts opening (including while waiting for a password) and destroys the worker. */
  signal?: AbortSignal;
}

const PDF_RANGE_CHUNK_BYTES = 64 * 1024;
/**
 * Maximum wait for `task.destroy()`'s `Terminate` handshake before forcefully
 * terminating the external worker so an unresponsive worker never stalls abort
 * or error settlement.
 */
export const PDF_TEARDOWN_TIMEOUT_MS = 250;

function createAbortError(): DOMException {
  return new DOMException('PDF open aborted', 'AbortError');
}

function awaitWithAbort<T>(promise: Promise<T>, signal?: AbortSignal): Promise<T> {
  if (!signal) return promise;
  if (signal.aborted) {
    promise.catch(() => {});
    return Promise.reject(createAbortError());
  }
  return new Promise<T>((resolve, reject) => {
    const onAbort = () => {
      promise.catch(() => {});
      reject(createAbortError());
    };
    signal.addEventListener('abort', onAbort, { once: true });
    promise.then(
      (value) => {
        signal.removeEventListener('abort', onAbort);
        resolve(value);
      },
      (error: unknown) => {
        signal.removeEventListener('abort', onAbort);
        reject(error);
      },
    );
  });
}

export async function openPdfDocument(
  source: DocumentSource,
  options?: OpenPdfDocumentOptions,
): Promise<PdfDocumentHandle> {
  const signal = options?.signal;
  if (signal?.aborted) {
    throw createAbortError();
  }

  const worker = new PDFWorker();
  let workerDestroyed = false;
  const destroyWorkerOnce = () => {
    if (workerDestroyed) return;
    workerDestroyed = true;
    worker.destroy();
  };

  try {
    await awaitWithAbort(worker.promise, signal);
  } catch (error) {
    destroyWorkerOnce();
    throw error;
  }
  if (signal?.aborted) {
    destroyWorkerOnce();
    throw createAbortError();
  }

  // pdf.js falls back silently and the page still renders, so nothing else would show this.
  const usesRealWorker = typeof Worker !== 'undefined' && worker.port instanceof Worker;
  if (!usesRealWorker) console.error('pdf.js could not start its worker');

  const task = getDocument({
    // pdf.js takes ownership of the buffer it is given, but a source may be reused.
    ...(source.kind === 'url' ? { url: source.url } : { data: source.bytes.slice() }),
    worker,
    rangeChunkSize: PDF_RANGE_CHUNK_BYTES,
    cMapUrl: assetUrl('cmaps'),
    cMapPacked: true,
    standardFontDataUrl: assetUrl('standard_fonts'),
    wasmUrl: assetUrl('wasm'),
    iccUrl: assetUrl('iccs'),
  });

  // External workers are not owned by `task`, so `task.destroy()` must finish its
  // `Terminate` round-trip and cancel any active network streams before we terminate
  // the worker thread itself. Bound that wait so an unresponsive worker is still
  // terminated once and never blocks abort or error settlement.
  let teardownPromise: Promise<void> | null = null;
  const destroyResources = (): Promise<void> => {
    if (!teardownPromise) {
      teardownPromise = new Promise<void>((resolve) => {
        let finished = false;
        const complete = () => {
          if (finished) return;
          finished = true;
          clearTimeout(timer);
          destroyWorkerOnce();
          resolve();
        };
        const timer = setTimeout(complete, PDF_TEARDOWN_TIMEOUT_MS);
        Promise.resolve()
          .then(() => task.destroy())
          .catch(() => {
            // Best-effort teardown; always terminate the external worker below.
          })
          .finally(complete);
      });
    }
    return teardownPromise;
  };

  if (options?.onPassword) {
    const handlePassword = options.onPassword;
    task.onPassword = (updatePassword: (password: string | Error) => void, reason: number) => {
      if (signal?.aborted || task.destroyed) {
        // Reject pdf.js's pending PasswordRequest so the worker unblocks and handles `Terminate`.
        updatePassword(createAbortError());
        return;
      }
      let submitted = false;
      const mappedReason: PdfPasswordReason =
        reason === PasswordResponses.INCORRECT_PASSWORD ? 'incorrect-password' : 'need-password';
      handlePassword((password: string) => {
        if (submitted) return;
        submitted = true;
        if (signal?.aborted || task.destroyed) {
          updatePassword(createAbortError());
          return;
        }
        updatePassword(password);
      }, mappedReason);
    };
  }

  const pdf = await new Promise<PDFDocumentProxy>((resolve, reject) => {
    let settled = false;
    const finish = (settle: () => void) => {
      if (settled) return;
      settled = true;
      signal?.removeEventListener('abort', onAbort);
      settle();
    };
    const onAbort = () => {
      void destroyResources().finally(() => {
        finish(() => reject(createAbortError()));
      });
    };
    if (signal?.aborted) {
      onAbort();
      return;
    }
    signal?.addEventListener('abort', onAbort, { once: true });
    task.promise.then(
      (doc) => {
        if (signal?.aborted) {
          onAbort();
          return;
        }
        finish(() => resolve(doc));
      },
      (error: unknown) => {
        if (signal?.aborted) {
          onAbort();
          return;
        }
        void destroyResources().finally(() => {
          finish(() => reject(error));
        });
      },
    );
  });
  const pageTextCache = new Map<number, Promise<PdfPageText>>();
  const pageAnnotationsCache = new Map<number, Promise<PdfPageAnnotations>>();
  const pageSizeCache = new Map<number, Promise<PageSize>>();

  const SUPPORTED_EMBEDDED_SUBTYPES = new Set<PdfSupportedEmbeddedSubtype>([
    'Highlight',
    'Text',
    'FreeText',
    'Underline',
    'StrikeOut',
    'Squiggly',
    'Square',
    'Circle',
    'Ink',
    'Line',
    'Polygon',
    'PolyLine',
    'Caret',
    'Stamp',
    'FileAttachment',
  ]);
  // Markup subtypes for which pdf.js does not synthesize a default canvas appearance
  // when the PDF omits `/AP` (`Stamp`, `Caret`, `FileAttachment`). When `hasAppearance`
  // is false, pdf.js paints nothing for them, so the notice may still disclose them (#250).
  const APPEARANCE_REQUIRED_MARKUP_SUBTYPES = new Set<PdfSupportedEmbeddedSubtype>([
    'Stamp',
    'Caret',
    'FileAttachment',
  ]);

  const toHexColor = (rawColor: unknown, fallback = '#fde047'): string => {
    if (
      (Array.isArray(rawColor) || ArrayBuffer.isView(rawColor)) &&
      'length' in (rawColor as { length: number }) &&
      (rawColor as { length: number }).length >= 3
    ) {
      const rgb = Array.from(rawColor as ArrayLike<number>).slice(0, 3);
      return `#${rgb
        .map((channel) =>
          Math.min(255, Math.max(0, Math.round(channel)))
            .toString(16)
            .padStart(2, '0'),
        )
        .join('')}`;
    }
    return fallback;
  };

  return {
    pageCount: pdf.numPages,
    usesRealWorker,

    async getOutline() {
      const raw = (await pdf.getOutline()) as readonly RawOutlineNode[] | null;
      return raw ? mapPdfOutline(pdf, raw) : [];
    },

    getPageLabels: () => pdf.getPageLabels(),

    async getMetadataTitle() {
      try {
        const { info, metadata } = await pdf.getMetadata();
        const rawInfoTitle = (info as { Title?: unknown } | null | undefined)?.Title;
        const infoTitle = normalizeMetadataTitle(rawInfoTitle);
        if (infoTitle) return infoTitle;
        const rawXmpTitle = (
          metadata as { get?: (name: string) => unknown } | null | undefined
        )?.get?.('dc:title');
        return normalizeMetadataTitle(rawXmpTitle);
      } catch {
        return null;
      }
    },

    getPageSearchText(pageIndex) {
      const cached = getBoundedLru(pageTextCache, pageIndex);
      if (cached) return cached;
      return extractFastPageText(pdf, pageIndex);
    },

    getPageText(pageIndex) {
      const cached = getBoundedLru(pageTextCache, pageIndex);
      if (cached) return cached;
      const promise = (async (): Promise<PdfPageText> => {
        const page = await pdf.getPage(pageIndex + 1);
        const viewport = page.getViewport({ scale: 1 });
        const domRuns = await measureTextLayerRuns(page, viewport);
        if (domRuns) return { pageIndex, runs: domRuns, hasGlyphGeometry: true };
        return extractFastPageText(pdf, pageIndex);
      })();
      setBoundedLru(pageTextCache, pageIndex, promise, MAX_CACHED_TEXT_PAGES);
      return promise;
    },

    getPageAnnotations(pageIndex) {
      const cached = getBoundedLru(pageAnnotationsCache, pageIndex);
      if (cached) return cached;
      const promise = (async (): Promise<PdfPageAnnotations> => {
        const page = await pdf.getPage(pageIndex + 1);
        const viewport = page.getViewport({ scale: 1 });
        const pageBox = { left: 0, top: 0, width: viewport.width, height: viewport.height };
        const rawList = (await page.getAnnotations({ intent: 'display' })) as readonly Record<
          string,
          unknown
        >[];
        const links: PdfInternalLink[] = [];
        const externalLinks: PdfExternalLink[] = [];
        const embeddedAnnotations: PdfEmbeddedAnnotation[] = [];
        const unsupportedSet = new Set<string>();

        const normalizePdfRect = (rawRect: unknown): NormalizedRect | null => {
          if (!Array.isArray(rawRect) || rawRect.length < 4) return null;
          const [x1 = 0, y1 = 0] = viewport.convertToViewportPoint(
            Number(rawRect[0]) || 0,
            Number(rawRect[1]) || 0,
          );
          const [x2 = 0, y2 = 0] = viewport.convertToViewportPoint(
            Number(rawRect[2]) || 0,
            Number(rawRect[3]) || 0,
          );
          const left = Math.min(x1, x2);
          const top = Math.min(y1, y2);
          const width = Math.max(Math.abs(x2 - x1), 2);
          const height = Math.max(Math.abs(y2 - y1), 2);
          const [rect] = normalizeBoxes([{ left, top, width, height }], pageBox);
          return rect ?? null;
        };

        for (let index = 0; index < rawList.length; index += 1) {
          const raw = rawList[index];
          if (!raw) continue;
          const subtype = typeof raw.subtype === 'string' ? raw.subtype : '';
          if (!subtype || subtype === 'Popup') continue;
          const id =
            typeof raw.id === 'string' && raw.id ? raw.id : `pdf-annot-${pageIndex}-${index}`;

          if (subtype === 'Link') {
            const rect = normalizePdfRect(raw.rect);
            if (!rect) continue;
            const titleObj = raw.contentsObj as { str?: string } | undefined;
            const title = (
              titleObj?.str ?? (typeof raw.contents === 'string' ? raw.contents : '')
            ).trim();
            const destination = await resolveDestination(pdf, raw.dest);
            if (destination !== null) {
              const targetFraction = await destinationFraction(pdf, destination);
              links.push({
                id,
                rect,
                targetPageIndex: destination.pageIndex,
                ...(targetFraction === null ? {} : { targetFraction }),
                ...(title ? { title } : {}),
              });
            } else {
              const externalUrl = resolvePdfExternalUrl(raw.url, raw.unsafeUrl);
              if (externalUrl) {
                externalLinks.push({
                  id,
                  rect,
                  url: externalUrl,
                  ...(title ? { title } : {}),
                });
              }
            }
            continue;
          }

          // Form fields (`Widget`) are painted by pdf.js when they have appearances and
          // must never be reported as "not shown" (#250).
          if (subtype === 'Widget') continue;

          if (SUPPORTED_EMBEDDED_SUBTYPES.has(subtype as PdfSupportedEmbeddedSubtype)) {
            const supportedSubtype = subtype as PdfSupportedEmbeddedSubtype;
            if (
              APPEARANCE_REQUIRED_MARKUP_SUBTYPES.has(supportedSubtype) &&
              raw.hasAppearance !== true
            ) {
              unsupportedSet.add(subtype);
            }
            const rects: NormalizedRect[] = [];
            const quadPoints = raw.quadPoints;
            if (
              (Array.isArray(quadPoints) || ArrayBuffer.isView(quadPoints)) &&
              'length' in (quadPoints as { length: number }) &&
              (quadPoints as { length: number }).length >= 8
            ) {
              const coords = Array.from(quadPoints as ArrayLike<number>);
              for (let offset = 0; offset + 7 < coords.length; offset += 8) {
                const points: [number, number][] = [
                  viewport.convertToViewportPoint(coords[offset] ?? 0, coords[offset + 1] ?? 0) as [
                    number,
                    number,
                  ],
                  viewport.convertToViewportPoint(
                    coords[offset + 2] ?? 0,
                    coords[offset + 3] ?? 0,
                  ) as [number, number],
                  viewport.convertToViewportPoint(
                    coords[offset + 4] ?? 0,
                    coords[offset + 5] ?? 0,
                  ) as [number, number],
                  viewport.convertToViewportPoint(
                    coords[offset + 6] ?? 0,
                    coords[offset + 7] ?? 0,
                  ) as [number, number],
                ];
                const xs = points.map((p) => p[0]);
                const ys = points.map((p) => p[1]);
                const left = Math.min(...xs);
                const top = Math.min(...ys);
                const width = Math.max(Math.max(...xs) - left, 2);
                const height = Math.max(Math.max(...ys) - top, 2);
                const [normalized] = normalizeBoxes([{ left, top, width, height }], pageBox);
                if (normalized) rects.push(normalized);
              }
            }
            if (rects.length === 0) {
              const fallbackRect = normalizePdfRect(raw.rect);
              if (fallbackRect) rects.push(fallbackRect);
            }
            if (rects.length === 0) continue;

            const contentsObj = raw.contentsObj as { str?: string } | undefined;
            const contents = (
              contentsObj?.str ?? (typeof raw.contents === 'string' ? raw.contents : '')
            ).trim();
            const titleObj = raw.titleObj as { str?: string } | undefined;
            const author = (
              titleObj?.str ?? (typeof raw.title === 'string' ? raw.title : '')
            ).trim();

            embeddedAnnotations.push({
              id,
              subtype: supportedSubtype,
              rects,
              contents,
              ...(author ? { author } : {}),
              color: toHexColor(raw.color),
            });
            continue;
          }

          if (raw.hasAppearance !== true) {
            unsupportedSet.add(subtype);
          }
        }

        return {
          links,
          externalLinks,
          embeddedAnnotations,
          unsupportedSubtypes: [...unsupportedSet].sort(),
          pageRotate: normalizePdfRotation(page.rotate),
        };
      })();
      setBoundedLru(pageAnnotationsCache, pageIndex, promise, MAX_CACHED_ANNOTATION_PAGES);
      return promise;
    },

    pageSize(pageIndex) {
      const cached = pageSizeCache.get(pageIndex);
      if (cached) return cached;
      const promise = pdf.getPage(pageIndex + 1).then((page) => {
        const { width, height } = page.getViewport({ scale: 1 });
        return { width, height };
      });
      pageSizeCache.set(pageIndex, promise);
      return promise;
    },

    renderPage(pageIndex, canvas, scale, rotation = 0) {
      return cancellableOnPage(pdf, pageIndex, (page) => {
        // Sharp on high-density displays, while layout stays in CSS pixels.
        const pixelRatio = window.devicePixelRatio || 1;
        const viewport = page.getViewport({
          scale: scale * pixelRatio,
          rotation: (page.rotate + rotation) % 360,
        });
        canvas.width = Math.floor(viewport.width);
        canvas.height = Math.floor(viewport.height);
        return page.render({ canvas, viewport });
      });
    },

    renderTextLayer(pageIndex, container, scale, rotation = 0) {
      return cancellableOnPage(pdf, pageIndex, (page) => {
        container.replaceChildren();
        const layer = new TextLayer({
          textContentSource: page.streamTextContent({ includeMarkedContent: true }),
          container,
          viewport: page.getViewport({
            scale,
            rotation: (page.rotate + rotation) % 360,
          }),
        });
        const promise = layer.render().then(() => {
          // Dragging past the last run would otherwise select the whole page.
          const end = container.ownerDocument.createElement('div');
          end.className = 'endOfContent';
          container.append(end);
        });
        return { promise, cancel: () => layer.cancel() };
      });
    },

    destroy() {
      pageTextCache.clear();
      pageAnnotationsCache.clear();
      pageSizeCache.clear();
      void destroyResources();
    },
  };
}

/** A region of a rendered page as base64 PNG, ready for `excerptImagePng`. */
export function cropCanvasToPng(canvas: HTMLCanvasElement, rect: NormalizedRect): string {
  const region = canvasRegion(rect, canvas);
  const crop = canvas.ownerDocument.createElement('canvas');
  crop.width = region.width;
  crop.height = region.height;
  crop
    .getContext('2d')
    ?.drawImage(
      canvas,
      region.x,
      region.y,
      region.width,
      region.height,
      0,
      0,
      crop.width,
      crop.height,
    );
  const png = crop.toDataURL('image/png').replace(/^data:image\/png;base64,/, '');
  crop.width = 0;
  crop.height = 0;
  return png;
}
