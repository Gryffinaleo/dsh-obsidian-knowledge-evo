#!/usr/bin/env python
"""Extract a page range from a PDF into a standalone temporary PDF.

MinerU's precision API caps a single request at 600 pages (and 200 MB). For
scanned books that exceed those limits, the host splits the source into page
ranges and submits each chunk separately. Page numbers are preserved by the
caller: chunk `start` + MinerU's per-chunk `page_idx` maps back to the original
page, so citations never shift.

Usage:
  python pdf_tools.py --in <source.pdf> --out <chunk.pdf> --ranges 201-400

The range is 1-based and inclusive on both ends.
"""
from __future__ import annotations

import argparse
import json
import os
import sys

sys.path.insert(0, os.path.dirname(os.path.abspath(__file__)))
from common import emit, fail  # noqa: E402

try:
    import pymupdf
except ImportError:  # pragma: no cover
    print(json.dumps({"ok": False, "error": "pymupdf 未安装：pip install pymupdf"}))
    raise SystemExit(2)


def parse_range(value: str) -> tuple[int, int]:
    """`"201-400"` -> (201, 400); both ends 1-based inclusive."""
    text = str(value or "").strip()
    if "-" not in text:
        page = int(text)
        return page, page
    left, right = text.split("-", 1)
    start = int(left)
    end = int(right)
    if start <= 0 or end < start:
        raise ValueError("页码范围非法：%s" % text)
    return start, end


def run(source: str, out: str, ranges: str) -> dict:
    start, end = parse_range(ranges)
    doc = pymupdf.open(source)
    total = doc.page_count
    if start > total:
        raise ValueError("起始页 %d 超过文档总页数 %d" % (start, total))
    last = min(end, total)
    target = pymupdf.open()
    # insert_pdf 的页码是 0 基、含首含尾。
    target.insert_pdf(doc, from_page=start - 1, to_page=last - 1)
    parent = os.path.dirname(os.path.abspath(out))
    if parent:
        os.makedirs(parent, exist_ok=True)
    target.save(out)
    pages = last - start + 1
    target.close()
    doc.close()
    return {
        "ok": True,
        "source": source,
        "out": out,
        "start": start,
        "end": last,
        "pages": pages,
        "totalPages": total,
        "bytes": os.path.getsize(out),
    }


def main(argv: list[str]) -> int:
    ap = argparse.ArgumentParser()
    ap.add_argument("--in", dest="inp", required=True, help="源 PDF")
    ap.add_argument("--out", required=True, help="输出 PDF")
    ap.add_argument("--ranges", required=True, help="页码范围（1 基，含首含尾），例如 201-400")
    args = ap.parse_args(argv)
    if not os.path.isfile(args.inp):
        return fail("PDF 不存在：%s" % args.inp)
    try:
        emit(run(args.inp, args.out, args.ranges))
    except Exception as exc:  # noqa: BLE001 - report as JSON, not a stack trace
        return fail(str(exc))
    return 0


if __name__ == "__main__":
    raise SystemExit(main(sys.argv[1:]))
