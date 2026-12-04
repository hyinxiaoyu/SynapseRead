#!/usr/bin/env python3
"""Generate on-demand large TXT and PDF fixtures for M4 WKWebView performance checks.

Fixtures are written outside the repository by default (never committed to Git).
Output is deterministic so repeated runs on the same machine compare identical inputs.
"""

from __future__ import annotations

import argparse
import hashlib
import json
import os
import sys
import tempfile
import time
from pathlib import Path

GENERATOR_VERSION = 1
DEFAULT_TXT_BYTES = 2_255_468_586  # ~2.10 GiB (matches docs/ROADMAP.md M4 baseline)
DEFAULT_PDF_PAGES = 1_200
TXT_FILENAME = "m4-large-2gib.txt"
PDF_FILENAME = "m4-large-1200p.pdf"
MANIFEST_FILENAME = "manifest.json"

TXT_NEEDLE = "M4_TXT_NEEDLE_UNIQUE_OMEGA"
PDF_LOW_HIT_NEEDLE = "M4_PDF_NEEDLE_PAGE_1195"
PDF_HIGH_HIT_QUERY = "synthesis"
PDF_FIRST_PAGE_MARKER = "M4_PDF_FIRST_PAGE_MARKER"

# Fixed 79-byte filler lines (78 ASCII bytes + '\n') so line counts and byte offsets are predictable.
# Carefully avoids TXT_NEEDLE and chapter heading prefixes.
FILLER_LINES = [
    b"Local-first reading keeps source files, notes, and anchors on the user device.\n",
    b"Sparse row checkpoints bound memory while preserving exact source byte spans..\n",
    b"Virtual scrolling mounts only visible rows so layout cost stays constant here.\n",
    b"Jump navigation resolves target rows cleanly without loading the whole file...\n",
]
assert all(len(line) == 79 for line in FILLER_LINES)


def escape_pdf_text(text: str) -> str:
    return text.replace("\\", "\\\\").replace("(", "\\(").replace(")", "\\)")


def format_text_page(lines: list[str], top: int = 732) -> str:
    ops = ["BT", "/F1 11 Tf", "15 TL", f"56 {top} Td"]
    for line in lines:
        ops.append(f"({escape_pdf_text(line)}) Tj")
        ops.append("T*")
    ops.append("ET")
    return "\n".join(ops)


def serialize_pdf(objects: dict[int, bytes]) -> bytes:
    out = bytearray(b"%PDF-1.7\n%\xe2\xe3\xcf\xd3\n")
    offsets: dict[int, int] = {}
    for number in sorted(objects):
        offsets[number] = len(out)
        out += b"%d 0 obj\n%s\nendobj\n" % (number, objects[number])
    xref = len(out)
    out += b"xref\n0 %d\n0000000000 65535 f \n" % (len(objects) + 1)
    for number in sorted(objects):
        out += b"%010d 00000 n \n" % offsets[number]
    out += b"trailer\n<</Size %d/Root 1 0 R>>\nstartxref\n%d\n%%%%EOF\n" % (
        len(objects) + 1,
        xref,
    )
    return bytes(out)


def generate_txt(dest: Path, target_bytes: int) -> dict[str, object]:
    """Stream-write a deterministic large UTF-8 TXT fixture and return its metadata."""
    if target_bytes < 4_096:
        raise ValueError(f"--txt-bytes must be at least 4096 (got {target_bytes})")

    line_len = 79
    approx_lines = max(20, target_bytes // line_len)
    if approx_lines >= 28_100_100:
        jump_line = 28_000_000
        needle_line = 28_100_000
    else:
        jump_line = max(5, int(approx_lines * 0.90))
        needle_line = max(jump_line + 1, int(approx_lines * 0.96))
        if needle_line >= approx_lines:
            needle_line = approx_lines - 1
            jump_line = max(3, needle_line - 2)

    jump_marker = f"M4_TXT_JUMP_TARGET_LINE_{jump_line}"
    chapter_stride = 1_000_000 if approx_lines >= 2_000_000 else max(10, approx_lines // 4)

    # Pre-built repeatable chunk of 8,192 filler lines (~647 KiB) for fast sequential writes.
    block_lines = 8_192
    filler_block = b"".join(FILLER_LINES) * (block_lines // len(FILLER_LINES))
    assert len(filler_block) == block_lines * line_len

    special_lines: dict[int, bytes] = {
        1: b"Chapter 1: SynapseRead M4 Large TXT Performance Fixture\n",
        jump_line: f"Line {jump_line} anchor check: {jump_marker}\n".encode("utf-8"),
        needle_line: f"Line {needle_line} search target: {TXT_NEEDLE}\n".encode("utf-8"),
    }
    chapter_num = 2
    chapter_line = chapter_stride
    while chapter_line < approx_lines:
        if chapter_line not in special_lines:
            special_lines[chapter_line] = (
                f"Chapter {chapter_num}: Section checkpoint at line {chapter_line}\n".encode("utf-8")
            )
            chapter_num += 1
        chapter_line += chapter_stride

    sorted_specials = sorted(special_lines.items())
    hasher = hashlib.sha256()
    bytes_written = 0
    lines_written = 0

    def emit(handle, payload: bytes, line_delta: int) -> None:
        nonlocal bytes_written, lines_written
        handle.write(payload)
        hasher.update(payload)
        bytes_written += len(payload)
        lines_written += line_delta

    tmp_path = dest.with_suffix(".txt.tmp")
    start = time.monotonic()
    try:
        with tmp_path.open("wb", buffering=1024 * 1024) as handle:
            current_line = 1

            def write_filler_lines(count: int) -> None:
                nonlocal current_line
                remaining = count
                while remaining >= block_lines:
                    emit(handle, filler_block, block_lines)
                    remaining -= block_lines
                    current_line += block_lines
                if remaining > 0:
                    full_groups, rem = divmod(remaining, len(FILLER_LINES))
                    chunk = b"".join(FILLER_LINES) * full_groups + b"".join(FILLER_LINES[:rem])
                    emit(handle, chunk, remaining)
                    current_line += remaining

            for special_line_no, payload in sorted_specials:
                if special_line_no > current_line:
                    write_filler_lines(special_line_no - current_line)
                emit(handle, payload, 1)
                current_line += 1

            # Pad to target_bytes with filler lines (plus a final exact-length line if needed).
            while bytes_written + line_len <= target_bytes:
                remaining_lines = (target_bytes - bytes_written) // line_len
                write_filler_lines(remaining_lines)

            tail = target_bytes - bytes_written
            if tail > 0:
                if tail == 1:
                    emit(handle, b"\n", 1)
                else:
                    body = (b"End padding " + b"x" * tail)[: tail - 1] + b"\n"
                    emit(handle, body, 1)

        os.replace(tmp_path, dest)
    finally:
        if tmp_path.exists():
            tmp_path.unlink()

    elapsed_ms = round((time.monotonic() - start) * 1000.0, 1)
    return {
        "filename": dest.name,
        "sizeBytes": bytes_written,
        "lineCount": lines_written,
        "sha256": hasher.hexdigest(),
        "generationMs": elapsed_ms,
        "firstLineExpectText": "SynapseRead M4 Large TXT Performance Fixture",
        "jumpLine": jump_line,
        "jumpExpectText": jump_marker,
        "queries": [
            {
                "id": "txt-full-scan",
                "label": "Full-file unique needle near EOF",
                "query": TXT_NEEDLE,
                "expectedMatches": 1,
                "expectedLine": needle_line,
                "kind": "low-hit",
            }
        ],
    }


def generate_pdf(dest: Path, page_count: int) -> dict[str, object]:
    """Generate a deterministic multi-page PDF 1.7 fixture and return its metadata."""
    if page_count < 10:
        raise ValueError(f"--pdf-pages must be at least 10 (got {page_count})")

    jump_page = page_count
    low_hit_page = 1195 if page_count >= 1200 else max(2, page_count - 1)
    jump_marker = f"M4_PDF_JUMP_TARGET_PAGE_{jump_page}"

    # Filler body paragraphs per page (~25 lines -> ~2.8 MiB at 1,200 pages).
    # None of these lines contain PDF_HIGH_HIT_QUERY ('synthesis') or PDF_LOW_HIT_NEEDLE.
    filler_body = [
        "Paragraph {idx}: Desktop reading workflows combine virtualized viewport rendering",
        "with background worker parsing so opening and page jumps stay responsive on macOS.",
        "This fixture exercises document loading, worker messaging, canvas rasterization,",
        "text-layer geometry extraction, and full-document search across many pages.",
    ]

    objects: dict[int, bytes] = {}
    # Object 1: Catalog, Object 2: Pages, Object 3: Helvetica Font,
    # Page + Content pairs start at Object 4, Outlines follow after pages.
    objects[3] = b"<</Type/Font/Subtype/Type1/BaseFont/Helvetica/Encoding/WinAnsiEncoding>>"

    kids: list[str] = []
    page_obj_ids: list[int] = []
    next_id = 4
    start = time.monotonic()

    for page_num in range(1, page_count + 1):
        page_id = next_id
        content_id = next_id + 1
        next_id += 2
        kids.append(f"{page_id} 0 R")
        page_obj_ids.append(page_id)

        lines = [
            f"SynapseRead M4 Large PDF Fixture - Page {page_num:04d} of {page_count:04d}",
            f"Knowledge {PDF_HIGH_HIT_QUERY} marker for repeatable high-hit search measurement.",
        ]
        if page_num == 1:
            lines.append(f"Opening verification line: {PDF_FIRST_PAGE_MARKER}")
        if page_num == low_hit_page:
            lines.append(f"Targeted late-document search marker: {PDF_LOW_HIT_NEEDLE}")
        if page_num == jump_page:
            lines.append(f"End-of-document jump verification marker: {jump_marker}")

        for para in range(1, 7):
            for template in filler_body:
                lines.append(template.format(idx=f"{page_num}.{para}"))

        stream_data = format_text_page(lines).encode("latin-1")
        objects[page_id] = (
            f"<</Type/Page/Parent 2 0 R/MediaBox[0 0 612 792]"
            f"/Resources<</Font<</F1 3 0 R>>>>/Contents {content_id} 0 R>>"
        ).encode("ascii")
        objects[content_id] = b"<</Length %d>>\nstream\n%s\nendstream" % (
            len(stream_data),
            stream_data,
        )

    objects[2] = f"<</Type/Pages/Kids[{' '.join(kids)}]/Count {page_count}>>".encode("ascii")

    # Add a 12-section (or fewer for small page_count) outline tree.
    outline_stride = max(1, page_count // 12)
    outline_pages = list(range(1, page_count + 1, outline_stride))[:12]
    outline_root_id = next_id
    next_id += 1
    item_ids = [next_id + i for i in range(len(outline_pages))]
    objects[1] = f"<</Type/Catalog/Pages 2 0 R/Outlines {outline_root_id} 0 R>>".encode("ascii")
    objects[outline_root_id] = (
        f"<</Type/Outlines/First {item_ids[0]} 0 R/Last {item_ids[-1]} 0 R/Count {len(item_ids)}>>"
    ).encode("ascii")

    for idx, (item_id, pnum) in enumerate(zip(item_ids, outline_pages, strict=True)):
        prev_part = f"/Prev {item_ids[idx - 1]} 0 R" if idx > 0 else ""
        next_part = f"/Next {item_ids[idx + 1]} 0 R" if idx + 1 < len(item_ids) else ""
        target_page_obj = page_obj_ids[pnum - 1]
        objects[item_id] = (
            f"<</Title(Section {idx + 1} - Page {pnum})/Parent {outline_root_id} 0 R"
            f"{prev_part}{next_part}/Dest[{target_page_obj} 0 R /XYZ 0 792 null]>>"
        ).encode("ascii")

    pdf_bytes = serialize_pdf(objects)
    digest = hashlib.sha256(pdf_bytes).hexdigest()

    tmp_path = dest.with_suffix(".pdf.tmp")
    try:
        tmp_path.write_bytes(pdf_bytes)
        os.replace(tmp_path, dest)
    finally:
        if tmp_path.exists():
            tmp_path.unlink()

    elapsed_ms = round((time.monotonic() - start) * 1000.0, 1)
    return {
        "filename": dest.name,
        "sizeBytes": len(pdf_bytes),
        "pageCount": page_count,
        "sha256": digest,
        "generationMs": elapsed_ms,
        "firstPageExpectText": PDF_FIRST_PAGE_MARKER,
        "jumpPage": jump_page,
        "jumpExpectText": jump_marker,
        "queries": [
            {
                "id": "pdf-low-hit",
                "label": f"Full-document rare needle (page {low_hit_page} of {page_count})",
                "query": PDF_LOW_HIT_NEEDLE,
                "expectedMatches": 1,
                "expectedPage": low_hit_page,
                "kind": "low-hit",
            },
            {
                "id": "pdf-high-hit",
                "label": f"High-hit query matching every page ({page_count} hits)",
                "query": PDF_HIGH_HIT_QUERY,
                "expectedMatches": page_count,
                "kind": "high-hit",
            },
        ],
    }


def load_existing_manifest(manifest_path: Path) -> dict[str, object]:
    if not manifest_path.is_file():
        return {}
    try:
        data = json.loads(manifest_path.read_text(encoding="utf-8"))
        return data if isinstance(data, dict) else {}
    except (OSError, json.JSONDecodeError):
        return {}


def compute_file_sha256(path: Path) -> str:
    with path.open("rb") as handle:
        if hasattr(hashlib, "file_digest"):
            return hashlib.file_digest(handle, "sha256").hexdigest()
        hasher = hashlib.sha256()
        for chunk in iter(lambda: handle.read(1024 * 1024), b""):
            hasher.update(chunk)
        return hasher.hexdigest()


def fixture_is_reusable(
    out_dir: Path,
    manifest: dict[str, object],
    key: str,
    expected_filename: str,
    expected_param_key: str,
    expected_param_value: int,
) -> bool:
    if manifest.get("generatorVersion") != GENERATOR_VERSION:
        return False
    entry = manifest.get(key)
    if not isinstance(entry, dict):
        return False
    if entry.get("filename") != expected_filename:
        return False
    if entry.get(expected_param_key) != expected_param_value:
        return False
    expected_sha256 = entry.get("sha256")
    if not isinstance(expected_sha256, str) or len(expected_sha256) != 64:
        return False
    path = out_dir / expected_filename
    if not path.is_file():
        return False
    if path.stat().st_size != entry.get("sizeBytes"):
        return False
    actual_sha256 = compute_file_sha256(path)
    if actual_sha256 != expected_sha256:
        print(
            f"[fixtures] SHA-256 mismatch for {path} "
            f"(expected {expected_sha256[:12]}, got {actual_sha256[:12]}); regenerating...",
            file=sys.stderr,
        )
        return False
    return True


def parse_args(argv: list[str]) -> argparse.Namespace:
    default_out = Path(tempfile.gettempdir()) / "synapseread-m4-perf" / "fixtures"
    parser = argparse.ArgumentParser(
        description="Generate on-demand large TXT and PDF fixtures for M4 WKWebView perf checks."
    )
    parser.add_argument(
        "--out",
        type=Path,
        default=default_out,
        help=f"Directory for generated fixtures and manifest.json (default: {default_out})",
    )
    parser.add_argument(
        "--only",
        choices=("all", "txt", "pdf"),
        default="all",
        help="Which fixtures to generate (default: all)",
    )
    parser.add_argument(
        "--txt-bytes",
        type=int,
        default=DEFAULT_TXT_BYTES,
        help=f"Target size in bytes for the TXT fixture (default: {DEFAULT_TXT_BYTES})",
    )
    parser.add_argument(
        "--pdf-pages",
        type=int,
        default=DEFAULT_PDF_PAGES,
        help=f"Number of pages for the PDF fixture (default: {DEFAULT_PDF_PAGES})",
    )
    parser.add_argument(
        "--force",
        action="store_true",
        help="Regenerate fixtures even if matching files already exist in --out",
    )
    return parser.parse_args(argv)


def main(argv: list[str]) -> int:
    args = parse_args(argv)
    out_dir: Path = args.out.expanduser().resolve()
    out_dir.mkdir(parents=True, exist_ok=True)

    manifest_path = out_dir / MANIFEST_FILENAME
    manifest = load_existing_manifest(manifest_path)
    if manifest.get("generatorVersion") != GENERATOR_VERSION:
        manifest = {"generatorVersion": GENERATOR_VERSION}

    if args.only in ("all", "txt"):
        txt_path = out_dir / TXT_FILENAME
        if not args.force and fixture_is_reusable(
            out_dir, manifest, "txt", TXT_FILENAME, "sizeBytes", args.txt_bytes
        ):
            print(f"[fixtures] Reusing {txt_path} ({args.txt_bytes} bytes)", file=sys.stderr)
        else:
            print(
                f"[fixtures] Generating {txt_path} ({args.txt_bytes} bytes)...",
                file=sys.stderr,
            )
            manifest["txt"] = generate_txt(txt_path, args.txt_bytes)

    if args.only in ("all", "pdf"):
        pdf_path = out_dir / PDF_FILENAME
        if not args.force and fixture_is_reusable(
            out_dir, manifest, "pdf", PDF_FILENAME, "pageCount", args.pdf_pages
        ):
            print(f"[fixtures] Reusing {pdf_path} ({args.pdf_pages} pages)", file=sys.stderr)
        else:
            print(
                f"[fixtures] Generating {pdf_path} ({args.pdf_pages} pages)...",
                file=sys.stderr,
            )
            manifest["pdf"] = generate_pdf(pdf_path, args.pdf_pages)

    manifest_path.write_text(json.dumps(manifest, indent=2) + "\n", encoding="utf-8")
    print(json.dumps({"fixturesDir": str(out_dir), "manifest": manifest}, indent=2))
    return 0


if __name__ == "__main__":
    raise SystemExit(main(sys.argv[1:]))
