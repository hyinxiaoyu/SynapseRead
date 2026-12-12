# M4 Large-File WKWebView Performance Checks

Opt-in runbook and baseline for repeating the native macOS `WKWebView` M4 large-file measurements (`2.1 GiB` TXT and `1,200`-page PDF) on the packaged release app (`#204`).

The Chromium E2E suite in [`.github/workflows/frontend.yml`](../.github/workflows/frontend.yml) stays unchanged. Large fixtures are generated on demand outside Git and this suite is **not** run on pull requests.

## Quick Start

Run from the repository root on macOS:

```sh
# Build the opt-in release perf-smoke .app, generate fixtures in $TMPDIR, and run cold + warm passes
scripts/m4-wkwebview-perf-smoke.sh

# Reuse an already-built perf-smoke bundle and run only the PDF case (cold + warm)
scripts/m4-wkwebview-perf-smoke.sh --skip-build --case pdf --mode both

# Measure launch with the 2.1 GiB TXT already restored as the active session tab (#218)
scripts/m4-wkwebview-perf-smoke.sh --case txt-restored --mode both

# Drop macOS disk caches before each cold run (prompts for sudo)
scripts/m4-wkwebview-perf-smoke.sh --skip-build --case all --mode both --purge-cache

# Generate fixtures only (default output: $TMPDIR/synapseread-m4-perf/fixtures)
python3 scripts/generate-m4-perf-fixtures.py
```

Reports (`.json` and `.md`) are written to `${TMPDIR:-/tmp}/synapseread-m4-perf/results` by default (override with `--out-dir`). Generated fixtures live under `${TMPDIR:-/tmp}/synapseread-m4-perf/fixtures` (override with `--fixtures-dir`) and are reused across runs only when both `manifest.json` parameters and the on-disk file SHA-256 digest match (unless `--force-fixtures` is passed).

## How the Opt-In Harness Works

- **Isolated compile-time opt-in:** `apps/desktop/src-tauri/Cargo.toml` defines a `perf-smoke` Cargo feature that is **off by default**. Standard `pnpm build`, `scripts/macos-build-signed.sh`, and CI release builds do not compile `perf_smoke.rs` or `perf_smoke_driver.js`.
- **Real packaged WKWebView app in an isolated target directory:** `scripts/m4-wkwebview-perf-smoke.sh` runs `tauri build --bundles app --features perf-smoke` in the release profile with `CARGO_TARGET_DIR=<target>/perf-smoke` from the start of the build, outputting directly to `target/perf-smoke/<target>/release/bundle/macos/SynapseRead.app` without ever touching or overwriting an existing official bundle under `target/<target>/release/bundle/macos/SynapseRead.app`. It serves the same `tauri://localhost` frontend bundle, `tauri.conf.json` CSP, `asset://` scope, and `synapse-core` release build.
- **Bundle-embedded build provenance with resource-seal verification:** Before ad-hoc signing (`codesign --force --deep --sign -`), the script stamps `Contents/Resources/perf-smoke-build.json` inside `SynapseRead.app` with the build commit, branch, dirty flag, target, and build timestamp. When running a bundle (`--skip-build` or `--app`), the runner verifies `codesign --verify --deep --strict` before accepting the stamp, inspects the actual Mach-O executable with `lipo -archs` to derive `build.target` (never trusting the caller's `--target` argument), and reports the bundle's build provenance separately from the workspace checkout. If a bundle is unstamped or fails signature/resource-seal verification, `build.commit`, `build.buildType`, and `build.cargoFeatures` are recorded as `unknown` with an explicit provenance warning.
- **No path exposure and isolated data:** Activation requires `SYNAPSE_PERF_SMOKE_CONFIG`. Rust creates an isolated temporary app-data directory, pre-registers the fixture via `Database::register_document_with_hash` (using the manifest SHA-256 so registration does not pre-warm the OS page cache) + `access::grant_documents`, and hands the webview only the `documentId` ([ADR 0001](adr/0001-path-scope.md)).

## Fixtures and Cases

`scripts/generate-m4-perf-fixtures.py` generates deterministic inputs on demand:

1. **`txt` (`m4-large-2gib.txt`, `2,255,468,586` bytes / `2,150.98 MiB`, `28,550,247` lines):**
   - Exercises `> 32 MiB` windowed mode (`crates/synapse-core/src/text_window.rs`).
   - Periodic chapter headings, a unique jump marker on line `28,000,000`, and a single unique search needle (`M4_TXT_NEEDLE_UNIQUE_OMEGA`) at line `28,100,000` forcing a full `2.1 GiB` scan (`txt-full-scan`).
2. **`pdf` (`m4-large-1200p.pdf`, `3,018,750` bytes / `2.88 MiB`, `1,200` pages):**
   - Includes a 12-section `/Outlines` tree, page `1` opening marker, page `1,200` jump marker, and two separate search queries:
     - **`pdf-low-hit`:** unique needle `M4_PDF_NEEDLE_PAGE_1195` on page `1,195` (`1` match), measuring full-document `getPageSearchText` scanning with minimal `getPageText` refinement.
     - **`pdf-high-hit`:** common word `synthesis` appearing once on every page (`1,200` matches across `1,200` pages), measuring per-page DOM text-layer refinement and unbatched `onProgress` UI update overhead before changing `PdfViewer.tsx`'s search loop.

## Measurement Method

Every JSON and Markdown report records both the running bundle's embedded build provenance (`build.commit`, `build.branch`, `build.dirty`, `build.builtAtUtc`, `build.provenanceSource`, `build.reusedBuild`, `build.buildType`, target, features, version, codesign summary) and the current workspace checkout (`checkout.*`, `buildCommitMatchesCheckout`, `provenanceWarnings`), plus hardware and OS (`cpu`, `arch`, `memoryGiB`, `macosVersion`, `macosBuild`, `webkitBundleVersion`, WebKit UA/DPR), fixture metadata (filename, size, line/page count, SHA-256), query metadata, and cold/warm run flags (`runKind`, `osPageCachePurged`).

- **Opening / first paint:** `performance.now()` from clicking the fixture's `[data-testid="recent-document-item"]` button until the opening marker is rendered (`txt`: virtualized rows + non-pending footer readout; `pdf`: `data-pdf-worker="worker"` verified, page `1` text layer marker present, and non-blank canvas ink painted) followed by two `requestAnimationFrame` commits.
- **Restored-tab launch (`txt-restored`, `#218`):** Pre-seeds `workspace_session` with `m4-large-2gib.txt` open and active before launching the packaged app, then records both:
  - **Workspace ready:** `performance.now()` (and Rust process-start `workspace-ready` checkpoint) until `#reader-tab-<documentId>` is visible (no longer `"Loading…"`) followed by two `requestAnimationFrame` commits.
  - **First paint:** `performance.now()` (and Rust process-start `after-first-paint` checkpoint) until the opening marker and non-pending footer readout render followed by two `requestAnimationFrame` commits.
- **Large jumps:** `performance.now()` from submitting `Go To` (`28000000` in TXT `[data-testid="go-to-input"]`; `1200` in PDF `input[aria-label="Page number"]`) until the target marker renders (plus non-blank canvas ink for PDF) followed by two `requestAnimationFrame` commits.
- **Search timing and progress updates:** `MutationObserver` on `[data-testid="search-status"]` plus a concurrent `requestAnimationFrame` loop from setting `[data-testid="search-input"]` until completion. Both wall time from input (which includes the fixed `200 ms` `SEARCH_DEBOUNCE_MS`) and net time after debounce (`max(0, wall - 200)`) are recorded, along with:
  - `timeToFirstMatchNetMs` / `timeToFirstMatchFromInputMs`
  - `timeToCompleteNetMs` / `timeToCompleteFromInputMs`
  - `progressUpdateCount` (distinct intermediate `1 of N…` DOM status commits), `progressUpdatesPerSec`, and `progressGapMs` (`min`, `median`, `p95`, `max`)
  - `mainThread.rafFrames`, `mainThread.maxFrameGapMs`, `mainThread.longFramesOver50Ms`
- **Peak memory:** During execution, the host polls `ps -u <uid> -o pid=,rss=,comm=` every `100 ms` (non-intrusive, avoiding task suspension during timing). Immediately after `all-metrics-complete` (once all timings are frozen), the host runs a single `footprint --noCategories --format bytes` snapshot to record kernel-tracked `phys_footprint_peak`. Newly spawned user-owned `com.apple.WebKit.{WebContent,GPU,Networking}` XPC processes are attributed by diffing user processes before and after launch.
- **Cold vs. warm & environment hygiene:**
  - Each case and mode launches a fresh `SynapseRead.app` process and temporary SQLite database so Rust, WebKit, and `pdf.js` caches start empty.
  - Without `--purge-cache`, macOS APFS page cache may retain fixture blocks across runs (`osPageCachePurged: false`); pass `--purge-cache` to run `sudo purge` before each cold pass (`osPageCachePurged: true`).
  - Keep the display awake while running and verify `Window: visible` (`rafThrottledCount: 0`) in the report; macOS window occlusion throttles `requestAnimationFrame` and slows WebKit search loops. Close other Safari/WebKit apps when comparing WebKit helper memory.

## Recorded Baseline (Pre-Threshold, Pre-PDF-Search-Loop Change)

No hard latency thresholds are enforced yet; this baseline anchors future comparisons on the same Mac before changing the PDF search loop.

- **Date (UTC):** `2026-12-04T05:51:58Z`
- **Base Commit:** `f145712aaeb6` (branch `feat/m4-wkwebview-perf-smoke`, working tree containing the `#204` harness with no reader engine changes)
- **Build:** `release-packaged-app` (`aarch64-apple-darwin`, features=`perf-smoke`, v`1.0.0`, `Signature=adhoc`)
- **Hardware / OS:** `Apple M4` (`arm64`, `24.0 GiB RAM`), `macOS 15.6.1` (`24G90`), WebKit `20621` (`AppleWebKit/605.1.15`, DPR `2`, `1440×900`)
- **Page Cache:** `osPageCachePurged: false` (back-to-back fresh-process runs after fixture generation; all runs `Window: visible`, `rafThrottledCount: 0`, `0` CSP violations, `0` runtime errors)

### Open, Jump, and Peak Memory

| Case  | Run    | Fixture                                  | Open / First Paint | Large Jump                | App Peak RSS | Combined Peak RSS (App + WebKit) | App Peak Footprint | WebKit Helpers Sum Peak Footprint |
| ----- | ------ | ---------------------------------------- | ------------------ | ------------------------- | ------------ | -------------------------------- | ------------------ | --------------------------------- |
| `txt` | `cold` | `m4-large-2gib.txt` (2.10 GiB, 28.55M l) | `3,344 ms` (33 r)  | `50 ms` (`-> 28,000,000`) | `99.38 MiB`  | `263.36 MiB`                     | `31.67 MiB`        | `455.64 MiB`                      |
| `txt` | `warm` | `m4-large-2gib.txt` (2.10 GiB, 28.55M l) | `3,331 ms` (33 r)  | `51 ms` (`-> 28,000,000`) | `103.94 MiB` | `271.80 MiB`                     | `34.31 MiB`        | `449.58 MiB`                      |
| `pdf` | `cold` | `m4-large-1200p.pdf` (2.88 MiB, 1,200 p) | `217 ms` (worker)  | `217 ms` (`-> 1,200`)     | `101.86 MiB` | `894.36 MiB`                     | `30.61 MiB`        | `821.56 MiB`                      |
| `pdf` | `warm` | `m4-large-1200p.pdf` (2.88 MiB, 1,200 p) | `214 ms` (worker)  | `151 ms` (`-> 1,200`)     | `95.50 MiB`  | `1,172.20 MiB`                   | `28.66 MiB`        | `1,031.91 MiB`                    |

### Search and High-Hit PDF Progress Updates

Times below are **net after the `200 ms` debounce** (wall time from input is `+200 ms`).

| Case  | Run    | Query ID        | Kind       | Query                        | Matches | First Match (net) | Complete (net) | Progress Updates | Rate     | Progress Gap (med / p95 / max) | Max Frame Gap |
| ----- | ------ | --------------- | ---------- | ---------------------------- | ------- | ----------------- | -------------- | ---------------- | -------- | ------------------------------ | ------------- |
| `txt` | `cold` | `txt-full-scan` | `low-hit`  | `M4_TXT_NEEDLE_UNIQUE_OMEGA` | `1`     | `4,165 ms`        | `4,165 ms`     | `0`              | `-`      | `-`                            | `22 ms`       |
| `txt` | `warm` | `txt-full-scan` | `low-hit`  | `M4_TXT_NEEDLE_UNIQUE_OMEGA` | `1`     | `4,176 ms`        | `4,176 ms`     | `0`              | `-`      | `-`                            | `20 ms`       |
| `pdf` | `cold` | `pdf-low-hit`   | `low-hit`  | `M4_PDF_NEEDLE_PAGE_1195`    | `1`     | `662 ms`          | `676 ms`       | `1`              | `71.4/s` | `-`                            | `22 ms`       |
| `pdf` | `cold` | `pdf-high-hit`  | `high-hit` | `synthesis`                  | `1,200` | `25 ms`           | `26,294 ms`    | `1,196`          | `45.5/s` | `22 / 24 / 49 ms`              | `34 ms`       |
| `pdf` | `warm` | `pdf-low-hit`   | `low-hit`  | `M4_PDF_NEEDLE_PAGE_1195`    | `1`     | `666 ms`          | `682 ms`       | `1`              | `62.5/s` | `-`                            | `20 ms`       |
| `pdf` | `warm` | `pdf-high-hit`  | `high-hit` | `synthesis`                  | `1,200` | `25 ms`           | `25,836 ms`    | `1,199`          | `46.5/s` | `21 / 24 / 39 ms`              | `35 ms`       |

### Baseline Observations

- **High-hit PDF search bottleneck confirmed:** Scanning all `1,200` pages with `1` hit (`pdf-low-hit`) finishes in `~680 ms`, whereas matching every page (`pdf-high-hit`, `1,200` hits) takes **`~26 s`** (~38× slower), triggers **`1,196–1,199` intermediate DOM progress updates** (`~46/s`), and brings **combined peak RSS (app + attributed WebKit helpers)** to **`894–1,172 MiB`** (`793–1,077 MiB` attributed WebKit helpers peak RSS). This establishes the combined end-to-end pre-change baseline for the high-hit workload (where `PdfViewer.tsx` currently performs both per-matching-page `getPageText` refinement and unbatched `onProgress([...matches])` updates) without isolating the individual contribution of each mechanism.
- **2.1 GiB TXT stays bounded:** Windowed TXT opening (`~3.3 s`, `33` rendered DOM rows), `Go To` line `28,000,000` (`50–51 ms`), full-file search (`~4.17 s`), and app memory (`~100 MiB` RSS / `~32–34 MiB` physical footprint) reproduce closely across runs.

## Restored 2.1 GiB TXT Launch (`#218`, Before vs. After)

Measured with `scripts/m4-wkwebview-perf-smoke.sh --case txt-restored --mode both` on the same machine (`Apple M4`, `24.0 GiB RAM`, `macOS 15.6.1 (24G90)`, WebKit `20621`, `release-packaged-app`, `aarch64-apple-darwin`, `features=perf-smoke`, `osPageCachePurged: false`, all runs `Window: visible`, `rafThrottledCount: 0`, `0` CSP violations, `0` runtime errors).

- **Date (UTC):** `2026-12-11` (`before`: `20261211T074202Z` on `main @ b4ebb39587f4` with only the opt-in `txt-restored` harness case added; `after`: `20261211T100026Z` with `#218` non-blocking gated launch verification, singleflight/session `SourceVerificationCache`, and windowed-TXT hash reuse)
- **Fixture:** `m4-large-2gib.txt` (`2,255,468,586` bytes / `2,150.98 MiB`, `28,550,247` lines)

| Variant | Run    | Workspace Ready (WebView / from launch) | First Paint (WebView / from launch) | App Peak RSS | Combined Peak RSS | App Peak Footprint |
| ------- | ------ | --------------------------------------- | ----------------------------------- | ------------ | ----------------- | ------------------ |
| Before  | `cold` | `1,550 ms` (`+1,997.9 ms`)              | `3,925 ms` (`+4,373.0 ms`)          | `90.72 MiB`  | `221.95 MiB`      | `31.17 MiB`        |
| After   | `cold` | `204 ms` (`+643.2 ms`)                  | `2,554 ms` (`+2,993.3 ms`)          | `88.31 MiB`  | `229.77 MiB`      | `28.11 MiB`        |
| Before  | `warm` | `1,124 ms` (`+1,253.7 ms`)              | `3,415 ms` (`+3,545.4 ms`)          | `89.94 MiB`  | `229.39 MiB`      | `29.27 MiB`        |
| After   | `warm` | `155 ms` (`+303.0 ms`)                  | `2,430 ms` (`+2,578.2 ms`)          | `88.94 MiB`  | `229.62 MiB`      | `29.83 MiB`        |

### `#218` Launch Observations

- **Workspace appears immediately instead of waiting on SHA-256:** Restored-tab workspace readiness dropped from **`1,550 ms` -> `204 ms`** (`-87%` / `7.6×` faster) on cold runs and **`1,124 ms` -> `155 ms`** (`-86%` / `7.3×` faster) on warm runs (`+1,253.7 ms` -> `+303.0 ms` from process start).
- **Single pass over the 2.1 GiB TXT:** Reusing `open_text_window_session`'s indexing SHA-256 pass eliminated the separate launch `verify_document_source` full-file hash, reducing restored first paint by **`1,371 ms`** cold (`3,925 ms` -> `2,554 ms`) and **`985 ms`** warm (`3,415 ms` -> `2,430 ms`).
- **Subsequent switches and jumps skip re-hashing:** `SourceVerificationCache` coalesces overlapping in-flight checks and records the verified file's fingerprint (`len`, timestamps, and platform file identity) on platforms with unforgeable change signals (`dev`/`ino`/`ctime` on Unix; falling back to full hashing where safe metadata lacks them) so repeated tab switches and source jumps avoid re-reading unchanged files while still detecting edits (including timestamp-preserving same-length in-place edits), moves, and deletions.
