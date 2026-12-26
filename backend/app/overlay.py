"""Bake the compare view's "겹치기" (B over A at an opacity and blend mode) into a new dataset.

The result matches what the browser shows in the overlay grid / viewer:
A is the base, B is drawn on top with ``opacity`` (B's own alpha is kept), and B
is either stretched to A's size ("B를 A 크기에 맞춤") or fitted inside A's box,
centred (CSS ``object-fit: contain``). EXIF orientation is applied like browsers do.
Blend modes follow the W3C Compositing spec (what CSS ``mix-blend-mode`` does), in sRGB.
"""

from __future__ import annotations

import shutil
from pathlib import Path
from typing import Literal

import numpy as np
from PIL import Image, ImageOps

from .datasets import (
    CAPTION_EXT,
    DatasetError,
    DatasetStore,
    caption_path,
    clean_rename_name,
    compare,
)
from .progress import NO_PROGRESS, Progress

CaptionSource = Literal["a", "b", "none"]
BlendMode = Literal[
    "normal", "multiply", "screen", "overlay", "darken", "lighten", "color-dodge", "color-burn",
    "hard-light", "soft-light", "difference", "exclusion", "hue", "saturation", "color", "luminosity",
]

# Pillow can write these back in the same format; anything else is saved as PNG.
_SAVE_FORMATS = {".png": "PNG", ".jpg": "JPEG", ".jpeg": "JPEG", ".webp": "WEBP", ".bmp": "BMP", ".tif": "TIFF", ".tiff": "TIFF"}


def _load(path: Path) -> Image.Image:
    with Image.open(path) as im:
        im = ImageOps.exif_transpose(im)
        return im.convert("RGBA")


def _hard_light(cb: np.ndarray, cs: np.ndarray) -> np.ndarray:
    s2 = 2 * cs
    return np.where(cs <= 0.5, cb * s2, cb + (s2 - 1) - cb * (s2 - 1))


def _lum(c: np.ndarray) -> np.ndarray:
    return c[..., 0:1] * 0.3 + c[..., 1:2] * 0.59 + c[..., 2:3] * 0.11


def _set_lum(c: np.ndarray, lum: np.ndarray) -> np.ndarray:
    c = c + (lum - _lum(c))
    lm = _lum(c)
    n = c.min(axis=-1, keepdims=True)
    x = c.max(axis=-1, keepdims=True)
    with np.errstate(divide="ignore", invalid="ignore"):
        c = np.where(n < 0, lm + (c - lm) * lm / np.maximum(lm - n, 1e-12), c)
        c = np.where(x > 1, lm + (c - lm) * (1 - lm) / np.maximum(x - lm, 1e-12), c)
    return c


def _sat(c: np.ndarray) -> np.ndarray:
    return c.max(axis=-1, keepdims=True) - c.min(axis=-1, keepdims=True)


def _set_sat(c: np.ndarray, sat: np.ndarray) -> np.ndarray:
    n = c.min(axis=-1, keepdims=True)
    rng = c.max(axis=-1, keepdims=True) - n
    with np.errstate(divide="ignore", invalid="ignore"):
        return np.where(rng > 0, (c - n) * sat / np.where(rng > 0, rng, 1), 0.0)


def blend_colors(mode: str, cb: np.ndarray, cs: np.ndarray) -> np.ndarray:
    """B(cb, cs) of the W3C spec: backdrop ``cb`` (A) and source ``cs`` (B), RGB in 0..1."""
    if mode == "multiply":
        return cb * cs
    if mode == "screen":
        return cb + cs - cb * cs
    if mode == "overlay":
        return _hard_light(cs, cb)
    if mode == "darken":
        return np.minimum(cb, cs)
    if mode == "lighten":
        return np.maximum(cb, cs)
    if mode == "color-dodge":
        with np.errstate(divide="ignore", invalid="ignore"):
            r = np.minimum(1.0, cb / np.maximum(1 - cs, 1e-12))
        return np.where(cb <= 0, 0.0, np.where(cs >= 1, 1.0, r))
    if mode == "color-burn":
        with np.errstate(divide="ignore", invalid="ignore"):
            r = 1 - np.minimum(1.0, (1 - cb) / np.maximum(cs, 1e-12))
        return np.where(cb >= 1, 1.0, np.where(cs <= 0, 0.0, r))
    if mode == "hard-light":
        return _hard_light(cb, cs)
    if mode == "soft-light":
        d = np.where(cb <= 0.25, ((16 * cb - 12) * cb + 4) * cb, np.sqrt(cb))
        return np.where(cs <= 0.5, cb - (1 - 2 * cs) * cb * (1 - cb), cb + (2 * cs - 1) * (d - cb))
    if mode == "difference":
        return np.abs(cb - cs)
    if mode == "exclusion":
        return cb + cs - 2 * cb * cs
    if mode == "hue":
        return _set_lum(_set_sat(cs, _sat(cb)), _lum(cb))
    if mode == "saturation":
        return _set_lum(_set_sat(cb, _sat(cs)), _lum(cb))
    if mode == "color":
        return _set_lum(cs, _lum(cb))
    if mode == "luminosity":
        return _set_lum(cb, _lum(cs))
    return cs  # normal


def composite(a: Image.Image, layer: Image.Image, mode: str) -> Image.Image:
    """Source-over of ``layer`` (B, alpha already scaled by opacity) onto ``a`` with blend ``mode``."""
    if mode == "normal":
        return Image.alpha_composite(a, layer)
    A = np.asarray(a, dtype=np.float64) / 255
    S = np.asarray(layer, dtype=np.float64) / 255
    cb, ab = A[..., :3], A[..., 3:4]
    cs, as_ = S[..., :3], S[..., 3:4]
    # where A is transparent B shows unblended (the spec's (1 - ab) * cs term)
    mixed = (1 - ab) * cs + ab * np.clip(blend_colors(mode, cb, cs), 0, 1)
    ao = as_ + ab * (1 - as_)
    co = mixed * as_ + cb * ab * (1 - as_)
    with np.errstate(divide="ignore", invalid="ignore"):
        c = np.where(ao > 0, co / np.where(ao > 0, ao, 1), 0)
    out = np.concatenate([c, ao], axis=-1)
    return Image.fromarray(np.clip(np.rint(out * 255), 0, 255).astype(np.uint8), "RGBA")


def blend(a_path: Path, b_path: Path, opacity: float, stretch: bool, mode: str = "normal") -> tuple[Image.Image, bool]:
    """Return (composited image, whether A had transparency)."""
    with Image.open(a_path) as raw:
        a_has_alpha = raw.mode in ("RGBA", "LA", "PA") or (raw.mode == "P" and "transparency" in raw.info)
    a = _load(a_path)
    b = _load(b_path)
    if stretch:
        if b.size != a.size:
            b = b.resize(a.size, Image.Resampling.LANCZOS)
        layer = b
    else:
        scale = min(a.width / b.width, a.height / b.height)
        size = (max(1, round(b.width * scale)), max(1, round(b.height * scale)))
        if size != b.size:
            b = b.resize(size, Image.Resampling.LANCZOS)
        layer = Image.new("RGBA", a.size, (0, 0, 0, 0))
        layer.paste(b, ((a.width - b.width) // 2, (a.height - b.height) // 2))
    op = max(0.0, min(1.0, opacity))
    if op < 1:
        layer.putalpha(layer.getchannel("A").point(lambda v: round(v * op)))
    return composite(a, layer, mode), a_has_alpha


def _save(img: Image.Image, dst: Path, keep_alpha: bool) -> Path:
    fmt = _SAVE_FORMATS.get(dst.suffix.lower())
    if fmt is None:
        dst, fmt = dst.with_suffix(".png"), "PNG"
    if fmt in ("JPEG", "BMP") or not keep_alpha:
        img = img.convert("RGB")
    kwargs: dict = {}
    if fmt == "JPEG":
        kwargs = {"quality": 95, "subsampling": 0}
    elif fmt == "WEBP":
        kwargs = {"quality": 95}
    dst.parent.mkdir(parents=True, exist_ok=True)
    img.save(dst, format=fmt, **kwargs)
    return dst


def save_overlay_dataset(
    store: DatasetStore,
    a: str,
    b: str,
    new_name: str,
    opacity: float,
    stretch: bool,
    captions: CaptionSource = "a",
    keys: list[str] | None = None,
    ignore_case: bool = False,
    ignore_folders: bool = False,
    progress: Progress = NO_PROGRESS,
    blend_mode: str = "normal",
) -> dict:
    a_dir, b_dir = store.dataset_dir(a), store.dataset_dir(b)
    cleaned = clean_rename_name(new_name)
    dst = store.dataset_dir(cleaned, must_exist=False)
    if dst.exists():
        raise DatasetError(f"이미 존재하는 데이터셋입니다: {cleaned}", 409)

    pairs = compare(store.list_items(a), store.list_items(b), ignore_case, ignore_folders)["paired"]
    if keys is not None:
        wanted = set(keys)
        pairs = [p for p in pairs if p["key"] in wanted]
    images = [p for p in pairs if p["a"]["kind"] == "image" and p["b"]["kind"] == "image"]
    skipped = len(pairs) - len(images)
    if not images:
        raise DatasetError("저장할 이미지 짝이 없습니다.")
    progress.set_total(len(images))

    tmp = store.root / f".{cleaned}.overlay"
    if tmp.exists():
        shutil.rmtree(tmp)
    written = 0
    try:
        tmp.mkdir()
        for p in images:
            progress.step(p["key"])
            a_src, b_src = a_dir / p["a"]["path"], b_dir / p["b"]["path"]
            img, a_alpha = blend(a_src, b_src, opacity, stretch, blend_mode)
            out = _save(img, tmp / p["a"]["path"], keep_alpha=a_alpha)
            cap_src = {"a": a_src, "b": b_src}.get(captions)
            if cap_src is not None and caption_path(cap_src).is_file():
                shutil.copyfile(caption_path(cap_src), out.with_suffix(CAPTION_EXT))
            written += 1
        tmp.rename(dst)
    except BaseException:
        shutil.rmtree(tmp, ignore_errors=True)
        raise
    return {"name": cleaned, "written": written, "skipped_non_image": skipped}
