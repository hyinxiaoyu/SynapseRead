#!/usr/bin/env bash
set -euo pipefail

# Automated tests for the M4 WKWebView performance smoke generator, runner helpers,
# and CLI validation (fast, no 2.1 GiB disk allocation or GUI launch required).

SCRIPT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
REPO_ROOT="$(cd "$SCRIPT_DIR/.." && pwd)"
TMP_ROOT="$(mktemp -d "${TMPDIR:-/tmp}/synapseread-test-m4-perf.XXXXXX")"
trap 'rm -rf "$TMP_ROOT"' EXIT

pass() {
  printf 'PASS: %s\n' "$1"
}

fail() {
  printf 'FAIL: %s\n' "$1" >&2
  exit 1
}

# 1. Fixture generator produces deterministic small fixtures and reuses them cleanly.
FIX_DIR="$TMP_ROOT/fixtures"
python3 -B "$SCRIPT_DIR/generate-m4-perf-fixtures.py" \
  --out "$FIX_DIR" \
  --txt-bytes 65536 \
  --pdf-pages 20 >/dev/null

[[ -f "$FIX_DIR/m4-large-2gib.txt" ]] || fail "TXT fixture missing"
[[ -f "$FIX_DIR/m4-large-1200p.pdf" ]] || fail "PDF fixture missing"
[[ -f "$FIX_DIR/manifest.json" ]] || fail "manifest.json missing"

FIRST_TXT_SHA="$(python3 -c "import json,sys; print(json.load(open(sys.argv[1]))['txt']['sha256'])" "$FIX_DIR/manifest.json")"
FIRST_PDF_SHA="$(python3 -c "import json,sys; print(json.load(open(sys.argv[1]))['pdf']['sha256'])" "$FIX_DIR/manifest.json")"

# Verify reuse skips regeneration when content SHA-256 matches.
REUSE_STDERR="$(python3 -B "$SCRIPT_DIR/generate-m4-perf-fixtures.py" \
  --out "$FIX_DIR" \
  --txt-bytes 65536 \
  --pdf-pages 20 2>&1 >/dev/null)"
[[ "$REUSE_STDERR" == *"Reusing"* ]] || fail "Expected reuse message, got: $REUSE_STDERR"

# Verify an in-place 1-byte mutation (same file size!) invalidates the cache and regenerates.
python3 - "$FIX_DIR" <<'PY'
import pathlib, sys
fix_dir = pathlib.Path(sys.argv[1])
for name in ("m4-large-2gib.txt", "m4-large-1200p.pdf"):
    p = fix_dir / name
    data = bytearray(p.read_bytes())
    data[100] ^= 0x01
    p.write_bytes(data)
PY

CORRUPT_STDERR="$(python3 -B "$SCRIPT_DIR/generate-m4-perf-fixtures.py" \
  --out "$FIX_DIR" \
  --txt-bytes 65536 \
  --pdf-pages 20 2>&1 >/dev/null)"
[[ "$CORRUPT_STDERR" == *"SHA-256 mismatch"* ]] || fail "Expected SHA-256 mismatch notice, got: $CORRUPT_STDERR"
[[ "$CORRUPT_STDERR" != *"Reusing"* ]] || fail "Corrupted same-size fixtures must not be reused"

RESTORED_TXT_SHA="$(python3 -c "import hashlib,pathlib,sys; print(hashlib.sha256(pathlib.Path(sys.argv[1]).read_bytes()).hexdigest())" "$FIX_DIR/m4-large-2gib.txt")"
RESTORED_PDF_SHA="$(python3 -c "import hashlib,pathlib,sys; print(hashlib.sha256(pathlib.Path(sys.argv[1]).read_bytes()).hexdigest())" "$FIX_DIR/m4-large-1200p.pdf")"
[[ "$RESTORED_TXT_SHA" == "$FIRST_TXT_SHA" ]] || fail "TXT fixture was not regenerated to expected digest"
[[ "$RESTORED_PDF_SHA" == "$FIRST_PDF_SHA" ]] || fail "PDF fixture was not regenerated to expected digest"

# Verify --force produces identical deterministic SHA-256 digests.
python3 -B "$SCRIPT_DIR/generate-m4-perf-fixtures.py" \
  --out "$FIX_DIR" \
  --txt-bytes 65536 \
  --pdf-pages 20 \
  --force >/dev/null

SECOND_TXT_SHA="$(python3 -c "import json,sys; print(json.load(open(sys.argv[1]))['txt']['sha256'])" "$FIX_DIR/manifest.json")"
SECOND_PDF_SHA="$(python3 -c "import json,sys; print(json.load(open(sys.argv[1]))['pdf']['sha256'])" "$FIX_DIR/manifest.json")"

[[ "$FIRST_TXT_SHA" == "$SECOND_TXT_SHA" ]] || fail "TXT fixture is not deterministic"
[[ "$FIRST_PDF_SHA" == "$SECOND_PDF_SHA" ]] || fail "PDF fixture is not deterministic"

# Verify expected markers and exact hit counts in generated fixtures.
python3 - "$FIX_DIR" <<'PY'
import json, pathlib, sys
fix_dir = pathlib.Path(sys.argv[1])
manifest = json.loads((fix_dir / "manifest.json").read_text())

txt_text = (fix_dir / "m4-large-2gib.txt").read_text("utf-8")
assert len(txt_text.encode("utf-8")) == 65536
assert txt_text.count("M4_TXT_NEEDLE_UNIQUE_OMEGA") == 1
assert txt_text.count(manifest["txt"]["jumpExpectText"]) == 1

pdf_bytes = (fix_dir / "m4-large-1200p.pdf").read_bytes()
assert pdf_bytes.startswith(b"%PDF-1.7\n")
assert pdf_bytes.count(b"M4_PDF_NEEDLE_PAGE_1195") == 1
assert pdf_bytes.count(b"synthesis") == 20
assert pdf_bytes.count(manifest["pdf"]["jumpExpectText"].encode("ascii")) == 1
PY
pass "Fixture generator determinism, SHA-256 cache validation, and marker verification"

# 2. Python runner helper unit tests (parsers, Mach-O arch + seal verification, markdown summary).
python3 -B - "$SCRIPT_DIR/lib" "$FIX_DIR" "$TMP_ROOT" "$REPO_ROOT" <<'PY'
import json, pathlib, shutil, subprocess, sys
sys.path.insert(0, sys.argv[1])
import m4_perf_runner as runner

ps_sample = """
  101  40960 /Applications/SynapseRead.app/Contents/MacOS/synapseread-desktop
  202 102400 /System/Library/Frameworks/WebKit.framework/Versions/A/XPCServices/com.apple.WebKit.WebContent.xpc/Contents/MacOS/com.apple.WebKit.WebContent
  303  20480 /System/Library/Frameworks/WebKit.framework/Versions/A/XPCServices/com.apple.WebKit.GPU.xpc/Contents/MacOS/com.apple.WebKit.GPU
"""
parsed = runner.parse_ps_user_table(ps_sample)
assert parsed[101][0] == 40960
assert runner.is_webkit_helper(parsed[202][1]) == "com.apple.WebKit.WebContent"
assert runner.is_webkit_helper(parsed[303][1]) == "com.apple.WebKit.GPU"
assert runner.is_webkit_helper(parsed[101][1]) is None

fp_sample = """
======================================================================
synapseread-desktop [101]: 64-bit    Footprint: 52428800 B (16384 bytes per page)
======================================================================

Auxiliary data:
    phys_footprint: 52428800 B
    phys_footprint_peak: 67108864 B
"""
cur, peak = runner.parse_footprint_bytes(fp_sample)
assert cur == 52428800 and peak == 67108864

fix_dir = pathlib.Path(sys.argv[2])
tmp_root = pathlib.Path(sys.argv[3])
repo_root = pathlib.Path(sys.argv[4])

manifest = json.loads((fix_dir / "manifest.json").read_text())
cfg, meta = runner.build_smoke_config(
    "pdf", fix_dir, manifest, fix_dir / "data", fix_dir / "report.json", 30000
)
assert cfg["case"] == "pdf"
assert len(cfg["queries"]) == 2
assert cfg["queries"][1]["kind"] == "high-hit"
assert meta["pageCount"] == 20


def make_mock_app(app_path: pathlib.Path, *, with_binary: bool = True) -> None:
    (app_path / "Contents" / "MacOS").mkdir(parents=True, exist_ok=True)
    (app_path / "Contents" / "Resources").mkdir(parents=True, exist_ok=True)
    (app_path / "Contents" / "Info.plist").write_text(
        """<?xml version="1.0" encoding="UTF-8"?>
<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">
<plist version="1.0"><dict>
  <key>CFBundleExecutable</key><string>synapseread-desktop</string>
  <key>CFBundleIdentifier</key><string>app.synapseread.desktop</string>
  <key>CFBundleShortVersionString</key><string>1.0.0</string>
  <key>CFBundlePackageType</key><string>APPL</string>
</dict></plist>
""",
        encoding="utf-8",
    )
    if with_binary:
        dst = app_path / "Contents" / "MacOS" / "synapseread-desktop"
        shutil.copyfile("/usr/bin/true", dst)
        dst.chmod(0o755)


checkout = {"commit": "2" * 40, "shortCommit": "2" * 12, "branch": "feat/new", "dirty": False}

# Case A: Unstamped bundle must NOT adopt caller --target, buildType, cargoFeatures, or checkout commit.
unstamped_app = tmp_root / "Unstamped.app"
make_mock_app(unstamped_app, with_binary=True)
arm_call = runner.collect_build_metadata(unstamped_app, "aarch64-apple-darwin", reused_build=True)
intel_call = runner.collect_build_metadata(unstamped_app, "x86_64-apple-darwin", reused_build=True)
assert arm_call["target"] == intel_call["target"]
assert arm_call["target"] != "aarch64-apple-darwin" or arm_call["binaryArchs"] == ["arm64"]
assert arm_call["requestedTarget"] == "aarch64-apple-darwin"
assert intel_call["requestedTarget"] == "x86_64-apple-darwin"
for res in (arm_call, intel_call):
    assert res["commit"] == "unknown"
    assert res["buildType"] == "unknown"
    assert res["cargoFeatures"] is None
    assert res["provenanceSource"] == "unknown"
u_matches, u_warnings = runner.evaluate_provenance(arm_call, checkout)
assert u_matches is None
assert any("unknown" in w for w in u_warnings)

# Unstamped bundle without readable binary reports target='unknown' regardless of --target.
empty_app = tmp_root / "NoBinary.app"
make_mock_app(empty_app, with_binary=False)
nb_arm = runner.collect_build_metadata(empty_app, "aarch64-apple-darwin", reused_build=True)
nb_x64 = runner.collect_build_metadata(empty_app, "x86_64-apple-darwin", reused_build=True)
assert nb_arm["target"] == "unknown" and nb_x64["target"] == "unknown"
assert nb_arm["buildType"] == "unknown" and nb_arm["cargoFeatures"] is None

# Case B: Signed + stamped bundle passes resource-seal verification and reports stamped build commit.
old_app = tmp_root / "OldSynapseRead.app"
make_mock_app(old_app, with_binary=True)
expected_archs, expected_target = runner.detect_binary_archs(old_app)
assert expected_target != "unknown" and len(expected_archs) > 0
stamp_path = old_app / "Contents" / "Resources" / "perf-smoke-build.json"
stamp_path.write_text(
    json.dumps(
        {
            "schemaVersion": 1,
            "buildType": "release-packaged-app",
            "cargoFeatures": ["perf-smoke"],
            "target": expected_target,
            "commit": "1" * 40,
            "shortCommit": "1" * 12,
            "branch": "main",
            "dirty": False,
            "builtAtUtc": "20261201T000000Z",
        }
    ),
    encoding="utf-8",
)
subprocess.run(["codesign", "--force", "--deep", "--sign", "-", str(old_app)], check=True, stderr=subprocess.DEVNULL)

old_build = runner.collect_build_metadata(old_app, "x86_64-apple-darwin", reused_build=True)
assert old_build["signatureVerified"] is True
assert old_build["provenanceSource"] == "bundle-metadata-verified"
assert old_build["commit"] == "1" * 40
assert old_build["buildType"] == "release-packaged-app"
assert old_build["cargoFeatures"] == ["perf-smoke"]
assert old_build["target"] == expected_target
matches, warnings = runner.evaluate_provenance(old_build, checkout)
assert matches is False
assert any(("1" * 12) in w and ("2" * 12) in w for w in warnings)

# Case C: Tampering with the stamp AFTER signing breaks resource seal -> stamp rejected as unverified.
stamp_path.write_text(stamp_path.read_text(encoding="utf-8").replace("1" * 40, "3" * 40), encoding="utf-8")
tampered_build = runner.collect_build_metadata(old_app, expected_target, reused_build=True)
assert tampered_build["signatureVerified"] is False
assert tampered_build["provenanceSource"] == "bundle-metadata-unverified"
assert tampered_build["commit"] == "unknown"
assert tampered_build["buildType"] == "unknown"
assert tampered_build["cargoFeatures"] is None
assert tampered_build["target"] == expected_target
t_matches, t_warnings = runner.evaluate_provenance(tampered_build, checkout)
assert t_matches is None
assert any("resource seal verification failed" in w for w in t_warnings)

# Case D: Writing provenance and signing matches current repo checkout.
stamped_app = tmp_root / "Stamped.app"
make_mock_app(stamped_app, with_binary=True)
written = runner.write_build_provenance(repo_root, stamped_app, expected_target)
subprocess.run(["codesign", "--force", "--deep", "--sign", "-", str(stamped_app)], check=True, stderr=subprocess.DEVNULL)
reloaded = runner.collect_build_metadata(stamped_app, expected_target, reused_build=False)
assert reloaded["signatureVerified"] is True
assert reloaded["commit"] == written["commit"]
assert reloaded["provenanceSource"] == "bundle-metadata-verified"

sample_bundle = {
    "schemaVersion": 2,
    "timestampUtc": "20261204T050000Z",
    "checkout": checkout,
    "build": old_build,
    "buildCommitMatchesCheckout": matches,
    "provenanceWarnings": warnings,
    "host": {
        "cpu": "Apple M4",
        "arch": "arm64",
        "memoryGiB": 24.0,
        "macosVersion": "15.6.1",
        "macosBuild": "24G90",
        "webkitBundleVersion": "20621",
    },
    "runs": [
        {
            "case": "pdf",
            "runKind": "cold",
            "osPageCachePurged": False,
            "ok": True,
            "fixture": {"filename": "m4-large-1200p.pdf", "sizeBytes": 3000000, "pageCount": 1200},
            "memory": {
                "appPeakRssMiB": 95.0,
                "combinedPeakRssMiB": 240.5,
                "appPeakPhysFootprintMiB": 62.4,
            },
            "driver": {
                "webview": {"visibilityState": "visible", "rafThrottledCount": 0},
                "metrics": {
                    "open": {"firstPaintMs": 230.0},
                    "jump": {"target": "1200", "jumpMs": 85.0},
                    "searches": [
                        {
                            "id": "pdf-high-hit",
                            "kind": "high-hit",
                            "query": "synthesis",
                            "matchCount": 1200,
                            "timeToFirstMatchNetMs": 12.0,
                            "timeToFirstMatchFromInputMs": 212.0,
                            "timeToCompleteNetMs": 14000.0,
                            "timeToCompleteFromInputMs": 14200.0,
                            "progressUpdateCount": 1199,
                            "progressUpdatesPerSec": 85.6,
                            "mainThread": {"maxFrameGapMs": 72.5, "longFramesOver50Ms": 4},
                        }
                    ],
                },
            },
        }
    ],
}
md = runner.render_markdown_summary(sample_bundle)
assert "Build Commit:" in md and ("1" * 12) in md
assert "Workspace Checkout:" in md and ("2" * 12) in md
assert "Provenance Warning:" in md
assert "signatureVerified=`true`" in md
assert "pdf-high-hit" in md and "1199" in md and "240.5 MiB" in md

# Unstamped bundle renders cleanly without crashing when cargoFeatures is None.
unstamped_bundle = dict(sample_bundle, build=arm_call, provenanceWarnings=u_warnings)
md_unstamped = runner.render_markdown_summary(unstamped_bundle)
assert "features=`unknown`" in md_unstamped and "`unknown`" in md_unstamped
PY
pass "Runner parsers, Mach-O arch detection, bundle seal verification, and Markdown summary"

# 3. Shell script --help, isolated target path, and invalid-argument handling.
HELP_OUT="$("$SCRIPT_DIR/m4-wkwebview-perf-smoke.sh" --help)"
[[ "$HELP_OUT" == *"target/perf-smoke/<target>/release/bundle/macos/SynapseRead.app"* ]] || fail "Help text missing isolated perf-smoke bundle path"
if "$SCRIPT_DIR/m4-wkwebview-perf-smoke.sh" --case invalid >/dev/null 2>&1; then
  fail "Expected invalid --case to fail"
fi
if "$SCRIPT_DIR/m4-wkwebview-perf-smoke.sh" --mode invalid >/dev/null 2>&1; then
  fail "Expected invalid --mode to fail"
fi

# Verify --skip-build looks inside the isolated perf-smoke target dir and never touches release/bundle/macos.
ISOLATED_TARGET="$TMP_ROOT/custom-target"
mkdir -p "$ISOLATED_TARGET/aarch64-apple-darwin/release/bundle/macos/SynapseRead.app"
echo "official-release-sentinel" > "$ISOLATED_TARGET/aarch64-apple-darwin/release/bundle/macos/SynapseRead.app/SENTINEL"
SKIP_ERR="$(CARGO_TARGET_DIR="$ISOLATED_TARGET" "$SCRIPT_DIR/m4-wkwebview-perf-smoke.sh" \
  --skip-build --target aarch64-apple-darwin --case pdf --mode cold \
  --fixtures-dir "$FIX_DIR" --out-dir "$TMP_ROOT/out" --pdf-pages 20 2>&1 || true)"
[[ "$SKIP_ERR" == *"custom-target/perf-smoke/aarch64-apple-darwin/release/bundle/macos/SynapseRead.app"* ]] || fail "Expected isolated perf-smoke target path in --skip-build error, got: $SKIP_ERR"
[[ "$(cat "$ISOLATED_TARGET/aarch64-apple-darwin/release/bundle/macos/SynapseRead.app/SENTINEL")" == "official-release-sentinel" ]] || fail "Official release bundle sentinel was modified"
pass "Shell wrapper CLI validation and isolated target directory protection"

printf 'All M4 perf smoke script tests passed.\n'
