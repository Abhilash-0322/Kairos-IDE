#!/usr/bin/env python3
"""Build every Kairos icon from apps/desktop/src-tauri/icons/logo.png.

To change the logo, replace logo.png (square, opaque, flat background) and run
`python3 apps/desktop/scripts/make-icons.py` on a Mac (iconutil) with Pillow.
The results are committed, so builds never run this. Raise CACHE in
apps/remote-web/public/sw.js too, so installed web apps fetch the new icons.
"""
import base64
import io
import subprocess
import tempfile
from pathlib import Path

from PIL import Image, ImageDraw, ImageFilter

DESKTOP = Path(__file__).resolve().parents[1]
ICONS = DESKTOP / "src-tauri/icons"
IOS = DESKTOP / "src-tauri/gen/apple/Assets.xcassets/AppIcon.appiconset"
WEB = DESKTOP.parent / "remote-web/public/icons"
PHONE = DESKTOP / "mobile-public"

logo = Image.open(ICONS / "logo.png").convert("RGB")


def square(size):
    """Full-bleed and opaque: iOS cuts its own corners and rejects alpha."""
    return logo.resize((size, size), Image.LANCZOS)


def rounded(size, radius=0.2237):
    """The logo with transparent rounded corners, edge to edge."""
    mask = Image.new("L", (size * 4, size * 4), 0)
    ImageDraw.Draw(mask).rounded_rectangle((0, 0, size * 4 - 1, size * 4 - 1), radius * size * 4, fill=255)
    out = square(size).convert("RGBA")
    out.putalpha(mask.resize((size, size), Image.LANCZOS))
    return out


def mac_tile():
    """Apple's macOS grid: an 824 px tile on a 1024 px canvas, with a soft shadow."""
    tile = rounded(824)
    shadow = Image.new("L", (1024, 1024), 0)
    shadow.paste(tile.getchannel("A").point(lambda a: a * 3 // 10), (100, 110))
    canvas = Image.new("RGBA", (1024, 1024), (0, 0, 0, 0))
    canvas.putalpha(shadow.filter(ImageFilter.GaussianBlur(10)))
    canvas.alpha_composite(tile, (100, 100))
    return canvas


def maskable(size):
    """Android may crop to the central 80% circle, so the art shrinks inside it."""
    out = Image.new("RGB", (size, size), logo.getpixel((0, 0)))
    inner = round(size * 0.78)
    out.paste(square(inner), ((size - inner) // 2,) * 2)
    return out


def save(image, path):
    image.save(path, optimize=True)


master = mac_tile()
mac = lambda size: master.resize((size, size), Image.LANCZOS)
save(master, ICONS / "master.png")
for name, size in {"32x32": 32, "128x128": 128, "128x128@2x": 256, "icon": 512}.items():
    save(mac(size), ICONS / f"{name}.png")
master.save(ICONS / "icon.ico", sizes=[(s, s) for s in (16, 24, 32, 48, 64, 256)])
with tempfile.TemporaryDirectory() as tmp:
    iconset = Path(tmp) / "icon.iconset"
    iconset.mkdir()
    for size in (16, 32, 128, 256, 512):
        save(mac(size), iconset / f"icon_{size}x{size}.png")
        save(mac(size * 2), iconset / f"icon_{size}x{size}@2x.png")
    subprocess.run(["iconutil", "-c", "icns", iconset, "-o", ICONS / "icon.icns"], check=True)

for path in IOS.glob("*.png"):
    save(square(Image.open(path).width), path)

for folder in (WEB, PHONE):
    save(rounded(192), folder / "icon-192.png")
    save(rounded(512), folder / "icon-512.png")
    save(square(180), folder / "apple-touch-icon.png")
save(maskable(512), WEB / "icon-maskable-512.png")
png = io.BytesIO()
rounded(256).save(png, "PNG", optimize=True)
(WEB / "icon.svg").write_text(
    '<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 512 512">\n'
    f'  <image width="512" height="512" href="data:image/png;base64,{base64.b64encode(png.getvalue()).decode()}"/>\n'
    "</svg>\n"
)
save(rounded(128), DESKTOP / "src/renderer/walkthrough/logo.png")
