"""Save an image edited in the browser back into a dataset.

The browser sends the edited pixels as PNG (lossless, already upright). They are written in
the original file's format: JPEG gets transparency flattened onto white, ICC profiles are
kept and the EXIF orientation is reset (the pixels are already rotated). Optionally the
linked ``_flip`` image is regenerated, or the result is saved under a new file name.
"""

from __future__ import annotations

import io
import shutil

from PIL import Image

from .datasets import (
    FLIPPABLE_EXTS,
    DatasetError,
    DatasetStore,
    caption_path,
    clean_filename,
    flip_image,
    flip_name,
    is_flip_stem,
)

FORMATS = {".png": "PNG", ".jpg": "JPEG", ".jpeg": "JPEG", ".webp": "WEBP", ".bmp": "BMP", ".tif": "TIFF", ".tiff": "TIFF"}
MAX_PIXELS = 16384 * 16384


def _save(img: Image.Image, dst, fmt: str, info: dict, exif) -> None:
    kwargs: dict = {}
    if info.get("icc_profile"):
        kwargs["icc_profile"] = info["icc_profile"]
    if exif is not None and fmt in ("JPEG", "WEBP", "PNG", "TIFF"):
        kwargs["exif"] = exif
    if info.get("dpi") and fmt in ("PNG", "JPEG", "TIFF"):
        kwargs["dpi"] = info["dpi"]
    opaque = img.getchannel("A").getextrema()[0] == 255
    if fmt in ("JPEG", "BMP") or opaque:
        if not opaque:  # formats without alpha: flatten onto white
            bg = Image.new("RGB", img.size, (255, 255, 255))
            bg.paste(img, mask=img.getchannel("A"))
            img = bg
        else:
            img = img.convert("RGB")
    if fmt == "JPEG":
        kwargs.update(quality=95, subsampling=0)
    elif fmt == "WEBP":
        kwargs.update({"lossless": True} if info.get("lossless") else {"quality": 95})
    tmp = dst.with_name(dst.name + ".tmp")
    img.save(tmp, format=fmt, **kwargs)
    tmp.replace(dst)


def save_edit(
    store: DatasetStore,
    dataset: str,
    path: str,
    data: bytes,
    save_as: str | None = None,
    update_flip: bool = True,
) -> dict:
    src = store.item_path(dataset, path)
    if not src.is_file():
        raise DatasetError("파일을 찾을 수 없습니다.", 404)
    ext = src.suffix.lower()
    if ext not in FLIPPABLE_EXTS:
        raise DatasetError("이 형식은 편집할 수 없습니다 (PNG·JPG·WebP·BMP·TIFF만).")
    try:
        edited = Image.open(io.BytesIO(data))
        if edited.width * edited.height > MAX_PIXELS:
            raise DatasetError("이미지가 너무 큽니다.")
        edited = edited.convert("RGBA")
    except OSError as e:
        raise DatasetError(f"편집된 이미지를 읽을 수 없습니다: {e}") from e

    with Image.open(src) as im:
        info = dict(im.info)
        exif = im.getexif()
    if 0x0112 in exif:
        exif[0x0112] = 1  # pixels are already upright
    exif_bytes = exif.tobytes() if len(exif) else None

    dst = src
    if save_as:
        name = clean_filename(save_as)
        if not name.lower().endswith(ext):
            name += ext
        dst = src.parent / name
        if dst.exists():
            raise DatasetError(f"이미 있는 파일입니다: {name}", 409)
    _save(edited, dst, FORMATS[ext], info, exif_bytes)

    if dst != src and caption_path(src).is_file():
        shutil.copy2(caption_path(src), caption_path(dst))
    flip_updated = False
    if update_flip and not is_flip_stem(dst.stem):
        companion = flip_name(dst)
        if companion.is_file() or (dst != src and flip_name(src).is_file()):
            flip_image(dst, companion)
            if dst != src and caption_path(dst).is_file():
                shutil.copy2(caption_path(dst), caption_path(companion))
            flip_updated = True
    ds = store.dataset_dir(dataset)
    return {"item": store._item(ds, dst).to_dict(), "flip_updated": flip_updated}
