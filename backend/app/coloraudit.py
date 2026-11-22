"""Check which images use colours outside an allowed palette.

A pixel is "in palette" when its RGB is within ``tolerance`` (Euclidean distance) of one
of the given colours. Pixels at or below ``alpha_threshold`` can be ignored (transparent
background). The work is done per unique colour, so large images stay fast.
"""

from __future__ import annotations

import io

import numpy as np
from PIL import Image, ImageOps

from .datasets import IMAGE_EXTS, DatasetError, DatasetStore, parse_rgb
from .progress import NO_PROGRESS, Progress


def parse_palette(colors: list[str]) -> np.ndarray:
    if not colors:
        raise DatasetError("허용할 컬러코드를 하나 이상 입력하세요.")
    return np.array([parse_rgb(c) for c in colors], dtype=np.float32)


def _load(path) -> np.ndarray:
    with Image.open(path) as im:
        im = ImageOps.exif_transpose(im)
        return np.asarray(im.convert("RGBA"))


def out_of_palette(
    rgba: np.ndarray, palette: np.ndarray, tolerance: float, alpha_threshold: int | None
) -> tuple[np.ndarray, np.ndarray]:
    """Return (bool mask of offending pixels, bool mask of checked pixels)."""
    rgb = rgba[..., :3].reshape(-1, 3)
    checked = np.ones(rgb.shape[0], bool) if alpha_threshold is None else rgba[..., 3].reshape(-1) > alpha_threshold
    packed = (rgb[:, 0].astype(np.uint32) << 16) | (rgb[:, 1].astype(np.uint32) << 8) | rgb[:, 2]
    uniq, inverse = np.unique(packed, return_inverse=True)
    cols = np.stack([(uniq >> 16) & 255, (uniq >> 8) & 255, uniq & 255], axis=1).astype(np.float32)
    dist = np.sqrt(((cols[:, None, :] - palette[None, :, :]) ** 2).sum(-1)).min(axis=1)
    bad = (dist > tolerance)[inverse.reshape(-1)] & checked
    shape = rgba.shape[:2]
    return bad.reshape(shape), checked.reshape(shape)


def analyse(rgba: np.ndarray, palette: np.ndarray, tolerance: float, alpha_threshold: int | None, top: int = 6) -> dict:
    bad, checked = out_of_palette(rgba, palette, tolerance, alpha_threshold)
    n_bad, n_checked = int(bad.sum()), int(checked.sum())
    top_colors: list[dict] = []
    if n_bad:
        px = rgba[..., :3][bad]
        packed = (px[:, 0].astype(np.uint32) << 16) | (px[:, 1].astype(np.uint32) << 8) | px[:, 2]
        vals, counts = np.unique(packed, return_counts=True)
        for i in np.argsort(-counts)[:top]:
            v = int(vals[i])
            top_colors.append({"color": f"#{v:06x}", "count": int(counts[i])})
    return {
        "out_px": n_bad,
        "checked_px": n_checked,
        "ratio": round(n_bad / n_checked * 100, 4) if n_checked else 0.0,
        "top": top_colors,
    }


def audit(
    store: DatasetStore,
    dataset: str,
    paths: list[str],
    colors: list[str],
    tolerance: float = 10,
    alpha_threshold: int | None = 16,
    max_ratio: float = 0.0,
    progress: Progress = NO_PROGRESS,
) -> dict:
    palette = parse_palette(colors)
    ds = store.dataset_dir(dataset)
    targets = [p for p in dict.fromkeys(paths) if (ds / p).suffix.lower() in IMAGE_EXTS]
    skipped = len(set(paths)) - len(targets)
    progress.set_total(len(targets))
    flagged: list[dict] = []
    for rel in targets:
        progress.step(rel)
        src = store.item_path(dataset, rel)
        if not src.is_file():
            continue
        try:
            info = analyse(_load(src), palette, tolerance, alpha_threshold)
        except OSError:
            skipped += 1
            continue
        if info["out_px"] and info["ratio"] > max_ratio:
            flagged.append({"path": rel, **info})
    flagged.sort(key=lambda f: (-f["ratio"], f["path"]))
    return {"checked": len(targets), "skipped": skipped, "flagged": flagged}


def preview_png(
    store: DatasetStore, dataset: str, path: str, colors: list[str], tolerance: float, alpha_threshold: int | None
) -> tuple[bytes, dict]:
    """Original (left) and the same image with in-palette pixels dimmed and offending
    pixels in red (right)."""
    src = store.item_path(dataset, path)
    if not src.is_file() or src.suffix.lower() not in IMAGE_EXTS:
        raise DatasetError("이미지를 찾을 수 없습니다.", 404)
    palette = parse_palette(colors)
    rgba = _load(src)
    bad, checked = out_of_palette(rgba, palette, tolerance, alpha_threshold)
    h, w = bad.shape
    yy, xx = np.mgrid[0:h, 0:w]
    bg = np.stack([(((yy // 32) + (xx // 32)) % 2 * 40 + 200).astype(np.float32)] * 3, axis=-1)
    a = rgba[..., 3:4].astype(np.float32) / 255
    left = rgba[..., :3].astype(np.float32) * a + bg * (1 - a)
    right = left * 0.35 + 255 * 0.65 * 0.4  # dimmed
    right[bad] = np.array([255, 0, 0], np.float32)
    img = Image.fromarray(np.concatenate([left, right], axis=1).clip(0, 255).astype(np.uint8))
    img.thumbnail((1600, 800), Image.Resampling.NEAREST if max(h, w) <= 256 else Image.Resampling.LANCZOS)
    buf = io.BytesIO()
    img.save(buf, format="PNG")
    info = analyse(rgba, palette, tolerance, alpha_threshold)
    return buf.getvalue(), info
