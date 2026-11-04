#!/usr/bin/env python
"""Figure extraction for the library pipeline.

Two sources, in priority order:

1. `embedded` — images actually placed on the page (digital-born PDFs). The
   placement box and the original pixel data both come from PyMuPDF, so the
   crop is lossless and its position is exact. Verified on this library:
   a two-figure page reports two boxes, e.g. (100, 87, 512, 358) at 1379x906.
2. `page` — whole-page raster fallback. Scanned books carry exactly one
   full-page image per page, so there is nothing to cut out locally: the page
   itself is saved and the note links back to the original PDF page. This is
   the documented degradation, not a figure.

Captions are attached when `pymupdf.layout` is available: the layout model
reports `caption` blocks next to the picture, and the text inside that block is
taken verbatim. No caption is ever invented.

Usage:
  python figures.py --pdf <file> --out-dir <abs figures dir> --pages 6-7 \
      [--dpi 150] [--fallback-page] [--min-area-ratio 0.02] [--json]

Prints JSON: {"figures": [{"page":6,"index":1,"file":"p006-fig01.png",
"source":"embedded","bbox":[...],"width":1379,"height":906,"caption":"图1 ..."}]}
"""
from __future__ import annotations

import argparse
import hashlib
import json
import os
import sys

MIN_SIDE_PX = 64
PAGE_COVER_RATIO = 0.9
CAPTION_GAP = 40.0
CAPTION_OVERLAP = 0.3

try:
    import pymupdf
except ImportError:  # pragma: no cover
    print(json.dumps({"ok": False, "error": "pymupdf 未安装：pip install pymupdf"}))
    raise SystemExit(2)


def _layout_rows(page):
    """Layout blocks for one page, or None when the layout extra is absent."""
    try:
        import pymupdf.layout  # noqa: F401

        pymupdf.layout.activate()
        from pymupdf.layout import DocumentLayoutAnalyzer

        model = DocumentLayoutAnalyzer.get_model()
        return list(model.predict(page))
    except Exception:
        return None


def _captions(rows, page, box, used, page_no):
    """Caption text that belongs to `box`: the nearest unused caption block.

    A page often carries several captions; picking the first one within range
    hands the same caption to every figure, so candidates are ranked by signed
    gap (below before above), then by distance, and each caption is consumed.
    """
    if not rows:
        return ""
    x0, y0, x1, y1 = box
    best = None
    for row in rows:
        if len(row) < 5 or row[4] != "caption":
            continue
        cx0, cy0, cx1, cy1 = row[0], row[1], row[2], row[3]
        key = (page_no, round(cx0, 1), round(cy0, 1))
        if key in used:
            continue
        overlap = min(x1, cx1) - max(x0, cx0)
        width = min(x1 - x0, cx1 - cx0) or 1.0
        if overlap / width < CAPTION_OVERLAP:
            continue
        below = cy0 - y1
        above = y0 - cy1
        if 0 <= below <= CAPTION_GAP:
            rank = (0, below)
        elif 0 <= above <= CAPTION_GAP:
            rank = (1, above)
        else:
            continue
        if best is None or rank < best[0]:
            best = (rank, key, row)
    if best is None:
        return ""
    _, key, row = best
    clip = pymupdf.Rect(row[0] - 2, row[1] - 2, row[2] + 2, row[3] + 2)
    text = " ".join((page.get_text("text", clip=clip) or "").split())
    if text:
        used.add(key)
    return text


def _figure_name(page_no: int, index: int, ext: str) -> str:
    return "p%03d-fig%02d%s" % (page_no, index, ext)


def _page_name(page_no: int, ext: str) -> str:
    return "p%03d-page%s" % (page_no, ext)


def extract(path: str, out_dir: str, pages: list[int], dpi: int, fallback_page: bool, min_area_ratio: float) -> dict:
    doc = pymupdf.open(path)
    os.makedirs(out_dir, exist_ok=True)
    figures: list[dict] = []
    seen_digests: set[str] = set()
    for page_no in pages:
        page = doc[page_no - 1]
        page_area = float(page.rect.width * page.rect.height) or 1.0
        rows = _layout_rows(page)
        infos = sorted(page.get_image_info(hashes=True), key=lambda i: (i["bbox"][1], i["bbox"][0]))
        index = 0
        used_captions: set = set()
        for info in infos:
            x0, y0, x1, y1 = info["bbox"]
            box_area = float((x1 - x0) * (y1 - y0))
            if box_area / page_area >= PAGE_COVER_RATIO:
                continue
            if box_area / page_area < min_area_ratio:
                continue
            if min(info.get("width", 0), info.get("height", 0)) < MIN_SIDE_PX:
                continue
            digest = str(info.get("digest") or "")
            if digest and digest in seen_digests:
                continue
            index += 1
            data, ext = _image_bytes(doc, page, info)
            if not data:
                index -= 1
                continue
            if digest:
                seen_digests.add(digest)
            name = _figure_name(page_no, index, ext)
            with open(os.path.join(out_dir, name), "wb") as fh:
                fh.write(data)
            figures.append({
                "page": page_no,
                "index": index,
                "file": name,
                "source": "embedded",
                "bbox": [round(v, 1) for v in info["bbox"]],
                "width": info.get("width"),
                "height": info.get("height"),
                "caption": _captions(rows, page, info["bbox"], used_captions, page_no),
            })
        if index == 0 and fallback_page:
            clip = pymupdf.Rect(page.rect)
            pix = page.get_pixmap(dpi=dpi, clip=clip)
            name = _page_name(page_no, ".png")
            with open(os.path.join(out_dir, name), "wb") as fh:
                fh.write(pix.tobytes("png"))
            figures.append({
                "page": page_no,
                "index": 0,
                "file": name,
                "source": "page",
                "bbox": [round(v, 1) for v in page.rect],
                "width": pix.width,
                "height": pix.height,
                "caption": "",
            })
    doc.close()
    return {"ok": True, "pdf": path, "outDir": out_dir, "figures": figures}


def _image_bytes(doc, page, info) -> tuple[bytes, str]:
    """Original pixels when the image object is readable, else a clipped render."""
    xref = int(info.get("xref") or 0)
    if xref > 0:
        try:
            raw = doc.extract_image(xref)
            if raw and raw.get("image"):
                ext = "." + str(raw.get("ext") or "png").lower()
                if ext in (".png", ".jpeg", ".jpg", ".bmp", ".tiff"):
                    return raw["image"], (".jpg" if ext == ".jpeg" else ext)
        except Exception:
            pass
    try:
        pix = page.get_pixmap(clip=pymupdf.Rect(info["bbox"]), dpi=200)
        return pix.tobytes("png"), ".png"
    except Exception:
        return b"", ".png"


def parse_pages(spec: str, total: int) -> list[int]:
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
            p = int(chunk)
            if 1 <= p <= total:
                out.append(p)
    return sorted(set(out))


def main(argv: list[str]) -> int:
    ap = argparse.ArgumentParser()
    ap.add_argument("--pdf", required=True)
    ap.add_argument("--out-dir", required=True)
    ap.add_argument("--pages", default="")
    ap.add_argument("--dpi", type=int, default=150)
    ap.add_argument("--fallback-page", action="store_true")
    ap.add_argument("--min-area-ratio", type=float, default=0.02)
    args = ap.parse_args(argv)
    doc = pymupdf.open(args.pdf)
    total = doc.page_count
    doc.close()
    pages = parse_pages(args.pages, total) if args.pages else list(range(1, total + 1))
    emit(extract(args.pdf, args.out_dir, pages, args.dpi, args.fallback_page, args.min_area_ratio))
    return 0


def emit(payload):
    """Write UTF-8 JSON regardless of the Windows console codepage."""
    try:
        sys.stdout.reconfigure(encoding='utf-8')
    except Exception:
        pass
    json.dump(payload, sys.stdout, ensure_ascii=False)

if __name__ == "__main__":
    raise SystemExit(main(sys.argv[1:]))
