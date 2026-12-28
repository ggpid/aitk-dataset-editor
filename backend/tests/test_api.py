import sqlite3
from pathlib import Path

import pytest
from fastapi.testclient import TestClient
from PIL import Image


@pytest.fixture()
def env(tmp_path, monkeypatch):
    from app import config

    monkeypatch.setattr(config, "CONFIG_PATH", tmp_path / "config.json")
    monkeypatch.setattr("app.thumbs.CACHE_DIR", tmp_path / "cache")
    aitk = tmp_path / "ai-toolkit"
    (aitk / "toolkit").mkdir(parents=True)
    (aitk / "run.py").write_text("")
    from app.main import app

    client = TestClient(app)
    r = client.put("/api/settings", json={"aitk_path": str(aitk)})
    assert r.status_code == 200, r.text
    return client, aitk


def wait(client, resp):
    """Wait for the background job started by ``resp`` and return its result."""
    import time

    assert resp.status_code == 200, resp.text
    job = resp.json()["job"]
    for _ in range(500):
        job = client.get(f"/api/jobs/{job['id']}").json()
        if job["status"] != "running":
            break
        time.sleep(0.01)
    assert job["status"] == "done", job
    assert job["done"] == job["total"], job
    return job["result"]


def make_img(path: Path, color=(255, 0, 0), size=(4, 2)):
    im = Image.new("RGB", size, (0, 0, 0))
    im.putpixel((0, 0), color)  # marker in top-left
    im.save(path)


def test_settings_default_and_db(env):
    client, aitk = env
    s = client.get("/api/settings").json()
    assert s["source"] == "default"
    assert s["datasets_root"] == str((aitk / "datasets").resolve())
    assert s["aitk_valid"]

    custom = aitk.parent / "my_datasets"
    con = sqlite3.connect(aitk / "aitk_db.db")
    con.execute("CREATE TABLE Settings (id INTEGER PRIMARY KEY, key TEXT UNIQUE, value TEXT)")
    con.execute("INSERT INTO Settings (key, value) VALUES ('DATASETS_FOLDER', ?)", (str(custom),))
    con.commit()
    con.close()
    s = client.get("/api/settings").json()
    assert s["source"] == "aitk_db"
    assert s["datasets_root"] == str(custom.resolve())


def test_crud_and_flip(env):
    client, aitk = env
    assert client.get("/api/datasets").json() == []
    assert client.post("/api/datasets", json={"name": "My Set!"}).json()["name"] == "my_set_"
    root = aitk / "datasets" / "my_set_"

    buf = (Path(__file__).parent / "_tmp.png")
    make_img(buf)
    files = [
        ("files", ("a.png", buf.read_bytes(), "image/png")),
        ("files", ("a.txt", b"a caption", "text/plain")),
        ("files", ("b.png", buf.read_bytes(), "image/png")),
    ]
    buf.unlink()
    assert client.post("/api/datasets/my_set_/upload", files=files).status_code == 200
    items = client.get("/api/datasets/my_set_/items").json()
    assert [i["path"] for i in items] == ["a.png", "b.png"]
    assert items[0]["caption"] == "a caption" and items[1]["caption"] is None

    assert client.put("/api/datasets/my_set_/caption", json={"path": "b.png", "caption": "bee"}).status_code == 200
    assert (root / "b.txt").read_text() == "bee"

    r = wait(client, client.post("/api/datasets/my_set_/flip"))
    assert sorted(r["created"]) == ["a_flip.png", "b_flip.png"]
    with Image.open(root / "a_flip.png") as im:
        assert im.getpixel((3, 0)) == (255, 0, 0) and im.getpixel((0, 0)) == (0, 0, 0)
    assert (root / "a_flip.txt").read_text() == "a caption"
    # Running again doesn't duplicate or flip flips.
    r = wait(client, client.post("/api/datasets/my_set_/flip"))
    assert r["created"] == [] and sorted(r["skipped"]) == ["a.png", "b.png"]

    r = wait(client, client.delete("/api/datasets/my_set_/flip"))
    assert sorted(r["removed"]) == ["a_flip.png", "b_flip.png"]
    assert sorted(p.name for p in root.iterdir()) == ["a.png", "a.txt", "b.png", "b.txt"]

    assert client.get("/api/datasets/my_set_/thumb", params={"path": "a.png", "size": 128}).status_code == 200
    assert client.get("/api/datasets/my_set_/file", params={"path": "../../run.py"}).status_code == 400

    assert wait(client, client.post("/api/datasets/my_set_/delete-items", json={"paths": ["a.png"]}))["deleted"] == 1
    assert not (root / "a.txt").exists()

    assert client.patch("/api/datasets/my_set_", json={"name": "renamed"}).json()["name"] == "renamed"
    assert wait(client, client.delete("/api/datasets/renamed")) is None
    assert client.get("/api/datasets").json() == []


def test_compare_and_delete_unpaired(env):
    client, aitk = env
    for name, stems in {"x": ["1", "2", "3"], "y": ["2", "3", "4", "5"]}.items():
        d = aitk / "datasets" / name
        d.mkdir(parents=True)
        for s in stems:
            make_img(d / f"{s}.jpg" if name == "y" else d / f"{s}.png")
            (d / f"{s}.txt").write_text(s)
    r = client.get("/api/compare", params={"a": "x", "b": "y"}).json()
    assert [p["key"] for p in r["paired"]] == ["2", "3"]
    assert [i["path"] for i in r["only_a"]] == ["1.png"]
    assert [i["path"] for i in r["only_b"]] == ["4.jpg", "5.jpg"]

    r = wait(client, client.post("/api/compare/delete-unpaired", json={"a": "x", "b": "y", "side": "b", "paths_b": ["4.jpg"]}))
    assert r["deleted"] == {"a": 0, "b": 1}
    r = wait(client, client.post("/api/compare/delete-unpaired", json={"a": "x", "b": "y", "side": "both"}))
    assert r["deleted"] == {"a": 1, "b": 1}
    r = client.get("/api/compare", params={"a": "x", "b": "y"}).json()
    assert len(r["paired"]) == 2 and r["only_a"] == [] and r["only_b"] == []


def test_compare_ignores_flips_and_deletes_them(env):
    client, aitk = env
    for name, stems in {"x": ["1", "2", "3"], "y": ["2", "3"]}.items():
        d = aitk / "datasets" / name
        d.mkdir(parents=True)
        for s in stems:
            make_img(d / f"{s}.png")
            (d / f"{s}.txt").write_text(s)
    # Flips: x has 1_flip/2_flip, y has an orphan flip only (4_flip).
    assert len(wait(client, client.post("/api/datasets/x/flip"))["created"]) == 3
    make_img(aitk / "datasets" / "y" / "4_flip.png")

    r = client.get("/api/compare", params={"a": "x", "b": "y"}).json()
    assert [p["key"] for p in r["paired"]] == ["2", "3"]
    assert [i["path"] for i in r["only_a"]] == ["1.png"]
    assert r["only_b"] == []

    r = wait(client, client.post("/api/compare/delete-unpaired", json={"a": "x", "b": "y", "side": "a"}))
    assert r == {"deleted": {"a": 1, "b": 0}, "flips_deleted": {"a": 1, "b": 0}}
    x = aitk / "datasets" / "x"
    assert not (x / "1_flip.png").exists() and not (x / "1_flip.txt").exists()

    r = wait(client, client.post("/api/datasets/x/delete-items", json={"paths": ["2.png"], "with_flips": True}))
    assert r == {"deleted": 1, "flips_deleted": 1}
    assert sorted(p.name for p in x.iterdir()) == ["3.png", "3.txt", "3_flip.png", "3_flip.txt"]

    # Without with_flips (dataset page) the flip stays.
    r = wait(client, client.post("/api/datasets/x/delete-items", json={"paths": ["3.png"]}))
    assert r == {"deleted": 1, "flips_deleted": 0}
    assert (x / "3_flip.png").exists()


def test_rename_dataset(env):
    client, aitk = env
    client.post("/api/datasets", json={"name": "cats"})
    client.post("/api/datasets", json={"name": "dogs"})
    make_img(aitk / "datasets" / "cats" / "a.png")
    # Case, Korean, '-' and '.' are kept; unsafe characters become '_'.
    r = client.patch("/api/datasets/cats", json={"name": "Cats-v2.고양이 / test"})
    assert r.status_code == 200 and r.json()["name"] == "Cats-v2.고양이_test"
    assert (aitk / "datasets" / "Cats-v2.고양이_test" / "a.png").is_file()
    # Case-only rename works.
    assert client.patch("/api/datasets/Cats-v2.고양이_test", json={"name": "CATS-V2.고양이_TEST"}).json()["name"] == "CATS-V2.고양이_TEST"
    assert client.patch("/api/datasets/CATS-V2.고양이_TEST", json={"name": "dogs"}).status_code == 409
    for bad in ["", "..", ".hidden", "///"]:
        assert client.patch("/api/datasets/dogs", json={"name": bad}).status_code == 400, bad
    assert client.patch("/api/datasets/nope", json={"name": "x"}).status_code == 404


def test_duplicate_dataset(env):
    client, aitk = env
    client.post("/api/datasets", json={"name": "src"})
    d = aitk / "datasets" / "src"
    make_img(d / "a.png"); (d / "a.txt").write_text("cap a")
    (d / "_controls").mkdir(); make_img(d / "_controls" / "a.png")
    (d / "_latent_cache").mkdir(); (d / "_latent_cache" / "x.safetensors").write_bytes(b"0")
    (d / ".DS_Store").write_bytes(b"0")
    wait(client, client.post("/api/datasets/src/flip"))

    assert client.get("/api/datasets/src/duplicate-name").json()["name"] == "src_copy"
    r = wait(client, client.post("/api/datasets/src/duplicate", json={"name": "src_copy"}))
    assert r == {"name": "src_copy", "count": 2, "skipped_flips": 0, "filled": 0, "resized": 0, "linked": 0}
    c = aitk / "datasets" / "src_copy"
    assert sorted(p.name for p in c.iterdir()) == ["_controls", "a.png", "a.txt", "a_flip.png", "a_flip.txt"]
    assert (c / "a.txt").read_text() == "cap a"
    assert client.get("/api/datasets/src/duplicate-name").json()["name"] == "src_copy2"

    r = wait(client, client.post("/api/datasets/src/duplicate", json={"name": "no flips", "include_flips": False}))
    assert r == {"name": "no_flips", "count": 1, "skipped_flips": 1, "filled": 0, "resized": 0, "linked": 0}
    assert sorted(p.name for p in (aitk / "datasets" / "no_flips").iterdir()) == ["_controls", "a.png", "a.txt"]

    assert client.post("/api/datasets/src/duplicate", json={"name": "src_copy"}).status_code == 409
    assert client.post("/api/datasets/nope/duplicate", json={"name": "x"}).status_code == 404
    assert not any(p.name.startswith(".") for p in (aitk / "datasets").iterdir())


def test_jobs_progress_cancel_and_lock(env, monkeypatch):
    import threading

    from app import datasets as dsmod

    client, aitk = env
    client.post("/api/datasets", json={"name": "big"})
    d = aitk / "datasets" / "big"
    for i in range(5):
        make_img(d / f"{i}.png")

    gate = threading.Event()
    real_flip = dsmod.flip_image

    def slow_flip(src, dst):
        gate.wait(5)
        real_flip(src, dst)

    monkeypatch.setattr(dsmod, "flip_image", slow_flip)
    job = client.post("/api/datasets/big/flip").json()["job"]
    assert job["status"] == "running"
    # Second job on the same dataset is refused while the first runs; rename too.
    r = client.delete("/api/datasets/big/flip")
    assert r.status_code == 409 and "진행 중" in r.json()["detail"]
    assert client.patch("/api/datasets/big", json={"name": "other"}).status_code == 409
    assert [j["id"] for j in client.get("/api/jobs", params={"active": True}).json()] == [job["id"]]
    j = client.get(f"/api/jobs/{job['id']}").json()
    assert j["total"] == 5 and j["current"] == "0.png"

    client.post(f"/api/jobs/{job['id']}/cancel")
    gate.set()
    import time
    for _ in range(300):
        j = client.get(f"/api/jobs/{job['id']}").json()
        if j["status"] != "running":
            break
        time.sleep(0.01)
    assert j["status"] == "cancelled" and j["done"] < 5
    assert client.get("/api/jobs", params={"active": True}).json() == []


def test_delete_with_flips_both_directions(env):
    client, aitk = env
    client.post("/api/datasets", json={"name": "fl"})
    d = aitk / "datasets" / "fl"
    for n in "abc":
        make_img(d / f"{n}.png"); (d / f"{n}.txt").write_text(n)
    wait(client, client.post("/api/datasets/fl/flip"))

    # original -> its flip goes too
    r = wait(client, client.post("/api/datasets/fl/delete-items", json={"paths": ["a.png"], "with_flips": True}))
    assert r == {"deleted": 1, "flips_deleted": 1}
    # flip -> its original goes too
    r = wait(client, client.post("/api/datasets/fl/delete-items", json={"paths": ["b_flip.png"], "with_flips": True}))
    assert r == {"deleted": 1, "flips_deleted": 1}
    # selecting both of a pair is not double counted
    r = wait(client, client.post("/api/datasets/fl/delete-items", json={"paths": ["c.png", "c_flip.png"], "with_flips": True}))
    assert r == {"deleted": 2, "flips_deleted": 0}
    assert list(d.iterdir()) == []


def test_list_is_names_only_and_stats(env):
    client, aitk = env
    d = aitk / "datasets" / "st"
    (d / "sub").mkdir(parents=True)
    (d / "_latent_cache").mkdir()
    for n in ["a", "b", "sub/c"]:
        make_img(d / f"{n}.png")
    (d / "a.txt").write_text("x")
    (d / "sub" / "c.txt").write_text("x")
    make_img(d / "a_flip.png")
    make_img(d / "_latent_cache" / "ignored.png")
    (aitk / "datasets" / "empty").mkdir()
    assert client.get("/api/datasets").json() == [{"name": "empty"}, {"name": "st"}]
    assert client.get("/api/datasets/st/stats").json() == {
        "name": "st", "count": 4, "flip_count": 1, "caption_count": 2,
    }
    assert client.get("/api/datasets/empty/stats").json()["count"] == 0
    assert client.get("/api/datasets/nope/stats").status_code == 404


def test_rle_matches_pycocotools():
    import numpy as np
    from pycocotools import mask as cocomask

    from app.sam import encode_mask

    rng = np.random.default_rng(0)
    for shape in [(1, 1), (7, 5), (64, 48), (300, 211)]:
        for p in (0.0, 0.05, 0.5, 1.0):
            m = rng.random(shape) < p
            ref = cocomask.encode(np.asfortranarray(m.astype(np.uint8)))
            ours = encode_mask(m)
            assert ours["counts"] == ref["counts"].decode(), (shape, p)
            assert ours["size"] == list(ref["size"])
            assert (cocomask.decode({"size": ours["size"], "counts": ours["counts"].encode()}) == m).all()


def test_convert_birefnet_to_sam(env):
    import json

    import numpy as np
    from pycocotools import mask as cocomask

    client, aitk = env
    d = aitk / "datasets" / "bire"
    (d / "im").mkdir(parents=True)
    (d / "gt").mkdir()
    # a: two blobs, soft edge; b: png image + mask of a different size; c: empty mask; d: no mask
    Image.new("RGB", (40, 30), "blue").save(d / "im" / "a.jpg")
    m = np.zeros((30, 40), np.uint8); m[5:15, 5:15] = 255; m[20:28, 25:38] = 200; m[0, 0] = 100
    Image.fromarray(m).save(d / "gt" / "a.png")
    Image.new("RGBA", (20, 20), (0, 255, 0, 255)).save(d / "im" / "b.png")
    mb = np.zeros((10, 10), np.uint8); mb[2:8, 2:8] = 255
    Image.fromarray(mb).save(d / "gt" / "b.png")
    Image.new("RGB", (10, 10)).save(d / "im" / "c.jpg")
    Image.new("L", (10, 10), 0).save(d / "gt" / "c.png")
    Image.new("RGB", (10, 10)).save(d / "im" / "d.jpg")

    pv = client.post("/api/convert/sam/preview", json={"image_dataset": "bire"}).json()
    assert pv["pairs"] == 3 and pv["images_without_mask"] == 1 and pv["suggested_output"] == "bire_sam"

    r = wait(client, client.post("/api/convert/sam", json={"image_dataset": "bire", "output": "bire_sam", "split": True, "min_area": 4}))
    assert r["written"] == 2 and r["empty_skipped"] == 1 and r["resized_masks"] == 1 and r["converted_to_jpg"] == 1
    out = aitk / "datasets" / "bire_sam"
    assert sorted(p.name for p in out.iterdir()) == ["a.jpg", "a.json", "b.jpg", "b.json"]

    ja = json.loads((out / "a.json").read_text())
    assert ja["image"] == {"image_id": 1, "width": 40, "height": 30, "file_name": "a.jpg"}
    anns = ja["annotations"]
    assert len(anns) == 2  # two blobs, the 1px 100-gray speck is below the threshold
    assert sorted(a["bbox"] for a in anns) == [[5.0, 5.0, 10.0, 10.0], [25.0, 20.0, 13.0, 8.0]]
    for a in anns:
        dm = cocomask.decode({"size": a["segmentation"]["size"], "counts": a["segmentation"]["counts"].encode()})
        assert dm.sum() == a["area"]
        x, y = a["point_coords"][0]
        assert dm[int(y), int(x)] == 1  # prompt point lies inside the object
    jb = json.loads((out / "b.json").read_text())
    assert jb["image"]["width"] == 20 and jb["annotations"][0]["bbox"] == [4.0, 4.0, 12.0, 12.0]

    # whole-mask mode -> one annotation; existing output name refused
    r = wait(client, client.post("/api/convert/sam", json={"image_dataset": "bire", "output": "bire_sam2"}))
    assert json.loads((aitk / "datasets" / "bire_sam2" / "a.json").read_text())["annotations"].__len__() == 1
    assert client.post("/api/convert/sam", json={"image_dataset": "bire", "output": "bire_sam"}).status_code == 409
    assert client.post("/api/convert/sam/preview", json={"image_dataset": "bire", "mask_dir": "nope"}).status_code == 400


def test_save_overlay(env):
    client, aitk = env
    a, b = aitk / "datasets" / "oa", aitk / "datasets" / "ob"
    (a / "sub").mkdir(parents=True); (b / "sub").mkdir(parents=True)
    Image.new("RGB", (4, 2), (200, 0, 0)).save(a / "p1.jpg"); (a / "p1.txt").write_text("cap a")
    Image.new("RGB", (2, 1), (0, 0, 200)).save(b / "p1.png"); (b / "p1.txt").write_text("cap b")  # smaller -> stretched
    Image.new("RGB", (4, 4), (0, 200, 0)).save(a / "sub" / "p2.png")
    Image.new("RGBA", (2, 4), (255, 255, 255, 255)).save(b / "sub" / "p2.png")  # tall -> contain: centred column
    Image.new("RGB", (4, 4)).save(a / "only_a.png")

    r = wait(client, client.post("/api/compare/save-overlay", json={
        "a": "oa", "b": "ob", "name": "mix", "opacity": 0.5, "stretch": True, "captions": "b"}))
    assert r == {"name": "mix", "written": 2, "skipped_non_image": 0}
    m = aitk / "datasets" / "mix"
    assert sorted(p.relative_to(m).as_posix() for p in m.rglob("*") if p.is_file()) == ["p1.jpg", "p1.txt", "sub/p2.png"]
    assert (m / "p1.txt").read_text() == "cap b"
    with Image.open(m / "p1.jpg") as im:
        assert im.size == (4, 2)
        r_, g_, b_ = im.getpixel((1, 1))
        assert abs(r_ - 100) < 8 and abs(b_ - 100) < 8  # 50/50 of red and blue

    # contain (no stretch), A captions, only selected key
    r = wait(client, client.post("/api/compare/save-overlay", json={
        "a": "oa", "b": "ob", "name": "mix2", "opacity": 1.0, "stretch": False, "captions": "none", "keys": ["sub/p2"]}))
    assert r["written"] == 1
    with Image.open(aitk / "datasets" / "mix2" / "sub" / "p2.png") as im:
        assert im.getpixel((0, 0)) == (0, 200, 0)  # outside B's centred box: A shows
        assert im.getpixel((2, 2)) == (255, 255, 255)  # inside: B at full opacity
    assert not (aitk / "datasets" / "mix2" / "sub" / "p2.txt").exists()

    assert client.post("/api/compare/save-overlay", json={"a": "oa", "b": "ob", "name": "mix", "opacity": 0.5}).status_code == 409

    # blend modes: multiply / screen of A (200,0,0) and B (0,0,200), full opacity
    r = wait(client, client.post("/api/compare/save-overlay", json={
        "a": "oa", "b": "ob", "name": "mul", "opacity": 1.0, "blend": "multiply", "keys": ["p1"]}))
    with Image.open(aitk / "datasets" / "mul" / "p1.jpg") as im:
        assert all(v < 6 for v in im.getpixel((1, 1)))  # red x blue = black
    r = wait(client, client.post("/api/compare/save-overlay", json={
        "a": "oa", "b": "ob", "name": "scr", "opacity": 0.5, "blend": "screen", "keys": ["p1"]}))
    with Image.open(aitk / "datasets" / "scr" / "p1.jpg") as im:
        r_, g_, b_ = im.getpixel((1, 1))
        assert abs(r_ - 200) < 6 and g_ < 6 and abs(b_ - 100) < 6  # screen = (200,0,200), half over A
    assert client.post("/api/compare/save-overlay", json={
        "a": "oa", "b": "ob", "name": "bad", "opacity": 1, "blend": "nope"}).status_code == 422


def test_blend_colors_match_spec():
    import numpy as np
    from app.overlay import blend_colors
    cb = np.array([[[0.2, 0.5, 0.9]]])
    cs = np.array([[[0.6, 0.3, 0.1]]])
    assert np.allclose(blend_colors("multiply", cb, cs), cb * cs)
    assert np.allclose(blend_colors("overlay", cb, cs), [[[0.24, 0.3, 0.82]]])
    assert np.allclose(blend_colors("difference", cb, cs), [[[0.4, 0.2, 0.8]]])
    for m in ("hue", "saturation", "color", "luminosity", "soft-light", "color-dodge", "color-burn"):
        out = blend_colors(m, cb, cs)
        assert out.shape == cb.shape and np.all(out >= -1e-9) and np.all(out <= 1 + 1e-9)
    # luminosity keeps the backdrop's colour with the source's luminance
    lum = lambda c: c[..., 0] * 0.3 + c[..., 1] * 0.59 + c[..., 2] * 0.11  # noqa: E731
    assert np.allclose(lum(blend_colors("luminosity", cb, cs)), lum(cs))


def test_dataset_zip(env):
    import io
    import zipfile
    client, aitk = env
    d = aitk / "datasets" / "zipme"
    (d / "sub").mkdir(parents=True)
    make_img(d / "a.png"); (d / "a.txt").write_text("cap")
    make_img(d / "sub" / "b.jpg")
    (d / ".hidden").write_text("x")
    r = client.get("/api/datasets/zipme/zip")
    assert r.status_code == 200 and r.headers["content-type"] == "application/zip"
    assert "zipme.zip" in r.headers["content-disposition"]
    zf = zipfile.ZipFile(io.BytesIO(r.content))
    assert sorted(zf.namelist()) == ["zipme/a.png", "zipme/a.txt", "zipme/sub/b.jpg"]
    assert zf.read("zipme/a.txt") == b"cap"
    make_img(d / "a_3.png"); (d / "a_3.txt").write_text("cap3"); make_img(d / "a_10.png")
    zf = zipfile.ZipFile(io.BytesIO(client.get("/api/datasets/zipme/zip").content))
    assert "zipme/a_3.png" in zf.namelist()
    zf = zipfile.ZipFile(io.BytesIO(client.get("/api/datasets/zipme/zip", params={"skip_numbered": True}).content))
    assert sorted(zf.namelist()) == ["zipme/a.png", "zipme/a.txt", "zipme/a_10.png", "zipme/sub/b.jpg"]
    assert client.get("/api/datasets/nope/zip").status_code == 404


def test_compare_zip(env):
    import io
    import zipfile
    client, aitk = env
    a, b = aitk / "datasets" / "za", aitk / "datasets" / "zb"
    (a / "s").mkdir(parents=True); b.mkdir(parents=True)
    make_img(a / "s" / "p.png"); (a / "s" / "p.txt").write_text("ca"); make_img(a / "q.png")
    make_img(b / "p.jpg")
    r = client.post("/api/compare/zip", json={"a": "za", "b": "zb", "paths_a": ["s/p.png"], "paths_b": ["p.jpg"], "filename": "za__zb_paired"})
    assert r.status_code == 200 and r.json()["count"] == 2
    d = client.get(r.json()["url"])
    assert d.status_code == 200 and "za__zb_paired.zip" in d.headers["content-disposition"]
    assert sorted(zipfile.ZipFile(io.BytesIO(d.content)).namelist()) == ["za/s/p.png", "za/s/p.txt", "zb/p.jpg"]
    assert client.get(r.json()["url"]).status_code == 404  # one-time
    assert client.post("/api/compare/zip", json={"a": "za", "b": "zb", "paths_a": ["../zb/p.jpg"]}).status_code == 400
    assert client.post("/api/compare/zip", json={"a": "za", "b": "zb"}).status_code == 400


def test_file_download(env):
    client, aitk = env
    d = aitk / "datasets" / "dl"
    d.mkdir(parents=True)
    make_img(d / "집_01.png")
    r = client.get("/api/datasets/dl/file", params={"path": "집_01.png"})
    assert r.status_code == 200 and "attachment" not in r.headers.get("content-disposition", "")
    r = client.get("/api/datasets/dl/file", params={"path": "집_01.png", "download": True})
    cd = r.headers["content-disposition"]
    assert r.status_code == 200 and cd.startswith("attachment") and "%EC%A7%91_01.png" in cd


def test_duplicate_fill_transparency(env):
    client, aitk = env
    d = aitk / "datasets" / "tp"
    d.mkdir(parents=True)
    im = Image.new("RGBA", (4, 2), (0, 0, 0, 0))
    im.putpixel((0, 0), (255, 0, 0, 255))  # opaque red
    im.putpixel((1, 0), (255, 0, 0, 128))  # half-transparent red
    im.save(d / "a.png")
    im.save(d / "w.webp", lossless=True)
    Image.new("RGB", (4, 2), (1, 2, 3)).save(d / "j.jpg")  # no alpha: copied as-is
    Image.new("RGBA", (4, 2), (5, 5, 5, 255)).save(d / "o.png")  # alpha but fully opaque: copied
    (d / "a.txt").write_text("cap")

    r = wait(client, client.post("/api/datasets/tp/duplicate", json={"name": "tp_bg", "fill_color": "#0000ff"}))
    assert r["filled"] == 2 and r["count"] == 4
    out = aitk / "datasets" / "tp_bg"
    with Image.open(out / "a.png") as m:
        assert m.mode == "RGB" and m.getpixel((0, 0)) == (255, 0, 0) and m.getpixel((3, 1)) == (0, 0, 255)
        r_, _, b_ = m.getpixel((1, 0))
        assert abs(r_ - 128) <= 2 and abs(b_ - 127) <= 2  # blended
    with Image.open(out / "w.webp") as m:
        assert m.mode == "RGB" and m.getpixel((3, 1))[2] > 240
    assert (out / "j.jpg").read_bytes() == (d / "j.jpg").read_bytes()
    assert (out / "o.png").read_bytes() == (d / "o.png").read_bytes()
    assert (out / "a.txt").read_text() == "cap"
    with Image.open(d / "a.png") as m:
        assert m.mode == "RGBA"  # source untouched

    assert client.post("/api/datasets/tp/duplicate", json={"name": "tp_x", "fill_color": "blue"}).status_code == 400


def test_duplicate_resize(env):
    client, aitk = env
    d = aitk / "datasets" / "big"
    d.mkdir(parents=True)
    Image.new("RGB", (2000, 1000), (10, 20, 30)).save(d / "wide.jpg", quality=90)
    Image.new("RGBA", (400, 800), (0, 0, 0, 0)).save(d / "tall.png")
    Image.new("RGB", (300, 200)).save(d / "small.png")
    m = Image.new("L", (100, 100), 0)
    m.paste(255, (0, 0, 50, 100))
    m.save(d / "mask.png")
    (d / "wide.txt").write_text("cap")
    (d / "clip.mp4").write_bytes(b"not really a video")
    size = lambda ds, n: Image.open(aitk / "datasets" / ds / n).size  # noqa: E731

    r = wait(client, client.post("/api/datasets/big/duplicate", json={"name": "big_1024", "resize": {"mode": "long_side", "long_side": 1024}}))
    assert r["resized"] == 1  # only wide.jpg is bigger than 1024; no upscaling
    assert size("big_1024", "wide.jpg") == (1024, 512) and size("big_1024", "tall.png") == (400, 800)
    assert size("big_1024", "small.png") == (300, 200)
    out = aitk / "datasets" / "big_1024"
    assert (out / "wide.txt").read_text() == "cap" and (out / "clip.mp4").read_bytes() == b"not really a video"
    assert Image.open(out / "wide.jpg").format == "JPEG"

    r = wait(client, client.post("/api/datasets/big/duplicate", json={"name": "big_half", "resize": {"mode": "scale", "scale": 50}}))
    assert r["resized"] == 4 and size("big_half", "tall.png") == (200, 400) and size("big_half", "small.png") == (150, 100)
    with Image.open(aitk / "datasets" / "big_half" / "tall.png") as t:
        assert t.mode == "RGBA"  # transparency kept

    # upscaling allowed + exact size + nearest keeps a mask binary
    r = wait(client, client.post("/api/datasets/big/duplicate", json={
        "name": "big_exact", "resize": {"mode": "exact", "width": 64, "height": 32, "resample": "nearest"}}))
    assert size("big_exact", "mask.png") == (64, 32) and size("big_exact", "small.png") == (64, 32)
    assert set(Image.open(aitk / "datasets" / "big_exact" / "mask.png").getdata()) == {0, 255}
    r = wait(client, client.post("/api/datasets/big/duplicate", json={
        "name": "big_up", "resize": {"mode": "long_side", "long_side": 600, "no_upscale": False}}))
    assert size("big_up", "small.png") == (600, 400)

    # fill + resize together
    r = wait(client, client.post("/api/datasets/big/duplicate", json={
        "name": "big_fill", "fill_color": "#ffffff", "resize": {"mode": "scale", "scale": 25}}))
    with Image.open(aitk / "datasets" / "big_fill" / "tall.png") as t:
        assert t.size == (100, 200) and t.mode == "RGB" and t.getpixel((5, 5)) == (255, 255, 255)

    bad = client.post("/api/datasets/big/duplicate", json={"name": "big_bad", "resize": {"mode": "long_side", "long_side": 0}})
    assert bad.status_code == 400 and not (aitk / "datasets" / "big_bad").exists()


def test_duplicate_selected_items(env):
    client, aitk = env
    d = aitk / "datasets" / "sel"
    (d / "sub").mkdir(parents=True)
    for n in ["a.png", "a_flip.png", "b.png", "sub/c.jpg", "d.png"]:
        Image.new("RGB" if n.endswith(".jpg") else "RGBA", (4, 4)).save(d / n)
    (d / "a.txt").write_text("cap a")
    (d / "a_flip.txt").write_text("cap a flip")
    (d / "sub" / "c.txt").write_text("cap c")

    r = wait(client, client.post("/api/datasets/sel/duplicate", json={"name": "sel_pick", "paths": ["a.png", "sub/c.jpg"]}))
    assert r["count"] == 3 and r["linked"] == 1  # a_flip.png came along
    out = aitk / "datasets" / "sel_pick"
    assert sorted(p.relative_to(out).as_posix() for p in out.rglob("*") if p.is_file()) == [
        "a.png", "a.txt", "a_flip.png", "a_flip.txt", "sub/c.jpg", "sub/c.txt"]

    r = wait(client, client.post("/api/datasets/sel/duplicate", json={
        "name": "sel_only", "paths": ["a.png", "b.png"], "include_flips": False, "fill_color": "#ffffff"}))
    assert r["count"] == 2 and r["linked"] == 0 and r["filled"] == 2
    assert sorted(p.name for p in (aitk / "datasets" / "sel_only").iterdir()) == ["a.png", "a.txt", "b.png"]

    bad = client.post("/api/datasets/sel/duplicate", json={"name": "sel_bad", "paths": ["nope.png"]})
    assert bad.status_code == 404
    assert client.post("/api/datasets/sel/duplicate", json={"name": "sel_bad", "paths": []}).status_code == 400
    assert not (aitk / "datasets" / "sel_bad").exists()


def test_duplicate_resize_exact_fit(env):
    client, aitk = env
    d = aitk / "datasets" / "fit"
    d.mkdir(parents=True)
    img = Image.new("RGB", (200, 100), (255, 0, 0))
    img.paste((0, 0, 255), (0, 0, 50, 100))  # blue left quarter
    img.save(d / "wide.png")
    img.save(d / "wide.jpg", quality=95)
    Image.new("L", (100, 50), 255).save(d / "mask.png")
    Image.new("RGB", (64, 64), (0, 255, 0)).save(d / "square.png")
    body = lambda n, **kw: {"name": n, "resize": {"mode": "exact", "width": 100, "height": 100, **kw}}  # noqa: E731
    opened = lambda ds, n: Image.open(aitk / "datasets" / ds / n)  # noqa: E731

    # pad, transparent: image centred 100x50, top/bottom transparent; JPEG (no alpha) gets white
    r = wait(client, client.post("/api/datasets/fit/duplicate", json=body("fit_pad", fit="pad")))
    assert r["resized"] == 4
    with opened("fit_pad", "wide.png") as t:
        assert t.size == (100, 100) and t.mode == "RGBA"
        assert t.getpixel((50, 5))[3] == 0 and t.getpixel((80, 50)) == (255, 0, 0, 255) and t.getpixel((10, 50))[:3] == (0, 0, 255)
    with opened("fit_pad", "wide.jpg") as t:
        assert t.size == (100, 100) and all(abs(a - 255) < 8 for a in t.getpixel((50, 5)))
    with opened("fit_pad", "square.png") as t:
        assert t.mode == "RGB" and t.getpixel((0, 0)) == (0, 255, 0)  # same ratio: plain resize

    # pad, colour: black keeps a grayscale mask grayscale
    wait(client, client.post("/api/datasets/fit/duplicate", json=body("fit_black", fit="pad", pad_color="#000000")))
    with opened("fit_black", "mask.png") as t:
        assert t.mode == "L" and t.getpixel((50, 5)) == 0 and t.getpixel((50, 50)) == 255
    with opened("fit_black", "wide.png") as t:
        assert t.mode == "RGB" and t.getpixel((50, 5)) == (0, 0, 0)
    wait(client, client.post("/api/datasets/fit/duplicate", json=body("fit_col", fit="pad", pad_color="#00ff00")))
    with opened("fit_col", "mask.png") as t:
        assert t.mode == "RGB" and t.getpixel((50, 5)) == (0, 255, 0)

    # crop: centre 100x100 of the 200x100 image -> the blue quarter is cut off
    wait(client, client.post("/api/datasets/fit/duplicate", json=body("fit_crop", fit="crop")))
    with opened("fit_crop", "wide.png") as t:
        assert t.size == (100, 100) and t.getpixel((2, 50)) == (255, 0, 0) and t.getpixel((50, 2)) == (255, 0, 0)

    # stretch (default)
    wait(client, client.post("/api/datasets/fit/duplicate", json=body("fit_st")))
    with opened("fit_st", "wide.png") as t:
        assert t.size == (100, 100) and t.getpixel((10, 50))[:3] == (0, 0, 255)

    # pad transparent + fill colour: the pad is filled too
    wait(client, client.post("/api/datasets/fit/duplicate", json={**body("fit_fill", fit="pad"), "fill_color": "#ffffff"}))
    with opened("fit_fill", "wide.png") as t:
        assert t.mode == "RGB" and t.getpixel((50, 5)) == (255, 255, 255)

    bad = client.post("/api/datasets/fit/duplicate", json=body("fit_bad", fit="pad", pad_color="red"))
    assert bad.status_code in (400, 422) and not (aitk / "datasets" / "fit_bad").exists()
