#!/usr/bin/env bash
set -euo pipefail

# Opt-in release smoke runner for repeatable native macOS WKWebView M4 large-file
# performance checks (#204). Never run automatically on PRs and never commits fixtures.

usage() {
  cat <<'EOF'
Usage: scripts/m4-wkwebview-perf-smoke.sh [options]

Generate large TXT/PDF fixtures on demand (outside Git), build or reuse a release
packaged SynapseRead.app with `--features perf-smoke`, run opening/first-paint,
large jump, targeted search, and high-hit PDF search checks inside WKWebView,
sample peak memory, and write JSON + Markdown reports.

Options:
  --case <all|txt|txt-restored|pdf>  Fixture case(s) to measure (default: all)
  --mode <cold|warm|both>    Cache mode(s) to run (default: both)
  --purge-cache              Run `sudo purge` before each cold run to drop macOS disk caches
  --target <triple>          Rust target triple (default: host macOS triple, e.g. aarch64-apple-darwin)
  --app <path>               Path to an existing perf-smoke SynapseRead.app (implies --skip-build)
  --skip-build               Reuse target/perf-smoke/<target>/release/bundle/macos/SynapseRead.app without rebuilding
  --fixtures-dir <dir>       Directory for generated fixtures (default: $TMPDIR/synapseread-m4-perf/fixtures)
  --out-dir <dir>            Directory for JSON + Markdown reports (default: $TMPDIR/synapseread-m4-perf/results)
  --txt-bytes <n>            Override TXT fixture size in bytes (default: 2255468586 / ~2.10 GiB)
  --pdf-pages <n>            Override PDF fixture page count (default: 1200)
  --timeout-ms <n>           Per-case timeout in ms (default: 240000)
  --force-fixtures           Regenerate fixtures even if matching files already exist
  -h, --help                 Show this help message

See docs/M4_WKWEBVIEW_PERF.md for the measurement method and baseline results.
EOF
}

if [[ "$(uname -s)" != "Darwin" ]]; then
  echo "Error: m4-wkwebview-perf-smoke.sh must run on macOS (Darwin)." >&2
  exit 1
fi

HOST_ARCH="$(uname -m)"
case "$HOST_ARCH" in
  arm64) DEFAULT_TARGET="aarch64-apple-darwin" ;;
  x86_64) DEFAULT_TARGET="x86_64-apple-darwin" ;;
  *)
    echo "Error: Unsupported macOS architecture: $HOST_ARCH" >&2
    exit 1
    ;;
esac

BASE_TMP="${TMPDIR:-/tmp}"
BASE_TMP="${BASE_TMP%/}"

CASE="all"
MODE="both"
PURGE_CACHE=false
TARGET="$DEFAULT_TARGET"
APP_PATH=""
SKIP_BUILD=false
FIXTURES_DIR="${BASE_TMP}/synapseread-m4-perf/fixtures"
OUT_DIR="${BASE_TMP}/synapseread-m4-perf/results"
TXT_BYTES=""
PDF_PAGES=""
TIMEOUT_MS="240000"
FORCE_FIXTURES=false

require_value() {
  if [[ $# -lt 2 || -z "${2:-}" || "${2:-}" == --* ]]; then
    echo "Error: $1 requires a value." >&2
    usage >&2
    exit 1
  fi
}

while [[ $# -gt 0 ]]; do
  case "$1" in
    --case)
      require_value "$@"
      CASE="$2"
      shift 2
      ;;
    --mode)
      require_value "$@"
      MODE="$2"
      shift 2
      ;;
    --purge-cache)
      PURGE_CACHE=true
      shift
      ;;
    --target)
      require_value "$@"
      TARGET="$2"
      shift 2
      ;;
    --app)
      require_value "$@"
      APP_PATH="$2"
      SKIP_BUILD=true
      shift 2
      ;;
    --skip-build)
      SKIP_BUILD=true
      shift
      ;;
    --fixtures-dir)
      require_value "$@"
      FIXTURES_DIR="$2"
      shift 2
      ;;
    --out-dir)
      require_value "$@"
      OUT_DIR="$2"
      shift 2
      ;;
    --txt-bytes)
      require_value "$@"
      TXT_BYTES="$2"
      shift 2
      ;;
    --pdf-pages)
      require_value "$@"
      PDF_PAGES="$2"
      shift 2
      ;;
    --timeout-ms)
      require_value "$@"
      TIMEOUT_MS="$2"
      shift 2
      ;;
    --force-fixtures)
      FORCE_FIXTURES=true
      shift
      ;;
    -h|--help)
      usage
      exit 0
      ;;
    *)
      echo "Error: Unknown argument: $1" >&2
      usage >&2
      exit 1
      ;;
  esac
done

case "$CASE" in
  all|txt|txt-restored|pdf) ;;
  *)
    echo "Error: --case must be all, txt, txt-restored, or pdf (got '$CASE')." >&2
    exit 1
    ;;
esac

case "$MODE" in
  cold|warm|both) ;;
  *)
    echo "Error: --mode must be cold, warm, or both (got '$MODE')." >&2
    exit 1
    ;;
esac

case "$TARGET" in
  aarch64-apple-darwin|x86_64-apple-darwin|universal-apple-darwin) ;;
  *)
    echo "Error: Unsupported --target '$TARGET'." >&2
    exit 1
    ;;
esac

if ! [[ "$TIMEOUT_MS" =~ ^[0-9]+$ ]] || [[ "$TIMEOUT_MS" -lt 5000 ]]; then
  echo "Error: --timeout-ms must be an integer >= 5000." >&2
  exit 1
fi

SCRIPT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
REPO_ROOT="$(cd "$SCRIPT_DIR/.." && pwd)"
cd "$REPO_ROOT"

RAW_TARGET_DIR="${CARGO_TARGET_DIR:-target}"
if [[ "$RAW_TARGET_DIR" = /* ]]; then
  BASE_TARGET_DIR="${RAW_TARGET_DIR%/}"
else
  BASE_TARGET_DIR="${REPO_ROOT}/${RAW_TARGET_DIR#./}"
  BASE_TARGET_DIR="${BASE_TARGET_DIR%/}"
fi
# Always build into an isolated CARGO_TARGET_DIR from the start so an existing
# official release bundle under target/<target>/release/bundle/macos is never overwritten.
PERF_TARGET_DIR="${BASE_TARGET_DIR}/perf-smoke"
DEFAULT_APP_PATH="${PERF_TARGET_DIR}/${TARGET}/release/bundle/macos/SynapseRead.app"
if [[ -z "$APP_PATH" ]]; then
  APP_PATH="$DEFAULT_APP_PATH"
fi

# 1. Generate large fixtures on demand (never inside Git).
FIXTURE_ONLY="$CASE"
if [[ "$FIXTURE_ONLY" == "txt-restored" ]]; then
  FIXTURE_ONLY="txt"
fi
FIXTURE_ARGS=(--out "$FIXTURES_DIR" --only "$FIXTURE_ONLY")
if [[ -n "$TXT_BYTES" ]]; then
  FIXTURE_ARGS+=(--txt-bytes "$TXT_BYTES")
fi
if [[ -n "$PDF_PAGES" ]]; then
  FIXTURE_ARGS+=(--pdf-pages "$PDF_PAGES")
fi
if [[ "$FORCE_FIXTURES" == "true" ]]; then
  FIXTURE_ARGS+=(--force)
fi

python3 -B "$SCRIPT_DIR/generate-m4-perf-fixtures.py" "${FIXTURE_ARGS[@]}" >/dev/null

# 2. Build the opt-in release packaged .app unless --skip-build / --app was supplied.
if [[ "$SKIP_BUILD" == "false" ]]; then
  echo "[m4-perf] Building release packaged SynapseRead.app (--target $TARGET --features perf-smoke, CARGO_TARGET_DIR=$PERF_TARGET_DIR)..." >&2
  # Keep local smoke builds offline and never attempt notarization.
  unset APPLE_CERTIFICATE APPLE_CERTIFICATE_PASSWORD APPLE_SIGNING_IDENTITY
  unset APPLE_ID APPLE_PASSWORD APPLE_TEAM_ID
  unset APPLE_API_KEY APPLE_API_ISSUER APPLE_API_KEY_PATH

  CARGO_TARGET_DIR="$PERF_TARGET_DIR" \
    pnpm --filter @synapseread/desktop tauri build \
      --target "$TARGET" \
      --bundles app \
      --features perf-smoke

  if [[ ! -d "$DEFAULT_APP_PATH" ]]; then
    echo "Error: Expected built bundle not found at $DEFAULT_APP_PATH" >&2
    exit 1
  fi

  # Stamp build provenance inside the bundle BEFORE ad-hoc signing so reused
  # .app runs always report the actual built commit instead of the current checkout.
  python3 -B "$SCRIPT_DIR/lib/m4_perf_runner.py" \
    --stamp-build \
    --repo-root "$REPO_ROOT" \
    --app "$DEFAULT_APP_PATH" \
    --target "$TARGET"

  codesign --force --deep --sign - "$DEFAULT_APP_PATH" >/dev/null
  APP_PATH="$DEFAULT_APP_PATH"
fi

if [[ ! -d "$APP_PATH" ]]; then
  echo "Error: Packaged app bundle not found at $APP_PATH (run without --skip-build first)." >&2
  exit 1
fi

# 3. Run the WKWebView measurement scenarios and collect JSON + Markdown reports.
RUNNER_ARGS=(
  --repo-root "$REPO_ROOT"
  --app "$APP_PATH"
  --target "$TARGET"
  --fixtures-dir "$FIXTURES_DIR"
  --out-dir "$OUT_DIR"
  --case "$CASE"
  --mode "$MODE"
  --timeout-ms "$TIMEOUT_MS"
)
if [[ "$PURGE_CACHE" == "true" ]]; then
  RUNNER_ARGS+=(--purge-cache)
fi
if [[ "$SKIP_BUILD" == "true" ]]; then
  RUNNER_ARGS+=(--reused-build)
fi

python3 -B "$SCRIPT_DIR/lib/m4_perf_runner.py" "${RUNNER_ARGS[@]}"
