#!/usr/bin/env python
"""Figure / table extraction for the library pipeline.

Three sources, tried in this order per page:

1. `embedded` — images actually placed on the page (digital-born PDFs). The
   placement box and the original pixels both come from PyMuPDF, so the crop is
   lossless and its position is exact. Verified on this library: a two-figure
   page reports two boxes, e.g. (100, 87, 512, 358) at 1379x906.
2. `layout` — **scanned pages**: the page is one full-page raster, so the only
   way to find figures is to analyse the rendered page. DocLayout-YOLO
   (`doclayout_yolo`, torch CPU) reports `figure` / `table` / `isolate_formula`
   regions in image pixels; each region is cropped from the rendered page.
   Measured on this machine: 0.85-2.3 s/page at imgsz=1024, CPU only.
3. `page` — whole-page raster, used only when the page yields nothing and
   `--fallback-page` is passed (the note then links back to the PDF page).

Captions on digital pages come from `pymupdf.layout` caption blocks (verbatim,
one-to-one); on scanned pages there is no text layer, so the caption is left
empty until OCR text is merged — nothing is ever invented.

Usage:
  python figures.py --pdf <file> --out-dir <abs dir> --pages 6-7 \
      [--layout-model <doclayout .pt>] [--dpi 150] [--fallback-page]

Prints UTF-8 JSON:
  {"figures": [{"page":6,"index":1,"file":"p006-fig01.png","source":"embedded",
   "kind":"figure","bbox":[...],"width":1379,"height":906,"caption":"图1 ...","conf":null}]}
"""
from __future__ import annotations

import argparse
import json
import os
import sys

MIN_SIDE_PX = 64
PAGE_COVER_RATIO = 0.9
CAPTION_GAP = 40.0
CAPTION_OVERLAP = 0.3
LAYOUT_CONF = 0.25
LAYOUT_CLASSES = {"figure": "fig", "table": "tab", "isolate_formula": "eq"}
KIND_OF_PREFIX = {"fig": "figure", "tab": "table", "eq": "formula"}
# 图版页裁图：灰度低于这个值算"墨迹"；裁出来的图小于这个边长就当没图（空白页/碎屑）。
INK_THRESHOLD = 200
FIG_PAGE_MIN_PT = 120.0
# 整页都是深色照片的（封面/彩页）不当图版页：这类页裁出来是装饰，不是插图。
COVER_DARK_RATIO = 0.25
# 扁平长条（章节隔页上的装饰字/线条）不当图版页：真正的插图不会只有页高一半。
DIVIDER_ASPECT = 1.6
DIVIDER_HEIGHT_RATIO = 0.5

try:
    import pymupdf
except ImportError:  # pragma: no cover
    print(json.dumps({"ok": False, "error": "pymupdf 未安装：pip install pymupdf"}))
    raise SystemExit(2)

_LAYOUT_MODEL = None


def _layout_model(path):
    """Load DocLayout-YOLO once per process; falsy when unavailable."""
    global _LAYOUT_MODEL
    if _LAYOUT_MODEL is not None:
        return _LAYOUT_MODEL
    try:
        from doclayout_yolo import YOLOv10

        _LAYOUT_MODEL = YOLOv10(path)
    except Exception as exc:  # pragma: no cover - dependency may be absent
        print("layout model unavailable: %s: %s" % (type(exc).__name__, exc), file=sys.stderr)
        _LAYOUT_MODEL = False
    return _LAYOUT_MODEL


def _page_text_blocks(page):
    """Text-block layout rows (used only for caption lookup on digital pages)."""
    try:
        import pymupdf.layout  # noqa: F401

        pymupdf.layout.activate()
        from pymupdf.layout import DocumentLayoutAnalyzer

        return list(DocumentLayoutAnalyzer.get_model().predict(page))
    except Exception:
        return None


def _captions(rows, page, box, used, page_no):
    """Caption text that belongs to `box`: the nearest unused caption block."""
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


def figure_name(page_no, index, kind_prefix="fig", ext=".png"):
    return "p%03d-%s%02d%s" % (page_no, kind_prefix, index, ext)


def page_name(page_no, ext=".png"):
    return "p%03d-page%s" % (page_no, ext)


def _image_bytes(doc, page, info):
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


def _embedded(doc, page, out_dir, rows, used, page_no, min_area_ratio):
    figures = []
    page_area = float(page.rect.width * page.rect.height) or 1.0
    infos = sorted(page.get_image_info(hashes=True), key=lambda i: (i["bbox"][1], i["bbox"][0]))
    seen = set()
    index = 0
    for info in infos:
        x0, y0, x1, y1 = info["bbox"]
        area = float((x1 - x0) * (y1 - y0))
        if area / page_area >= PAGE_COVER_RATIO or area / page_area < min_area_ratio:
            continue
        if min(info.get("width", 0), info.get("height", 0)) < MIN_SIDE_PX:
            continue
        digest = str(info.get("digest") or "")
        if digest and digest in seen:
            continue
        data, ext = _image_bytes(doc, page, info)
        if not data:
            continue
        index += 1
        name = figure_name(page_no, index, "fig", ext)
        with open(os.path.join(out_dir, name), "wb") as fh:
            fh.write(data)
        if digest:
            seen.add(digest)
        figures.append({
            "page": page_no,
            "index": index,
            "file": name,
            "source": "embedded",
            "kind": "figure",
            "bbox": [round(v, 1) for v in info["bbox"]],
            "width": info.get("width"),
            "height": info.get("height"),
            "caption": _captions(rows, page, info["bbox"], used, page_no),
            "conf": None,
        })
    return figures


def _by_layout(page, out_dir, weights, page_no, dpi):
    """Crop figure/table/formula regions detected on the rendered page."""
    model = _layout_model(weights)
    if not model:
        return []
    pix = page.get_pixmap(dpi=dpi)
    png = os.path.join(out_dir, "_page_%03d.png" % page_no)
    pix.save(png)
    try:
        result = model.predict(png, imgsz=1024, conf=LAYOUT_CONF, device="cpu", verbose=False)[0]
    except Exception as exc:  # pragma: no cover
        print("layout predict failed: %s: %s" % (type(exc).__name__, exc), file=sys.stderr)
        return []
    finally:
        try:
            os.remove(png)
        except OSError:
            pass
    scale = page.rect.width / float(pix.width or 1)
    figures = []
    counters = {}
    boxes = sorted(result.boxes, key=lambda b: (float(b.xyxy[0][1]), float(b.xyxy[0][0])))
    for box in boxes:
        label = result.names.get(int(box.cls[0]), str(int(box.cls[0])))
        prefix = LAYOUT_CLASSES.get(label)
        if prefix is None:
            continue
        x0, y0, x1, y1 = [float(v) for v in box.xyxy[0]]
        clip = pymupdf.Rect(x0 * scale, y0 * scale, x1 * scale, y1 * scale) & page.rect
        if clip.is_empty or clip.width < 8 or clip.height < 8:
            continue
        counters[prefix] = counters.get(prefix, 0) + 1
        name = figure_name(page_no, counters[prefix], prefix, ".png")
        crop = page.get_pixmap(clip=clip, dpi=dpi)
        with open(os.path.join(out_dir, name), "wb") as fh:
            fh.write(crop.tobytes("png"))
        figures.append({
            "page": page_no,
            "index": counters[prefix],
            "file": name,
            "source": "layout",
            "kind": KIND_OF_PREFIX[prefix],
            "bbox": [round(v, 1) for v in (clip.x0, clip.y0, clip.x1, clip.y1)],
            "width": crop.width,
            "height": crop.height,
            "caption": "",
            "conf": round(float(box.conf[0]), 3),
        })
    return figures


def _page_figure(page, out_dir, page_no, dpi):
    """图版页：把整页有墨迹的图面裁成一张图。

    扫描书里的整页等值线图/曲线图/相图常常是"两张位图上下拼成一张图"，
    从渲染页裁出来天然就是完整一张。做法是 72dpi 灰度探针统计每行/每列的
    墨迹，去掉页眉页脚那种细窄条带，再按剩余内容的包围盒裁剪。
    """
    # 二次确认：页面里没有图片、文字又不止零星几个字 → 多半是章节标题页/正文页，
    # 不是图版页，裁出来只会是一堆字。扫描书的图版页一定有整页位图。
    try:
        if not page.get_images(full=True) and len((page.get_text("text") or "").strip()) >= 20:
            return []
    except Exception:
        # 读不到图片信息时不拦，交给后面的墨迹判断
        pass
    try:
        probe = page.get_pixmap(dpi=72, colorspace=pymupdf.csGRAY)
    except Exception as exc:  # pragma: no cover
        print("page-figure render failed: %s: %s" % (type(exc).__name__, exc), file=sys.stderr)
        return []
    width, height = probe.width, probe.height
    if width < 8 or height < 8:
        return []
    samples = probe.samples
    row_ink = [0] * height
    dark_pixels = 0
    for y in range(height):
        base = y * width
        row = samples[base:base + width]
        cnt = 0
        for v in row:
            if v < INK_THRESHOLD:
                cnt += 1
                if v < 100:
                    dark_pixels += 1
        row_ink[y] = cnt
    # 整页深色照片（封面/彩页/雷达屏幕照）：裁出来只是装饰，不是插图。
    if (dark_pixels / float(width * height)) > COVER_DARK_RATIO:
        return []
    # 有墨迹的行先合并成"内容带"，再丢掉页眉页脚里的细窄带。
    min_rows = max(2, int(width * 0.002))
    bands = []
    start = None
    for y in range(height):
        if row_ink[y] >= min_rows:
            if start is None:
                start = y
        elif start is not None:
            bands.append((start, y - 1))
            start = None
    if start is not None:
        bands.append((start, height - 1))
    if not bands:
        return []
    # 只保留"主体图面"及其紧邻的内容带：页眉的章节行、页码、页角小图标都离
    # 主体很远，按 3% 页高的间隙阈值自然会被排除，不用猜该切多高。
    max_gap = height * 0.03
    bands.sort(key=lambda item: item[1] - item[0], reverse=True)
    kept = [bands[0]]
    changed = True
    while changed:
        changed = False
        lo = min(top for top, _ in kept)
        hi = max(bottom for _, bottom in kept)
        for band in bands:
            if band in kept:
                continue
            top, bottom = band
            if top <= hi + max_gap and bottom >= lo - max_gap:
                kept.append(band)
                changed = True
    y0 = min(top for top, _ in kept)
    y1 = max(bottom for _, bottom in kept)
    # 横向包围盒：只看保留下来的行带，避免把页眉页脚的页码/章节行算进来。
    min_cols = max(2, int((y1 - y0 + 1) * 0.002))
    col_ink = [0] * width
    for y in range(y0, y1 + 1):
        base = y * width
        for x in range(width):
            if samples[base + x] < INK_THRESHOLD:
                col_ink[x] += 1
    xs = [x for x in range(width) if col_ink[x] >= min_cols]
    if not xs:
        return []
    x0, x1 = xs[0], xs[-1]
    # 探针是 72dpi，1px = 1pt；换算成 PDF 坐标再留一点边距。
    margin = 6.0
    clip = pymupdf.Rect(x0 + 0.0, y0 + 0.0, x1 + 1.0, y1 + 1.0)
    clip = pymupdf.Rect(
        max(page.rect.x0, clip.x0 - margin),
        max(page.rect.y0, clip.y0 - margin),
        min(page.rect.x1, clip.x1 + margin),
        min(page.rect.y1, clip.y1 + margin),
    )
    if clip.width < FIG_PAGE_MIN_PT or clip.height < FIG_PAGE_MIN_PT:
        return []
    # 章节隔页上的装饰字/线条：扁平长条、只占页高一半以下，不是插图。
    if clip.width > clip.height * DIVIDER_ASPECT and clip.height < page.rect.height * DIVIDER_HEIGHT_RATIO:
        return []
    use_dpi = max(200, int(dpi or 0))
    # 灰度出图：书里的图版基本都是线稿/扫描灰度，PNG 体积能小到三分之一。
    crop = page.get_pixmap(clip=clip, dpi=use_dpi, colorspace=pymupdf.csGRAY)
    name = figure_name(page_no, 1, "page", ".png")
    with open(os.path.join(out_dir, name), "wb") as fh:
        fh.write(crop.tobytes("png"))
    return [{
        "page": page_no,
        "index": 1,
        "file": name,
        "source": "page-figure",
        "kind": "figure",
        "bbox": [round(v, 1) for v in (clip.x0, clip.y0, clip.x1, clip.y1)],
        "width": crop.width,
        "height": crop.height,
        "caption": "",
        "conf": None,
    }]


def extract(path, out_dir, pages, dpi, fallback_page, min_area_ratio, layout_weights, captions=False,
            page_figures=False):
    doc = pymupdf.open(path)
    os.makedirs(out_dir, exist_ok=True)
    out = []
    for page_no in pages:
        page = doc[page_no - 1]
        # 图版页模式：传进来的页已经由宿主按"OCR 无正文"筛选过，直接整页裁图。
        if page_figures:
            out.extend(_page_figure(page, out_dir, page_no, dpi))
            continue
        scanned = len((page.get_text("text") or "").strip()) < 40
        # 版面分析（pymupdf.layout 的神经网络模型）在 CPU 上约 1 秒/页，
        # 一篇 300+ 页的标准能吃掉好几分钟。只有显式要求图注时才跑。
        rows = None if (scanned or not captions) else _page_text_blocks(page)
        used = set()
        found = [] if scanned else _embedded(doc, page, out_dir, rows, used, page_no, min_area_ratio)
        if not found and layout_weights:
            found = _by_layout(page, out_dir, layout_weights, page_no, dpi)
        if not found and fallback_page:
            pix = page.get_pixmap(dpi=dpi, clip=pymupdf.Rect(page.rect))
            name = page_name(page_no, ".png")
            with open(os.path.join(out_dir, name), "wb") as fh:
                fh.write(pix.tobytes("png"))
            found = [{
                "page": page_no,
                "index": 0,
                "file": name,
                "source": "page",
                "kind": "page",
                "bbox": [round(v, 1) for v in page.rect],
                "width": pix.width,
                "height": pix.height,
                "caption": "",
                "conf": None,
            }]
        out.extend(found)
    doc.close()
    return {"ok": True, "pdf": path, "outDir": out_dir, "figures": out}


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
    ap.add_argument("--out-dir", required=True)
    ap.add_argument("--pages", default="")
    ap.add_argument("--dpi", type=int, default=150)
    ap.add_argument("--fallback-page", action="store_true")
    ap.add_argument("--captions", action="store_true",
                    help="用 pymupdf.layout 做图注识别（CPU 上约 1 秒/页，默认关）")
    ap.add_argument("--min-area-ratio", type=float, default=0.02)
    ap.add_argument("--layout-model", default="")
    ap.add_argument("--figure-pages", action="store_true",
                    help="图版页模式：--pages 里列的是 OCR 无正文的图版页，整页按墨迹包围盒裁成图")
    args = ap.parse_args(argv)
    doc = pymupdf.open(args.pdf)
    total = doc.page_count
    doc.close()
    pages = parse_pages(args.pages, total)
    emit(extract(args.pdf, args.out_dir, pages, args.dpi, args.fallback_page, args.min_area_ratio, args.layout_model,
                 args.captions, args.figure_pages))
    return 0


if __name__ == "__main__":
    raise SystemExit(main(sys.argv[1:]))
