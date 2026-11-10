#!/usr/bin/env python
"""Measure how much ink a PDF page actually has (blank-page detection).

Renders the requested pages at low DPI in grayscale and reports the fraction of
pixels darker than a threshold. Used for pages where MinerU returned no text:
a truly blank scan page must not keep the document in a permanent "needs OCR"
state, otherwise the queue asks the user to switch to local OCR for pages that
have nothing to recognize.

Usage:
  python page_ink.py --pdf <file> --pages 73,75,437-439 [--dpi 40] [--dark 200]

Prints UTF-8 JSON: {"pages":[{"page":73,"ink":0.0028}, ...]}
"""
from __future__ import annotations

import argparse
import json
import sys

try:
    import pymupdf
except ImportError:  # pragma: no cover
    print(json.dumps({"ok": False, "error": "pymupdf 未安装"}))
    raise SystemExit(2)


def parse_pages(spec: str, total: int) -> list[int]:
    out = []
    for chunk in (spec or "").split(","):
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
            p = int(chunk)
            if 1 <= p <= total:
                out.append(p)
    return sorted(set(out))


def main(argv: list[str]) -> int:
    ap = argparse.ArgumentParser()
    ap.add_argument("--pdf", required=True)
    ap.add_argument("--pages", default="")
    ap.add_argument("--dpi", type=int, default=40)
    ap.add_argument("--dark", type=int, default=200)
    args = ap.parse_args(argv)
    doc = pymupdf.open(args.pdf)
    try:
        total = doc.page_count
        pages = parse_pages(args.pages, total)
        rows = []
        for page_no in pages:
            page = doc[page_no - 1]
            pix = page.get_pixmap(dpi=max(20, min(100, args.dpi)), colorspace=pymupdf.csGRAY)
            data = pix.samples
            dark = sum(1 for value in data if value < args.dark) if data else 0
            ink = dark / float(len(data)) if data else 0.0
            rows.append({"page": page_no, "ink": round(ink, 5)})
    finally:
        doc.close()
    sys.stdout.write("@@LIT_JSON@@" + json.dumps({"ok": True, "pages": rows}, ensure_ascii=False) + "\n")
    sys.stdout.flush()
    return 0


if __name__ == "__main__":
    raise SystemExit(main(sys.argv[1:]))
