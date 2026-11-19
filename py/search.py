#!/usr/bin/env python
"""Query the local vector index and return citable passages.

Scoring is cosine similarity (a plain dot product, because `embed.py` stores
L2-normalised vectors) plus a small lexical bonus.  The lexical term exists
because dense retrieval is bad at exact identifiers -- `YOLOv10`, `bge-m3`,
`SHU-EyeTracking`, a DOI -- and a user searching for a symbol wants the chunk
that literally contains it.  Coverage, not raw count, so a long chunk cannot
win just by repeating a word.

Every hit carries a citation line built from `docs.jsonl`:
`[[02Literature/<note>]] · p.12 · [@citekey]`, degrading gracefully to the PDF
stem and dropping the citekey when the mirror has not produced it yet.

Usage:
  python search.py --base-dir <vault>/04Embedded-vector --query "XR 交互" --top 8
"""
from __future__ import annotations

import argparse
import json
import os
import re
import sys
import time

sys.path.insert(0, os.path.dirname(os.path.abspath(__file__)))
from common import emit, read_jsonl  # noqa: E402
from embed import DEFAULT_HOST, DEFAULT_MODEL, embed_batch, find_index  # noqa: E402

LEXICAL_WEIGHT = 0.15
_LATIN = re.compile(r"[A-Za-z][A-Za-z0-9_-]{2,}")
_CJK_RUN = re.compile(r"[\u3400-\u9fff\uf900-\ufaff]+")


def terms(text: str) -> set[str]:
    """Query terms: latin words plus CJK character bigrams."""
    out: set[str] = set()
    for word in _LATIN.findall(text or ""):
        out.add(word.lower())
    for run in _CJK_RUN.findall(text or ""):
        if len(run) == 1:
            out.add(run)
        for i in range(len(run) - 1):
            out.add(run[i:i + 2])
    return out


def coverage(wanted: set[str], text: str) -> float:
    if not wanted:
        return 0.0
    haystack = (text or "").lower()
    hit = sum(1 for term in wanted if term in haystack)
    return hit / len(wanted)


def load_docs(base: str, index: str) -> dict[str, dict]:
    """docId -> document metadata, from the index dir or its parent."""
    for path in (os.path.join(index, "docs.jsonl"), os.path.join(base, "docs.jsonl")):
        if os.path.isfile(path):
            return {row.get("docId"): row for row in read_jsonl(path) if row.get("docId")}
    return {}


def citation_of(doc: dict, page: int) -> str:
    """`[[note]] · p.N · [@citekey]`, dropping whatever is not known yet.

    Supplementary materials (docs with `parentDocId`) cite the parent note and
    mark themselves as `补充材料 NN`, so a hit is never mistaken for the paper
    body and still opens the same note.
    """
    target = (doc.get("notePath") or "").strip()
    if target.endswith(".md"):
        target = target[:-3]
    if not target:
        target = (doc.get("pdfStem") or doc.get("docId") or "").strip()
    parts = ["[[%s]]" % target] if target else []
    supp = doc.get("supplementary")
    if doc.get("parentDocId") and isinstance(supp, dict):
        num = supp.get("num")
        parts.append("补充材料 %02d" % num if isinstance(num, int) else "补充材料")
    if page:
        parts.append("p.%d" % page)
    if doc.get("citekey"):
        parts.append("[@%s]" % doc["citekey"])
    return " · ".join(parts)


def run(args) -> dict:
    started = time.time()
    index = args.index or find_index(args.base_dir, args.model)
    if not index:
        return {"ok": False, "error": "找不到与模型 %s 匹配的索引目录（%s）" % (args.model, args.base_dir)}
    with open(os.path.join(index, "meta.json"), encoding="utf-8") as fh:
        meta = json.load(fh)
    dim = int(meta.get("dim") or 0)
    chunks = read_jsonl(os.path.join(index, "chunks.jsonl"))
    count = len(chunks)
    if not dim or not count:
        return {"ok": False, "error": "索引为空：%s" % index}

    vectors, _ = embed_batch(args.host, meta.get("model") or args.model, [args.query])
    query = vectors[0]

    import numpy as np  # imported here so `--help` works without numpy installed

    matrix = np.memmap(os.path.join(index, "vectors.f32"), dtype="float32", mode="r").reshape(-1, dim)[:count]
    q = np.asarray(query, dtype="float32")
    scores = matrix @ q

    wanted = terms(args.query)
    boosted = []
    for row, score in enumerate(scores):
        chunk = chunks[row]
        lex = coverage(wanted, (chunk.get("heading") or "") + " " + (chunk.get("text") or ""))
        if args.doc_id and chunk.get("docId") != args.doc_id:
            continue
        final = float(score) + LEXICAL_WEIGHT * lex
        if final < args.min_score:
            continue
        boosted.append((final, float(score), lex, row))
    boosted.sort(key=lambda item: item[0], reverse=True)
    top = boosted[:max(1, args.top)]

    docs = load_docs(args.base_dir, index)
    hits = []
    for rank, (final, cos, lex, row) in enumerate(top, start=1):
        chunk = chunks[row]
        doc = docs.get(chunk.get("docId"), {})
        text = chunk.get("text") or ""
        if args.max_chars > 0:
            text = text[:args.max_chars]
        hits.append({
            "rank": rank,
            "score": round(final, 4),
            "cosine": round(cos, 4),
            "lexical": round(lex, 3),
            "docId": chunk.get("docId"),
            "page": chunk.get("page"),
            "heading": chunk.get("heading") or "",
            "source": chunk.get("source") or "text",
            "title": doc.get("title") or "",
            "citekey": doc.get("citekey") or "",
            "notePath": (doc.get("notePath") or "").strip(),
            "citation": citation_of(doc, int(chunk.get("page") or 0)),
            "text": text,
        })
    return {
        "ok": True,
        "query": args.query,
        "model": meta.get("model"),
        "dim": dim,
        "index": index,
        "count": count,
        "took": round(time.time() - started, 2),
        "hits": hits,
    }


def main(argv: list[str]) -> int:
    ap = argparse.ArgumentParser()
    ap.add_argument("--base-dir", default="")
    ap.add_argument("--index", default="")
    ap.add_argument("--query", required=True)
    ap.add_argument("--model", default=DEFAULT_MODEL)
    ap.add_argument("--host", default=DEFAULT_HOST)
    ap.add_argument("--top", type=int, default=8)
    ap.add_argument("--min-score", type=float, default=0.0)
    ap.add_argument("--doc-id", default="")
    ap.add_argument("--max-chars", type=int, default=600)
    args = ap.parse_args(argv)
    if not args.index and not args.base_dir:
        emit({"ok": False, "error": "需要 --base-dir 或 --index"})
        return 2
    try:
        payload = run(args)
    except Exception as exc:  # noqa: BLE001 - surface any failure as JSON
        emit({"ok": False, "error": str(exc)})
        return 2
    emit(payload)
    return 0 if payload.get("ok") else 1


if __name__ == "__main__":
    raise SystemExit(main(sys.argv[1:]))
