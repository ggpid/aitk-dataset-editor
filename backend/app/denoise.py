"""Remove small specks and thin lines from the opaque parts of transparent images.

The opaque area is ``alpha > threshold``. Thin structures (lines, slivers, thin
protrusions) up to ``line_px`` thick are removed with a morphological opening, then
connected regions smaller than ``min_area`` pixels are dropped. Removed pixels become
fully transparent, together with the faint anti-aliasing halo around them.
"""

from __future__ import annotations

import io
import math
import os
import shutil
from pathlib import Path

import numpy as np
from PIL import Image
from scipy import ndimage

from .datasets import FLATTEN_EXTS, MEDIA_EXTS, DatasetError, DatasetStore, clean_rename_name, is_flip_stem
from .progress import NO_PROGRESS, Progress

_8 = np.ones((3, 3), bool)  # 8-connectivity


def clean_alpha(
    rgba: np.ndarray, threshold: int = 16, min_area: int = 64, line_px: int = 2
) -> tuple[np.ndarray, np.ndarray, int]:
    """Return (cleaned RGBA uint8, removed-pixels bool mask, number of removed regions)."""
    alpha = rgba[..., 3]
    opaque = alpha > threshold
    keep = opaque
    if line_px > 0:
        # A square of side 2r+1 does not fit into anything up to 2r px thick.
        r = math.ceil(line_px / 2)
        keep = ndimage.binary_opening(keep, structure=np.ones((2 * r + 1, 2 * r + 1), bool))
        keep &= opaque
    if min_area > 0 and keep.any():
        labels, n = ndimage.label(keep, structure=_8)
        sizes = np.bincount(labels.ravel(), minlength=n + 1)
        small = sizes < min_area
        small[0] = False
        keep = keep & ~small[labels]
    removed = opaque & ~keep
    out = rgba.copy()
    if removed.any():
        # Faint edge pixels (alpha <= threshold) around removed parts but not around kept ones.
        halo = ndimage.binary_dilation(removed, structure=_8, iterations=2)
        halo &= ~ndimage.binary_dilation(keep, structure=_8, iterations=1)
        halo &= alpha > 0
        out[removed | halo, 3] = 0
        regions = ndimage.label(removed, structure=_8)[1]
    else:
        regions = 0
    return out, removed, int(regions)


def _has_alpha(im: Image.Image) -> bool:
    return im.mode in ("RGBA", "LA", "PA", "La", "RGBa") or "transparency" in im.info


def _save_like(src_im: Image.Image, arr: np.ndarray, dst: Path) -> None:
    """Save in the source's format, keeping ICC/EXIF; WebP stays lossless if it was."""
    fmt, info = src_im.format, src_im.info
    kwargs: dict = {}
    if info.get("icc_profile"):
        kwargs["icc_profile"] = info["icc_profile"]
    if info.get("exif"):
        kwargs["exif"] = info["exif"]
    if fmt == "WEBP":
        kwargs.update({"lossless": True} if info.get("lossless") else {"quality": 95})
    tmp = dst.with_name(dst.name + ".tmp")
    Image.fromarray(arr, mode="RGBA").save(tmp, format=fmt, **kwargs)
    tmp.replace(dst)


def process_file(src: Path, dst: Path, threshold: int, min_area: int, line_px: int) -> tuple[bool, int, int]:
    """Clean ``src`` into ``dst``. Returns (changed, removed pixels, removed regions); when
    nothing changes nothing is written."""
    if src.suffix.lower() not in FLATTEN_EXTS:
        return False, 0, 0
    with Image.open(src) as im:
        if not _has_alpha(im):
            return False, 0, 0
        rgba = np.asarray(im.convert("RGBA"))
        out, removed, regions = clean_alpha(rgba, threshold, min_area, line_px)
        if not removed.any():
            return False, 0, 0
        _save_like(im, out, dst)
    return True, int(removed.sum()), regions


def _checker(h: int, w: int) -> np.ndarray:
    yy, xx = np.mgrid[0:h, 0:w]
    c = (((yy // 32) + (xx // 32)) % 2 * 40 + 200).astype(np.float32)
    return np.stack([c] * 3, axis=-1)


def preview_png(store: DatasetStore, dataset: str, path: str, threshold: int, min_area: int, line_px: int) -> tuple[bytes, dict]:
    src = store.item_path(dataset, path)
    if not src.is_file() or src.suffix.lower() not in FLATTEN_EXTS:
        raise DatasetError("투명도를 가질 수 있는 이미지(PNG·WebP·TIFF·BMP)가 아닙니다.", 404)
    with Image.open(src) as im:
        has_alpha = _has_alpha(im)
        rgba = np.asarray(im.convert("RGBA"))
    out, removed, regions = clean_alpha(rgba, threshold, min_area, line_px)
    bg = _checker(*rgba.shape[:2])

    def over(arr: np.ndarray) -> np.ndarray:
        a = arr[..., 3:4].astype(np.float32) / 255
        return arr[..., :3].astype(np.float32) * a + bg * (1 - a)

    left = over(rgba)
    left[removed] = np.array([255, 30, 30], np.float32)  # what will be removed, in red
    right = over(out)
    img = Image.fromarray(np.concatenate([left, right], axis=1).clip(0, 255).astype(np.uint8))
    img.thumbnail((1600, 800), Image.Resampling.LANCZOS)
    buf = io.BytesIO()
    img.save(buf, format="PNG")
    return buf.getvalue(), {"removed": int(removed.sum()), "regions": regions, "has_alpha": has_alpha}


def denoise_dataset(
    store: DatasetStore,
    dataset: str,
    threshold: int = 16,
    min_area: int = 64,
    line_px: int = 2,
    new_name: str | None = None,
    include_flips: bool = True,
    progress: Progress = NO_PROGRESS,
) -> dict:
    """With ``new_name`` the whole dataset is copied there with images cleaned (sources
    untouched); without it the dataset's images are cleaned in place."""
    if min_area <= 0 and line_px <= 0:
        raise DatasetError("최소 면적이나 얇은 선 두께 중 하나는 0보다 커야 합니다.")
    src_dir = store.dataset_dir(dataset)
    changed: list[dict] = []

    if new_name is None:
        items = [it for it in store.list_items(dataset) if it.ext in FLATTEN_EXTS and (include_flips or not it.is_flip)]
        progress.set_total(len(items))
        for it in items:
            progress.step(it.path)
            p = src_dir / it.path
            ok, px, regions = process_file(p, p, threshold, min_area, line_px)
            if ok:
                changed.append({"path": it.path, "removed": px, "regions": regions})
        return {"name": dataset, "in_place": True, "processed": len(items), "changed": changed}

    new = clean_rename_name(new_name)
    dst = store.dataset_dir(new, must_exist=False)
    if dst.exists():
        raise DatasetError(f"이미 존재하는 데이터셋입니다: {new}", 409)
    files: list[Path] = []
    folders: list[Path] = []
    for root, dirs, names in os.walk(src_dir):
        dirs[:] = [d for d in dirs if not d.startswith(".") and not d.endswith("_cache")]
        folders += [Path(root, d).relative_to(src_dir) for d in dirs]
        for n in names:
            if n.startswith("."):
                continue
            stem, ext = os.path.splitext(n)
            if not include_flips and is_flip_stem(stem) and (ext.lower() in MEDIA_EXTS or ext.lower() == ".txt"):
                continue
            files.append(Path(root, n).relative_to(src_dir))
    progress.set_total(len(files))
    tmp = store.root / f".{new}.denoise"
    if tmp.exists():
        shutil.rmtree(tmp)
    processed = 0
    try:
        tmp.mkdir()
        for rel in folders:
            (tmp / rel).mkdir(parents=True, exist_ok=True)
        for rel in files:
            progress.step(rel.as_posix())
            processed += rel.suffix.lower() in FLATTEN_EXTS
            ok, px, regions = process_file(src_dir / rel, tmp / rel, threshold, min_area, line_px)
            if ok:
                changed.append({"path": rel.as_posix(), "removed": px, "regions": regions})
            else:
                shutil.copy2(src_dir / rel, tmp / rel)
        tmp.rename(dst)
    except BaseException:
        shutil.rmtree(tmp, ignore_errors=True)
        raise
    return {"name": new, "in_place": False, "processed": processed, "changed": changed}
