#!/usr/bin/env python
"""Per-page OCR through a local Ollama vision model (no cloud dependency).

Each page is rendered to PNG, sent to `/api/chat`, and the returned Markdown is
cached on disk keyed by (pdf sha1, page, model, prompt, dpi). That makes the
pass resumable and lets a different model be tried without losing earlier work.

Usage:
  python ocr.py --pdf <file> --pages 1-2 --cache-dir <dir> \
      [--model deepseek-ocr:latest] [--host http://127.0.0.1:11434] \
      [--dpi 150] [--num-ctx 8192] [--max-chars 0]

Prints UTF-8 JSON:
  {"pages": [{"page":1,"cached":false,"elapsed":48.2,"tokens":861,"chars":1803,
   "model":"deepseek-ocr:latest","text":"..."}], "model": ..., "host": ...}
"""
from __future__ import annotations

import argparse
import base64
import hashlib
import json
import os
import re
import sys
import time
import urllib.request

try:
    import pymupdf
except ImportError:  # pragma: no cover
    print(json.dumps({"ok": False, "error": "pymupdf 未安装：pip install pymupdf"}))
    raise SystemExit(2)

DEFAULT_PROMPT = "<|grounding|>Convert the document to markdown."
MIN_TEXT_CHARS = 40
_TOKEN_RE = re.compile(r"<\|[^|>]*\|>")
_LEADING_ROLE_RE = re.compile(r"^\s*(?:user|assistant|system)\s*\n+")


def clean(text: str) -> str:
    """Strip chat-template artefacts the model echoes back.

    deepseek-ocr sometimes prefixes output with `<|im_end|><|md_start|>user`
    markers; they are template noise, not document content.
    """
    out = _TOKEN_RE.sub("", text or "")
    out = _LEADING_ROLE_RE.sub("", out)
    out = re.sub(r"\n{3,}", "\n\n", out)
    return out.strip()


def pdf_digest(path: str) -> str:
    h = hashlib.sha1()
    with open(path, "rb") as fh:
        for chunk in iter(lambda: fh.read(1 << 20), b""):
            h.update(chunk)
    return h.hexdigest()


def cache_key(digest: str, page: int, model: str, prompt: str, dpi: int) -> str:
    raw = "%s|%d|%s|%s|%d" % (digest, page, model, prompt, dpi)
    return hashlib.sha1(raw.encode("utf-8")).hexdigest()


def ocr_page(host: str, model: str, png: bytes, prompt: str, num_ctx: int, timeout: int):
    body = {
        "model": model,
        "messages": [{"role": "user", "content": prompt, "images": [base64.b64encode(png).decode()]}],
        "stream": False,
        "options": {"num_ctx": num_ctx, "temperature": 0},
    }
    req = urllib.request.Request(
        host.rstrip("/") + "/api/chat",
        data=json.dumps(body).encode(),
        headers={"Content-Type": "application/json"},
    )
    started = time.time()
    # timeout<=0 表示"单页不设限"，交给宿主侧的停滞看门狗决定何时放弃。
    with urllib.request.urlopen(req, timeout=timeout if timeout and timeout > 0 else None) as resp:
        payload = json.loads(resp.read())
    elapsed = time.time() - started
    text = clean((payload.get("message") or {}).get("content") or "")
    # Ollama reports nanoseconds; keeping them apart separates model load from
    # image prefill and from decode, which is what decides CPU vs GPU.
    metrics = {
        "tok": int(payload.get("eval_count") or 0),
        "load_s": round((payload.get("load_duration") or 0) / 1e9, 2),
        "prompt_s": round((payload.get("prompt_eval_duration") or 0) / 1e9, 2),
        "eval_s": round((payload.get("eval_duration") or 0) / 1e9, 2),
        "total_s": round((payload.get("total_duration") or 0) / 1e9, 2),
        "prompt_tok": int(payload.get("prompt_eval_count") or 0),
    }
    return text, elapsed, metrics


def run(pdf, pages, cache_dir, model, host, dpi, num_ctx, prompt, timeout, use_cache, max_chars):
    digest = pdf_digest(pdf)
    os.makedirs(cache_dir, exist_ok=True)
    doc = pymupdf.open(pdf)
    results = []
    for page_no in pages:
        key = cache_key(digest, page_no, model, prompt, dpi)
        cache_path = os.path.join(cache_dir, key + ".md")
        meta_path = os.path.join(cache_dir, key + ".json")
        row = {"page": page_no, "model": model, "cached": False, "elapsed": 0.0, "chars": 0, "text": "",
               "tok": 0, "load_s": 0.0, "prompt_s": 0.0, "eval_s": 0.0, "total_s": 0.0, "prompt_tok": 0}
        if use_cache and os.path.exists(cache_path):
            text = open(cache_path, encoding="utf-8").read()
            row.update(cached=True, chars=len(text), text=text)
            results.append(row)
            continue
        page = doc[page_no - 1]
        pix = page.get_pixmap(dpi=dpi)
        text, elapsed, metrics = ocr_page(host, model, pix.tobytes("png"), prompt, num_ctx, timeout)
        with open(cache_path, "w", encoding="utf-8", newline="\n") as fh:
            fh.write(text)
        with open(meta_path, "w", encoding="utf-8", newline="\n") as fh:
            json.dump({"page": page_no, "model": model, "elapsed": round(elapsed, 1), "dpi": dpi, **metrics}, fh)
        row.update(cached=False, elapsed=round(elapsed, 1), chars=len(text), text=text, **metrics)
        results.append(row)
    doc.close()
    if max_chars > 0:
        for row in results:
            if len(row["text"]) > max_chars:
                row["text"] = row["text"][:max_chars]
    return {"ok": True, "pdf": pdf, "model": model, "host": host, "pages": results}


def parse_pages(spec, total):
    if not spec:
        return list(range(1, total + 1))
    out = []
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
            p = int(chunk)
            if 1 <= p <= total:
                out.append(p)
    return sorted(set(out))


# PyMuPDF writes "MuPDF error: ..." to stdout, so the result line carries a
# marker that the caller searches for instead of parsing stdout as a whole.
JSON_MARKER = "@@LIT_JSON@@"


def emit(payload):
    """Write UTF-8 JSON regardless of the Windows console codepage."""
    try:
        sys.stdout.reconfigure(encoding="utf-8")
    except Exception:
        pass
    sys.stdout.write(JSON_MARKER + json.dumps(payload, ensure_ascii=False) + "\n")
    sys.stdout.flush()


def main(argv):
    ap = argparse.ArgumentParser()
    ap.add_argument("--pdf", required=True)
    ap.add_argument("--pages", default="")
    ap.add_argument("--cache-dir", required=True)
    ap.add_argument("--model", default="deepseek-ocr:latest")
    ap.add_argument("--host", default="http://127.0.0.1:11434")
    ap.add_argument("--dpi", type=int, default=150)
    ap.add_argument("--num-ctx", type=int, default=8192)
    ap.add_argument("--prompt", default=DEFAULT_PROMPT)
    ap.add_argument("--timeout", type=int, default=900)
    ap.add_argument("--no-cache", action="store_true")
    ap.add_argument("--max-chars", type=int, default=0)
    args = ap.parse_args(argv)
    doc = pymupdf.open(args.pdf)
    total = doc.page_count
    doc.close()
    pages = parse_pages(args.pages, total)
    emit(run(args.pdf, pages, args.cache_dir, args.model, args.host, args.dpi, args.num_ctx,
             args.prompt, args.timeout, not args.no_cache, args.max_chars))
    return 0


if __name__ == "__main__":
    raise SystemExit(main(sys.argv[1:]))
