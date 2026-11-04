#!/usr/bin/env python
"""Turn per-page text into retrieval chunks.

The chunker is page-bounded on purpose.  A chunk spanning two pages cannot be
cited by a single page number, and page-accurate citations are the whole point
of a literature index.  Inside one page the text is cut into blocks (blank-line
separated paragraphs, further split at sentence boundaries when a paragraph is
longer than the target size) and the blocks are then packed greedily up to
`--target-chars`.

Two cleanups run first, because they change what a citation points at:

  * running headers / footers are dropped -- a short line that shows up near the
    top or bottom of at least 40% of the pages is page furniture, not content;
  * hard hyphens at a line break are rejoined ("interac-\\ntion" -> "interaction"),
    and bare page numbers are dropped.

Input  : JSONL, one page per line   {"page":1,"text":"...","source":"text|ocr"}
Output : JSONL, one chunk per line
         {"id","docId","page","ordinal","chars","source","heading","h","text"}

`id` is stable across re-chunking of unchanged text (docId|page|ordinal), so the
embedder can overwrite a chunk in place instead of orphaning it; `h` is the hash
of the chunk text and is what tells the embedder the content actually changed.

Usage:
  python chunk.py --in pages.jsonl --doc-id ABCD1234 --out chunks.jsonl
"""
from __future__ import annotations

import argparse
import os
import re
import sys
from collections import Counter

sys.path.insert(0, os.path.dirname(os.path.abspath(__file__)))
from common import emit, fail, read_jsonl, sha1_text, write_jsonl  # noqa: E402

CHUNKER_VERSION = 1
TARGET_CHARS = 900
MIN_CHARS = 16
FURNITURE_LINES = 3
FURNITURE_RATIO = 0.40
FURNITURE_MIN_PAGES = 3

_CJK = re.compile(r"[\u3400-\u9fff\uf900-\ufaff]")
# "12", "- 12 -", "12 / 30", "Page 12 of 30" -- all page numbers, never content.
_PAGE_NO = re.compile(
    r"^(?:[-–—]?\s*\d{1,5}\s*[-–—]?|\d{1,5}\s*/\s*\d{1,5}|page\s+\d{1,5}(?:\s+of\s+\d{1,5})?)$",
    re.IGNORECASE,
)
_HYPHEN_BREAK = re.compile(r"(\w)-\n(\w)")
_SENTENCE_END = re.compile(r"(?<=[。！？；])\s*|(?<=[.!?;])\s+")
# `1 Introduction`, `2.1 Method`, `三、方法` -- a short number then a title word.
# Limited to one or two leading digits so a year ("2025 Copyright held ...") is
# not mistaken for a section number.
_HEADING_NUMBERED = re.compile(r"^(?:\d{1,2}(?:\.\d+)*[.、]?\s+|第[一二三四五六七八九十]+[章节])\s*[A-Z\u4e00-\u9fff]")
_HEADING_WORDS = re.compile(
    r"^(?:abstract|introduction|background|related\s+work|method(?:s|ology)?|approach|"
    r"experiment(?:s|al results)?|results?|discussion|conclusion(?:s)?|references?|"
    r"acknowledg(?:e)?ments?|appendix|摘要|引言|绪论|研究背景|相关工作|方法|实验结果|结论|参考文献|致谢)\b",
    re.IGNORECASE,
)
# A line whose last character is CJK (or CJK punctuation) should be glued to the
# next line without a space; the PDF text layer breaks lines mid-sentence.
_CJK_TAIL = re.compile(r"[\u3400-\u9fff\uf900-\ufaff，。、；：！？）》」』）]$")


def reflow(block: str) -> str:
    """Rejoin the hard line breaks that PDF text extraction leaves inside a paragraph."""
    lines = [line.strip() for line in block.split("\n") if line.strip()]
    if len(lines) <= 1:
        return lines[0] if lines else ""
    out = lines[0]
    for line in lines[1:]:
        out = out + line if _CJK_TAIL.search(out[-1:]) else out + " " + line
    return out


def normalize(text: str) -> str:
    """Canonicalise whitespace and undo PDF line-break damage."""
    out = (text or "").replace("\r\n", "\n").replace("\r", "\n").replace("\u00a0", " ")
    out = _HYPHEN_BREAK.sub(r"\1\2", out)
    lines = [re.sub(r"[ \t]+", " ", line).strip() for line in out.split("\n")]
    out = "\n".join(lines)
    return re.sub(r"\n{3,}", "\n\n", out).strip()


def _short_lines(text: str, limit: int = 100) -> list[str]:
    """Candidate furniture lines: the first/last few non-empty lines of a page."""
    lines = [line for line in text.split("\n") if line.strip()]
    head = lines[:FURNITURE_LINES]
    tail = lines[-FURNITURE_LINES:] if len(lines) > FURNITURE_LINES else []
    return [line for line in head + tail if len(line) <= limit]


def furniture(pages: list[dict]) -> set[str]:
    """Lines repeated on enough pages to be a running header or footer."""
    if len(pages) < FURNITURE_MIN_PAGES:
        return set()
    counts: Counter[str] = Counter()
    for page in pages:
        for line in set(_short_lines(page["text"])):
            counts[line] += 1
    need = max(FURNITURE_MIN_PAGES, int(len(pages) * FURNITURE_RATIO + 0.999))
    return {line for line, n in counts.items() if n >= need}


def strip_furniture(text: str, drop: set[str]) -> str:
    """Remove furniture lines and bare page numbers from the top/bottom margins."""
    lines = text.split("\n")
    kept = [line for line in lines if line.strip() and not _PAGE_NO.match(line.strip()) and line.strip() not in drop]
    return "\n".join(kept)


def split_long_block(block: str, target: int) -> list[str]:
    """Split an over-long paragraph at sentence ends, keeping every sentence whole."""
    sentences = [s for s in _SENTENCE_END.split(block) if s and s.strip()]
    if len(sentences) <= 1:
        # No usable punctuation (common for formulas and CJK OCR without stops):
        # fall back to a hard cut so a single paragraph cannot exceed the model.
        return [block[i:i + target] for i in range(0, len(block), target)]
    out: list[str] = []
    cur = ""
    for sentence in sentences:
        if cur and len(cur) + len(sentence) > target:
            out.append(cur.strip())
            cur = ""
        cur += sentence
    if cur.strip():
        out.append(cur.strip())
    return out


def split_on_headings(block: str) -> list[str]:
    """Pull section headings out of a paragraph as blocks of their own.

    PDF text layers usually give no blank line around a heading, so `Abstract`
    and the paragraph under it arrive glued together.  Isolating the heading lets
    it be recorded as the chunk's `heading` instead of silently becoming part of
    the body text of whichever chunk happened to swallow it.
    """
    lines = block.split("\n")
    out: list[str] = []
    cur: list[str] = []
    for line in lines:
        if line.strip() and len(line) <= 90 and is_heading(line):
            if cur:
                out.append("\n".join(cur).strip())
                cur = []
            out.append(line.strip())
        else:
            cur.append(line)
    if cur:
        out.append("\n".join(cur).strip())
    return [piece for piece in out if piece.strip()]


def blocks_of(text: str, target: int) -> list[str]:
    """Paragraph blocks of one page, each no longer than `target`."""
    out: list[str] = []
    for raw in re.split(r"\n{2,}", text):
        block = raw.strip()
        if not block:
            continue
        for piece in split_on_headings(block):
            if not (len(piece) <= 90 and "\n" not in piece and is_heading(piece)):
                piece = reflow(piece)
            if len(piece) <= target:
                out.append(piece)
            else:
                out.extend(split_long_block(piece, target))
    return out


def is_heading(block: str) -> bool:
    """Conservative heading detector: markdown, `2.1 Title`, or a known section word."""
    text = block.strip()
    if not text or len(text) > 90 or "\n" in text:
        return False
    if text.startswith("#"):
        return True
    if text[-1] in "。．，,；;：:.!?！？、）)":
        return False
    if len(text.split()) > 14:
        return False
    return bool(_HEADING_NUMBERED.match(text) or _HEADING_WORDS.match(text))


def pack(blocks: list[str], target: int):
    """Greedily merge blocks into chunks, tracked together with their heading.

    A heading always opens a new chunk: sections should not share a chunk, and
    the heading is stored separately (it is prepended by the embedder rather than
    paid for twice in the stored text).

    Returns a list of `(heading, body_text)` pairs.
    """
    out: list[tuple[str, str]] = []
    cur: list[str] = []
    size = 0
    heading = ""
    for block in blocks:
        if len(block) <= 90 and "\n" not in block and is_heading(block):
            if cur:
                out.append((heading, "\n\n".join(cur)))
                cur, size = [], 0
            heading = block.strip()
            continue
        if cur and size + len(block) + 2 > target:
            out.append((heading, "\n\n".join(cur)))
            cur, size = [], 0
        cur.append(block)
        size += len(block) + 2
    if cur:
        out.append((heading, "\n\n".join(cur)))
    return out


def chunk_pages(pages: list[dict], doc_id: str, target: int = TARGET_CHARS, min_chars: int = MIN_CHARS):
    """Chunk a document's pages. Returns (chunks, stats)."""
    drop = furniture(pages)
    chunks: list[dict] = []
    skipped = 0
    for page in pages:
        page_no = int(page.get("page") or 0)
        source = page.get("source") or "text"
        text = strip_furniture(normalize(page.get("text") or ""), drop)
        if not text.strip():
            continue
        ordinal = 0
        for heading, chunk_text in pack(blocks_of(text, target), target):
            if len(chunk_text) < min_chars:
                skipped += 1
                continue
            ordinal += 1
            chunks.append({
                "id": sha1_text("%s|%d|%d" % (doc_id, page_no, ordinal)),
                "docId": doc_id,
                "page": page_no,
                "ordinal": ordinal,
                "chars": len(chunk_text),
                "source": source,
                "heading": heading,
                "h": sha1_text(chunk_text),
                "text": chunk_text,
            })
    stats = {
        "pages": len(pages),
        "chunks": len(chunks),
        "chars": sum(c["chars"] for c in chunks),
        "skippedShort": skipped,
        "furnitureLines": len(drop),
        "chunker": CHUNKER_VERSION,
    }
    return chunks, stats


def main(argv: list[str]) -> int:
    ap = argparse.ArgumentParser()
    ap.add_argument("--in", dest="inp", required=True, help="pages JSONL")
    ap.add_argument("--doc-id", required=True)
    ap.add_argument("--out", required=True, help="chunks JSONL")
    ap.add_argument("--target-chars", type=int, default=TARGET_CHARS)
    ap.add_argument("--min-chars", type=int, default=MIN_CHARS)
    args = ap.parse_args(argv)

    pages = read_jsonl(args.inp)
    if not pages:
        return fail("输入没有页面：%s" % args.inp)
    chunks, stats = chunk_pages(pages, args.doc_id, args.target_chars, args.min_chars)
    parent = os.path.dirname(os.path.abspath(args.out))
    if parent:
        os.makedirs(parent, exist_ok=True)
    write_jsonl(args.out, chunks)
    emit({"ok": True, "docId": args.doc_id, "out": args.out, **stats})
    return 0


if __name__ == "__main__":
    raise SystemExit(main(sys.argv[1:]))
