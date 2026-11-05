#!/usr/bin/env python
"""Acquire page text for one PDF: text layer first, local OCR where it is missing.

This is the routing decision the whole pipeline depends on, so it is made per
page and recorded per page:

  * a page with >= `--min-text-chars` of extractable text is taken as-is
    (cheap, exact, no model involved) and marked `source: "text"`;
  * a page below that threshold is rendered and handed to a local Ollama vision
    model, marked `source: "ocr"`.  The answer is cached on disk keyed by
    (pdf sha1, page, model, prompt, dpi), so an interrupted 5000-page OCR pass
    resumes instead of starting over, and switching models does not throw the
    old work away.

Output is the page JSONL that `chunk.py` consumes:
  {"page":1,"text":"...","source":"text","chars":812}

Usage:
  python doc_extract.py --pdf <file> --doc-id <key> --out pages.jsonl \
      [--ocr-cache <dir>] [--ocr-model deepseek-ocr:latest] [--no-ocr] [--max-pages 0]
"""
from __future__ import annotations

import argparse
import json
import os
import sys
import time

sys.path.insert(0, os.path.dirname(os.path.abspath(__file__)))
import ocr as ocr_mod  # noqa: E402
from common import emit, fail, write_jsonl  # noqa: E402
from pdf_text import page_text  # noqa: E402

try:
    import pymupdf
except ImportError:  # pragma: no cover
    print(json.dumps({"ok": False, "error": "pymupdf 未安装：pip install pymupdf"}))
    raise SystemExit(2)


def run(pdf, doc_id, out, ocr_cache, model, host, dpi, num_ctx, prompt, timeout, use_ocr, min_text_chars,
        max_pages):
    started = time.time()
    doc = pymupdf.open(pdf)
    total = doc.page_count
    limit = total if max_pages <= 0 else min(total, max_pages)
    digest = ocr_mod.pdf_digest(pdf) if use_ocr else ""
    if use_ocr:
        os.makedirs(ocr_cache, exist_ok=True)
    rows = []
    text_pages = 0
    ocr_pages = 0
    cached_pages = 0
    needs_ocr = 0
    failed = 0
    for page_no in range(1, limit + 1):
        page = doc[page_no - 1]
        body = page_text(page).strip()
        source = "text"
        low_text = len(body) < min_text_chars
        page_ocr_failed = False
        if low_text and use_ocr:
            key = ocr_mod.cache_key(digest, page_no, model, prompt, dpi)
            cache_path = os.path.join(ocr_cache, key + ".md")
            if os.path.exists(cache_path):
                body = open(cache_path, encoding="utf-8").read().strip()
                cached_pages += 1
            else:
                try:
                    pix = page.get_pixmap(dpi=dpi)
                    raw, _, _ = ocr_mod.ocr_page(host, model, pix.tobytes("png"), prompt, num_ctx, timeout)
                except Exception as exc:  # noqa: BLE001 - one bad page must not kill the document
                    failed += 1
                    page_ocr_failed = True
                    print("[extract] p%d OCR 失败: %s" % (page_no, exc), file=sys.stderr)
                    raw = ""
                os.makedirs(ocr_cache, exist_ok=True)
                with open(cache_path, "w", encoding="utf-8", newline="\n") as fh:
                    fh.write(raw)
                body = raw.strip()
            source = "ocr"
            ocr_pages += 1
        elif source == "text":
            text_pages += 1
        # needsOcr 记的是"这一遍之后仍然缺文本、下次还得再来"的页数：
        #  - OCR 关着：缺就算；
        #  - OCR 开着但这一页失败：算，下次重试；
        #  - OCR 开着且真的跑过（含缓存命中）：不算，否则 --ocr-pending 会永远选中同一篇、
        #    面板上的"待处理页"也永远不动。
        if low_text and (not use_ocr or page_ocr_failed):
            needs_ocr += 1
        rows.append({"page": page_no, "text": body, "source": source, "chars": len(body)})
        if page_no % 25 == 0:
            print("[extract] %d/%d 页 (ocr=%d)" % (page_no, limit, ocr_pages), file=sys.stderr)
    doc.close()
    parent = os.path.dirname(os.path.abspath(out))
    if parent:
        os.makedirs(parent, exist_ok=True)
    write_jsonl(out, rows)
    return {
        "ok": failed == 0,
        "docId": doc_id,
        "pdf": pdf,
        "out": out,
        "pages": limit,
        "totalPages": total,
        "textPages": text_pages,
        "ocrPages": ocr_pages,
        "needsOcr": needs_ocr,
        "ocrCached": cached_pages,
        "ocrFailed": failed,
        "chars": sum(row["chars"] for row in rows),
        "seconds": round(time.time() - started, 1),
    }


def main(argv: list[str]) -> int:
    ap = argparse.ArgumentParser()
    ap.add_argument("--pdf", required=True)
    ap.add_argument("--doc-id", required=True)
    ap.add_argument("--out", required=True)
    ap.add_argument("--ocr-cache", default="")
    ap.add_argument("--ocr-model", default="deepseek-ocr:latest")
    ap.add_argument("--host", default="http://127.0.0.1:11434")
    ap.add_argument("--dpi", type=int, default=150)
    ap.add_argument("--num-ctx", type=int, default=8192)
    ap.add_argument("--prompt", default=ocr_mod.DEFAULT_PROMPT)
    ap.add_argument("--timeout", type=int, default=900)
    ap.add_argument("--min-text-chars", type=int, default=ocr_mod.MIN_TEXT_CHARS)
    ap.add_argument("--max-pages", type=int, default=0)
    ap.add_argument("--no-ocr", action="store_true")
    args = ap.parse_args(argv)
    if not os.path.isfile(args.pdf):
        return fail("PDF 不存在：%s" % args.pdf)
    try:
        emit(run(args.pdf, args.doc_id, args.out, args.ocr_cache or os.path.join(os.path.dirname(args.out), "ocr"),
                 args.ocr_model, args.host, args.dpi, args.num_ctx, args.prompt, args.timeout, not args.no_ocr,
                 args.min_text_chars, args.max_pages))
    except Exception as exc:  # noqa: BLE001
        return fail(str(exc))
    return 0


if __name__ == "__main__":
    raise SystemExit(main(sys.argv[1:]))
