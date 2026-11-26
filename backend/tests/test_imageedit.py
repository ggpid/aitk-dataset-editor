import io

from PIL import Image

from tests.test_api import env  # noqa: F401  (fixture)


def png(img):
    b = io.BytesIO()
    img.save(b, format="PNG")
    return b.getvalue()


def post(client, ds, path, img, **form):
    data = {"path": path, **{k: str(v).lower() if isinstance(v, bool) else v for k, v in form.items()}}
    return client.post(f"/api/datasets/{ds}/edit-image", data=data, files={"file": ("e.png", png(img), "image/png")})


def test_edit_overwrite_and_flip(env):  # noqa: F811
    client, aitk = env
    d = aitk / "datasets" / "ed"
    d.mkdir(parents=True)
    Image.new("RGB", (40, 20), (255, 0, 0)).save(d / "a.jpg")
    Image.new("RGB", (40, 20), (255, 0, 0)).save(d / "a_flip.jpg")
    (d / "a.txt").write_text("cap")
    edited = Image.new("RGBA", (20, 40), (0, 0, 255, 255))
    edited.paste((0, 255, 0, 255), (0, 0, 5, 40))  # green stripe on the left
    r = post(client, "ed", "a.jpg", edited)
    assert r.status_code == 200, r.text
    assert r.json()["flip_updated"] and r.json()["item"]["path"] == "a.jpg"
    with Image.open(d / "a.jpg") as a, Image.open(d / "a_flip.jpg") as f:
        assert a.format == "JPEG" and a.size == (20, 40)
        assert a.getpixel((1, 20))[1] > 200 and f.getpixel((18, 20))[1] > 200  # mirrored

    # transparency in a JPEG is flattened onto white
    r = post(client, "ed", "a.jpg", Image.new("RGBA", (10, 10), (0, 0, 0, 0)), update_flip=False)
    with Image.open(d / "a.jpg") as a:
        assert min(a.getpixel((5, 5))) > 245
    with Image.open(d / "a_flip.jpg") as f:
        assert f.size == (20, 40)  # untouched


def test_edit_png_save_as(env):  # noqa: F811
    client, aitk = env
    d = aitk / "datasets" / "ed2"
    d.mkdir(parents=True)
    Image.new("RGBA", (8, 8), (255, 0, 0, 128)).save(d / "m.png")
    (d / "m.txt").write_text("hello")
    img = Image.new("RGBA", (8, 8), (0, 0, 0, 0))
    img.putpixel((1, 1), (10, 20, 30, 255))
    r = post(client, "ed2", "m.png", img, save_as="m_edit")
    assert r.status_code == 200, r.text
    assert r.json()["item"]["path"] == "m_edit.png"
    with Image.open(d / "m_edit.png") as m:
        assert m.mode == "RGBA" and m.getpixel((0, 0))[3] == 0 and m.getpixel((1, 1)) == (10, 20, 30, 255)
    assert (d / "m_edit.txt").read_text() == "hello"
    assert Image.open(d / "m.png").getpixel((0, 0)) == (255, 0, 0, 128)  # original kept
    assert post(client, "ed2", "m.png", img, save_as="m_edit.png").status_code == 409
    (d / "v.gif").write_bytes(png(img))
    assert post(client, "ed2", "v.gif", img).status_code == 400
