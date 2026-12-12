#!/usr/bin/env python3
"""Host runner for the opt-in macOS M4 WKWebView performance smoke suite (#204).

Launches the packaged `SynapseRead.app` binary (built with `--features perf-smoke`),
passes an isolated per-run config via `SYNAPSE_PERF_SMOKE_CONFIG`, samples process
memory (`ps` RSS + macOS `footprint` physical footprint) across the main app and
newly spawned WebKit XPC helpers, and emits structured JSON + Markdown reports.
"""

from __future__ import annotations

import argparse
import datetime as dt
import json
import os
import platform
import re
import shutil
import subprocess
import sys
import tempfile
import threading
import time
from pathlib import Path
from typing import Any

BUILD_PROVENANCE_REL = Path("Contents") / "Resources" / "perf-smoke-build.json"

WEBKIT_HELPER_NAMES = (
    "com.apple.WebKit.WebContent",
    "com.apple.WebKit.GPU",
    "com.apple.WebKit.Networking",
)

FOOTPRINT_RE = re.compile(r"^\s*phys_footprint:\s+(\d+)\s+B\s*$", re.MULTILINE)
FOOTPRINT_PEAK_RE = re.compile(r"^\s*phys_footprint_peak:\s+(\d+)\s+B\s*$", re.MULTILINE)


def round1(value: float) -> float:
    return round(value, 1)


def round2(value: float) -> float:
    return round(value, 2)


def bytes_to_mib(num_bytes: int | float) -> float:
    return round2(num_bytes / (1024.0 * 1024.0))


def kib_to_mib(num_kib: int | float) -> float:
    return round2(num_kib / 1024.0)


def run_capture(cmd: list[str], cwd: Path | None = None) -> str:
    try:
        proc = subprocess.run(
            cmd,
            cwd=cwd,
            stdout=subprocess.PIPE,
            stderr=subprocess.DEVNULL,
            text=True,
            check=False,
            timeout=10,
        )
        return proc.stdout.strip()
    except (OSError, subprocess.SubprocessError):
        return ""


def collect_git_metadata(repo_root: Path) -> dict[str, Any]:
    sha = run_capture(["git", "rev-parse", "HEAD"], cwd=repo_root)
    short_sha = run_capture(["git", "rev-parse", "--short=12", "HEAD"], cwd=repo_root)
    branch = run_capture(["git", "rev-parse", "--abbrev-ref", "HEAD"], cwd=repo_root)
    status = run_capture(["git", "status", "--porcelain"], cwd=repo_root)
    return {
        "commit": sha or "unknown",
        "shortCommit": short_sha or "unknown",
        "branch": branch or "unknown",
        "dirty": bool(status),
    }


def collect_host_metadata() -> dict[str, Any]:
    product_version = run_capture(["sw_vers", "-productVersion"])
    build_version = run_capture(["sw_vers", "-buildVersion"])
    cpu_brand = run_capture(["sysctl", "-n", "machdep.cpu.brand_string"])
    mem_bytes_raw = run_capture(["sysctl", "-n", "hw.memsize"])
    mem_gib = round1(int(mem_bytes_raw) / (1024.0**3)) if mem_bytes_raw.isdigit() else None
    webkit_version = run_capture(
        [
            "/usr/libexec/PlistBuddy",
            "-c",
            "Print :CFBundleShortVersionString",
            "/System/Library/Frameworks/WebKit.framework/Resources/Info.plist",
        ]
    )
    return {
        "os": platform.system(),
        "macosVersion": product_version or "unknown",
        "macosBuild": build_version or "unknown",
        "arch": platform.machine(),
        "cpu": cpu_brand or "unknown",
        "memoryGiB": mem_gib,
        "webkitBundleVersion": webkit_version or "unknown",
    }


def write_build_provenance(repo_root: Path, app_path: Path, target: str) -> dict[str, Any]:
    """Stamp build git provenance inside the .app bundle before signing."""
    git_meta = collect_git_metadata(repo_root)
    payload: dict[str, Any] = {
        "schemaVersion": 1,
        "buildType": "release-packaged-app",
        "cargoFeatures": ["perf-smoke"],
        "target": target,
        "commit": git_meta["commit"],
        "shortCommit": git_meta["shortCommit"],
        "branch": git_meta["branch"],
        "dirty": git_meta["dirty"],
        "builtAtUtc": dt.datetime.now(dt.timezone.utc).strftime("%Y%m%dT%H%M%SZ"),
    }
    dest = app_path / BUILD_PROVENANCE_REL
    dest.parent.mkdir(parents=True, exist_ok=True)
    dest.write_text(json.dumps(payload, indent=2) + "\n", encoding="utf-8")
    return payload


def read_build_provenance(app_path: Path) -> dict[str, Any] | None:
    path = app_path / BUILD_PROVENANCE_REL
    if not path.is_file():
        return None
    try:
        data = json.loads(path.read_text(encoding="utf-8"))
        return data if isinstance(data, dict) else None
    except (OSError, json.JSONDecodeError):
        return None


def detect_binary_archs(app_path: Path) -> tuple[list[str], str]:
    """Inspect the bundle's Mach-O executable with `lipo -archs` to derive its true target."""
    info_plist = app_path / "Contents" / "Info.plist"
    exe_name = run_capture(
        ["/usr/libexec/PlistBuddy", "-c", "Print :CFBundleExecutable", str(info_plist)]
    )
    candidates = []
    if exe_name:
        candidates.append(app_path / "Contents" / "MacOS" / exe_name)
    candidates.append(app_path / "Contents" / "MacOS" / "synapseread-desktop")
    binary = next((path for path in candidates if path.is_file()), None)
    if binary is None or not shutil.which("lipo"):
        return [], "unknown"

    raw = run_capture(["lipo", "-archs", str(binary)])
    archs = sorted(set(raw.split())) if raw else []
    has_arm64 = any(arch in ("arm64", "arm64e") for arch in archs)
    has_x86_64 = "x86_64" in archs
    if has_arm64 and has_x86_64:
        return archs, "universal-apple-darwin"
    if has_arm64:
        return archs, "aarch64-apple-darwin"
    if has_x86_64:
        return archs, "x86_64-apple-darwin"
    return archs, "unknown"


def verify_bundle_signature(app_path: Path) -> tuple[bool, str]:
    """Verify the bundle's code signature and resource seal (`codesign --verify --deep --strict`)."""
    if not shutil.which("codesign"):
        return False, "codesign unavailable"
    try:
        proc = subprocess.run(
            ["codesign", "--verify", "--deep", "--strict", str(app_path)],
            stdout=subprocess.DEVNULL,
            stderr=subprocess.PIPE,
            text=True,
            check=False,
            timeout=15,
        )
        return proc.returncode == 0, proc.stderr.strip()
    except (OSError, subprocess.SubprocessError) as exc:
        return False, str(exc)


def evaluate_provenance(
    build: dict[str, Any], checkout: dict[str, Any]
) -> tuple[bool | None, list[str]]:
    """Compare verified app-bundle build provenance against the current checkout and target."""
    warnings: list[str] = []
    requested_target = build.get("requestedTarget")
    actual_target = build.get("target")
    if (
        requested_target
        and actual_target
        and actual_target != "unknown"
        and requested_target != actual_target
    ):
        warnings.append(
            f"Requested --target '{requested_target}' differs from the actual executable target "
            f"'{actual_target}' (Mach-O archs: {', '.join(build.get('binaryArchs') or [])})."
        )

    source = build.get("provenanceSource")
    if source == "bundle-metadata-unverified":
        detail = build.get("signatureVerifyError") or "codesign --verify --deep --strict failed"
        warnings.append(
            f"App bundle contains Contents/Resources/perf-smoke-build.json, but bundle signature / "
            f"resource seal verification failed ({detail}); build commit, type, and features are "
            f"marked unknown rather than trusting an unsealed stamp."
        )
        return None, warnings

    if source != "bundle-metadata-verified" or build.get("commit") in (None, "", "unknown"):
        warnings.append(
            "App bundle has no verified Contents/Resources/perf-smoke-build.json metadata; "
            "build commit, build type, and Cargo features are marked unknown (target is derived "
            "only from the executable Mach-O header, never from --target or workspace checkout)."
        )
        return None, warnings

    stamped_target = build.get("stampedTarget")
    if (
        stamped_target
        and actual_target
        and actual_target != "unknown"
        and stamped_target != actual_target
    ):
        warnings.append(
            f"Stamped build target '{stamped_target}' disagrees with executable Mach-O target "
            f"'{actual_target}'; reporting executable Mach-O target."
        )

    matches_commit = build.get("commit") == checkout.get("commit")
    if not matches_commit:
        warnings.append(
            f"App bundle was built from commit {build.get('shortCommit')} "
            f"(branch '{build.get('branch')}', dirty={str(build.get('dirty')).lower()}), "
            f"which differs from workspace checkout {checkout.get('shortCommit')} "
            f"(branch '{checkout.get('branch')}', dirty={str(checkout.get('dirty')).lower()})."
        )
    elif build.get("reusedBuild") and checkout.get("dirty"):
        warnings.append(
            "Reused app bundle matches HEAD commit, but the workspace checkout has uncommitted "
            "changes that may not be present in the packaged .app."
        )
    return matches_commit, warnings


def collect_build_metadata(
    app_path: Path, requested_target: str | None = None, *, reused_build: bool = False
) -> dict[str, Any]:
    info_plist = app_path / "Contents" / "Info.plist"
    app_version = run_capture(
        ["/usr/libexec/PlistBuddy", "-c", "Print :CFBundleShortVersionString", str(info_plist)]
    )
    bundle_id = run_capture(
        ["/usr/libexec/PlistBuddy", "-c", "Print :CFBundleIdentifier", str(info_plist)]
    )
    codesign_summary = ""
    try:
        proc = subprocess.run(
            ["codesign", "-dv", str(app_path)],
            stdout=subprocess.DEVNULL,
            stderr=subprocess.PIPE,
            text=True,
            check=False,
            timeout=10,
        )
        for line in proc.stderr.splitlines():
            if line.startswith(("Signature=", "Authority=", "CDHash=")):
                codesign_summary = (
                    f"{codesign_summary}; {line}" if codesign_summary else line
                )
    except (OSError, subprocess.SubprocessError):
        pass

    binary_archs, binary_target = detect_binary_archs(app_path)
    signature_verified, signature_verify_error = verify_bundle_signature(app_path)

    stamped = read_build_provenance(app_path)
    stamped_target: str | None = None
    if stamped is not None and signature_verified:
        build_commit = str(stamped.get("commit") or "unknown")
        build_short = str(stamped.get("shortCommit") or "unknown")
        build_branch = str(stamped.get("branch") or "unknown")
        build_dirty = stamped.get("dirty") if isinstance(stamped.get("dirty"), bool) else None
        built_at_utc = str(stamped.get("builtAtUtc")) if stamped.get("builtAtUtc") else None
        raw_stamped_target = stamped.get("target")
        stamped_target = str(raw_stamped_target) if raw_stamped_target else None
        # Prefer the executable's actual Mach-O architecture over any caller argument.
        build_target = (
            binary_target if binary_target != "unknown" else (stamped_target or "unknown")
        )
        build_type = str(stamped.get("buildType") or "unknown")
        raw_features = stamped.get("cargoFeatures")
        cargo_features: list[str] | None = (
            [str(f) for f in raw_features] if isinstance(raw_features, list) else None
        )
        provenance_source = "bundle-metadata-verified"
    else:
        build_commit = "unknown"
        build_short = "unknown"
        build_branch = "unknown"
        build_dirty = None
        built_at_utc = None
        build_target = binary_target
        build_type = "unknown"
        cargo_features = None
        provenance_source = (
            "bundle-metadata-unverified" if stamped is not None else "unknown"
        )

    return {
        "buildType": build_type,
        "cargoFeatures": cargo_features,
        "target": build_target,
        "binaryArchs": binary_archs,
        "requestedTarget": requested_target,
        "stampedTarget": stamped_target,
        "appVersion": app_version or "unknown",
        "bundleIdentifier": bundle_id or "unknown",
        "appPath": str(app_path),
        "codesignSummary": codesign_summary or "unknown",
        "signatureVerified": signature_verified,
        "signatureVerifyError": signature_verify_error or None,
        "reusedBuild": reused_build,
        "provenanceSource": provenance_source,
        "commit": build_commit,
        "shortCommit": build_short,
        "branch": build_branch,
        "dirty": build_dirty,
        "builtAtUtc": built_at_utc,
    }


def parse_ps_user_table(output: str) -> dict[int, tuple[int, str]]:
    """Parse `ps -u <uid> -o pid=,rss=,comm=` into {pid: (rss_kib, comm)}."""
    rows: dict[int, tuple[int, str]] = {}
    for line in output.splitlines():
        stripped = line.strip()
        if not stripped:
            continue
        parts = stripped.split(None, 2)
        if len(parts) < 3:
            continue
        try:
            pid = int(parts[0])
            rss_kib = int(parts[1])
        except ValueError:
            continue
        rows[pid] = (rss_kib, parts[2].strip())
    return rows


def parse_footprint_bytes(output: str) -> tuple[int | None, int | None]:
    """Parse `footprint --noCategories --format bytes` for (phys_footprint, phys_footprint_peak)."""
    current = FOOTPRINT_RE.search(output)
    peak = FOOTPRINT_PEAK_RE.search(output)
    return (
        int(current.group(1)) if current else None,
        int(peak.group(1)) if peak else None,
    )


def snapshot_user_processes() -> dict[int, tuple[int, str]]:
    uid = str(os.getuid())
    out = run_capture(["ps", "-u", uid, "-o", "pid=,rss=,comm="])
    return parse_ps_user_table(out)


def is_webkit_helper(comm: str) -> str | None:
    base = os.path.basename(comm)
    for helper in WEBKIT_HELPER_NAMES:
        if base == helper or comm.endswith(f"/{helper}"):
            return helper
    return None


def sample_footprint(pid: int) -> tuple[int | None, int | None]:
    if not shutil.which("footprint"):
        return (None, None)
    out = run_capture(["footprint", "--noCategories", "--format", "bytes", "--pid", str(pid)])
    return parse_footprint_bytes(out)


def build_smoke_config(
    case: str,
    fixtures_dir: Path,
    manifest: dict[str, Any],
    data_dir: Path,
    report_path: Path,
    timeout_ms: int,
) -> tuple[dict[str, Any], dict[str, Any]]:
    manifest_key = "txt" if case == "txt-restored" else case
    entry = manifest.get(manifest_key)
    if not isinstance(entry, dict):
        raise ValueError(f"Fixture manifest is missing '{manifest_key}' entry")

    fixture_path = fixtures_dir / str(entry["filename"])
    if not fixture_path.is_file():
        raise FileNotFoundError(f"Fixture file missing: {fixture_path}")

    queries_cfg = []
    for q in entry["queries"]:
        expected = int(q["expectedMatches"])
        queries_cfg.append(
            {
                "id": q["id"],
                "label": q["label"],
                "kind": q["kind"],
                "query": q["query"],
                "expectedMinMatches": expected,
                "expectedMaxMatches": expected,
            }
        )

    if case in ("txt", "txt-restored"):
        config = {
            "dataDir": str(data_dir),
            "reportPath": str(report_path),
            "case": case,
            "fixturePath": str(fixture_path),
            "fixtureSha256": entry.get("sha256"),
            "firstPaintExpectText": entry["firstLineExpectText"],
            "jumpTarget": str(entry["jumpLine"]),
            "jumpExpectText": entry["jumpExpectText"],
            "queries": [] if case == "txt-restored" else queries_cfg,
            "timeoutMs": timeout_ms,
        }
        fixture_meta = {
            "filename": entry["filename"],
            "sizeBytes": entry["sizeBytes"],
            "lineCount": entry["lineCount"],
            "sha256": entry.get("sha256"),
            "jumpLine": entry["jumpLine"],
        }
        return config, fixture_meta

    if case == "pdf":
        config = {
            "dataDir": str(data_dir),
            "reportPath": str(report_path),
            "case": "pdf",
            "fixturePath": str(fixture_path),
            "fixtureSha256": entry.get("sha256"),
            "firstPaintExpectText": entry["firstPageExpectText"],
            "jumpTarget": str(entry["jumpPage"]),
            "jumpExpectText": entry["jumpExpectText"],
            "queries": queries_cfg,
            "timeoutMs": timeout_ms,
        }
        fixture_meta = {
            "filename": entry["filename"],
            "sizeBytes": entry["sizeBytes"],
            "pageCount": entry["pageCount"],
            "sha256": entry.get("sha256"),
            "jumpPage": entry["jumpPage"],
        }
        return config, fixture_meta

    raise ValueError(f"Unsupported case: {case}")


def run_single_case(
    *,
    app_binary: Path,
    case: str,
    run_kind: str,
    os_page_cache_purged: bool,
    fixtures_dir: Path,
    manifest: dict[str, Any],
    timeout_ms: int,
) -> dict[str, Any]:
    tmp_dir = Path(tempfile.mkdtemp(prefix=f"synapseread-m4-{case}-{run_kind}-"))
    try:
        data_dir = tmp_dir / "app-data"
        config_path = tmp_dir / "smoke-config.json"
        report_path = tmp_dir / "driver-report.json"

        smoke_config, fixture_meta = build_smoke_config(
            case, fixtures_dir, manifest, data_dir, report_path, timeout_ms
        )
        config_path.write_text(json.dumps(smoke_config, indent=2) + "\n", encoding="utf-8")

        pre_procs = snapshot_user_processes()
        pre_webkit_pids = {
            pid for pid, (_, comm) in pre_procs.items() if is_webkit_helper(comm) is not None
        }

        env = os.environ.copy()
        env["SYNAPSE_PERF_SMOKE_CONFIG"] = str(config_path)

        print(
            f"[m4-perf] Running case={case} mode={run_kind} "
            f"(pageCachePurged={str(os_page_cache_purged).lower()})...",
            file=sys.stderr,
        )

        wall_start = time.monotonic()
        proc = subprocess.Popen(
            [str(app_binary)],
            env=env,
            stdout=subprocess.PIPE,
            stderr=subprocess.PIPE,
            text=True,
        )

        stdout_lines: list[str] = []
        stderr_lines: list[str] = []
        metrics_complete_event = threading.Event()

        def drain_stream(stream: Any, sink: list[str], echo: bool) -> None:
            if stream is None:
                return
            for line in stream:
                sink.append(line)
                if "all-metrics-complete" in line:
                    metrics_complete_event.set()
                if echo:
                    print(f"  {line.rstrip()}", file=sys.stderr, flush=True)

        t_out = threading.Thread(target=drain_stream, args=(proc.stdout, stdout_lines, False), daemon=True)
        t_err = threading.Thread(target=drain_stream, args=(proc.stderr, stderr_lines, True), daemon=True)
        t_out.start()
        t_err.start()

        rss_samples = 0
        peak_app_rss_kib = 0
        peak_helpers_rss_kib = 0
        peak_combined_rss_kib = 0
        observed_helpers: dict[int, str] = {}

        footprint_captured = False
        app_fp_bytes: int | None = None
        app_fp_kernel_peak_bytes: int | None = None
        helper_fp_kernel_peaks: dict[int, int] = {}
        combined_fp_bytes: int | None = None

        hard_deadline = wall_start + (timeout_ms / 1000.0) + 60.0
        timed_out = False

        while proc.poll() is None:
            now = time.monotonic()
            if now > hard_deadline:
                timed_out = True
                proc.terminate()
                try:
                    proc.wait(timeout=5)
                except subprocess.TimeoutExpired:
                    proc.kill()
                break

            procs = snapshot_user_processes()
            app_row = procs.get(proc.pid)
            if app_row is not None:
                rss_samples += 1
                app_rss_kib = app_row[0]
                if app_rss_kib > peak_app_rss_kib:
                    peak_app_rss_kib = app_rss_kib

                helpers_rss_kib = 0
                active_helper_pids: list[int] = []
                for pid, (rss_kib, comm) in procs.items():
                    if pid in pre_webkit_pids:
                        continue
                    helper_role = is_webkit_helper(comm)
                    if helper_role is not None:
                        observed_helpers[pid] = helper_role
                        active_helper_pids.append(pid)
                        helpers_rss_kib += rss_kib

                if helpers_rss_kib > peak_helpers_rss_kib:
                    peak_helpers_rss_kib = helpers_rss_kib
                if app_rss_kib + helpers_rss_kib > peak_combined_rss_kib:
                    peak_combined_rss_kib = app_rss_kib + helpers_rss_kib

                if metrics_complete_event.is_set() and not footprint_captured:
                    footprint_captured = True
                    app_fp, app_fp_peak = sample_footprint(proc.pid)
                    if app_fp is not None:
                        app_fp_bytes = app_fp
                        app_fp_kernel_peak_bytes = app_fp_peak
                        total_fp = app_fp
                        for helper_pid in active_helper_pids:
                            h_fp, h_peak = sample_footprint(helper_pid)
                            if h_fp is not None:
                                total_fp += h_fp
                            if h_peak is not None:
                                helper_fp_kernel_peaks[helper_pid] = h_peak
                        combined_fp_bytes = total_fp

            time.sleep(0.1)

        proc.wait(timeout=10)
        t_out.join(timeout=2)
        t_err.join(timeout=2)
        stdout_text = "".join(stdout_lines)
        stderr_text = "".join(stderr_lines)
        wall_ms = round1((time.monotonic() - wall_start) * 1000.0)

        driver_report: dict[str, Any] | None = None
        if report_path.is_file():
            try:
                driver_report = json.loads(report_path.read_text(encoding="utf-8"))
            except json.JSONDecodeError as exc:
                driver_report = {"ok": False, "error": f"Unparsable report JSON: {exc}"}

        memory = {
            "method": (
                "Non-intrusive 100ms `ps` RSS polling during execution plus a single post-run "
                "macOS `footprint --noCategories --format bytes` snapshot after `all-metrics-complete` "
                "for kernel-tracked `phys_footprint_peak`; newly spawned user-owned "
                "com.apple.WebKit.{WebContent,GPU,Networking} XPC helpers attributed by launch diff"
            ),
            "rssPollSamples": rss_samples,
            "footprintCaptured": footprint_captured,
            "appPeakRssMiB": kib_to_mib(peak_app_rss_kib),
            "webkitHelpersPeakRssMiB": kib_to_mib(peak_helpers_rss_kib),
            "combinedPeakRssMiB": kib_to_mib(peak_combined_rss_kib),
            "appPeakPhysFootprintMiB": (
                bytes_to_mib(app_fp_kernel_peak_bytes or app_fp_bytes)
                if (app_fp_kernel_peak_bytes or app_fp_bytes)
                else None
            ),
            "webkitHelpersSumKernelPeakFootprintMiB": (
                bytes_to_mib(sum(helper_fp_kernel_peaks.values()))
                if helper_fp_kernel_peaks
                else None
            ),
            "combinedPostRunPhysFootprintMiB": (
                bytes_to_mib(combined_fp_bytes) if combined_fp_bytes else None
            ),
            "attributedWebkitHelpers": sorted(set(observed_helpers.values())),
            "preExistingWebkitHelperCount": len(pre_webkit_pids),
        }

        ok = (
            not timed_out
            and proc.returncode == 0
            and isinstance(driver_report, dict)
            and driver_report.get("ok") is True
        )

        return {
            "case": case,
            "runKind": run_kind,
            "osPageCachePurged": os_page_cache_purged,
            "ok": ok,
            "exitCode": proc.returncode,
            "timedOut": timed_out,
            "wallClockMs": wall_ms,
            "fixture": fixture_meta,
            "memory": memory,
            "driver": driver_report,
            "stdoutTail": stdout_text[-500:] if stdout_text else "",
            "stderrTail": stderr_text[-1000:] if stderr_text else "",
        }
    finally:
        shutil.rmtree(tmp_dir, ignore_errors=True)


def render_markdown_summary(bundle: dict[str, Any]) -> str:
    checkout = bundle.get("checkout") or bundle.get("git") or {}
    host = bundle["host"]
    build = bundle["build"]
    build_dirty = (
        str(build["dirty"]).lower() if isinstance(build.get("dirty"), bool) else "unknown"
    )
    built_at = build.get("builtAtUtc") or "unknown"
    build_commit_line = (
        f"- **Build Commit:** `{build.get('shortCommit', 'unknown')}` "
        f"(`{build.get('commit', 'unknown')}`, branch `{build.get('branch', 'unknown')}`, "
        f"dirty=`{build_dirty}`, built=`{built_at}`, source=`{build.get('provenanceSource', 'unknown')}`, "
        f"reused=`{str(bool(build.get('reusedBuild'))).lower()}`)"
    )
    checkout_line = (
        f"- **Workspace Checkout:** `{checkout.get('shortCommit', 'unknown')}` "
        f"(`{checkout.get('commit', 'unknown')}`, branch `{checkout.get('branch', 'unknown')}`, "
        f"dirty=`{str(checkout.get('dirty')).lower()}`)"
    )
    features_raw = build.get("cargoFeatures")
    features_str = ", ".join(features_raw) if isinstance(features_raw, list) and features_raw else "unknown"
    archs_raw = build.get("binaryArchs")
    archs_str = ", ".join(archs_raw) if isinstance(archs_raw, list) and archs_raw else "unknown"
    sig_verified = (
        str(build["signatureVerified"]).lower()
        if isinstance(build.get("signatureVerified"), bool)
        else "unknown"
    )
    lines = [
        "# M4 Large-File WKWebView Performance Smoke Report",
        "",
        f"- **Timestamp (UTC):** `{bundle['timestampUtc']}`",
        build_commit_line,
        checkout_line,
        f"- **Build:** `{build['buildType']}` (target=`{build['target']}`, binaryArchs=`{archs_str}`, features=`{features_str}`, v`{build['appVersion']}`, signatureVerified=`{sig_verified}`)",
        f"- **Hardware / OS:** `{host['cpu']}` (`{host['arch']}`, `{host['memoryGiB']} GiB RAM`), macOS `{host['macosVersion']}` (`{host['macosBuild']}`), WebKit `{host['webkitBundleVersion']}`",
    ]

    for warning in bundle.get("provenanceWarnings") or []:
        lines.append(f"- **Provenance Warning:** {warning}")

    lines.extend(
        [
            "",
            "## Case Summary",
            "",
            "| Case | Run | Purged | Fixture | Open / First Paint | Large Jump | Peak App RSS | Combined Peak RSS | App Peak Footprint | Window | Status |",
            "| --- | --- | --- | --- | --- | --- | --- | --- | --- | --- | --- |",
        ]
    )

    for run in bundle["runs"]:
        fixture = run["fixture"]
        mem = run["memory"]
        driver = run.get("driver") or {}
        webview = driver.get("webview") or {}
        metrics = driver.get("metrics") or {}
        open_m = metrics.get("open") or {}
        jump_m = metrics.get("jump") or {}
        launch_m = metrics.get("launch") or {}
        fixture_desc = (
            f"{fixture['filename']} ({bytes_to_mib(fixture['sizeBytes'])} MiB, {fixture['lineCount']:,} lines)"
            if run["case"] in ("txt", "txt-restored")
            else f"{fixture['filename']} ({bytes_to_mib(fixture['sizeBytes'])} MiB, {fixture['pageCount']:,} pages)"
        )
        if "workspaceReadyMs" in launch_m and "firstPaintMs" in launch_m:
            open_ms = (
                f"ready {launch_m['workspaceReadyMs']} ms / "
                f"paint {launch_m['firstPaintMs']} ms"
            )
        elif "firstPaintMs" in open_m:
            open_ms = f"{open_m.get('firstPaintMs')} ms"
        else:
            open_ms = "n/a"
        jump_ms = (
            f"{jump_m.get('jumpMs')} ms (-> {jump_m.get('target')})"
            if "jumpMs" in jump_m
            else "n/a"
        )
        app_fp = (
            f"{mem['appPeakPhysFootprintMiB']} MiB"
            if mem.get("appPeakPhysFootprintMiB") is not None
            else "n/a"
        )
        vis = webview.get("visibilityState", "unknown")
        throttled = webview.get("rafThrottledCount", 0)
        window_note = f"{vis}" if throttled == 0 else f"{vis} ({throttled}x rAF throttled)"
        lines.append(
            f"| `{run['case']}` | `{run['runKind']}` | `{str(run['osPageCachePurged']).lower()}` | "
            f"{fixture_desc} | {open_ms} | {jump_ms} | "
            f"{mem['appPeakRssMiB']} MiB | {mem['combinedPeakRssMiB']} MiB | {app_fp} | "
            f"{window_note} | {'PASS' if run['ok'] else 'FAIL'} |"
        )

    lines.extend(
        [
            "",
            "## Search Measurements",
            "",
            "Times are reported both from input dispatch (includes the `200 ms` `SEARCH_DEBOUNCE_MS`) and net after debounce.",
            "",
            "| Case | Run | Query ID | Kind | Query | Matches | First Match (net / wall) | Complete (net / wall) | Progress Updates | Updates/s | Max Frame Gap | Frames >50ms |",
            "| --- | --- | --- | --- | --- | --- | --- | --- | --- | --- | --- | --- |",
        ]
    )

    for run in bundle["runs"]:
        driver = run.get("driver") or {}
        metrics = driver.get("metrics") or {}
        for s in metrics.get("searches") or []:
            mt = s.get("mainThread") or {}
            first_str = (
                f"{s['timeToFirstMatchNetMs']} / {s['timeToFirstMatchFromInputMs']} ms"
                if s.get("timeToFirstMatchNetMs") is not None
                else "n/a"
            )
            comp_str = (
                f"{s['timeToCompleteNetMs']} / {s['timeToCompleteFromInputMs']} ms"
                if s.get("timeToCompleteNetMs") is not None
                else "n/a"
            )
            rate_str = (
                f"{s['progressUpdatesPerSec']}/s"
                if s.get("progressUpdatesPerSec") is not None
                else "-"
            )
            lines.append(
                f"| `{run['case']}` | `{run['runKind']}` | `{s['id']}` | `{s['kind']}` | "
                f"`{s['query']}` | {s['matchCount']} | {first_str} | {comp_str} | "
                f"{s['progressUpdateCount']} | {rate_str} | {mt.get('maxFrameGapMs')} ms | "
                f"{mt.get('longFramesOver50Ms')} |"
            )

    lines.append("")
    return "\n".join(lines)


def parse_args(argv: list[str]) -> argparse.Namespace:
    parser = argparse.ArgumentParser(description="Execute packaged WKWebView M4 perf smoke cases.")
    parser.add_argument("--stamp-build", action="store_true")
    parser.add_argument("--repo-root", type=Path, required=True)
    parser.add_argument("--app", type=Path, required=True)
    parser.add_argument("--target", required=True)
    parser.add_argument("--fixtures-dir", type=Path)
    parser.add_argument("--out-dir", type=Path)
    parser.add_argument("--case", choices=("all", "txt", "txt-restored", "pdf"), default="all")
    parser.add_argument("--mode", choices=("cold", "warm", "both"), default="both")
    parser.add_argument("--purge-cache", action="store_true")
    parser.add_argument("--reused-build", action="store_true")
    parser.add_argument("--timeout-ms", type=int, default=240_000)
    return parser.parse_args(argv)


def main(argv: list[str]) -> int:
    args = parse_args(argv)
    app_path = args.app.expanduser().resolve()
    repo_root = args.repo_root.resolve()

    if args.stamp_build:
        if not app_path.is_dir():
            print(f"Error: App bundle directory not found at {app_path}", file=sys.stderr)
            return 1
        stamped = write_build_provenance(repo_root, app_path, args.target)
        print(
            f"[m4-perf] Stamped build provenance into {app_path / BUILD_PROVENANCE_REL} "
            f"(commit={stamped['shortCommit']}, dirty={str(stamped['dirty']).lower()})",
            file=sys.stderr,
        )
        return 0

    if args.fixtures_dir is None or args.out_dir is None:
        print("Error: --fixtures-dir and --out-dir are required unless --stamp-build is set.", file=sys.stderr)
        return 1

    app_binary = app_path / "Contents" / "MacOS" / "synapseread-desktop"
    if not app_binary.is_file():
        print(f"Error: Packaged binary not found at {app_binary}", file=sys.stderr)
        return 1

    checkout = collect_git_metadata(repo_root)
    build = collect_build_metadata(app_path, args.target, reused_build=args.reused_build)
    build_matches_checkout, provenance_warnings = evaluate_provenance(build, checkout)
    for warning in provenance_warnings:
        print(f"[m4-perf] WARNING: {warning}", file=sys.stderr)

    fixtures_dir = args.fixtures_dir.expanduser().resolve()
    manifest_path = fixtures_dir / "manifest.json"
    if not manifest_path.is_file():
        print(f"Error: Fixture manifest not found at {manifest_path}", file=sys.stderr)
        return 1
    manifest = json.loads(manifest_path.read_text(encoding="utf-8"))

    cases = ["txt", "pdf"] if args.case == "all" else [args.case]
    modes = ["cold", "warm"] if args.mode == "both" else [args.mode]

    runs: list[dict[str, Any]] = []
    for case in cases:
        for run_kind in modes:
            purged = False
            if run_kind == "cold" and args.purge_cache:
                print("[m4-perf] Running `sudo purge` before cold run...", file=sys.stderr)
                subprocess.run(["sudo", "purge"], check=True)
                purged = True

            result = run_single_case(
                app_binary=app_binary,
                case=case,
                run_kind=run_kind,
                os_page_cache_purged=purged,
                fixtures_dir=fixtures_dir,
                manifest=manifest,
                timeout_ms=args.timeout_ms,
            )
            runs.append(result)

    timestamp = dt.datetime.now(dt.timezone.utc).strftime("%Y%m%dT%H%M%SZ")
    bundle = {
        "schemaVersion": 2,
        "timestampUtc": timestamp,
        "build": build,
        "checkout": checkout,
        "buildCommitMatchesCheckout": build_matches_checkout,
        "provenanceWarnings": provenance_warnings,
        "host": collect_host_metadata(),
        "runs": runs,
    }

    out_dir = args.out_dir.expanduser().resolve()
    out_dir.mkdir(parents=True, exist_ok=True)
    stem = f"{timestamp}-m4-wkwebview-perf-{args.case}-{args.mode}"
    json_path = out_dir / f"{stem}.json"
    md_path = out_dir / f"{stem}.md"

    json_path.write_text(json.dumps(bundle, indent=2) + "\n", encoding="utf-8")
    md_text = render_markdown_summary(bundle)
    md_path.write_text(md_text, encoding="utf-8")

    print(md_text)
    print(f"JSON report: {json_path}", file=sys.stderr)
    print(f"Markdown report: {md_path}", file=sys.stderr)

    all_ok = all(r["ok"] for r in runs)
    return 0 if all_ok else 1


if __name__ == "__main__":
    raise SystemExit(main(sys.argv[1:]))
