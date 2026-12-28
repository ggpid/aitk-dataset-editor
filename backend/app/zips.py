"""Zip downloads: a whole dataset, or chosen items of several datasets (compare view).

Zips are built into a temp file. Compare zips are POSTed (the item lists can be long), so the
file waits under a one-time token until the browser GETs it, then it is deleted.
"""

from __future__ import annotations

import os
import re
import secrets
import tempfile
import threading
import time
import zipfile
from pathlib import Path

from .datasets import caption_path

# Already-compressed formats are stored as is (deflating them only costs time).
_STORED_EXTS = {".png", ".jpg", ".jpeg", ".webp", ".gif", ".mp4", ".mov", ".webm", ".mkv", ".avi", ".zip", ".safetensors"}
NUMBERED_SUFFIX = re.compile(r"_[1-9]$")

_pending: dict[str, tuple[str, str, float]] = {}  # token -> (zip path, download name, created)
_lock = threading.Lock()
_TTL = 3600


def new_zip_path() -> str:
    fd, tmp = tempfile.mkstemp(prefix="aitk-zip-", suffix=".zip")
    os.close(fd)
    return tmp


def _add(zf: zipfile.ZipFile, p: Path, arc: str) -> None:
    method = zipfile.ZIP_STORED if p.suffix.lower() in _STORED_EXTS else zipfile.ZIP_DEFLATED
    zf.write(p, arc, compress_type=method)


def zip_dataset(root: Path, name: str, skip_numbered: bool = False) -> str:
    """The whole dataset folder (sub-folders included, hidden files skipped) under ``name/``."""
    tmp = new_zip_path()
    try:
        with zipfile.ZipFile(tmp, "w", allowZip64=True) as zf:
            for p in sorted(root.rglob("*")):
                rel = p.relative_to(root)
                if any(part.startswith(".") for part in rel.parts) or not p.is_file():
                    continue
                if skip_numbered and NUMBERED_SUFFIX.search(p.stem):
                    continue
                _add(zf, p, f"{name}/{rel.as_posix()}")
    except BaseException:
        os.unlink(tmp)
        raise
    return tmp


def zip_items(groups: list[tuple[str, Path, list[Path]]]) -> tuple[str, int]:
    """``groups``: (folder name in the zip, dataset root, item files). Each item's caption .txt
    comes along. Returns (zip path, number of items)."""
    tmp = new_zip_path()
    count = 0
    try:
        with zipfile.ZipFile(tmp, "w", allowZip64=True) as zf:
            seen: set[str] = set()
            for folder, root, files in groups:
                for p in files:
                    for f in (p, caption_path(p)):
                        arc = f"{folder}/{f.relative_to(root).as_posix()}"
                        if f.is_file() and arc not in seen:
                            seen.add(arc)
                            _add(zf, f, arc)
                    count += 1
    except BaseException:
        os.unlink(tmp)
        raise
    return tmp, count


def park(path: str, download_name: str) -> str:
    """Keep a built zip for one later GET; returns its token. Stale ones are dropped."""
    now = time.time()
    with _lock:
        for t, (p, _, created) in list(_pending.items()):
            if now - created > _TTL:
                _pending.pop(t)
                Path(p).unlink(missing_ok=True)
        token = secrets.token_urlsafe(16)
        _pending[token] = (path, download_name, now)
    return token


def take(token: str) -> tuple[str, str] | None:
    with _lock:
        v = _pending.pop(token, None)
    return None if v is None else (v[0], v[1])
