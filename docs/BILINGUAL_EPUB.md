# Bilingual EPUB Packaging

SynapseRead detects stacked bilingual reflowable EPUBs automatically from the
chapter markup rather than trusting OPF `<dc:language>` order alone (`#271`,
`#277`). When translations are detected, the reader mutes them with a theme
contrast token, tightens intra-pair vertical spacing, and exposes **Show/Hide
Translation** (`⌥⌘T`) and **Swap Original and Translation**.

## Accepted packaging shapes

SynapseRead treats OPF `<dc:language>` entries as hints and inspects chapter
blocks for repeated alternating pairs of two distinct languages. A block's
language comes from its own `xml:lang` / `lang` attribute or its nearest
ancestor (including `<html>` / `<body>` and, when omitted, OPF `<dc:language>`).

All of the following shapes are supported:

1. **Standard EPUB 3 stacked bilingual packaging**
   - OPF declares two or more `<dc:language>` values (e.g. `en`, `zh-Hans`).
   - Chapters tag original blocks (or inherit from `<html lang="en">`) and tag
     each translated block (`<p lang="zh-Hans">`, `<h1 lang="zh-Hans">`,
     `<blockquote lang="zh-Hans">`, `<li>`, `<tr>`, `<table>`, `<aside>`, etc.).
2. **Target-language-first OPF (`bilingual_book_maker` with `lang` attributes)**
   - OPF lists the translation language first (e.g. `zh-Hans`, `en`), while
     chapters pair `<p lang="en">` followed by `<p lang="zh-Hans">`.
   - SynapseRead picks the language that appears first in most pairs (`en`) as
     the original and treats the following language (`zh-Hans`) as the
     translation.
3. **Single-language OPF with tagged translations (Calibre Ebook Translator)**
   - OPF declares a single `<dc:language>` (e.g. `en`), while translated blocks
     carry `lang="zh"` (or `xml:lang="zh"`).
   - Repeated alternating pairs enable bilingual mode automatically.
4. **Language variants and ISO 639-2/3 codes**
   - ISO 639-2 codes normalize to ISO 639-1 (`eng` matches `en`; `zho`, `chi`,
     and `cmn` match `zh`; `fra`/`fre` match `fr`, etc.).
   - Script and regional variant pairs such as `zh-Hant` with `zh-Hans` (or
     `zh-TW` with `zh-CN`) and `pt-PT` with `pt-BR` work as bilingual pairs.
5. **Inline shared-block translations**
   - Side-by-side table cells whose sole child is a tagged inline element
     (`<td><span lang="it">…</span></td>`).
   - `<br>`-separated translations inside a shared block
     (`<li>Original<br/><span lang="zh-Hans">译文</span></li>`).

## What is intentionally excluded

- **Books without block-level language tags:** if a book declares multiple
  `<dc:language>` entries in its OPF but does not tag translated blocks in the
  chapters, nothing is marked and no translation toggle is offered.
- **Monolingual books with occasional foreign quotes:** a single quoted passage
  next to its translation does not trigger bilingual mode; chapters receive no
  bilingual attributes, styles, or toolbar controls.
- **Unpaired foreign-language chapters and appendices:** in a bilingual book or
  anthology, chapters whose foreign-language blocks are not paired with original
  blocks are left untouched so hiding translations never hides an entire
  chapter (`#279`).
- **Fixed-layout (`pre-paginated`) EPUBs:** left untouched to preserve fixed
  coordinates.
- **Non-prose elements:** `<html>`, `<body>`, `<pre>`, `<code>`, `<ruby>`,
  `<rt>`, `<rp>`, `<svg>`, `<math>`, and mid-sentence inline foreign words
  (`<span lang="…">` inside an original sentence) are never marked.

## Swapping original and translation

When a book places the translation above the original—or when a reader wants to
hide the original language instead—choose **View ▸ Swap Original and
Translation** or click the swap button beside the translation toggle in the
toolbar. The choice is remembered per book.

## DOM and CFI stability

SynapseRead marks bilingual elements exclusively with `data-synapse-bilingual*`
attributes and an injected `<style>` sheet. No DOM nodes are added, removed,
wrapped, or reordered, so EPUB CFIs for highlights, bookmarks, and MindMap
excerpts remain unchanged across toggling and swapping.
