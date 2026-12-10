# Roadmap

Implementation plan derived from the SynapseRead requirements. Status reflects
what is on `main`.

**Scope:** the architecture is cross-platform (macOS and Windows); V1.0 ships for
macOS only (`aarch64-apple-darwin`, `x86_64-apple-darwin`).

## M1: Foundation (Phase 1), complete

| Task                                                                            | Status |
| ------------------------------------------------------------------------------- | ------ |
| Tauri v2 + React + TypeScript monorepo, Tailwind, Shadcn UI setup               | Done   |
| SQLite migration with the seven core tables; `user_version` migration runner    | Done   |
| Persistence commands, including the atomic `create_excerpt` write               | Done   |
| `read_text_stream` with `TextDecoderService` / `EncodingDetector`, UTF-8 lossy  | Done   |
| `types/domain.ts`: `AnchorLocation` union, `DocumentViewerProps`, MindMap types | Done   |
| Resizable Reader / MindMap / Inspector shell, collapsible to two panes          | Done   |
| `useStudySyncStore`: selection → excerpt → node, node → jump → pulse            | Done   |
| Canvas: draggable nodes, cross-link edges, persisted layout and viewport        | Done   |
| Inspector: edit title, notes, and tags                                          | Done   |
| CI, agent guidelines, documentation                                             | Done   |

## M2: Reader engines (Phase 2), complete

| Task                                                        | Status |
| ----------------------------------------------------------- | ------ |
| Path scope: id-based reads, native picker, asset scope, CSP | Done   |
| TXT engine, with the span map from ADR 0002                 | Done   |
| PDF engine, with captures from ADR 0003                     | Done   |
| EPUB engine, with the content rules from ADR 0005           | Done   |

Each engine implements `DocumentViewerProps` and is registered in
`features/reader/viewerRegistry.ts`. `pnpm e2e` drives all three in real Chromium.

**Decisions for M2**

Each record states its tradeoffs and what would reverse it. The first four were settled
before implementation; the fifth came up while building the EPUB engine.

1. [Path scope and the asset protocol](adr/0001-path-scope.md): the webview never names
   a path; the `documents` table is the only scope for commands and asset loading alike.
2. [TXT anchors in lossy chunks](adr/0002-txt-anchor-drift.md): each chunk carries a map
   of its non-identity spans, which also covers the BOM.
3. [Rectangle captures](adr/0003-rectangle-captures.md): core writes
   `<app-data>/captures/<annotation-id>.png` inside `create_excerpt`.
4. [pdf.js worker under the CSP](adr/0004-pdfjs-worker-csp.md): proven by a spike on
   WebKitGTK.
5. [EPUB content and the iframe sandbox](adr/0005-epub-sandbox.md): `allow-scripts` is
   required on WebKit, so the CSP and a sanitizing hook keep book scripts from running.

**Carried into M4**

- [x] Run the [whole-app self-test](adr/0004-pdfjs-worker-csp.md#whole-app-check) on macOS
      WKWebView (`macOS 15.6.1`, `arm64`, `AppleWebKit/605.1.15`).
- [x] Native file picker and drag-and-drop registration (`pick_document`, `relink_document`,
      `register_dropped_paths`).
- [x] Large files: closed-tab TXT streams cancel immediately through `cancel_text_stream`,
      and PDF/DOM resources are bounded via per-document LRU caches and canvas bitmap zeroing.
- [x] Source change detection (`verify_document_source`) and explicit relinking
      (`relink_document`) prevent stale anchors from silently applying to modified files.

## Reader experience (R01–R12), complete

Completed the principal local reading workflows across EPUB (Apple Books parity),
PDF (macOS Preview parity), and TXT. See [the reader implementation plan](READER_PLAN.md)
for task IDs, acceptance evidence, and measurements.

- [x] Daily reading core (R01–R07): native baseline, navigation/progress, preferences,
      PDF zoom, document search, bookmarks, and independent annotations (including
      cross-page PDF anchors).
- [x] Desktop parity and hardening (R08–R12): PDF thumbnails/display modes/rotation/links
      and embedded annotations, recent documents/session restoration, source recovery,
      stream cancellation and bounded resource limits, and native/accessibility acceptance.
- [x] Reader UX and visual design pass (`#20`–`#33`,
      [ADR 0006](adr/0006-command-registry.md)): native menu bar and central command
      registry, unified macOS overlay toolbar, immersive focus mode, Preview-style
      Navigator sidebar, collapsible outline tree, unified toolbar search, Apple Books
      "Aa" typography popover, constrained `45–75ch` reading measure and margins,
      whole-window themes (`Auto`/`Light`/`Sepia`/`Dark`), Books-style footer progress
      scrubber, page-turn click zones/trackpad swipes/transitions, contextual selection
      popover and Markup bar, and WCAG AA chrome contrast/hit-target compliance.
- [x] Post-R12 reader UX refinement and parity pass (`#35`, `#37`–`#40`, `#43`–`#52`,
      `#64`, `#75`; SQLite migrations through `0010`): persistent page-width modes
      (`Standard`/`Wide`/`Full`), `curl` and `stack` page-turn animations and anchored
      chrome disclosures, inactive EPUB tab isolation, debounced Find with diacritic and
      soft-hyphen folding, all-match tinting, and scrubber marks, Dark/Sepia PDF page
      tinting and EPUB author-ink contrast guard, distraction-free focus mode with
      full-screen linkage and 5-layer `Escape` dismissal, inline note markers with
      multiline editing and CFI-ordered notes, sandboxed `LinkPeek` footnote cards,
      keyboard and pointer tab-switch page focus with expanded shortcut matrix, per-PDF
      layout persistence (`0009`), cover-page-alone spreads, printed page labels, and
      pointer-anchored trackpad pinch zoom, character-weighted EPUB progress and chapter
      minutes with Recent percentages (`0010`), streaming TXT chapter detection and
      unified `Go To` (`⌥⌘G`), centered toolbar title, and native macOS `WKWebView`
      acceptance (`macOS 15.6.1`, `Apple M4`, `AppleWebKit/605.1.15`).
- [x] Books-style continuous page turns (`#86`): a trackpad swipe scrubs the page 1:1
      with the fingers, rubber-bands at the ends of the document, and absorbs a mac's
      inertial tail instead of locking out rapid flicks; EPUB slides a full-area pane
      (mirroring the outgoing page, carrying the incoming one, and casting a seam shadow),
      stages the held chapter across a spine seam, and keeps the spine on the pane;
      PDF `single`/`two-page` keep a three-slot stage of already-rasterized spreads;
      `curl` is a stationary dual-page conical paper-curl peel with live 1:1
      horizontal trackpad scrubbing: the outgoing surface stays pinned at `(0, 0)`
      while an angled, lower-corner-leading crease `clip-path` sweeps over the
      stationary incoming page, paired with four coordinated CSS overlay layers
      (`leaf` conical backside + rim + specular highlight + subtle bleed,
      `cast-shadow`, `under-shadow`, and a two-page `spine` valley);
      and TXT slides along its vertical reading axis.
- [x] Bounded Continue reading list and Remove from Recent (`#126`; SQLite migration `0016`).

## M3: Card operations (after reader experience)

- Hierarchical nesting: re-parent by drag, collapse and expand subtrees
  (`is_collapsed` is stored; there is no UI yet).
- Merge several excerpts into one card, using `card_annotations`.
- Delete nodes and cards with confirmation; delete annotations with their
  highlight.
- Edge labels; multi-select on the canvas.
- Multiple notebooks: create, switch, rename.

## M4: V1.0 release (macOS)

- [x] **Performance targets with large fixtures (`2.1 GiB` TXT, `1,200`-page PDF):**
  - **Multi-GB TXT (`> 32 MiB` sparse line-indexed windowed mode):** `crates/synapse-core/src/text_window.rs`
    indexes row checkpoints (`TEXT_WINDOW_CHECKPOINT_STRIDE = 1024`) while preserving exact source-byte
    offsets, `SourceSpan`s, and Rust `HeadingScanner` navigation without materializing the full file in RAM.
    Release `synapse-core` (`2,255,468,586` bytes, `28,550,270` lines): `open_session` `2,318 ms`,
    `4,000`-row `read_window` at start/middle/EOF `1 ms`, `resolve_offset` `< 1 ms`, full-file search `3,358 ms`,
    peak RSS `15.89 MiB`. Native macOS `WKWebView` (`macOS 15.6.1`, `arm64`): open `3,379 ms`,
    `28` DOM rows rendered, `Go To` line `28,000,000` `46 ms`, full `2.1 GiB` search `3,983 ms`, app RSS `~90 MiB`.
  - **1,000+ page PDF (`1,200` pages, `2.8 MiB`):** Chromium stress probe (`openMs: 249`, `jumpMs: 69`,
    `4` canvases, `16 MiB` JS heap) and native macOS `WKWebView` (`macOS 15.6.1`, `arm64`, legacy PDF.js worker):
    first paint `234 ms`, `Go To` page `1200` `87 ms`, `Two pages` + lazy thumbnails (`7` thumbnail canvases),
    lightweight `getPageSearchText` scanning all `1,200` pages in `4,993 ms`, app RSS `~98 MiB`.
  - **Repeatable native `WKWebView` release smoke harness (`#204`):** opt-in script
    (`scripts/m4-wkwebview-perf-smoke.sh`) and on-demand fixture generator (`scripts/generate-m4-perf-fixtures.py`),
    with measurement method and pre-threshold baseline (including a `1,200`-hit PDF progress-update case)
    documented in [`docs/M4_WKWEBVIEW_PERF.md`](M4_WKWEBVIEW_PERF.md).
- [x] **Universal macOS build & signing verification:** Developer ID signing/notarization is optional
      ([ADR 0008](adr/0008-lan-book-sync.md) `OD-2 Rev 2`); local `--adhoc-sign` universal bundle
      (`SynapseRead.app` + `SynapseRead_1.0.0_universal.dmg`) built and verified via
      `scripts/macos-build-signed.sh` + `scripts/verify-macos-bundle.sh`.
- [x] **Error reporting and recovery:** missing/moved/changed source detection (`verify_document_source`)
      and relink flow (`relink_document`) verified in Vitest, IPC tests, and native `WKWebView` (moving a file
      on disk, inspecting preserved highlight/card summary in `source-recovery-dialog`, and relinking with
      highlights preserved).
- [x] **Accessibility, keyboard navigation & native `WKWebView` acceptance (`#101`, `#106`, `#107`):**
      roving `tablist` focus, `Escape` dismissal, `Slide`/`Curl` EPUB page turns across `Standard`/`Wide`/`Full width`,
      paginated vertical mouse-wheel turns + zoomed PDF scroll priority (`#106`), and consecutive blank-area click /
      double-click isolation (`#107`) verified on `macOS 15.6.1` (`arm64`, `WKWebView`, `tauri://localhost`)
      with zero CSP violations and zero runtime errors. Physical trackpad/mouse hardware feel and non-macOS
      WebViews remain outside direct test hardware scope.

## LAN Book Sync (V1)

Tracking issue `#132` ([ADR 0008](adr/0008-lan-book-sync.md)): pull-only, session-scoped
HTTP/1.1 sharing of books, reading positions, and bookmarks between two SynapseRead desktop
instances on the same private IPv4 LAN, with zero SQLite schema migrations.

- [x] Policy & architecture (`#133`, [ADR 0008](adr/0008-lan-book-sync.md), narrow LAN
      exception in `AGENTS.md`).
- [x] Core persistence & managed storage (`#134`–`#136`, `#138`): lock-free document
      hashing, content-addressed `<app-data>/library/<sha256>.<ext>` storage,
      sole-connection startup reconciliation, insert-only bookmark merge, and conditional
      cursor CAS (`replace_cursor_if`).
- [x] Tauri-free `crates/synapse-lan` crate (`#139`–`#142`, `#148`): LAN address policy,
      `bind_auto`, pairing/session state machine and HTTP/1.1 request guards, `/v1` source
      endpoints + golden fixtures, receiver keep-alive client, import orchestrator, and
      loopback E2E suite.
- [x] Desktop IPC, frontend contract & UI (`#137`, `#143`–`#146`, `#149`): native Rust
      share confirmation, full close/exit teardown, `Info.plist`, typed backend contract
      and deterministic fake peer, cursor-flush and missing-file recovery hardening,
      accessible Share/Import dialogs, Focus-Mode-safe active-sharing indicator, atomic
      `fixtures/contract/commands.json` menu exposure, and Chromium E2E suite.
- [x] User documentation (`README.md`) and single-Mac verification evidence on
      `macOS 15.6.1 (24G90, Apple M4, arm64)` recorded in
      [ADR 0008](adr/0008-lan-book-sync.md).
- [x] **Native two-Mac Finder validation (`#147`, `OD-2 Rev 2`):** completed on
      `macOS 15.6.1 (24G90, Apple M4)` ↔ `macOS 14.7.6 (23H626, Apple M2 Pro)` using
      identical `--adhoc-sign` (`Info.plist` bound, `CDHash=fb1722...`) Finder-launched
      builds at `f51fe87`, covering `M-perm` (`T-42`, `T-43`, `T-49` rebuild persistence,
      `UA-1`–`UA-3`, `UA-12`) and `M-pack` (`T-10` 5-point lifecycle, `T-08` collision,
      `T-12`, `OD-5`, `T-02`, `T-06`, `T-09`, `R3-04`, `T-46` firewall, `T-15`/`T-28`
      multi-format offline resume, `T-17`, `T-21`–`T-24`, `>= 1 GB` `T-18`/`T-19`/`R3-01`/`R3-05`/`T-27`/`T-48`,
      `T-29`–`T-32`, `T-34`–`T-39`, `R3-09`, `T-53`, `T-56`, and `Mac B → Mac A` role swap),
      with owner-accepted exceptions (`T-44` cached prompt, `T-47` no isolated guest AP,
      `T-49` Developer ID deferred per `OD-2 Rev 2`, `T-50` no Intel hardware) recorded in
      [ADR 0008](adr/0008-lan-book-sync.md) and [`docs/LAN_SYNC_VALIDATION.md`](LAN_SYNC_VALIDATION.md).
- [x] **Recent source addresses & opt-in trusted-device reconnect (`#243`, `#244`):**
      MRU recent source address picker (10 entries, committed after catalog entry) and
      RFC 9382 SPAKE2-authenticated Ed25519 public-key pairing with opt-in code-free
      reconnect, configurable retention (`1..=365` days), and **Forget**. **Upgrade note:**
      LAN sync protocol negotiation is bumped to `protocol = 2, minProtocol = 2` on
      `/v1/hello` to require SPAKE2 pairing; update SynapseRead on both devices together
      (mixed v1/v2 pairs fail cleanly with `lan_protocol_incompatible` before any code is sent).

## V1.1 and later

- Multi-encoding support: `encoding_rs` decoders and a `chardetng` detector,
  registered in `DecoderRegistry`, with no pipeline changes.
- Markdown reader using the reserved `MarkdownAnchor`. Markdown files open as text
  until then; ADR 0007 covers migrating their TXT anchors.
- Whole-page `Slide` and `Curl` page-turn transitions for paginated PDF (`#102`;
  deferred from V1.0 to V1.1).
- Windows release: `tauri.conf.json` bundle targets, WebView2 checks, signing.
