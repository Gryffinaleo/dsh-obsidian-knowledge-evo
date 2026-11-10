#!/usr/bin/env python
"""Embed chunks into a local vector index and keep it up to date.

The index lives inside the Obsidian vault, under `04Embedded-vector/<model>-<dim>/`,
so it is visible, portable and disposable -- it can always be rebuilt from the
PDFs.  Layout:

    meta.json      model, dim, chunker version, row count, timestamps
    chunks.jsonl   one chunk per line, in row order (id, docId, page, text, ...)
    vectors.f32    raw little-endian float32, L2-normalised, `count * dim` values

Raw `.f32` instead of `.npy` is deliberate: appending and patching a single row
are both plain byte writes, which makes the whole pass resumable and lets a doc
be re-indexed without touching its neighbours.  `search.py` memory-maps the file
and never loads it fully.

Append semantics (`--add`, the default):
  * chunk id not present          -> append (row = current count)
  * id present, text hash equal   -> skip (already indexed)
  * id present, text hash differs -> overwrite that row in place

`--replace-doc ID` first drops every row of that document and then adds the
incoming chunks for it; that is the primitive used for renames and deletions.

Usage:
  python embed.py --base-dir <vault>/04Embedded-vector --chunks chunks.jsonl \
      [--model bge-m3:latest] [--host http://127.0.0.1:11434] \
      [--batch 8] [--replace-doc ABCD1234] [--rebuild] [--dry-run]
"""
from __future__ import annotations

import argparse
import array
import json
import math
import os
import re
import shutil
import sys
import time
import urllib.error
import urllib.request

sys.path.insert(0, os.path.dirname(os.path.abspath(__file__)))
from common import emit, fail, read_jsonl  # noqa: E402

DEFAULT_MODEL = "bge-m3:latest"
DEFAULT_HOST = "http://127.0.0.1:11434"
MAX_INPUT_CHARS = 1500
# Ollama 的 llama.cpp 物理批大小是 2048 token；3000 字符的表格/LaTeX 分块
# 能到 2166 token，会被服务端直接拒绝（input too large）。1500 字符留足余量，
# 仍失败时再降到这个值逐条重试。
FALLBACK_INPUT_CHARS = 700
RETRIES = 3
FLOAT_BYTES = 4


def slug(text: str) -> str:
    """Filesystem-safe directory name for a model tag."""
    out = re.sub(r"[^A-Za-z0-9._-]+", "-", text or "model").strip("-")
    return out or "model"


def index_dir(base: str, model: str, dim: int) -> str:
    return os.path.join(base, "%s-%d" % (slug(model), dim))


def post_json(url: str, payload: dict, timeout: int = 600) -> dict:
    """POST JSON with a couple of retries; Ollama occasionally hiccups mid-batch."""
    body = json.dumps(payload).encode()
    last = None
    for attempt in range(RETRIES):
        req = urllib.request.Request(url, data=body, headers={"Content-Type": "application/json"})
        try:
            with urllib.request.urlopen(req, timeout=timeout) as resp:
                return json.loads(resp.read())
        except urllib.error.HTTPError as exc:  # a real API error, no point retrying 4xx
            detail = exc.read()[:400].decode("utf-8", "replace")
            if 400 <= exc.code < 500:
                raise RuntimeError("embed 请求被拒绝 (%d): %s" % (exc.code, detail))
            last = "%d %s" % (exc.code, detail)
        except Exception as exc:  # noqa: BLE001 - network/JSON/timeout all retryable
            last = str(exc)
        time.sleep(1.5 * (attempt + 1))
    raise RuntimeError("embed 请求失败: %s" % last)


def normalise(vector: list[float]) -> array.array:
    """L2-normalise so cosine similarity reduces to a dot product at query time."""
    norm = math.sqrt(sum(v * v for v in vector))
    if norm <= 0:
        norm = 1.0
    return array.array("f", [v / norm for v in vector])


def embed_batch(host: str, model: str, texts: list[str]) -> tuple[list[any], int]:
    payload = post_json(host.rstrip("/") + "/api/embed", {"model": model, "input": texts, "truncate": True})
    vectors = payload.get("embeddings")
    if not vectors:
        raise RuntimeError("embed 返回空结果: %s" % str(payload)[:300])
    if len(vectors) != len(texts):
        raise RuntimeError("embed 返回条数不符: %d != %d" % (len(vectors), len(texts)))
    return [normalise(v) for v in vectors], len(vectors[0])


def find_index(base: str, model: str) -> str | None:
    """Locate an existing index directory built from this model."""
    if not os.path.isdir(base):
        return None
    best = None
    for name in os.listdir(base):
        meta_path = os.path.join(base, name, "meta.json")
        if not os.path.isfile(meta_path):
            continue
        try:
            with open(meta_path, encoding="utf-8") as fh:
                meta = json.load(fh)
        except Exception:
            continue
        if meta.get("model") != model:
            continue
        stamp = meta.get("updatedAt") or meta.get("createdAt") or ""
        if best is None or stamp > best[0]:
            best = (stamp, os.path.join(base, name))
    return best[1] if best else None


def load_rows(path: str) -> tuple[dict[str, int], list[dict]]:
    """Map chunk id -> row index, plus the rows themselves (order == row order)."""
    rows = read_jsonl(path) if os.path.isfile(path) else []
    return {row.get("id"): i for i, row in enumerate(rows) if row.get("id")}, rows


def repair(index: str, dim: int, rows: list[dict]) -> list[dict]:
    """Make vectors.f32 agree with chunks.jsonl after an interrupted run."""
    vec_path = os.path.join(index, "vectors.f32")
    if not os.path.isfile(vec_path):
        rows = []
        open(vec_path, "wb").close()
        return rows
    size = os.path.getsize(vec_path)
    stride = dim * FLOAT_BYTES
    usable = size // stride if stride else 0
    if usable < len(rows):
        rows = rows[:usable]
        with open(os.path.join(index, "chunks.jsonl"), "w", encoding="utf-8", newline="\n") as fh:
            for row in rows:
                fh.write(json.dumps(row, ensure_ascii=False) + "\n")
    elif usable > len(rows):
        with open(vec_path, "r+b") as fh:
            fh.truncate(len(rows) * stride)
    return rows


def doc_chunks_match(rows: list[dict], doc_id: str, incoming: list[dict]) -> bool:
    """True when the document's indexed chunks are already exactly `incoming`.

    `--replace-doc` normally drops every row of the document and re-adds it.
    When only `needsOcr` changed and the text did not, that means re-embedding
    a whole book for nothing; this check lets the caller skip the drop.
    """
    current = {row.get("id"): row for row in rows if row.get("docId") == doc_id and row.get("id")}
    if len(current) != len(incoming):
        return False
    for chunk in incoming:
        cid = chunk.get("id")
        if not cid:
            return False
        row = current.get(cid)
        if row is None or row.get("h") != chunk.get("h"):
            return False
    return True


def drop_doc(index: str, dim: int, rows: list[dict], doc_id: str) -> list[dict]:
    """Remove every row of one document, compacting both files."""
    keep = [i for i, row in enumerate(rows) if row.get("docId") != doc_id]
    if len(keep) == len(rows):
        return rows
    vec_path = os.path.join(index, "vectors.f32")
    tmp_vec = vec_path + ".tmp"
    stride = dim * FLOAT_BYTES
    with open(vec_path, "rb") as src, open(tmp_vec, "wb") as dst:
        for i in keep:
            src.seek(i * stride)
            dst.write(src.read(stride))
    os.replace(tmp_vec, vec_path)
    kept_rows = [rows[i] for i in keep]
    with open(os.path.join(index, "chunks.jsonl"), "w", encoding="utf-8", newline="\n") as fh:
        for row in kept_rows:
            fh.write(json.dumps(row, ensure_ascii=False) + "\n")
    return kept_rows


def write_meta(index: str, meta: dict) -> None:
    tmp = os.path.join(index, "meta.json.tmp")
    with open(tmp, "w", encoding="utf-8", newline="\n") as fh:
        json.dump(meta, fh, ensure_ascii=False, indent=2)
    os.replace(tmp, os.path.join(index, "meta.json"))


def embed_text(chunk: dict, limit: int = MAX_INPUT_CHARS) -> str:
    """The exact string that gets embedded: section heading first, then body."""
    heading = (chunk.get("heading") or "").strip()
    body = (chunk.get("text") or "").strip()
    if not body:
        return ""
    merged = heading + "\n\n" + body if heading else body
    return merged[:limit]


def run(args) -> dict:
    started = time.time()
    incoming = [c for c in read_jsonl(args.chunks) if (c.get("text") or "").strip()]
    if not incoming and not args.replace_doc:
        return {"ok": True, "added": 0, "updated": 0, "skipped": 0, "count": 0, "note": "无待嵌入分块"}

    index = None if args.rebuild else find_index(args.base_dir, args.model)
    dim = 0
    if index:
        with open(os.path.join(index, "meta.json"), encoding="utf-8") as fh:
            dim = int(json.load(fh).get("dim") or 0)
        rows = repair(index, dim, load_rows(os.path.join(index, "chunks.jsonl"))[1])
    else:
        probe, dim = embed_batch(args.host, args.model, ["dimension probe"])
        if args.rebuild and os.path.isdir(index_dir(args.base_dir, args.model, dim)):
            target = index_dir(args.base_dir, args.model, dim)
            if args.trash_dir:
                os.makedirs(args.trash_dir, exist_ok=True)
                dest = os.path.join(args.trash_dir, time.strftime("%Y%m%d-%H%M%S") + " - " + os.path.basename(target))
                shutil.move(target, dest)
            else:
                shutil.rmtree(target)
        index = index_dir(args.base_dir, args.model, dim)
        os.makedirs(index, exist_ok=True)
        rows = []

    if args.replace_doc:
        if doc_chunks_match(rows, args.replace_doc, incoming):
            # 只是 needsOcr 变了、文本没变：旧行原样保留，整篇重嵌入没有必要。
            summary = {
                "ok": True,
                "model": args.model,
                "dim": dim,
                "indexDir": index,
                "added": 0,
                "updated": 0,
                "skipped": len(incoming),
                "pending": 0,
                "count": len(rows),
                "unchanged": True,
                "seconds": round(time.time() - started, 1),
            }
            return summary
        rows = drop_doc(index, dim, rows, args.replace_doc)
    existing = {row.get("id"): i for i, row in enumerate(rows) if row.get("id")}

    pending: list[dict] = []
    updates: dict[str, int] = {}
    news: list[dict] = []
    skipped = 0
    for chunk in incoming:
        cid = chunk.get("id")
        if not cid:
            skipped += 1
            continue
        if cid in existing:
            if rows[existing[cid]].get("h") == chunk.get("h"):
                skipped += 1
                continue
            updates[cid] = existing[cid]
            pending.append(chunk)
        else:
            news.append(chunk)
            pending.append(chunk)

    if args.max_chunks > 0:
        pending = pending[:args.max_chunks]
    summary = {
        "ok": True,
        "model": args.model,
        "dim": dim,
        "indexDir": index,
        "added": len(news),
        "updated": len(updates),
        "skipped": skipped,
        "pending": len(pending),
        "count": len(rows),
    }
    if args.dry_run or not pending:
        summary["seconds"] = round(time.time() - started, 1)
        return summary

    vec_path = os.path.join(index, "vectors.f32")
    stride = dim * FLOAT_BYTES
    appended = 0
    patched = 0
    failed = 0
    ok_ids = set()
    stopped = False
    with open(vec_path, "r+b" if os.path.isfile(vec_path) else "wb") as vec:
        vec.seek(0, os.SEEK_END)
        for start in range(0, len(pending), args.batch):
            # 面板「停止当前任务」：按批检查停止标记。停在批边界，已写入的向量
            # 尾部由下一次 repair() 按 chunks.jsonl 行数裁掉，不会留下错位索引。
            if args.stop_file and os.path.exists(args.stop_file):
                stopped = True
                print("[embed] 收到停止标记，停在 %d/%d" % (start, len(pending)), file=sys.stderr)
                break
            batch = pending[start:start + args.batch]
            batch_ok = []
            try:
                vectors, _ = embed_batch(args.host, args.model, [embed_text(c) for c in batch])
                if len(vectors) != len(batch):
                    raise RuntimeError("embed 返回条数不符: %d != %d" % (len(vectors), len(batch)))
                batch_ok = list(zip(batch, vectors))
            except Exception as exc:  # noqa: BLE001 - fall back to one-by-one
                print("[embed] 批次失败 %d..%d：%s；逐条降级重试" % (start, start + len(batch) - 1, exc), file=sys.stderr)
                for chunk in batch:
                    try:
                        vectors, _ = embed_batch(args.host, args.model, [embed_text(chunk, FALLBACK_INPUT_CHARS)])
                        batch_ok.append((chunk, vectors[0]))
                    except Exception as single:  # noqa: BLE001 - drop only this chunk
                        failed += 1
                        print("[embed] 分块放弃 %s：%s" % (chunk.get("id"), single), file=sys.stderr)
            for chunk, vector in batch_ok:
                blob = vector.tobytes()
                if len(blob) != stride:
                    failed += 1
                    continue
                row = updates.get(chunk.get("id"))
                if row is not None:
                    vec.seek(row * stride)
                    vec.write(blob)
                    patched += 1
                else:
                    vec.seek(0, os.SEEK_END)
                    vec.write(blob)
                    appended += 1
                if chunk.get("id"):
                    ok_ids.add(chunk.get("id"))
            vec.flush()
            done = start + len(batch)
            rate = done / max(1e-6, time.time() - started)
            print("[embed] %d/%d (%.0f%%) %.1f 块/秒" % (done, len(pending), 100.0 * done / len(pending), rate),
                  file=sys.stderr)
        os.fsync(vec.fileno())

    if stopped:
        # 不重写 chunks.jsonl / meta.json：这次嵌入不完整，整篇下次重做，
        # 半截向量由下一次 repair() 修剪。返回 stopped 让宿主如实记账。
        summary.update({
            "stopped": True,
            "appended": appended,
            "patched": patched,
            "failed": failed,
            "count": len(rows),
            "seconds": round(time.time() - started, 1),
        })
        return summary

    # chunks.jsonl is rewritten last: a crash before this leaves the vector tail
    # longer than the row list, which repair() trims on the next run.
    # 只写真正拿到向量的分块：失败的块不写 chunks，避免"行数 > 向量数"的错位索引。
    if pending and not ok_ids:
        raise RuntimeError("所有分块嵌入失败（%d 块），索引未改动" % len(pending))
    by_id = {c["id"]: c for c in pending if c.get("id") and c["id"] in ok_ids}
    tmp_rows = os.path.join(index, "chunks.jsonl.tmp")
    with open(tmp_rows, "w", encoding="utf-8", newline="\n") as out:
        for row in rows:
            cid = row.get("id")
            out.write(json.dumps(by_id.get(cid, row), ensure_ascii=False) + "\n")
        for chunk in news:
            cid = chunk.get("id")
            if cid and cid not in existing and cid in ok_ids:
                out.write(json.dumps(chunk, ensure_ascii=False) + "\n")
    os.replace(tmp_rows, os.path.join(index, "chunks.jsonl"))

    chunks_path = os.path.join(index, "chunks.jsonl")
    count = sum(1 for _ in open(chunks_path, encoding="utf-8")) if os.path.isfile(chunks_path) else 0
    meta = {
        "model": args.model,
        "dim": dim,
        "count": count,
        "normalized": True,
        "dtype": "float32",
        "chunker": max([int(c.get("chunker") or 0) for c in incoming] or [0]) or None,
        "createdAt": args.model and time.strftime("%Y-%m-%dT%H:%M:%S%z"),
        "updatedAt": time.strftime("%Y-%m-%dT%H:%M:%S%z"),
        "host": args.host,
    }
    previous = os.path.join(index, "meta.json")
    if os.path.isfile(previous):
        try:
            with open(previous, encoding="utf-8") as fh:
                old = json.load(fh)
            meta["createdAt"] = old.get("createdAt") or meta["createdAt"]
        except Exception:
            pass
    write_meta(index, meta)
    summary.update({
        "count": count,
        "appended": appended,
        "patched": patched,
        "failed": failed,
        "dropped": failed,
        "seconds": round(time.time() - started, 1),
    })
    # 索引与 chunks 已保持一致；failed 只是被放弃的极端分块（逐条降级后仍失败）。
    # 不能因为个别分块让整篇文档永远重试。
    summary["ok"] = True
    return summary


def main(argv: list[str]) -> int:
    ap = argparse.ArgumentParser()
    ap.add_argument("--base-dir", required=True, help="<vault>/04Embedded-vector")
    ap.add_argument("--chunks", required=True, help="chunks JSONL from chunk.py")
    ap.add_argument("--model", default=DEFAULT_MODEL)
    ap.add_argument("--host", default=DEFAULT_HOST)
    ap.add_argument("--batch", type=int, default=8)
    ap.add_argument("--replace-doc", default="")
    ap.add_argument("--rebuild", action="store_true")
    ap.add_argument("--trash-dir", default="")
    ap.add_argument("--max-chunks", type=int, default=0)
    ap.add_argument("--dry-run", action="store_true")
    ap.add_argument("--stop-file", default="", help="宿主写入这个文件后，按批停下来（停在批边界）")
    args = ap.parse_args(argv)
    try:
        emit(run(args))
    except Exception as exc:  # noqa: BLE001 - surface any failure as JSON
        return fail(str(exc))
    return 0


if __name__ == "__main__":
    raise SystemExit(main(sys.argv[1:]))
