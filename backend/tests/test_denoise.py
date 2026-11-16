import io

import numpy as np
from PIL import Image, ImageDraw

from .test_api import env, wait  # noqa: F401


def noisy():
    im = Image.new("RGBA", (60, 40), (0, 0, 0, 0))
    d = ImageDraw.Draw(im)
    d.rectangle((10, 10, 29, 29), fill=(200, 50, 50, 255))  # 20x20 building
    d.rectangle((40, 5, 41, 35), fill=(0, 0, 255, 255))  # 2px thin vertical line
    d.rectangle((50, 30, 52, 32), fill=(0, 255, 0, 255))  # 3x3 speck (9 px)
    d.rectangle((30, 18, 34, 19), fill=(200, 50, 50, 255))  # 2px thin protrusion from the building
    im.putpixel((5, 5), (0, 0, 0, 10))  # faint pixel below threshold, not near anything: untouched
    return im


def test_clean_alpha_unit():
    from app.denoise import clean_alpha
    a = np.asarray(noisy())
    out, removed, regions = clean_alpha(a, threshold=16, min_area=20, line_px=2)
    assert out[20, 20, 3] == 255 and out[10, 10, 3] == 255 and out[29, 29, 3] == 255  # building (corners too)
    assert out[20, 40, 3] == 0 and out[31, 51, 3] == 0 and out[18, 32, 3] == 0  # line, speck, protrusion
    assert out[5, 5, 3] == 10  # untouched faint pixel
    assert removed.sum() == 2 * 31 + 9 + 5 * 2 and regions == 3
    # only small-area filtering: the thin line (62 px) survives a 20 px threshold
    out2, _, _ = clean_alpha(a, threshold=16, min_area=20, line_px=0)
    assert out2[20, 40, 3] == 255 and out2[31, 51, 3] == 0


def test_denoise_new_dataset_and_in_place(env):
    client, aitk = env
    d = aitk / "datasets" / "nz"
    d.mkdir(parents=True)
    noisy().save(d / "a.png")
    (d / "a.txt").write_text("cap")
    Image.new("RGB", (8, 8), (1, 2, 3)).save(d / "j.jpg")
    clean = Image.new("RGBA", (8, 8), (0, 0, 0, 0))
    ImageDraw.Draw(clean).rectangle((0, 0, 7, 7), fill=(9, 9, 9, 255))
    clean.save(d / "c.png")  # nothing to remove

    res = client.post("/api/datasets/nz/denoise/preview", json={"path": "a.png", "min_area": 20})
    assert res.status_code == 200 and int(res.headers["x-removed"]) == 81 and res.headers["x-regions"] == "3"
    with Image.open(io.BytesIO(res.content)) as p:
        assert p.size == (120, 40)

    r = wait(client, client.post("/api/datasets/nz/denoise", json={"min_area": 20, "new_name": "nz clean"}))
    assert r["name"] == "nz_clean" and r["processed"] == 2 and [c["path"] for c in r["changed"]] == ["a.png"]
    out = aitk / "datasets" / "nz_clean"
    with Image.open(out / "a.png") as m:
        assert m.mode == "RGBA" and m.getpixel((40, 20))[3] == 0 and m.getpixel((20, 20))[3] == 255
    assert (out / "j.jpg").read_bytes() == (d / "j.jpg").read_bytes()
    assert (out / "c.png").read_bytes() == (d / "c.png").read_bytes()
    assert (out / "a.txt").read_text() == "cap"
    with Image.open(d / "a.png") as m:
        assert m.getpixel((40, 20))[3] == 255  # source untouched

    r = wait(client, client.post("/api/datasets/nz/denoise", json={"min_area": 20}))
    assert r["in_place"] is True and len(r["changed"]) == 1
    with Image.open(d / "a.png") as m:
        assert m.getpixel((40, 20))[3] == 0

    assert client.post("/api/datasets/nz/denoise", json={"min_area": 0, "line_px": 0}).status_code == 400
    assert client.post("/api/datasets/nz/denoise", json={"new_name": "nz_clean"}).status_code == 409
