import io

from PIL import Image, ImageDraw

from .test_api import env, wait  # noqa: F401

PALETTE = ["#ffffff", "#b9b543", "#666666"]


def test_color_audit(env):
    client, aitk = env
    d = aitk / "datasets" / "pal"
    d.mkdir(parents=True)
    ok = Image.new("RGB", (10, 10), "#ffffff")
    ImageDraw.Draw(ok).rectangle((0, 0, 4, 9), fill="#b9b543")
    ok.save(d / "ok.png")
    near = ok.copy(); near.putpixel((0, 0), (0xbb, 0xb3, 0x45)); near.save(d / "near.png")  # within tolerance
    bad = ok.copy()
    for x in range(10):
        bad.putpixel((x, 9), (255, 0, 0))  # 10 red px = 10%
    bad.putpixel((9, 0), (0, 0, 255))  # 1 blue px
    bad.save(d / "bad.png")
    tp = Image.new("RGBA", (10, 10), (255, 0, 0, 0))  # red but fully transparent
    ImageDraw.Draw(tp).rectangle((0, 0, 9, 4), fill=(102, 102, 102, 255))
    tp.save(d / "tp.png")
    (d / "x.txt").write_text("not an image")

    run = lambda **kw: wait(client, client.post("/api/datasets/pal/color-audit", json={  # noqa: E731
        "paths": ["ok.png", "near.png", "bad.png", "tp.png", "x.txt"], "colors": PALETTE, **kw}))
    r = run()
    assert r["checked"] == 4 and r["skipped"] == 1
    assert [f["path"] for f in r["flagged"]] == ["bad.png"]
    f = r["flagged"][0]
    assert f["out_px"] == 11 and f["checked_px"] == 100 and f["ratio"] == 11.0
    assert f["top"] == [{"color": "#ff0000", "count": 10}, {"color": "#0000ff", "count": 1}]

    # exact match flags the slightly-off pixel; counting transparent pixels flags tp.png
    assert {f["path"] for f in run(tolerance=0)["flagged"]} == {"bad.png", "near.png"}
    r = run(ignore_transparent=False)
    assert {f["path"] for f in r["flagged"]} == {"bad.png", "tp.png"}
    # allowed ratio: 11% is not above 20%
    assert run(max_ratio=20)["flagged"] == []

    res = client.post("/api/datasets/pal/color-audit/preview", json={"path": "bad.png", "colors": PALETTE})
    assert res.status_code == 200 and res.headers["x-out-px"] == "11"
    with Image.open(io.BytesIO(res.content)) as p:
        assert p.size[0] == 2 * p.size[1]
    assert client.post("/api/datasets/pal/color-audit", json={"paths": ["ok.png"], "colors": []}).status_code == 400
    assert client.post("/api/datasets/pal/color-audit", json={"paths": ["ok.png"], "colors": ["red"]}).status_code == 400
