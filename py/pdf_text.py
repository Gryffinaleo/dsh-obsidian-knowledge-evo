#!/usr/bin/env python
"""Page statistics and text extraction for the library pipeline.

Usage:
  python pdf_text.py --pdf <file> [--pages 1-5,9] [--json]

Prints JSON:
  {"pdf": "...", "pages": 1183, "textPages": 1129, "ocrPages": 54,
   "perPage": [{"page": 1, "chars": 812, "needsOcr": false}, ...]}

`needsOcr` is true when the page carries fewer than MIN_TEXT_CHARS characters
of extractable text, which is the only signal used to route a page to OCR.
"""
from __future__ import annotations

import argparse
import json
import sys

MIN_TEXT_CHARS = 40

try:
    import pymupdf
except ImportError:  # pragma: no cover - pymupdf is a hard requirement
    print(json.dumps({"ok": False, "error": "pymupdf 未安装：pip install pymupdf"}))
    raise SystemExit(2)


def parse_pages(spec: str | None, total: int) -> list[int]:
    """`1-5,9` -> [1..5, 9] (1-based). Empty spec means every page."""
    if not spec:
        return list(range(1, total + 1))
    out: list[int] = []
    for chunk in spec.split(","):
        chunk = chunk.strip()
        if not chunk:
            continue
        if "-" in chunk:
            a, b = chunk.split("-", 1)
            start, end = int(a), int(b)
            if start > end:
                start, end = end, start
            out.extend(p for p in range(start, end + 1) if 1 <= p <= total)
        else:
            page = int(chunk)
            if 1 <= page <= total:
                out.append(page)
    seen: set[int] = set()
    ordered: list[int] = []
    for p in out:
        if p not in seen:
            seen.add(p)
            ordered.append(p)
    return ordered


def page_text(page) -> str:
    try:
        return page.get_text("text") or ""
    except Exception:
        return ""


def collect(path: str, page_spec: str | None) -> dict:
    doc = pymupdf.open(path)
    total = doc.page_count
    wanted = parse_pages(page_spec, total)
    per_page = []
    text_pages = 0
    for page_no in wanted:
        page = doc[page_no - 1]
        chars = len(page_text(page).strip())
        needs_ocr = chars < MIN_TEXT_CHARS
        if not needs_ocr:
            text_pages += 1
        per_page.append({"page": page_no, "chars": chars, "needsOcr": needs_ocr})
    doc.close()
    return {
        "ok": True,
        "pdf": path,
        "pages": total,
        "scannedPages": len(wanted) - text_pages,
        "textPages": text_pages,
        "perPage": per_page,
    }


def main(argv: list[str]) -> int:
    ap = argparse.ArgumentParser()
    ap.add_argument("--pdf", required=True)
    ap.add_argument("--pages")
    ap.add_argument("--text", action="store_true", help="also return the extracted text per page")
    args = ap.parse_args(argv)
    result = collect(args.pdf, args.pages)
    if args.text:
        doc = pymupdf.open(args.pdf)
        for row in result["perPage"]:
            row["text"] = page_text(doc[row["page"] - 1]) if not row["needsOcr"] else ""
        doc.close()
    emit(result)
    return 0


# PyMuPDF writes "MuPDF error: ..." to stdout, so the result line carries a
# marker that the caller searches for instead of parsing stdout as a whole.
JSON_MARKER = "@@LIT_JSON@@"


def emit(payload):
    """Write UTF-8 JSON regardless of the Windows console codepage."""
    try:
        sys.stdout.reconfigure(encoding='utf-8')
    except Exception:
        pass
    sys.stdout.write(JSON_MARKER + json.dumps(payload, ensure_ascii=False) + "\n")
    sys.stdout.flush()

if __name__ == "__main__":
    raise SystemExit(main(sys.argv[1:]))
