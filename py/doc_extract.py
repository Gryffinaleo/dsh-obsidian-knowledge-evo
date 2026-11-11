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

A failed OCR attempt is **not** cached as text: it leaves a `*.fail.json`
sidecar with the attempt count, so the page is retried next pass and gives up
(after `MAX_OCR_ATTEMPTS`) instead of looping forever.  Cache entries shorter
than `MIN_CACHE_CHARS` are treated as misses, because older builds cached empty
answers on failure.

Progress is streamed to stderr as marker-prefixed JSON lines so the host can
tell the user which document and page is being scanned right now:

  @@LIT_PROGRESS@@{"kind":"doc","pages":1183,"ocrTotal":54}
  @@LIT_PROGRESS@@{"kind":"page","page":55,"pages":1183,"ocr":true,...}

Output is the page JSONL that `chunk.py` consumes:
  {"page":1,"text":"...","source":"text","chars":812}

Usage:
  python doc_extract.py --pdf <file> --doc-id <key> --out pages.jsonl \\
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

# 提取语义变更时必须 +1：pages/<docId>.meta.json 里会记下这个号，
# 宿主只复用版本一致的缓存（否则旧 needsOcr 会像 2YCBVG2H 那样永远"待办"）。
EXTRACTOR_VERSION = 2
MIN_CACHE_CHARS = 10
MAX_OCR_ATTEMPTS = 3
PROGRESS_MARKER = "@@LIT_PROGRESS@@"


def progress(payload):
    """One machine-readable progress line on stderr; stdout stays reserved for the result."""
    try:
        sys.stderr.write(PROGRESS_MARKER + json.dumps(payload, ensure_ascii=False) + "\n")
        sys.stderr.flush()
    except Exception:  # noqa: BLE001 - progress must never break extraction
        pass


def read_cache(path):
    """Cached page text, or None when missing/empty (older builds cached failures as "")."""
    if not os.path.isfile(path):
        return None
    try:
        with open(path, encoding="utf-8") as fh:
            text = fh.read().strip()
    except Exception:  # noqa: BLE001
        return None
    return text if len(text) >= MIN_CACHE_CHARS else None


def read_attempts(path):
    if not os.path.isfile(path):
        return 0
    try:
        with open(path, encoding="utf-8") as fh:
            return int(json.load(fh).get("attempts") or 0)
    except Exception:  # noqa: BLE001
        return 0


def write_failure(path, page, attempts, error):
    try:
        with open(path, "w", encoding="utf-8", newline="\n") as fh:
            json.dump({"page": page, "attempts": attempts, "error": error[-400:],
                       "at": time.strftime("%Y-%m-%dT%H:%M:%S")}, fh, ensure_ascii=False)
    except Exception:  # noqa: BLE001 - a sidecar failure must not fail the page
        pass


def remove_file(path):
    try:
        os.remove(path)
    except OSError:
        pass


def prescan(doc, limit, min_text_chars):
    """Extract the text layer once and count the pages that still need OCR.

    Reading the text layer is milliseconds per page even for a 1000-page scan,
    so doing it up front is cheap and lets every progress line carry an honest
    "OCR n/total" denominator.  The extracted strings are reused by the main
    loop, so pages are not opened twice.
    """
    texts = []
    ocr_total = 0
    for page_no in range(limit):
        body = page_text(doc[page_no]).strip()
        texts.append(body)
        if len(body) < min_text_chars:
            ocr_total += 1
    return texts, ocr_total


def run(pdf, doc_id, out, ocr_cache, model, host, dpi, num_ctx, prompt, timeout, use_ocr, min_text_chars,
        max_pages, stop_file="", existing=None):
    started = time.time()
    doc = pymupdf.open(pdf)
    total = doc.page_count
    limit = total if max_pages <= 0 else min(total, max_pages)
    digest = ocr_mod.pdf_digest(pdf) if use_ocr else ""
    if use_ocr:
        os.makedirs(ocr_cache, exist_ok=True)
    existing_rows = existing or {}
    texts, ocr_total = prescan(doc, limit, min_text_chars)
    progress({"kind": "doc", "docId": doc_id, "pages": limit, "totalPages": total,
              "textPages": limit - ocr_total, "ocrTotal": ocr_total if use_ocr else 0,
              "extractor": EXTRACTOR_VERSION})
    rows = []
    text_pages = 0
    ocr_pages = 0
    cached_pages = 0
    needs_ocr = 0
    failed = 0
    given_up = 0
    blank_pages = 0
    failed_pages = []
    stopped = False
    for page_no in range(1, limit + 1):
        # 停止标记由宿主写入（面板「停止当前任务」）：每页之间检查一次，
        # 已完成页的 OCR 缓存全部保留，续跑时命中缓存、不必重做。
        if stop_file and os.path.exists(stop_file):
            stopped = True
            break
        page = doc[page_no - 1]
        body = texts[page_no - 1]
        # MinerU 失败后转本地 OCR：已有页文本（例如 MinerU 已完成的页）直接复用，
        # 只对本页仍缺文本的部分跑本地 OCR——不是把整本书重 OCR 一遍。
        previous = existing_rows.get(page_no) if existing_rows else None
        previous_text = str((previous or {}).get("text") or "").strip()
        # 上一轮已经判定"没有可提取文本"的页（整页图版/空白页）：直接复用结论，
        # 不再花十几秒重 OCR。旧版把这些页当失败页无限重试，面板就永远显示
        # "OCR 失败 N 页"，队列也永远消不掉。
        if previous and str(previous.get("source") or "") == "blank":
            blank_pages += 1
            rows.append({"page": page_no, "text": "", "source": "blank", "chars": 0})
            if page_no % 25 == 0 or page_no == limit:
                progress({"kind": "page", "page": page_no, "pages": limit, "ocr": False,
                          "cached": True, "failed": False, "ocrDone": ocr_pages,
                          "ocrFailed": failed, "ocrSkipped": given_up + blank_pages, "elapsed": 0})
            continue
        if len(previous_text) >= min_text_chars:
            previous_source = previous.get("source") or "ocr"
            rows.append({"page": page_no, "text": previous_text, "source": previous_source, "chars": len(previous_text)})
            if previous_source == "text":
                text_pages += 1
            else:
                ocr_pages += 1
            if page_no % 25 == 0 or page_no == limit:
                progress({"kind": "page", "page": page_no, "pages": limit, "ocr": False,
                          "cached": True, "failed": False, "ocrDone": ocr_pages,
                          "ocrFailed": failed, "ocrSkipped": given_up, "elapsed": 0})
            continue
        source = "text"
        low_text = len(body) < min_text_chars
        page_ocr_failed = False
        cache_hit = False
        page_seconds = 0.0
        count_needed = False
        if low_text and use_ocr:
            source = "ocr"
            key = ocr_mod.cache_key(digest, page_no, model, prompt, dpi)
            cache_path = os.path.join(ocr_cache, key + ".md")
            fail_path = os.path.join(ocr_cache, key + ".fail.json")
            cached = read_cache(cache_path)
            if cached is not None:
                body = cached
                cached_pages += 1
                cache_hit = True
                ocr_pages += 1
                remove_file(fail_path)
            else:
                attempts_so_far = read_attempts(fail_path)
                if attempts_so_far >= MAX_OCR_ATTEMPTS:
                    # 已经试满次数仍然没有文本：按"无文本页"处理，别再白花十几秒重 OCR。
                    body = ""
                    source = "blank"
                    blank_pages += 1
                    given_up += 1
                    count_needed = False
                else:
                    attempts = attempts_so_far + 1
                    page_started = time.time()
                    ocr_error = ""
                    try:
                        pix = page.get_pixmap(dpi=dpi)
                        raw, _, _ = ocr_mod.ocr_page(host, model, pix.tobytes("png"), prompt, num_ctx, timeout)
                    except Exception as exc:  # noqa: BLE001 - one bad page must not kill the document
                        ocr_error = str(exc)
                        print("[extract] p%d OCR 失败（第 %d 次）: %s" % (page_no, attempts, exc), file=sys.stderr)
                        raw = ""
                    page_seconds = round(time.time() - page_started, 1)
                    text = (raw or "").strip()
                    if text:
                        os.makedirs(ocr_cache, exist_ok=True)
                        with open(cache_path, "w", encoding="utf-8", newline="\n") as fh:
                            fh.write(raw)
                        remove_file(fail_path)
                        body = text
                        ocr_pages += 1
                    else:
                        body = ""
                        write_failure(fail_path, page_no, attempts, ocr_error or "OCR 返回空文本")
                        if attempts >= MAX_OCR_ATTEMPTS:
                            # 试满次数仍然没有文本：判定为"无文本页"（扫描书里的整页
                            # 图版、图谱、隔页）。它不该再计入 needsOcr/失败页，否则
                            # 面板永远显示"OCR 失败 N 页"、队列永远消不掉。
                            source = "blank"
                            blank_pages += 1
                            given_up += 1
                            count_needed = False
                        else:
                            failed += 1
                            page_ocr_failed = True
                            failed_pages.append(page_no)
                            count_needed = True
        elif low_text:
            # OCR 关着：这一页缺文本，下次补 OCR 必须重新选中这篇。
            count_needed = True
        if source == "text":
            text_pages += 1
        if count_needed:
            needs_ocr += 1
        rows.append({"page": page_no, "text": body, "source": source, "chars": len(body)})
        if (low_text and use_ocr) or page_no % 25 == 0 or page_no == limit:
            progress({"kind": "page", "page": page_no, "pages": limit, "ocr": bool(low_text and use_ocr),
                      "cached": cache_hit, "failed": page_ocr_failed, "ocrDone": ocr_pages,
                      "ocrFailed": failed, "ocrSkipped": given_up,
                      "elapsed": page_seconds})
    doc.close()
    parent = os.path.dirname(os.path.abspath(out))
    if parent:
        os.makedirs(parent, exist_ok=True)
    write_jsonl(out, rows)
    # 部分页失败也照常返回：失败的页已经记进 needsOcr，下一轮只补这些页，
    # 整篇失败会让它前面的 OCR 白跑、也让队列永远卡在同一篇。
    return {
        "ok": True,
        "extractor": EXTRACTOR_VERSION,
        "docId": doc_id,
        "pdf": pdf,
        "out": out,
        "pages": limit,
        "processed": len(rows),
        "stopped": stopped,
        "totalPages": total,
        "textPages": text_pages,
        "ocrPages": ocr_pages,
        "needsOcr": needs_ocr,
        "ocrCached": cached_pages,
        "ocrFailed": failed,
        "ocrSkipped": given_up,
        "blankPages": blank_pages,
        "failedPages": failed_pages[:50],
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
    ap.add_argument("--timeout", type=int, default=600)
    ap.add_argument("--min-text-chars", type=int, default=ocr_mod.MIN_TEXT_CHARS)
    ap.add_argument("--max-pages", type=int, default=0)
    ap.add_argument("--no-ocr", action="store_true")
    ap.add_argument("--existing", default="", help="已有的页 JSONL：其中已有文本的页直接复用（MinerU 失败转本地 OCR 时用）")
    ap.add_argument("--stop-file", default="", help="宿主写入这个文件后，逐页循环在下一页之前停下")
    args = ap.parse_args(argv)
    if not os.path.isfile(args.pdf):
        return fail("PDF 不存在：%s" % args.pdf)
    existing_rows = {}
    if args.existing and os.path.isfile(args.existing):
        try:
            for line in open(args.existing, encoding="utf-8"):
                line = line.strip()
                if not line:
                    continue
                row = json.loads(line)
                page_no = int(row.get("page") or 0)
                # 空文本行也要留下：source="blank" 是"这页没有可提取文本"的结论，
                # 丢掉它会让整页图版/隔页每一轮都被重新 OCR。
                if page_no > 0 and (str(row.get("text") or "").strip() or str(row.get("source") or "") == "blank"):
                    existing_rows[page_no] = row
        except Exception:  # noqa: BLE001 - 读不到旧页文件就当没有
            existing_rows = {}
    try:
        emit(run(args.pdf, args.doc_id, args.out, args.ocr_cache or os.path.join(os.path.dirname(args.out), "ocr"),
                 args.ocr_model, args.host, args.dpi, args.num_ctx, args.prompt, args.timeout, not args.no_ocr,
                 args.min_text_chars, args.max_pages, args.stop_file, existing_rows))
    except Exception as exc:  # noqa: BLE001
        return fail(str(exc))
    return 0


if __name__ == "__main__":
    raise SystemExit(main(sys.argv[1:]))
