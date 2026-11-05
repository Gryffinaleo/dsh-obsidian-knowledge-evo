#!/usr/bin/env python
"""Small shared helpers for the library scripts.

Kept deliberately tiny: the individual scripts stay standalone (each one can be
run by hand while debugging a single paper), so only the two things that must
behave identically everywhere live here -- JSON emission and hashing.
"""
from __future__ import annotations

import hashlib
import json
import sys


# The result line is prefixed so the caller can find it even when a library
# writes its own chatter to stdout: PyMuPDF reports broken PDFs as
# "MuPDF error: ..." on stdout, not stderr, and those lines used to sit in front
# of the JSON and make it unparsable.  stderr is left untouched, so real
# progress and warnings stay visible.
JSON_MARKER = "@@LIT_JSON@@"


def emit(payload: dict) -> None:
    """Write one marker-prefixed UTF-8 JSON line to stdout.

    `sys.stdout.reconfigure` is the only portable way to escape the GBK default
    on Chinese Windows, where writing non-ASCII text would otherwise raise
    UnicodeEncodeError halfway through the payload.
    """
    try:
        sys.stdout.reconfigure(encoding="utf-8")
    except Exception:
        pass
    sys.stdout.write(JSON_MARKER + json.dumps(payload, ensure_ascii=False) + "\n")
    sys.stdout.flush()


def fail(message: str, code: int = 2) -> int:
    """Emit a structured error and return the exit code to use."""
    emit({"ok": False, "error": message})
    return code


def sha1_text(text: str) -> str:
    """Stable short hash of a text blob (used for change detection)."""
    return hashlib.sha1((text or "").encode("utf-8")).hexdigest()[:16]


def read_jsonl(path: str) -> list[dict]:
    """Read a JSONL file, skipping blank lines and malformed rows."""
    rows: list[dict] = []
    with open(path, encoding="utf-8") as fh:
        for line in fh:
            line = line.strip()
            if not line:
                continue
            try:
                rows.append(json.loads(line))
            except json.JSONDecodeError:
                continue
    return rows


def write_jsonl(path: str, rows, append: bool = False) -> int:
    """Write rows as JSONL; returns the number of rows written."""
    count = 0
    with open(path, "a" if append else "w", encoding="utf-8", newline="\n") as fh:
        for row in rows:
            fh.write(json.dumps(row, ensure_ascii=False) + "\n")
            count += 1
    return count
