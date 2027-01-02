import { PAGE_PALETTES, resolveReadingTheme } from '@/features/reader/appearance/themes';
import type { EpubBilingualView, ReadingTheme } from '@/types/domain';

const DC_NS = 'http://purl.org/dc/elements/1.1/';
const XML_NS = 'http://www.w3.org/XML/1998/namespace';

export const BILINGUAL_ATTR = 'data-synapse-bilingual';
export const BILINGUAL_PAIR_ATTR = 'data-synapse-bilingual-pair';
export const BILINGUAL_REVEALED_ATTR = 'data-synapse-bilingual-revealed';
export const BILINGUAL_STYLE_ATTR = 'data-synapse-bilingual';
export const BILINGUAL_LANG_ATTR = 'data-synapse-bilingual-lang';
export const BILINGUAL_GROUP_ATTR = 'data-synapse-bilingual-group';
export const BILINGUAL_PAIRED_LANGS_ATTR = 'data-synapse-bilingual-paired-langs';
/**
 * Set on a shared block (`<li>Original<br/><span lang="zh">译文</span></li>`) whose
 * original segment contains bare text nodes that cannot be wrapped without breaking
 * EPUB CFIs. Carries space-separated paired secondary language keys (#286).
 */
export const BILINGUAL_SHARED_BLOCK_ATTR = 'data-synapse-bilingual-shared-block';

/** Active visibility configuration for bilingual and multi-language EPUBs (#286). */
export interface BilingualVisibility {
  readonly view: EpubBilingualView;
  /**
   * Enabled subset of `info.secondary` languages (used for 3+ language books).
   * `null` or omitted means every secondary language is enabled.
   */
  readonly enabledSecondaryLanguages?: readonly string[] | null;
}

const SAFE_LANG_KEY = /^[a-z0-9-]+$/;
const MAX_MULTI_LANG_GROUP = 6;

/**
 * ISO 639-2 (terminological + bibliographic) and Mandarin (`cmn`) 3-letter
 * codes mapped to their canonical ISO 639-1 2-letter primary subtags so tags
 * like `eng`/`en` and `zho`/`chi`/`cmn`/`zh` always match (#277).
 */
const ISO_639_2_TO_1: Readonly<Record<string, string>> = {
  aar: 'aa',
  abk: 'ab',
  afr: 'af',
  aka: 'ak',
  alb: 'sq',
  amh: 'am',
  ara: 'ar',
  arg: 'an',
  arm: 'hy',
  asm: 'as',
  ava: 'av',
  ave: 'ae',
  aym: 'ay',
  aze: 'az',
  bak: 'ba',
  bam: 'bm',
  baq: 'eu',
  bel: 'be',
  ben: 'bn',
  bih: 'bh',
  bis: 'bi',
  bod: 'bo',
  bos: 'bs',
  bre: 'br',
  bul: 'bg',
  bur: 'my',
  cat: 'ca',
  ces: 'cs',
  cha: 'ch',
  che: 'ce',
  chi: 'zh',
  chu: 'cu',
  chv: 'cv',
  cmn: 'zh',
  cor: 'kw',
  cos: 'co',
  cre: 'cr',
  cym: 'cy',
  cze: 'cs',
  dan: 'da',
  deu: 'de',
  div: 'dv',
  dut: 'nl',
  dzo: 'dz',
  ell: 'el',
  eng: 'en',
  epo: 'eo',
  est: 'et',
  eus: 'eu',
  ewe: 'ee',
  fao: 'fo',
  fas: 'fa',
  fij: 'fj',
  fin: 'fi',
  fra: 'fr',
  fre: 'fr',
  fry: 'fy',
  ful: 'ff',
  geo: 'ka',
  ger: 'de',
  gla: 'gd',
  gle: 'ga',
  glg: 'gl',
  glv: 'gv',
  gre: 'el',
  grn: 'gn',
  guj: 'gu',
  hat: 'ht',
  hau: 'ha',
  heb: 'he',
  her: 'hz',
  hin: 'hi',
  hmo: 'ho',
  hrv: 'hr',
  hun: 'hu',
  hye: 'hy',
  ibo: 'ig',
  ice: 'is',
  ido: 'io',
  iii: 'ii',
  iku: 'iu',
  ile: 'ie',
  ina: 'ia',
  ind: 'id',
  ipk: 'ik',
  isl: 'is',
  ita: 'it',
  jav: 'jv',
  jpn: 'ja',
  kal: 'kl',
  kan: 'kn',
  kas: 'ks',
  kat: 'ka',
  kau: 'kr',
  kaz: 'kk',
  khm: 'km',
  kik: 'ki',
  kin: 'rw',
  kir: 'ky',
  kom: 'kv',
  kon: 'kg',
  kor: 'ko',
  kua: 'kj',
  kur: 'ku',
  lao: 'lo',
  lat: 'la',
  lav: 'lv',
  lim: 'li',
  lin: 'ln',
  lit: 'lt',
  ltz: 'lb',
  lub: 'lu',
  lug: 'lg',
  mac: 'mk',
  mah: 'mh',
  mal: 'ml',
  mao: 'mi',
  mar: 'mr',
  may: 'ms',
  mkd: 'mk',
  mlg: 'mg',
  mlt: 'mt',
  mon: 'mn',
  mri: 'mi',
  msa: 'ms',
  mya: 'my',
  nau: 'na',
  nav: 'nv',
  nbl: 'nr',
  nde: 'nd',
  ndo: 'ng',
  nep: 'ne',
  nld: 'nl',
  nno: 'nn',
  nob: 'nb',
  nor: 'no',
  nya: 'ny',
  oci: 'oc',
  oji: 'oj',
  ori: 'or',
  orm: 'om',
  oss: 'os',
  pan: 'pa',
  per: 'fa',
  pli: 'pi',
  pol: 'pl',
  por: 'pt',
  pus: 'ps',
  que: 'qu',
  roh: 'rm',
  ron: 'ro',
  rum: 'ro',
  run: 'rn',
  rus: 'ru',
  sag: 'sg',
  san: 'sa',
  sin: 'si',
  slk: 'sk',
  slo: 'sk',
  slv: 'sl',
  sme: 'se',
  smo: 'sm',
  sna: 'sn',
  snd: 'sd',
  som: 'so',
  sot: 'st',
  spa: 'es',
  sqi: 'sq',
  srd: 'sc',
  srp: 'sr',
  ssw: 'ss',
  sun: 'su',
  swa: 'sw',
  swe: 'sv',
  tah: 'ty',
  tam: 'ta',
  tat: 'tt',
  tel: 'te',
  tgk: 'tg',
  tgl: 'tl',
  tha: 'th',
  tib: 'bo',
  tir: 'ti',
  ton: 'to',
  tsn: 'tn',
  tso: 'ts',
  tuk: 'tk',
  tur: 'tr',
  twi: 'tw',
  uig: 'ug',
  ukr: 'uk',
  urd: 'ur',
  uzb: 'uz',
  ven: 've',
  vie: 'vi',
  vol: 'vo',
  wel: 'cy',
  wln: 'wa',
  wol: 'wo',
  xho: 'xh',
  yid: 'yi',
  yor: 'yo',
  zha: 'za',
  zho: 'zh',
  zul: 'zu',
};

/**
 * Block and container elements eligible to be marked as secondary-language
 * translation blocks. Inline elements (`span`, `em`, `strong`, `a`, `code`) are
 * handled separately only when they represent a whole-block or `<br>`-separated
 * translation inside a shared block (#281). Ruby annotations (`ruby`, `rt`,
 * `rp`), code blocks (`pre`), media (`svg`, `math`), and document roots
 * (`html`, `body`) are intentionally excluded.
 */
const SECONDARY_BLOCK_TAGS = new Set([
  'p',
  'div',
  'section',
  'article',
  'header',
  'aside',
  'blockquote',
  'ul',
  'ol',
  'dl',
  'li',
  'dd',
  'dt',
  'h1',
  'h2',
  'h3',
  'h4',
  'h5',
  'h6',
  'figure',
  'figcaption',
  'table',
  'caption',
  'tr',
  'td',
  'th',
]);

/**
 * Block-level tags used to distinguish mixed multi-language containers (e.g. a
 * `<section lang="zh">` containing `<p lang="en">` blocks) from a translated
 * paragraph that merely tags an inline foreign word (`<span lang="en">Pod</span>`).
 */
export const BILINGUAL_BLOCK_LEVEL_TAGS: ReadonlySet<string> = new Set([
  ...SECONDARY_BLOCK_TAGS,
  'thead',
  'tbody',
  'tfoot',
  'footer',
  'main',
  'nav',
  'address',
  'details',
  'summary',
  'pre',
  'form',
  'fieldset',
  'hr',
]);

const BLOCK_LEVEL_TAGS = BILINGUAL_BLOCK_LEVEL_TAGS;

/** Elements whose subtrees are never traversed for secondary block marking. */
const SKIP_SUBTREE_TAGS = new Set(['ruby', 'rt', 'rp', 'pre', 'svg', 'math', 'script', 'style']);

/**
 * Maximum length of a contiguous run of same-category secondary blocks directly
 * adjacent to a compatible primary block that still counts as a one-to-many
 * split translation (#279), rather than an unpaired foreign-language passage.
 */
const MAX_ONE_TO_MANY_RUN = 4;

type PairCategory =
  | 'prose'
  | 'heading'
  | 'list'
  | 'list-item'
  | 'definition-list'
  | 'definition'
  | 'table'
  | 'caption'
  | 'table-row'
  | 'table-cell'
  | 'figure';

function pairCategoryOf(element: Element): PairCategory | null {
  switch (element.localName.toLowerCase()) {
    case 'p':
    case 'div':
    case 'section':
    case 'article':
    case 'aside':
    case 'blockquote':
    case 'figcaption':
      return 'prose';
    case 'h1':
    case 'h2':
    case 'h3':
    case 'h4':
    case 'h5':
    case 'h6':
    case 'header':
      return 'heading';
    case 'ul':
    case 'ol':
      return 'list';
    case 'li':
      return 'list-item';
    case 'dl':
      return 'definition-list';
    case 'dd':
    case 'dt':
      return 'definition';
    case 'table':
      return 'table';
    case 'caption':
      return 'caption';
    case 'tr':
      return 'table-row';
    case 'td':
    case 'th':
      return 'table-cell';
    case 'figure':
      return 'figure';
    default:
      return null;
  }
}

export type BilingualMatchLevel = 'primary' | 'script' | 'region';

export interface ParsedLanguageTag {
  /** Canonical primary language subtag (ISO 639-1 where one exists: `eng` → `en`, `zho` → `zh`). */
  readonly primary: string;
  /** Lowercase 4-letter ISO 15924 script subtag when present or inferred (`zh-CN` → `hans`, `zh-TW` → `hant`). */
  readonly script: string | null;
  /** Lowercase region subtag (`pt`, `br`, `cn`, `tw`, `us`, `419`, etc.) when present. */
  readonly region: string | null;
}

export interface BilingualBookInfo {
  readonly isBilingual: boolean;
  readonly primary: string | null;
  readonly secondary: readonly string[];
  readonly languages: readonly string[];
  /** Specificity at which `primary` and `secondary` keys match block tags (`'primary'` by default). */
  readonly matchLevel?: BilingualMatchLevel;
}

export interface BilingualOpfHint {
  readonly isFixedLayout: boolean;
  readonly opfTags: readonly ParsedLanguageTag[];
  readonly languages: readonly string[];
}

export interface ChapterLanguagePairEvidence {
  readonly level: BilingualMatchLevel;
  /** Alphabetically ordered pair keys (`langA < langB`). */
  readonly langA: string;
  readonly langB: string;
  /** Number of adjacent pairs where `langA` preceded `langB`. */
  readonly aFirstCount: number;
  /** Number of adjacent pairs where `langB` preceded `langA`. */
  readonly bFirstCount: number;
  /** Number of non-heading adjacent pairs between `langA` and `langB`. */
  readonly nonHeadingPairCount: number;
}

export interface ChapterBilingualAnalysis {
  readonly pairs: readonly ChapterLanguagePairEvidence[];
  readonly totalBlocks: number;
}

/**
 * Parses a BCP 47 language tag into its canonical primary language subtag
 * (folding ISO 639-2/3 codes like `eng`/`zho`/`chi`/`cmn` to ISO 639-1) plus
 * optional script and region subtags (#277).
 */
export function parseLanguageTag(raw: string | null | undefined): ParsedLanguageTag | null {
  if (!raw) return null;
  const trimmed = raw.trim().toLowerCase();
  if (!trimmed) return null;
  const parts = trimmed.split(/[-_]+/).filter(Boolean);
  const rawPrimary = parts[0] ?? '';
  if (!/^[a-z]{2,8}$/.test(rawPrimary)) return null;
  const primary = ISO_639_2_TO_1[rawPrimary] ?? rawPrimary;

  let script: string | null = null;
  let region: string | null = null;
  for (let index = 1; index < parts.length; index += 1) {
    const part = parts[index] ?? '';
    // Stop at BCP 47 single-letter extension or private-use subtags (`x-...`, `u-...`).
    if (part.length === 1) break;
    if (script === null && /^[a-z]{4}$/.test(part)) {
      script = part;
      continue;
    }
    if (region === null && (/^[a-z]{2}$/.test(part) || /^\d{3}$/.test(part))) {
      region = part;
      break;
    }
  }

  // Infer Chinese script from standard region subtags when script is omitted so
  // `zh-CN` aligns with `zh-Hans` and `zh-TW`/`zh-HK` align with `zh-Hant`.
  if (primary === 'zh' && script === null && region !== null) {
    if (region === 'cn' || region === 'sg') script = 'hans';
    else if (region === 'tw' || region === 'hk' || region === 'mo') script = 'hant';
  }

  return { primary, script, region };
}

/**
 * Normalizes a BCP 47 language tag to its canonical lowercase primary language
 * subtag (e.g. `en-US` → `en`, `eng` → `en`, `zh-Hans` / `zho` → `zh`).
 * Returns `null` for empty or non-language tags.
 */
export function normalizeLanguageTag(raw: string | null | undefined): string | null {
  return parseLanguageTag(raw)?.primary ?? null;
}

export function languageKeyAt(
  tag: ParsedLanguageTag | null,
  level: BilingualMatchLevel,
): string | null {
  if (!tag) return null;
  switch (level) {
    case 'primary':
      return tag.primary;
    case 'script':
      return tag.script ? `${tag.primary}-${tag.script}` : null;
    case 'region':
      return tag.region ? `${tag.primary}-${tag.region}` : null;
  }
}

function distinctPairMatch(
  a: ParsedLanguageTag,
  b: ParsedLanguageTag,
): { level: BilingualMatchLevel; keyA: string; keyB: string } | null {
  if (a.primary !== b.primary) {
    return { level: 'primary', keyA: a.primary, keyB: b.primary };
  }
  if (a.script && b.script && a.script !== b.script) {
    return {
      level: 'script',
      keyA: `${a.primary}-${a.script}`,
      keyB: `${b.primary}-${b.script}`,
    };
  }
  if (a.region && b.region && a.region !== b.region) {
    return {
      level: 'region',
      keyA: `${a.primary}-${a.region}`,
      keyB: `${b.primary}-${b.region}`,
    };
  }
  return null;
}

function parseOpfDocument(opf: string | Document | null | undefined): Document | null {
  if (!opf) return null;
  if (typeof opf === 'string') {
    if (!opf.trim()) return null;
    const parsed = new DOMParser().parseFromString(opf, 'application/xml');
    if (parsed.getElementsByTagName('parsererror').length > 0) return null;
    return parsed;
  }
  return opf;
}

/**
 * Extracts all `<dc:language>` tags from an OPF XML string or parsed XML
 * document as structured `ParsedLanguageTag`s, preserving document order and
 * distinct script/region variants (e.g. `zh-Hant` + `zh-Hans`, `pt-PT` + `pt-BR`).
 */
export function extractOpfLanguageTags(
  opf: string | Document | null | undefined,
): ParsedLanguageTag[] {
  const doc = parseOpfDocument(opf);
  if (!doc) return [];

  let nodes = Array.from(doc.getElementsByTagNameNS(DC_NS, 'language'));
  if (nodes.length === 0) {
    // Fallback for OPFs that omit or misdeclare the Dublin Core namespace.
    nodes = Array.from(doc.getElementsByTagName('*')).filter((el) => {
      const local = el.localName.toLowerCase();
      return local === 'language' || el.tagName.toLowerCase() === 'dc:language';
    });
  }

  const seen = new Set<string>();
  const tags: ParsedLanguageTag[] = [];
  for (const node of nodes) {
    const parsed = parseLanguageTag(node.textContent);
    if (!parsed) continue;
    const dedupeKey = `${parsed.primary}|${parsed.script ?? ''}|${parsed.region ?? ''}`;
    if (!seen.has(dedupeKey)) {
      seen.add(dedupeKey);
      tags.push(parsed);
    }
  }
  return tags;
}

/**
 * Extracts all distinct normalized `<dc:language>` primary subtags from an OPF
 * XML string or parsed XML document, preserving OPF document order.
 */
export function extractOpfLanguages(opf: string | Document | null | undefined): string[] {
  const seen = new Set<string>();
  const languages: string[] = [];
  for (const tag of extractOpfLanguageTags(opf)) {
    if (!seen.has(tag.primary)) {
      seen.add(tag.primary);
      languages.push(tag.primary);
    }
  }
  return languages;
}

/** Extracts OPF `<dc:language>` hints for content-based bilingual analysis (#277). */
export function extractOpfBilingualHint(
  opf: string | Document | null | undefined,
  isFixedLayout: boolean,
): BilingualOpfHint {
  const opfTags = extractOpfLanguageTags(opf);
  const seen = new Set<string>();
  const languages: string[] = [];
  for (const tag of opfTags) {
    if (!seen.has(tag.primary)) {
      seen.add(tag.primary);
      languages.push(tag.primary);
    }
  }
  return { isFixedLayout, opfTags, languages };
}

/**
 * Classifies OPF metadata hints: two or more distinct normalized `<dc:language>`
 * primary subtags on a reflowable EPUB produce an OPF-level bilingual hint.
 * Runtime detection treats this as a hint and verifies alternating pairs in the
 * chapters themselves (#277).
 */
export function detectBilingualBook(
  opf: string | Document | null | undefined,
  isFixedLayout: boolean,
): BilingualBookInfo {
  const languages = extractOpfLanguages(opf);
  const primary = languages[0] ?? null;
  if (isFixedLayout || languages.length < 2) {
    return {
      isBilingual: false,
      primary,
      secondary: [],
      languages,
    };
  }
  return {
    isBilingual: true,
    primary,
    secondary: languages.slice(1),
    languages,
  };
}

function explicitElementTag(element: Element): ParsedLanguageTag | null {
  const xmlLang =
    element.getAttributeNS(XML_NS, 'lang') || element.getAttribute('xml:lang') || null;
  const parsedXml = parseLanguageTag(xmlLang);
  if (parsedXml) return parsedXml;
  return parseLanguageTag(element.getAttribute('lang'));
}

function explicitElementLanguage(
  element: Element,
  level: BilingualMatchLevel = 'primary',
): string | null {
  return languageKeyAt(explicitElementTag(element), level);
}

function hasExplicitPrimaryBlockDescendant(
  element: Element,
  primary: string,
  level: BilingualMatchLevel,
): boolean {
  for (const descendant of element.querySelectorAll('*')) {
    const tag = descendant.localName.toLowerCase();
    if (!BLOCK_LEVEL_TAGS.has(tag)) continue;
    if (explicitElementLanguage(descendant, level) === primary) return true;
  }
  return false;
}

function isMeaningfulChildNode(node: ChildNode): boolean {
  if (node.nodeType === Node.COMMENT_NODE) return false;
  if (node.nodeType === Node.TEXT_NODE) return (node.textContent ?? '').trim().length > 0;
  return node.nodeType === Node.ELEMENT_NODE;
}

function isBrElement(node: ChildNode): node is Element {
  return node.nodeType === Node.ELEMENT_NODE && (node as Element).localName.toLowerCase() === 'br';
}

function isInlineTaggedElement(node: ChildNode): node is Element {
  if (node.nodeType !== Node.ELEMENT_NODE) return false;
  const el = node as Element;
  const tag = el.localName.toLowerCase();
  return tag !== 'br' && !BLOCK_LEVEL_TAGS.has(tag) && !SKIP_SUBTREE_TAGS.has(tag);
}

function isSecondaryInlineElement(
  node: ChildNode,
  secondarySet: ReadonlySet<string>,
  primary: string,
  level: BilingualMatchLevel,
  ancestorsWithPrimary?: ReadonlySet<Element>,
): node is Element {
  if (!isInlineTaggedElement(node)) return false;
  const lang = explicitElementLanguage(node, level);
  if (lang === null || !secondarySet.has(lang)) return false;
  if (ancestorsWithPrimary) return !ancestorsWithPrimary.has(node);
  return !hasExplicitPrimaryBlockDescendant(node, primary, level);
}

/**
 * Resolves the fallback language inherited by untagged blocks in `chapter` when
 * neither `<body>` nor `<html>` declares `lang`/`xml:lang`.
 */
function resolveChapterBaseTag(
  chapter: Document,
  opfTags: readonly ParsedLanguageTag[],
): ParsedLanguageTag | null {
  const body = chapter.body;
  const root = chapter.documentElement;
  const explicitRoot =
    root && !root.hasAttribute('data-synapse-inferred-lang') ? explicitElementTag(root) : null;
  const explicit = (body ? explicitElementTag(body) : null) ?? explicitRoot;
  if (explicit) return explicit;
  if (opfTags.length === 0) return null;
  if (opfTags.length === 1 || !body) return opfTags[0] ?? null;

  const first = opfTags[0]!;
  const second = opfTags[1]!;
  const pair = distinctPairMatch(first, second);
  if (!pair) return first;

  // When OPF lists target language first (e.g. `zh-Hans`, `en`) and the chapter
  // omits `<html lang>` while tagging only translation blocks with `zh-Hans`,
  // untagged sibling blocks belong to the other OPF language (`en`).
  let sawFirst = false;
  let sawSecond = false;
  for (const el of body.querySelectorAll('*')) {
    const tag = el.localName.toLowerCase();
    if (!SECONDARY_BLOCK_TAGS.has(tag)) continue;
    const key = explicitElementLanguage(el, pair.level);
    if (key === pair.keyA) sawFirst = true;
    else if (key === pair.keyB) sawSecond = true;
    if (sawFirst && sawSecond) break;
  }
  if (sawFirst && !sawSecond) return second;
  return first;
}

interface LangSummary {
  firstPrimary: string | null;
  firstScript: string | null;
  firstRegion: string | null;
  hasDistinct: boolean;
}

function createLangSummary(): LangSummary {
  return { firstPrimary: null, firstScript: null, firstRegion: null, hasDistinct: false };
}

function addTagToSummary(summary: LangSummary, tag: ParsedLanguageTag | null): void {
  if (!tag || summary.hasDistinct) return;
  if (summary.firstPrimary === null) {
    summary.firstPrimary = tag.primary;
    summary.firstScript = tag.script;
    summary.firstRegion = tag.region;
    return;
  }
  if (tag.primary !== summary.firstPrimary) {
    summary.hasDistinct = true;
    return;
  }
  if (tag.script !== null) {
    if (summary.firstScript === null) summary.firstScript = tag.script;
    else if (summary.firstScript !== tag.script) summary.hasDistinct = true;
  }
  if (tag.region !== null) {
    if (summary.firstRegion === null) summary.firstRegion = tag.region;
    else if (summary.firstRegion !== tag.region) summary.hasDistinct = true;
  }
}

function mergeLangSummary(target: LangSummary, source: LangSummary): void {
  if (target.hasDistinct) return;
  if (source.hasDistinct) {
    target.hasDistinct = true;
    return;
  }
  if (source.firstPrimary !== null) {
    addTagToSummary(target, {
      primary: source.firstPrimary,
      script: source.firstScript,
      region: source.firstRegion,
    });
  }
}

/**
 * Inspects a chapter DOM in a single O(N) bottom-up pass without mutating it,
 * counting adjacent alternating pairs of distinct languages across prose
 * blocks, lists (including `<br>`-separated inline translations), and tables
 * (including whole-cell `<td><span lang>` translations) (#277).
 */
export function analyzeBilingualChapter(
  chapter: Document,
  opfHint: BilingualOpfHint,
): ChapterBilingualAnalysis {
  if (opfHint.isFixedLayout || !chapter.body) {
    return { pairs: [], totalBlocks: 0 };
  }

  const body = chapter.body;
  const baseTag = resolveChapterBaseTag(chapter, opfHint.opfTags);

  interface MutableEvidence {
    level: BilingualMatchLevel;
    langA: string;
    langB: string;
    aFirstCount: number;
    bFirstCount: number;
    nonHeadingPairCount: number;
  }

  const byPair = new Map<string, MutableEvidence>();
  let totalBlocks = 0;

  const recordPair = (
    match: { level: BilingualMatchLevel; keyA: string; keyB: string },
    isHeading: boolean,
  ): void => {
    const forward = match.keyA < match.keyB;
    const langA = forward ? match.keyA : match.keyB;
    const langB = forward ? match.keyB : match.keyA;
    const id = `${match.level}|${langA}|${langB}`;
    let entry = byPair.get(id);
    if (!entry) {
      entry = {
        level: match.level,
        langA,
        langB,
        aFirstCount: 0,
        bFirstCount: 0,
        nonHeadingPairCount: 0,
      };
      byPair.set(id, entry);
    }
    if (forward) entry.aFirstCount += 1;
    else entry.bFirstCount += 1;
    if (!isHeading) entry.nonHeadingPairCount += 1;
  };

  interface VisitResult {
    readonly kind: 'unit' | 'mixed' | 'other';
    readonly tag: ParsedLanguageTag | null;
    readonly category: PairCategory | null;
    readonly blockCount: number;
    readonly langSummary: LangSummary;
  }

  const emptyResult = (): VisitResult => ({
    kind: 'other',
    tag: null,
    category: null,
    blockCount: 0,
    langSummary: createLangSummary(),
  });

  const visit = (element: Element, inheritedTag: ParsedLanguageTag | null): VisitResult => {
    const tagName = element.localName.toLowerCase();
    if (element !== body) {
      if (tagName === 'html' || tagName === 'body' || SKIP_SUBTREE_TAGS.has(tagName)) {
        return emptyResult();
      }
      if (element.hasAttribute('hidden')) return emptyResult();
    }

    const explicit = element === body ? null : explicitElementTag(element);
    const effective = explicit ?? inheritedTag;
    const isSecondaryBlock = element !== body && SECONDARY_BLOCK_TAGS.has(tagName);

    let hasBlockElementChild = element === body;
    if (!hasBlockElementChild) {
      for (const child of Array.from(element.children)) {
        const childTag = child.localName.toLowerCase();
        if (BLOCK_LEVEL_TAGS.has(childTag)) {
          hasBlockElementChild = true;
          break;
        }
      }
    }

    // Leaf / inline-content block fast path (no block-level children).
    if (isSecondaryBlock && !hasBlockElementChild) {
      const meaningful: ChildNode[] = [];
      let hasBr = false;
      for (const node of Array.from(element.childNodes)) {
        if (!isMeaningfulChildNode(node)) continue;
        meaningful.push(node);
        if (isBrElement(node)) hasBr = true;
      }

      // Whole-block inline translation: `<td><span lang="it">…</span></td>` (#281).
      if (meaningful.length === 1) {
        const only = meaningful[0];
        if (only && isInlineTaggedElement(only)) {
          const inlineTag = explicitElementTag(only);
          if (inlineTag) {
            const summary = createLangSummary();
            addTagToSummary(summary, inlineTag);
            return {
              kind: 'unit',
              tag: inlineTag,
              category: pairCategoryOf(element),
              blockCount: 1,
              langSummary: summary,
            };
          }
        }
      }

      // `<br>`-separated shared block: `<li>Original<br/><span lang="zh">译文</span></li>` (#281).
      if (meaningful.length >= 2 && hasBr && effective) {
        const segments: ChildNode[][] = [[]];
        for (const node of meaningful) {
          if (isBrElement(node)) segments.push([]);
          else segments[segments.length - 1]?.push(node);
        }
        const segmentTags: (ParsedLanguageTag | null)[] = segments.map((seg) => {
          if (seg.length === 0) return null;
          if (
            seg.every((node) => isInlineTaggedElement(node) && explicitElementTag(node) !== null)
          ) {
            const firstInlineTag = explicitElementTag(seg[0] as Element)!;
            const allSame = seg.every((node) => {
              const t = explicitElementTag(node as Element);
              return t !== null && distinctPairMatch(firstInlineTag, t) === null;
            });
            return allSame ? firstInlineTag : effective;
          }
          return effective;
        });

        let brLeadMatch: { level: BilingualMatchLevel; keyA: string; keyB: string } | null = null;
        for (let i = 0; i < segmentTags.length - 1; i += 1) {
          const left = segmentTags[i];
          const right = segmentTags[i + 1];
          if (!left || !right) continue;
          const match = distinctPairMatch(left, right);
          if (match) {
            brLeadMatch = match;
            break;
          }
        }
        if (brLeadMatch !== null) {
          const isHeading = pairCategoryOf(element) === 'heading';
          let matchedBlocks = 0;
          let i = 0;
          while (i < segmentTags.length - 1) {
            const left = segmentTags[i];
            if (left && languageKeyAt(left, brLeadMatch.level) === brLeadMatch.keyA) {
              const seen = new Set<string>();
              let j = i + 1;
              while (j < segmentTags.length && seen.size < MAX_MULTI_LANG_GROUP) {
                const candidate = segmentTags[j];
                const key = candidate ? languageKeyAt(candidate, brLeadMatch.level) : null;
                if (!key || key === brLeadMatch.keyA || seen.has(key)) break;
                seen.add(key);
                j += 1;
              }
              if (seen.size > 0) {
                for (const secKey of seen) {
                  recordPair(
                    { level: brLeadMatch.level, keyA: brLeadMatch.keyA, keyB: secKey },
                    isHeading,
                  );
                }
                matchedBlocks += 1 + seen.size;
                i = j;
                continue;
              }
            }
            i += 1;
          }
          totalBlocks += matchedBlocks;
          return {
            kind: 'mixed',
            tag: effective,
            category: null,
            blockCount: 0,
            langSummary: {
              firstPrimary: effective.primary,
              firstScript: effective.script,
              firstRegion: effective.region,
              hasDistinct: true,
            },
          };
        }
      }

      if (
        effective !== null &&
        meaningful.length > 0 &&
        (element.textContent ?? '').trim() !== ''
      ) {
        const summary = createLangSummary();
        addTagToSummary(summary, effective);
        return {
          kind: 'unit',
          tag: effective,
          category: pairCategoryOf(element),
          blockCount: 1,
          langSummary: summary,
        };
      }
      return emptyResult();
    }

    // Container pass: visit each direct child once and pair adjacent same-category units.
    const children = Array.from(element.children);
    const childResults: VisitResult[] = [];
    const summary = createLangSummary();
    if (explicit !== null) addTagToSummary(summary, explicit);

    let hasMixedChild = false;
    let childBlocks = 0;
    for (const child of children) {
      const result = visit(child, effective);
      childResults.push(result);
      mergeLangSummary(summary, result.langSummary);
      if (result.kind === 'mixed') hasMixedChild = true;
      childBlocks += result.blockCount;
    }

    let leadPairSignature: { level: BilingualMatchLevel; keyA: string; keyB: string } | null = null;
    for (let i = 0; i < childResults.length - 1; i += 1) {
      const a = childResults[i]!;
      const b = childResults[i + 1]!;
      if (
        a.kind !== 'unit' ||
        b.kind !== 'unit' ||
        a.category === null ||
        a.category !== b.category
      )
        continue;
      if (!a.tag || !b.tag) continue;
      const match = distinctPairMatch(a.tag, b.tag);
      if (match) {
        leadPairSignature = match;
        break;
      }
    }

    let pairedAny = false;
    if (leadPairSignature !== null) {
      let i = 0;
      while (i < childResults.length - 1) {
        const a = childResults[i]!;
        if (
          a.kind === 'unit' &&
          a.category !== null &&
          a.tag &&
          languageKeyAt(a.tag, leadPairSignature.level) === leadPairSignature.keyA
        ) {
          const seen = new Set<string>();
          let j = i + 1;
          while (j < childResults.length && seen.size < MAX_MULTI_LANG_GROUP) {
            const candidate = childResults[j]!;
            if (candidate.kind !== 'unit' || candidate.category !== a.category || !candidate.tag) {
              break;
            }
            const key = languageKeyAt(candidate.tag, leadPairSignature.level);
            if (!key || key === leadPairSignature.keyA || seen.has(key)) break;
            seen.add(key);
            j += 1;
          }
          if (seen.size > 0) {
            for (const secKey of seen) {
              recordPair(
                {
                  level: leadPairSignature.level,
                  keyA: leadPairSignature.keyA,
                  keyB: secKey,
                },
                a.category === 'heading',
              );
            }
            pairedAny = true;
            i = j;
            continue;
          }
        }
        i += 1;
      }
    }

    const isMixed = pairedAny || hasMixedChild || summary.hasDistinct;
    if (element === body || isMixed) {
      totalBlocks += childBlocks;
      return {
        kind: 'mixed',
        tag: effective,
        category: null,
        blockCount: 0,
        langSummary: { ...summary, hasDistinct: true },
      };
    }

    if (isSecondaryBlock) {
      if (effective !== null && (childBlocks > 0 || (element.textContent ?? '').trim() !== '')) {
        addTagToSummary(summary, effective);
        return {
          kind: 'unit',
          tag: effective,
          category: pairCategoryOf(element),
          blockCount: Math.max(1, childBlocks),
          langSummary: summary,
        };
      }
      return emptyResult();
    }

    return {
      kind: 'other',
      tag: effective,
      category: null,
      blockCount: childBlocks,
      langSummary: summary,
    };
  };

  visit(body, baseTag);
  return { pairs: Array.from(byPair.values()), totalBlocks };
}

function opfOrderIndex(
  opfTags: readonly ParsedLanguageTag[],
  key: string,
  level: BilingualMatchLevel,
): number {
  for (let i = 0; i < opfTags.length; i += 1) {
    if (languageKeyAt(opfTags[i] ?? null, level) === key) return i;
  }
  return Number.MAX_SAFE_INTEGER;
}

/**
 * Resolves book-level bilingual classification and original/translation role
 * assignment from chapter analyses + OPF hints (#277).
 *
 * - Treats `dc:language` as a hint only: a book is bilingual only when chapters
 *   show repeated alternating pairs between two distinct languages (including
 *   script/region pairs like `zh-Hant`/`zh-Hans` and `pt-PT`/`pt-BR`).
 * - Picks the language that comes first in most pairs as original; falls back
 *   to OPF `<dc:language>` order only on an exact tie.
 * - Applies the user's per-book `swapped` override when requested.
 */
export function resolveBookBilingualInfo(
  opfHint: BilingualOpfHint,
  analyses: readonly ChapterBilingualAnalysis[],
  swapped = false,
): BilingualBookInfo {
  if (opfHint.isFixedLayout) {
    return {
      isBilingual: false,
      primary: opfHint.languages[0] ?? null,
      secondary: [],
      languages: opfHint.languages,
    };
  }

  interface Aggregated {
    level: BilingualMatchLevel;
    langA: string;
    langB: string;
    aFirstCount: number;
    bFirstCount: number;
    nonHeadingPairCount: number;
  }

  const aggregated = new Map<string, Aggregated>();
  let totalBlocks = 0;
  for (const analysis of analyses) {
    totalBlocks += analysis.totalBlocks;
    for (const pair of analysis.pairs) {
      const id = `${pair.level}|${pair.langA}|${pair.langB}`;
      const existing = aggregated.get(id);
      if (existing) {
        existing.aFirstCount += pair.aFirstCount;
        existing.bFirstCount += pair.bFirstCount;
        existing.nonHeadingPairCount += pair.nonHeadingPairCount;
      } else {
        aggregated.set(id, { ...pair });
      }
    }
  }

  const candidates = Array.from(aggregated.values()).sort((one, two) => {
    const totalDiff = two.aFirstCount + two.bFirstCount - (one.aFirstCount + one.bFirstCount);
    if (totalDiff !== 0) return totalDiff;
    const bodyDiff = two.nonHeadingPairCount - one.nonHeadingPairCount;
    if (bodyDiff !== 0) return bodyDiff;
    return one.langA.localeCompare(two.langA);
  });

  const best = candidates[0];
  if (!best) {
    return {
      isBilingual: false,
      primary: opfHint.languages[0] ?? null,
      secondary: [],
      languages: opfHint.languages,
    };
  }

  const bestTotal = best.aFirstCount + best.bFirstCount;
  const hasOpfPairHint =
    opfOrderIndex(opfHint.opfTags, best.langA, best.level) !== Number.MAX_SAFE_INTEGER &&
    opfOrderIndex(opfHint.opfTags, best.langB, best.level) !== Number.MAX_SAFE_INTEGER;

  // Reject single quoted passages + translations in monolingual books and
  // Gutenberg multi-language books where only one block is ever paired (#277).
  const meetsThreshold =
    bestTotal >= 2 &&
    best.nonHeadingPairCount >= 1 &&
    (hasOpfPairHint || bestTotal >= 3 || bestTotal * 4 >= totalBlocks);

  if (!meetsThreshold) {
    return {
      isBilingual: false,
      primary: opfHint.languages[0] ?? null,
      secondary: [],
      languages: opfHint.languages,
    };
  }

  let detectedPrimary: string;
  let detectedSecondaryFirst: string;
  if (best.aFirstCount > best.bFirstCount) {
    detectedPrimary = best.langA;
    detectedSecondaryFirst = best.langB;
  } else if (best.bFirstCount > best.aFirstCount) {
    detectedPrimary = best.langB;
    detectedSecondaryFirst = best.langA;
  } else {
    const orderA = opfOrderIndex(opfHint.opfTags, best.langA, best.level);
    const orderB = opfOrderIndex(opfHint.opfTags, best.langB, best.level);
    if (orderB < orderA) {
      detectedPrimary = best.langB;
      detectedSecondaryFirst = best.langA;
    } else {
      detectedPrimary = best.langA;
      detectedSecondaryFirst = best.langB;
    }
  }

  const detectedSecondary: string[] = [detectedSecondaryFirst];
  for (const candidate of candidates.slice(1)) {
    if (candidate.level !== best.level) continue;
    if (candidate.aFirstCount + candidate.bFirstCount < 2 || candidate.nonHeadingPairCount < 1) {
      continue;
    }
    if (candidate.langA === detectedPrimary && !detectedSecondary.includes(candidate.langB)) {
      detectedSecondary.push(candidate.langB);
    } else if (
      candidate.langB === detectedPrimary &&
      !detectedSecondary.includes(candidate.langA)
    ) {
      detectedSecondary.push(candidate.langA);
    }
  }

  if (swapped) {
    const swappedPrimary = detectedSecondary[0]!;
    const swappedSecondary = [detectedPrimary, ...detectedSecondary.slice(1)];
    return {
      isBilingual: true,
      primary: swappedPrimary,
      secondary: swappedSecondary,
      languages: [swappedPrimary, ...swappedSecondary],
      matchLevel: best.level,
    };
  }

  return {
    isBilingual: true,
    primary: detectedPrimary,
    secondary: detectedSecondary,
    languages: [detectedPrimary, ...detectedSecondary],
    matchLevel: best.level,
  };
}

/**
 * Returns `info` with its primary and first secondary language swapped (or
 * unchanged when `swapped` is false or `info` is not bilingual).
 */
export function applyBilingualSwap(info: BilingualBookInfo, swapped: boolean): BilingualBookInfo {
  if (!swapped || !info.isBilingual || !info.primary || info.secondary.length === 0) {
    return info;
  }
  const nextPrimary = info.secondary[0]!;
  const nextSecondary = [info.primary, ...info.secondary.slice(1)];
  return {
    ...info,
    primary: nextPrimary,
    secondary: nextSecondary,
    languages: [nextPrimary, ...nextSecondary],
  };
}

/** Removes all SynapseRead bilingual marker attributes from `chapter`. */
export function clearBilingualChapterMarkers(chapter: Document): void {
  const body = chapter.body;
  if (!body) return;
  for (const marked of body.querySelectorAll(
    `[${BILINGUAL_ATTR}], [${BILINGUAL_PAIR_ATTR}], [${BILINGUAL_LANG_ATTR}], [${BILINGUAL_GROUP_ATTR}], [${BILINGUAL_PAIRED_LANGS_ATTR}], [${BILINGUAL_SHARED_BLOCK_ATTR}]`,
  )) {
    marked.removeAttribute(BILINGUAL_ATTR);
    marked.removeAttribute(BILINGUAL_PAIR_ATTR);
    marked.removeAttribute(BILINGUAL_LANG_ATTR);
    marked.removeAttribute(BILINGUAL_GROUP_ATTR);
    marked.removeAttribute(BILINGUAL_PAIRED_LANGS_ATTR);
    marked.removeAttribute(BILINGUAL_SHARED_BLOCK_ATTR);
  }
}

/**
 * Marks secondary-language translation blocks, pure secondary containers,
 * shared-block inline translations (whole-block or `<br>`-separated), and
 * adjacent original/translation pairs in-place using `data-synapse-bilingual*`
 * attributes only. Never inserts, removes, wraps, or reorders DOM nodes so
 * EPUB CFIs stay 100% stable.
 *
 * Chapters whose marked secondary blocks are mostly unpaired with an original
 * (e.g. foreign-language appendices or anthologies, #279) are left unmarked.
 *
 * Returns `true` when at least one secondary translation unit was marked.
 */
export function markBilingualChapter(
  chapter: Document,
  info: BilingualBookInfo,
  opfHint?: BilingualOpfHint,
): boolean {
  const body = chapter.body;
  if (!body) return false;

  // Clear previous bilingual markers (preserving any temporary reveal attribute)
  // so re-running on the same document (including after swap) is idempotent.
  clearBilingualChapterMarkers(chapter);

  if (!info.isBilingual || !info.primary || info.secondary.length === 0) return false;

  const primary = info.primary;
  const secondarySet = new Set(info.secondary);
  const matchLevel: BilingualMatchLevel = info.matchLevel ?? 'primary';

  const baseBodyTag = resolveChapterBaseTag(chapter, opfHint?.opfTags ?? []);
  const baseBodyLang = languageKeyAt(baseBodyTag, matchLevel);

  // Single O(N) pre-pass: collect ancestors of any explicit primary-language
  // block, whole-block inline primary element, or `<br>`-separated primary
  // inline segment so secondary containers never swallow primary content (#277).
  const ancestorsWithPrimary = new Set<Element>();
  const markAncestorsPrimary = (el: Element): void => {
    for (let cur = el.parentElement; cur && cur !== body; cur = cur.parentElement) {
      if (ancestorsWithPrimary.has(cur)) break;
      ancestorsWithPrimary.add(cur);
    }
  };
  const scanForPrimary = (parent: Element): void => {
    for (const child of Array.from(parent.children)) {
      const tag = child.localName.toLowerCase();
      if (tag === 'html' || tag === 'body' || SKIP_SUBTREE_TAGS.has(tag)) continue;
      const explicitLang = explicitElementLanguage(child, matchLevel);
      if (BLOCK_LEVEL_TAGS.has(tag) && explicitLang === primary) {
        markAncestorsPrimary(child);
      }
      if (SECONDARY_BLOCK_TAGS.has(tag)) {
        const meaningful = Array.from(child.childNodes).filter(isMeaningfulChildNode);
        if (meaningful.length === 1) {
          const only = meaningful[0];
          if (
            only &&
            isInlineTaggedElement(only) &&
            explicitElementLanguage(only, matchLevel) === primary
          ) {
            ancestorsWithPrimary.add(child);
            markAncestorsPrimary(child);
          }
        } else if (meaningful.length >= 2 && meaningful.some(isBrElement)) {
          const segments: ChildNode[][] = [[]];
          for (const node of meaningful) {
            if (isBrElement(node)) segments.push([]);
            else segments[segments.length - 1]?.push(node);
          }
          const hasPrimarySegment = segments.some(
            (seg) =>
              seg.length > 0 &&
              seg.every(
                (node) =>
                  isInlineTaggedElement(node) &&
                  explicitElementLanguage(node, matchLevel) === primary,
              ),
          );
          if (hasPrimarySegment) {
            ancestorsWithPrimary.add(child);
            markAncestorsPrimary(child);
          }
        }
      }
      scanForPrimary(child);
    }
  };
  scanForPrimary(body);

  /** Inline secondary elements paired with original text via `<br>` inside the same block. */
  const brPairedSecondaryElements = new Set<Element>();
  /** Blocks whose sole meaningful content is a marked secondary inline element (e.g. `<td><span lang="it">…</span></td>`). */
  const wholeBlockSecondaryParent = new Map<Element, Element>();
  let nextGroupId = 1;

  const markSharedBlockInlineTranslations = (block: Element): boolean => {
    const meaningful = Array.from(block.childNodes).filter(isMeaningfulChildNode);
    if (meaningful.length === 0) return false;

    // Whole-block inline translation: `<td><span lang="it">…</span></td>` (#281).
    if (meaningful.length === 1) {
      const only = meaningful[0];
      if (
        only &&
        isSecondaryInlineElement(only, secondarySet, primary, matchLevel, ancestorsWithPrimary)
      ) {
        const inlineLang = explicitElementLanguage(only, matchLevel);
        only.setAttribute(BILINGUAL_ATTR, 'secondary');
        if (inlineLang) only.setAttribute(BILINGUAL_LANG_ATTR, inlineLang);
        wholeBlockSecondaryParent.set(block, only);
        return true;
      }
      return false;
    }

    // `<br>`-separated inline translation inside a shared block:
    // `<li>Original<br/><span lang="zh">译文</span></li>` (#281).
    if (!meaningful.some(isBrElement)) return false;

    const segments: ChildNode[][] = [[]];
    const separators: Element[] = [];
    for (const node of meaningful) {
      if (isBrElement(node)) {
        separators.push(node);
        segments.push([]);
      } else {
        segments[segments.length - 1]?.push(node);
      }
    }

    const segmentKinds = segments.map((seg): 'empty' | 'secondary' | 'primary' => {
      if (seg.length === 0) return 'empty';
      return seg.every((node) =>
        isSecondaryInlineElement(node, secondarySet, primary, matchLevel, ancestorsWithPrimary),
      )
        ? 'secondary'
        : 'primary';
    });

    if (!segmentKinds.includes('primary') || !segmentKinds.includes('secondary')) {
      return false;
    }

    const groupId = String(nextGroupId);
    nextGroupId += 1;
    const secondaryLangsInBlock = new Set<string>();
    let markedAny = false;
    for (let idx = 0; idx < segments.length; idx += 1) {
      if (segmentKinds[idx] !== 'secondary') continue;
      const seg = segments[idx] ?? [];
      let segLang: string | null = null;
      for (const node of seg) {
        const el = node as Element;
        const lang = explicitElementLanguage(el, matchLevel);
        el.setAttribute(BILINGUAL_ATTR, 'secondary');
        if (lang) {
          el.setAttribute(BILINGUAL_LANG_ATTR, lang);
          secondaryLangsInBlock.add(lang);
          segLang ??= lang;
        }
        el.setAttribute(BILINGUAL_GROUP_ATTR, groupId);
        brPairedSecondaryElements.add(el);
        markedAny = true;
      }
      const br = idx > 0 ? separators[idx - 1] : separators[0];
      if (br) {
        br.setAttribute(BILINGUAL_ATTR, 'secondary');
        if (segLang) br.setAttribute(BILINGUAL_LANG_ATTR, segLang);
      }
    }
    if (markedAny) {
      block.setAttribute(BILINGUAL_GROUP_ATTR, groupId);
      // Mark primary segments so Translation view hides originals without mutating
      // DOM nodes or breaking CFIs (#286). When every primary segment consists of
      // inline elements (`<span lang="en">...</span>`), mark each element directly;
      // when any primary segment contains bare text nodes (`<li>Original<br/>...</li>`),
      // mark the shared block itself with `BILINGUAL_SHARED_BLOCK_ATTR` so CSS hides
      // the bare text and non-secondary children while keeping secondary spans visible.
      const pairedAttr = Array.from(secondaryLangsInBlock).join(' ');
      if (pairedAttr) {
        let hasBarePrimaryText = false;
        for (let idx = 0; idx < segments.length; idx += 1) {
          if (segmentKinds[idx] !== 'primary') continue;
          const seg = segments[idx] ?? [];
          if (seg.length > 0 && seg.every(isInlineTaggedElement)) {
            for (const node of seg) {
              const el = node as Element;
              el.setAttribute(BILINGUAL_PAIRED_LANGS_ATTR, pairedAttr);
              el.setAttribute(BILINGUAL_GROUP_ATTR, groupId);
            }
          } else if (seg.length > 0) {
            hasBarePrimaryText = true;
          }
          const br = idx < separators.length ? separators[idx] : separators[idx - 1];
          if (br) br.setAttribute(BILINGUAL_PAIRED_LANGS_ATTR, pairedAttr);
        }
        if (hasBarePrimaryText) {
          block.setAttribute(BILINGUAL_SHARED_BLOCK_ATTR, pairedAttr);
          for (const br of separators) {
            if (br.getAttribute(BILINGUAL_ATTR) === 'secondary') {
              br.setAttribute(BILINGUAL_PAIRED_LANGS_ATTR, pairedAttr);
            }
          }
        }
      }
    }
    return markedAny;
  };

  const markSubtree = (parent: Element, inheritedLang: string | null): void => {
    for (const child of Array.from(parent.children)) {
      const tag = child.localName.toLowerCase();
      if (tag === 'html' || tag === 'body' || SKIP_SUBTREE_TAGS.has(tag)) continue;
      if (child.getAttribute(BILINGUAL_ATTR) === 'secondary') continue;

      const explicitLang = explicitElementLanguage(child, matchLevel);
      const effectiveLang = explicitLang ?? inheritedLang;

      if (
        effectiveLang !== null &&
        secondarySet.has(effectiveLang) &&
        SECONDARY_BLOCK_TAGS.has(tag) &&
        !ancestorsWithPrimary.has(child)
      ) {
        child.setAttribute(BILINGUAL_ATTR, 'secondary');
        child.setAttribute(BILINGUAL_LANG_ATTR, effectiveLang);
        // Never double-mark descendants inside an already-marked secondary block.
        continue;
      }

      if (SECONDARY_BLOCK_TAGS.has(tag) && markSharedBlockInlineTranslations(child)) {
        // Whole-block or `<br>`-separated inline translation handled at this block.
        if (wholeBlockSecondaryParent.has(child)) continue;
      }

      markSubtree(child, effectiveLang);
    }
  };

  markSubtree(body, baseBodyLang);

  // Single O(N) pass: record ancestors of marked secondary elements so
  // `classifyDirectChild` never runs `querySelector` per sibling.
  const ancestorsWithMarkedSecondary = new Set<Element>();
  for (const marked of body.querySelectorAll(`[${BILINGUAL_ATTR}="secondary"]`)) {
    for (let cur = marked.parentElement; cur && cur !== body; cur = cur.parentElement) {
      if (ancestorsWithMarkedSecondary.has(cur)) break;
      ancestorsWithMarkedSecondary.add(cur);
    }
  }

  // Mark adjacent heterogeneous pairs per parent container. Pair ordering
  // (`primary → secondary` vs `secondary → primary`) is inferred per parent from
  // its first adjacent compatible heterogeneous block pair.
  type ChildKind = 'primary' | 'secondary' | 'other';

  const classifyDirectChild = (child: Element): ChildKind => {
    if (child.getAttribute(BILINGUAL_ATTR) === 'secondary') return 'secondary';
    if (wholeBlockSecondaryParent.has(child)) return 'secondary';
    if (child.hasAttribute('hidden')) return 'other';
    const tag = child.localName.toLowerCase();
    if (!SECONDARY_BLOCK_TAGS.has(tag)) return 'other';
    // A wrapper container that already holds marked secondary descendants is a
    // pair container rather than a primary block to pair with its siblings.
    if (ancestorsWithMarkedSecondary.has(child)) return 'other';
    return 'primary';
  };

  const pairedSecondaryUnits = new Set<Element>(brPairedSecondaryElements);

  const pairChildren = (parent: Element): void => {
    const children = Array.from(parent.children);
    if (children.length >= 2) {
      const kinds = children.map(classifyDirectChild);
      const categories = children.map(pairCategoryOf);

      let leadKind: 'primary' | 'secondary' | null = null;
      let followKind: 'primary' | 'secondary' | null = null;

      for (let i = 0; i < children.length - 1; i += 1) {
        const a = kinds[i];
        const b = kinds[i + 1];
        const catA = categories[i];
        const catB = categories[i + 1];
        if (
          catA !== null &&
          catA === catB &&
          ((a === 'primary' && b === 'secondary') || (a === 'secondary' && b === 'primary'))
        ) {
          leadKind = a;
          followKind = b;
          break;
        }
      }

      const maxSecondaryRun = Math.max(MAX_ONE_TO_MANY_RUN, info.secondary.length);
      const secondaryLangOf = (el: Element): string | null => {
        const inner = wholeBlockSecondaryParent.get(el) ?? el;
        return inner.getAttribute(BILINGUAL_LANG_ATTR);
      };

      if (leadKind === 'primary' && followKind === 'secondary') {
        let i = 0;
        while (i < children.length - 1) {
          const cat = categories[i];
          if (
            kinds[i] === 'primary' &&
            cat !== null &&
            kinds[i + 1] === 'secondary' &&
            categories[i + 1] === cat
          ) {
            let runEnd = i + 1;
            while (
              runEnd < children.length &&
              kinds[runEnd] === 'secondary' &&
              categories[runEnd] === cat
            ) {
              runEnd += 1;
            }
            const runLen = runEnd - (i + 1);
            const pairedEnd = runLen <= maxSecondaryRun ? runEnd : i + 2;
            const primaryEl = children[i]!;
            const groupId = String(nextGroupId);
            nextGroupId += 1;
            const pairedLangs = new Set<string>();

            primaryEl.setAttribute(BILINGUAL_PAIR_ATTR, 'lead');
            primaryEl.setAttribute(BILINGUAL_GROUP_ATTR, groupId);

            for (let j = i + 1; j < pairedEnd; j += 1) {
              const secEl = children[j]!;
              secEl.setAttribute(BILINGUAL_PAIR_ATTR, j === pairedEnd - 1 ? 'follow' : 'middle');
              secEl.setAttribute(BILINGUAL_GROUP_ATTR, groupId);
              const inner = wholeBlockSecondaryParent.get(secEl);
              if (inner) inner.setAttribute(BILINGUAL_GROUP_ATTR, groupId);
              const lang = secondaryLangOf(secEl);
              if (lang) pairedLangs.add(lang);
              pairedSecondaryUnits.add(inner ?? secEl);
            }
            if (pairedLangs.size > 0) {
              primaryEl.setAttribute(
                BILINGUAL_PAIRED_LANGS_ATTR,
                Array.from(pairedLangs).join(' '),
              );
            }
            i = pairedEnd;
          } else {
            i += 1;
          }
        }
      } else if (leadKind === 'secondary' && followKind === 'primary') {
        let i = 0;
        while (i < children.length - 1) {
          const cat = categories[i];
          if (kinds[i] === 'secondary' && cat !== null) {
            let secEnd = i + 1;
            while (
              secEnd < children.length &&
              kinds[secEnd] === 'secondary' &&
              categories[secEnd] === cat
            ) {
              secEnd += 1;
            }
            const runLen = secEnd - i;
            if (
              secEnd < children.length &&
              kinds[secEnd] === 'primary' &&
              categories[secEnd] === cat
            ) {
              const pairedStart = runLen <= maxSecondaryRun ? i : secEnd - 1;
              const primaryEl = children[secEnd]!;
              const groupId = String(nextGroupId);
              nextGroupId += 1;
              const pairedLangs = new Set<string>();

              for (let j = pairedStart; j < secEnd; j += 1) {
                const secEl = children[j]!;
                secEl.setAttribute(BILINGUAL_PAIR_ATTR, j === pairedStart ? 'lead' : 'middle');
                secEl.setAttribute(BILINGUAL_GROUP_ATTR, groupId);
                const inner = wholeBlockSecondaryParent.get(secEl);
                if (inner) inner.setAttribute(BILINGUAL_GROUP_ATTR, groupId);
                const lang = secondaryLangOf(secEl);
                if (lang) pairedLangs.add(lang);
                pairedSecondaryUnits.add(inner ?? secEl);
              }
              primaryEl.setAttribute(BILINGUAL_PAIR_ATTR, 'follow');
              primaryEl.setAttribute(BILINGUAL_GROUP_ATTR, groupId);
              if (pairedLangs.size > 0) {
                primaryEl.setAttribute(
                  BILINGUAL_PAIRED_LANGS_ATTR,
                  Array.from(pairedLangs).join(' '),
                );
              }
              i = secEnd + 1;
              continue;
            }
          }
          i += 1;
        }
      }
    }

    for (const child of children) {
      const tag = child.localName.toLowerCase();
      if (SKIP_SUBTREE_TAGS.has(tag)) continue;
      if (child.getAttribute(BILINGUAL_ATTR) === 'secondary') continue;
      if (wholeBlockSecondaryParent.has(child)) continue;
      pairChildren(child);
    }
  };

  pairChildren(body);

  // Per-chapter pairing gate (#279): if most of a chapter's marked secondary
  // units do not sit next to an original (e.g. a foreign-language anthology
  // chapter or appendix), leave the chapter untouched rather than hiding its text.
  const secondaryUnits = Array.from(
    body.querySelectorAll(`[${BILINGUAL_ATTR}="secondary"]`),
  ).filter((el) => el.localName.toLowerCase() !== 'br');
  if (secondaryUnits.length === 0) return false;

  const pairedCount = secondaryUnits.filter((el) => pairedSecondaryUnits.has(el)).length;
  const hasNonHeadingUnit = secondaryUnits.some((el) => pairCategoryOf(el) !== 'heading');
  const hasPairedNonHeadingUnit = secondaryUnits.some(
    (el) => pairedSecondaryUnits.has(el) && pairCategoryOf(el) !== 'heading',
  );

  if (
    pairedCount === 0 ||
    pairedCount * 2 < secondaryUnits.length ||
    (hasNonHeadingUnit && !hasPairedNonHeadingUnit)
  ) {
    clearBilingualChapterMarkers(chapter);
    return false;
  }

  return true;
}

/**
 * Returns the effective non-empty list of enabled secondary languages for a book.
 * Always falls back to `allSecondary` if `enabled` is null/empty or matches none.
 */
export function normalizeEnabledSecondaryLanguages(
  allSecondary: readonly string[],
  enabled?: readonly string[] | null,
): string[] {
  if (!enabled || enabled.length === 0) return [...allSecondary];
  const allowed = new Set(enabled);
  const filtered = allSecondary.filter((lang) => allowed.has(lang));
  return filtered.length > 0 ? filtered : [...allSecondary];
}

/** True when `visibility` hides at least one language in this bilingual/trilingual book. */
export function hasHiddenBilingualContent(
  visibility: BilingualVisibility,
  allSecondary: readonly string[],
): boolean {
  if (visibility.view === 'original' || visibility.view === 'translation') return true;
  if (allSecondary.length <= 1) return false;
  return (
    normalizeEnabledSecondaryLanguages(allSecondary, visibility.enabledSecondaryLanguages).length <
    allSecondary.length
  );
}

/** Which language role is primarily hidden under `visibility` (for UI labels & notices). */
export function hiddenBilingualRole(
  visibility: BilingualVisibility,
  allSecondary: readonly string[],
): 'translation' | 'original' | null {
  if (visibility.view === 'translation') return 'original';
  if (visibility.view === 'original') return 'translation';
  if (hasHiddenBilingualContent(visibility, allSecondary)) return 'translation';
  return null;
}

/**
 * True when `element` itself is hidden by `visibility` (and not temporarily
 * revealed via `data-synapse-bilingual-revealed="true"`, unless `ignoreReveal`).
 */
export function isElementHiddenByBilingualView(
  element: Element,
  visibility: BilingualVisibility,
  options?: { readonly ignoreReveal?: boolean },
): boolean {
  if (!options?.ignoreReveal && element.getAttribute(BILINGUAL_REVEALED_ATTR) === 'true') {
    return false;
  }
  const enabled = visibility.enabledSecondaryLanguages;
  const enabledSet = enabled && enabled.length > 0 ? new Set(enabled) : null;

  if (element.getAttribute(BILINGUAL_ATTR) === 'secondary') {
    if (visibility.view === 'original') return true;
    if (enabledSet !== null) {
      const lang = element.getAttribute(BILINGUAL_LANG_ATTR);
      if (lang && !enabledSet.has(lang)) return true;
    }
    // `<br>` separators inside shared blocks carry both `secondary` (hidden in
    // Original view) and `paired-langs` (hidden in Translation view), so fall
    // through to the Translation-view check below when not already hidden.
    if (element.localName.toLowerCase() !== 'br') return false;
  }

  if (visibility.view === 'translation') {
    const pairedAttr =
      element.getAttribute(BILINGUAL_PAIRED_LANGS_ATTR) ??
      element.getAttribute(BILINGUAL_SHARED_BLOCK_ATTR);
    if (!pairedAttr) return false;
    if (enabledSet === null) return true;
    return pairedAttr.split(/\s+/).some((lang) => lang.length > 0 && enabledSet.has(lang));
  }

  return false;
}

/**
 * Walks up from `element` to `body` and returns the nearest ancestor (or
 * `element` itself) currently hidden by `visibility`, or `null`.
 */
export function findHiddenBilingualAncestor(
  element: Element | null,
  visibility: BilingualVisibility,
  options?: { readonly ignoreReveal?: boolean },
): Element | null {
  for (let cur = element; cur; cur = cur.parentElement) {
    const tag = cur.localName.toLowerCase();
    if (tag === 'body' || tag === 'html') break;
    // A secondary unit determines its own visibility; never let an enclosing
    // `shared-block` parent misclassify a visible secondary span as hidden primary.
    if (cur.getAttribute(BILINGUAL_ATTR) === 'secondary') {
      return isElementHiddenByBilingualView(cur, visibility, options) ? cur : null;
    }
    if (isElementHiddenByBilingualView(cur, visibility, options)) return cur;
  }
  return null;
}

export interface BilingualPeekMatch {
  readonly groupId: string;
  readonly anchorElement: Element;
  readonly hiddenElements: readonly Element[];
  readonly kind: 'translation' | 'original';
}

/**
 * Resolves the visible paired paragraph/block containing `target` and its
 * currently-hidden counterpart elements under `visibility` (#282, #286).
 *
 * - In `both` view, returns `null` (languages unchecked by the reader stay hidden).
 * - In `original` view, returns only hidden *enabled* secondary translations.
 * - In `translation` view, returns only the hidden primary original (never
 *   secondary languages the reader explicitly disabled).
 * - Returns `null` for unpaired paragraphs or when nothing eligible is hidden.
 */
export function findBilingualPeekMatch(
  target: Element | null,
  chapterDoc: Document,
  visibility: BilingualVisibility,
): BilingualPeekMatch | null {
  if (!target || !chapterDoc.body || visibility.view === 'both') return null;
  if (findHiddenBilingualAncestor(target, visibility) !== null) return null;

  const anchor = target.closest(`[${BILINGUAL_GROUP_ATTR}]`);
  if (!anchor || anchor === chapterDoc.body) return null;
  const groupId = anchor.getAttribute(BILINGUAL_GROUP_ATTR);
  if (!groupId) return null;
  if (findHiddenBilingualAncestor(anchor, visibility) !== null) return null;

  const enabled = visibility.enabledSecondaryLanguages;
  const enabledSet = enabled && enabled.length > 0 ? new Set(enabled) : null;
  const members = Array.from(
    chapterDoc.body.querySelectorAll(`[${BILINGUAL_GROUP_ATTR}="${groupId}"]`),
  );

  if (visibility.view === 'translation') {
    // Only peek the hidden original (primary), never secondary languages the
    // reader explicitly disabled in a trilingual book (#282, #286).
    const hiddenElements = members.filter(
      (el) =>
        el !== anchor &&
        el.localName.toLowerCase() !== 'br' &&
        el.getAttribute(BILINGUAL_ATTR) !== 'secondary' &&
        isElementHiddenByBilingualView(el, visibility),
    );
    if (hiddenElements.length === 0) return null;
    return { groupId, anchorElement: anchor, hiddenElements, kind: 'original' };
  }

  // `original` view: only peek enabled secondary translations, respecting any
  // trilingual language selection.
  const hiddenElements = members.filter((el) => {
    if (el === anchor || el.localName.toLowerCase() === 'br') return false;
    if (el.getAttribute(BILINGUAL_ATTR) !== 'secondary') return false;
    if (!isElementHiddenByBilingualView(el, visibility)) return false;
    if (enabledSet !== null) {
      const lang = el.getAttribute(BILINGUAL_LANG_ATTR);
      if (lang && !enabledSet.has(lang)) return false;
    }
    return true;
  });
  if (hiddenElements.length === 0) return null;
  return { groupId, anchorElement: anchor, hiddenElements, kind: 'translation' };
}

/**
 * Lists every visible paired paragraph/block in `chapterDoc` that currently has
 * hidden counterpart elements under `visibility`, in document order (#282).
 */
export function collectChapterBilingualPeekMatches(
  chapterDoc: Document,
  visibility: BilingualVisibility,
): BilingualPeekMatch[] {
  const body = chapterDoc.body;
  if (!body) return [];
  const seenGroups = new Set<string>();
  const matches: BilingualPeekMatch[] = [];
  for (const el of body.querySelectorAll(`[${BILINGUAL_GROUP_ATTR}]`)) {
    const groupId = el.getAttribute(BILINGUAL_GROUP_ATTR);
    if (!groupId || seenGroups.has(groupId)) continue;
    const match = findBilingualPeekMatch(el, chapterDoc, visibility);
    if (!match) continue;
    seenGroups.add(groupId);
    matches.push(match);
  }
  return matches;
}

/** Formats a normalized language key (`en`, `zh`, `ja`, `zh-hans`, `pt-br`) for menus (#286). */
export function formatBilingualLanguageName(langKey: string): string {
  const trimmed = langKey.trim().toLowerCase();
  if (!trimmed) return langKey;
  // Re-capitalize BCP 47 script (`Hans`) and region (`BR`) subtags for Intl.DisplayNames.
  const bcp47 = trimmed
    .split('-')
    .map((part, index) => {
      if (index === 0) return part;
      if (part.length === 4) return `${part[0]!.toUpperCase()}${part.slice(1)}`;
      if (part.length === 2) return part.toUpperCase();
      return part;
    })
    .join('-');
  try {
    const display = new Intl.DisplayNames(['en'], { type: 'language' }).of(bcp47);
    if (display && display.toLowerCase() !== trimmed) {
      return `${display[0]!.toUpperCase()}${display.slice(1)}`;
    }
  } catch {
    // Fall through to uppercase tag fallback.
  }
  return trimmed.toUpperCase();
}

/**
 * Generates minimal theme-aware CSS for bilingual/multi-language EPUB chapters.
 *
 * - `both`: mutes visible secondary blocks with the theme's WCAG AA
 *   `secondaryText` token, applies tight intra-pair vertical rhythm, and hides
 *   any disabled secondary languages in 3+ language books.
 * - `original`: hides unrevealed secondary blocks only, reverting primary-language
 *   typography 100% to native book layout.
 * - `translation`: hides paired primary blocks whose translation is active (leaving
 *   untranslated headings, figures, code, and solo paragraphs visible), hides any
 *   disabled secondary languages, and renders translations in normal text color (#286).
 */
export function buildBilingualCss(
  theme: ReadingTheme,
  viewOrShow: EpubBilingualView | boolean,
  options?: {
    readonly allSecondaryLanguages?: readonly string[];
    readonly enabledSecondaryLanguages?: readonly string[] | null;
  },
): string {
  const view: EpubBilingualView =
    typeof viewOrShow === 'boolean' ? (viewOrShow ? 'both' : 'original') : viewOrShow;

  if (view === 'original') {
    return `[${BILINGUAL_ATTR}="secondary"]:not([${BILINGUAL_REVEALED_ATTR}="true"]) {
  display: none !important;
}`;
  }

  const allSecondary = options?.allSecondaryLanguages ?? [];
  const activeSecondary =
    allSecondary.length > 0
      ? normalizeEnabledSecondaryLanguages(allSecondary, options?.enabledSecondaryLanguages)
      : (options?.enabledSecondaryLanguages?.filter((lang) => SAFE_LANG_KEY.test(lang)) ?? []);
  const activeSet = new Set(activeSecondary);
  const hiddenSecondary = allSecondary.filter(
    (lang) => SAFE_LANG_KEY.test(lang) && !activeSet.has(lang),
  );

  const hiddenSecondaryRule =
    hiddenSecondary.length > 0
      ? `${hiddenSecondary
          .map(
            (lang) =>
              `[${BILINGUAL_ATTR}="secondary"][${BILINGUAL_LANG_ATTR}="${lang}"]:not([${BILINGUAL_REVEALED_ATTR}="true"])`,
          )
          .join(',\n')} {
  display: none !important;
}`
      : '';

  if (view === 'translation') {
    const safeActive = activeSecondary.filter((lang) => SAFE_LANG_KEY.test(lang));
    const hidePrimarySelectors =
      safeActive.length > 0
        ? safeActive.map(
            (lang) =>
              `[${BILINGUAL_PAIRED_LANGS_ATTR}~="${lang}"]:not([${BILINGUAL_REVEALED_ATTR}="true"])`,
          )
        : [`[${BILINGUAL_PAIRED_LANGS_ATTR}]:not([${BILINGUAL_REVEALED_ATTR}="true"])`];
    const sharedBlockBase =
      safeActive.length > 0
        ? safeActive.map(
            (lang) =>
              `[${BILINGUAL_SHARED_BLOCK_ATTR}~="${lang}"]:not([${BILINGUAL_REVEALED_ATTR}="true"])`,
          )
        : [`[${BILINGUAL_SHARED_BLOCK_ATTR}]:not([${BILINGUAL_REVEALED_ATTR}="true"])`];
    const sharedBlockRules = `${sharedBlockBase.join(',\n')} {
  font-size: 0 !important;
  line-height: 0 !important;
  letter-spacing: 0 !important;
  word-spacing: 0 !important;
  visibility: hidden !important;
  user-select: none !important;
  -webkit-user-select: none !important;
}
${sharedBlockBase.map((sel) => `${sel}::marker`).join(',\n')} {
  font-size: var(--synapse-body-font-size, 1rem) !important;
  visibility: visible !important;
}
${sharedBlockBase.map((sel) => `${sel} > :not([${BILINGUAL_ATTR}="secondary"])`).join(',\n')} {
  display: none !important;
}
${sharedBlockBase.map((sel) => `${sel} > [${BILINGUAL_ATTR}="secondary"]:not(br)`).join(',\n')} {
  font-size: var(--synapse-body-font-size, 1rem) !important;
  line-height: var(--synapse-line-height, 1.75) !important;
  letter-spacing: normal !important;
  word-spacing: normal !important;
  visibility: visible !important;
  user-select: text !important;
  -webkit-user-select: text !important;
}`;
    const rules = [
      `${hidePrimarySelectors.join(',\n')} {\n  display: none !important;\n}`,
      sharedBlockRules,
      ...(hiddenSecondaryRule ? [hiddenSecondaryRule] : []),
    ];
    return rules.join('\n');
  }

  const resolved = resolveReadingTheme(theme, false);
  const palette = PAGE_PALETTES[resolved];

  const visibleRules = `[${BILINGUAL_ATTR}="secondary"] {
  color: ${palette.secondaryText} !important;
}
[${BILINGUAL_ATTR}="secondary"] :not(pre):not(code) {
  color: inherit;
}
p[${BILINGUAL_PAIR_ATTR}="lead"],
blockquote[${BILINGUAL_PAIR_ATTR}="lead"],
dd[${BILINGUAL_PAIR_ATTR}="lead"],
dt[${BILINGUAL_PAIR_ATTR}="lead"],
figcaption[${BILINGUAL_PAIR_ATTR}="lead"] {
  margin-bottom: 0.25em !important;
}
p[${BILINGUAL_PAIR_ATTR}="middle"],
blockquote[${BILINGUAL_PAIR_ATTR}="middle"],
dd[${BILINGUAL_PAIR_ATTR}="middle"],
dt[${BILINGUAL_PAIR_ATTR}="middle"],
figcaption[${BILINGUAL_PAIR_ATTR}="middle"] {
  margin-top: 0 !important;
  margin-bottom: 0.25em !important;
}
p[${BILINGUAL_PAIR_ATTR}="follow"],
blockquote[${BILINGUAL_PAIR_ATTR}="follow"],
dd[${BILINGUAL_PAIR_ATTR}="follow"],
dt[${BILINGUAL_PAIR_ATTR}="follow"],
figcaption[${BILINGUAL_PAIR_ATTR}="follow"] {
  margin-top: 0 !important;
  margin-bottom: 0.9em !important;
}
h1[${BILINGUAL_PAIR_ATTR}="lead"],
h2[${BILINGUAL_PAIR_ATTR}="lead"],
h3[${BILINGUAL_PAIR_ATTR}="lead"],
h4[${BILINGUAL_PAIR_ATTR}="lead"],
h5[${BILINGUAL_PAIR_ATTR}="lead"],
h6[${BILINGUAL_PAIR_ATTR}="lead"] {
  margin-bottom: 0.2em !important;
}
h1[${BILINGUAL_PAIR_ATTR}="middle"],
h2[${BILINGUAL_PAIR_ATTR}="middle"],
h3[${BILINGUAL_PAIR_ATTR}="middle"],
h4[${BILINGUAL_PAIR_ATTR}="middle"],
h5[${BILINGUAL_PAIR_ATTR}="middle"],
h6[${BILINGUAL_PAIR_ATTR}="middle"] {
  margin-top: 0 !important;
  margin-bottom: 0.2em !important;
}
h1[${BILINGUAL_PAIR_ATTR}="follow"],
h2[${BILINGUAL_PAIR_ATTR}="follow"],
h3[${BILINGUAL_PAIR_ATTR}="follow"],
h4[${BILINGUAL_PAIR_ATTR}="follow"],
h5[${BILINGUAL_PAIR_ATTR}="follow"],
h6[${BILINGUAL_PAIR_ATTR}="follow"] {
  margin-top: 0 !important;
}`;

  return hiddenSecondaryRule ? `${hiddenSecondaryRule}\n${visibleRules}` : visibleRules;
}
