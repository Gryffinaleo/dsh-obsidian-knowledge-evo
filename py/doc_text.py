#!/usr/bin/env python
"""Extract plain text from a supplementary document into a page JSONL.

Supplementary materials sit beside the main PDF: copied text documents
(txt/md/csv/html) and Office files (docx/pptx/xlsx).  They are indexed into the
same vector store as the main paper, one `docId` per file (`<main>-sNN`), and
cite back to the parent note.

This script deliberately uses only the standard library (zipfile + re) so it
runs under whatever interpreter the host already found for pymupdf: no extra
`python-docx`/`openpyxl` install is required.

Page semantics (chunk.py never crosses a page):
  * txt / md / csv / html -> a single page;
  * docx                   -> a single page (paragraphs joined);
  * pptx                  -> one page per slide, in slide order;
  * xlsx                  -> one page per sheet, in workbook order.

Output is the page JSONL chunk.py consumes:
  {"page":1,"text":"...","source":"doc_text","chars":812}

Usage:
  python doc_text.py --in <file> --doc-id <key> --out pages.jsonl
"""
from __future__ import annotations

import argparse
import html as html_mod
import os
import re
import sys
import zipfile

sys.path.insert(0, os.path.dirname(os.path.abspath(__file__)))
from common import emit, fail, write_jsonl  # noqa: E402

TEXT_EXT = (".md", ".markdown", ".txt", ".csv", ".tsv", ".html", ".htm")
_HTML_TAG = re.compile(r"<[^>]+>")
_SCRIPT_STYLE = re.compile(r"<(script|style)\b[^>]*>.*?</\1>", re.IGNORECASE | re.DOTALL)
_XML_TAG = re.compile(r"<[^>]+>")
_XML_PARA = re.compile(r"</w:p>|</a:p>|</text:p>")


def read_text_file(path: str) -> str:
    """UTF-8 first, GBK fallback (Chinese Windows exports are often GBK)."""
    with open(path, "rb") as fh:
        raw = fh.read()
    for encoding in ("utf-8-sig", "utf-8", "gb18030", "latin-1"):
        try:
            return raw.decode(encoding)
        except UnicodeDecodeError:
            continue
    return raw.decode("utf-8", "replace")


def strip_html(text: str) -> str:
    body = _SCRIPT_STYLE.sub(" ", text)
    body = re.sub(r"<(br|/p|/div|/li|/tr|/h[1-6])\s*/?>", "\n", body, flags=re.IGNORECASE)
    body = _HTML_TAG.sub(" ", body)
    body = html_mod.unescape(body)
    return normalize(body)


def normalize(text: str) -> str:
    lines = [re.sub(r"[ \t\u00a0]+", " ", line).strip() for line in str(text or "").splitlines()]
    return "\n".join(line for line in lines if line).strip()


def xml_paragraphs(xml: str) -> str:
    """Turn WordprocessingML slide/document XML into paragraphs without a library."""
    pieces = _XML_PARA.split(xml)
    out = []
    for piece in pieces:
        text = html_mod.unescape(_XML_TAG.sub("", piece))
        text = normalize(text)
        if text:
            out.append(text)
    return "\n\n".join(out)


def docx_pages(path: str) -> list[dict]:
    with zipfile.ZipFile(path) as archive:
        names = archive.namelist()
        target = "word/document.xml"
        if target not in names:
            raise ValueError("docx 里没有 word/document.xml")
        xml = archive.read(target).decode("utf-8", "replace")
    return [{"page": 1, "text": xml_paragraphs(xml), "source": "doc_text"}]


def pptx_pages(path: str) -> list[dict]:
    pattern = re.compile(r"ppt/slides/slide(\d+)\.xml$")
    pages: list[dict] = []
    with zipfile.ZipFile(path) as archive:
        slides = []
        for name in archive.namelist():
            match = pattern.match(name)
            if match:
                slides.append((int(match.group(1)), name))
        for number, name in sorted(slides):
            xml = archive.read(name).decode("utf-8", "replace")
            pages.append({"page": number, "text": xml_paragraphs(xml), "source": "doc_text"})
    return pages


def _shared_strings(archive: zipfile.ZipFile) -> list[str]:
    try:
        xml = archive.read("xl/sharedStrings.xml").decode("utf-8", "replace")
    except KeyError:
        return []
    values = []
    for block in re.findall(r"<si\b[^>]*>(.*?)</si>", xml, re.DOTALL):
        values.append(html_mod.unescape(_XML_TAG.sub("", block)))
    return values


def _sheet_order(archive: zipfile.ZipFile) -> list[tuple[str, str]]:
    try:
        workbook = archive.read("xl/workbook.xml").decode("utf-8", "replace")
        rels = archive.read("xl/_rels/workbook.xml.rels").decode("utf-8", "replace")
    except KeyError:
        return []
    targets = {}
    for rel in re.findall(r"<Relationship\b[^>]*>", rels):
        rid = re.search(r'Id="([^"]+)"', rel)
        target = re.search(r'Target="([^"]+)"', rel)
        if rid and target:
            value = target.group(1).lstrip("/")
            targets[rid.group(1)] = value if value.startswith("xl/") else "xl/" + value
    out = []
    for sheet in re.findall(r"<sheet\b[^>]*>", workbook):
        name = re.search(r'name="([^"]*)"', sheet)
        rid = re.search(r'r:id="([^"]+)"', sheet)
        if not name or not rid:
            continue
        target = targets.get(rid.group(1))
        if target:
            out.append((html_mod.unescape(name.group(1)), target))
    return out


def xlsx_pages(path: str) -> list[dict]:
    pages: list[dict] = []
    with zipfile.ZipFile(path) as archive:
        shared = _shared_strings(archive)
        for index, (name, target) in enumerate(_sheet_order(archive), start=1):
            if target not in archive.namelist():
                continue
            xml = archive.read(target).decode("utf-8", "replace")
            rows = []
            for row in re.findall(r"<row\b[^>]*>(.*?)</row>", xml, re.DOTALL):
                cells = []
                for cell in re.findall(r"<c\b([^>]*)>(.*?)</c>", row, re.DOTALL):
                    attrs, body = cell
                    value = re.search(r"<v>(.*?)</v>", body, re.DOTALL)
                    inline = re.search(r"<is>(.*?)</is>", body, re.DOTALL)
                    text = ""
                    if value:
                        text = html_mod.unescape(_XML_TAG.sub("", value.group(1)))
                        if 't="s"' in attrs and text.isdigit():
                            pos = int(text)
                            text = shared[pos] if pos < len(shared) else text
                    elif inline:
                        text = html_mod.unescape(_XML_TAG.sub("", inline.group(1)))
                    if text.strip():
                        cells.append(text.strip())
                if cells:
                    rows.append(" | ".join(cells))
            pages.append({"page": index, "text": normalize("\n".join(rows)), "source": "doc_text", "sheet": name})
    return pages


def extract_pages(path: str) -> list[dict]:
    ext = os.path.splitext(path)[1].lower()
    if ext in TEXT_EXT:
        text = read_text_file(path)
        if ext in (".html", ".htm"):
            text = strip_html(text)
        return [{"page": 1, "text": normalize(text), "source": "doc_text"}]
    if ext == ".docx":
        return docx_pages(path)
    if ext == ".pptx":
        return pptx_pages(path)
    if ext == ".xlsx":
        return xlsx_pages(path)
    raise ValueError("不支持的补充材料类型：%s（可入库：%s）" % (ext or "无扩展名", " ".join(TEXT_EXT + (".docx", ".pptx", ".xlsx"))))


def run(path: str, doc_id: str, out: str) -> dict:
    pages = extract_pages(path)
    rows = []
    for page in pages:
        text = str(page.get("text") or "").strip()
        if not text:
            continue
        rows.append({"page": int(page.get("page") or len(rows) + 1), "text": text,
                     "source": page.get("source") or "doc_text", "chars": len(text)})
    if not rows:
        raise ValueError("没有抽出任何文本（可能是图片型补充材料）：%s" % os.path.basename(path))
    parent = os.path.dirname(os.path.abspath(out))
    if parent:
        os.makedirs(parent, exist_ok=True)
    write_jsonl(out, rows)
    return {
        "ok": True,
        "docId": doc_id,
        "file": path,
        "out": out,
        "pages": len(rows),
        "chars": sum(row["chars"] for row in rows),
    }


def main(argv: list[str]) -> int:
    ap = argparse.ArgumentParser()
    ap.add_argument("--in", dest="inp", required=True, help="补充材料文件（txt/md/csv/html/docx/pptx/xlsx）")
    ap.add_argument("--doc-id", required=True)
    ap.add_argument("--out", required=True, help="page JSONL 输出路径")
    args = ap.parse_args(argv)
    if not os.path.isfile(args.inp):
        return fail("文件不存在：%s" % args.inp)
    try:
        emit(run(args.inp, args.doc_id, args.out))
    except Exception as exc:  # noqa: BLE001 - surface as JSON, never a stack trace
        return fail(str(exc))
    return 0


if __name__ == "__main__":
    raise SystemExit(main(sys.argv[1:]))
