"""Generate iOS launch images (apple-touch-startup-image) matching Expanding Beam M BrandMark.

Each image is the app background (#141211) with the 72pt BrandMark centred —
the same mark, size and position as the boot screen in index.html, so
launch -> boot -> app is one continuous picture instead of a blank flash.

usage (from the repo root):
    python scripts/make_splash.py frontend/public/splash
"""
import os
import sys
from pathlib import Path
from PIL import Image

sys.path.insert(0, str(Path(__file__).resolve().parent))
from generate_pwa_icons import _find_browser, _render_master, build_svg  # noqa: E402

BG = (0x14, 0x12, 0x11)
MARK_PT = 72  # logo edge in CSS points; must match index.html / App.tsx

# (points wide, points high, device pixel ratio, name)
DEVICES = [
    (440, 956, 3, "iphone-6.9"),  # 16 / 17 Pro Max
    (420, 912, 3, "iphone-air"),
    (402, 874, 3, "iphone-6.3"),  # 16 Pro, 17, 17 Pro
    (430, 932, 3, "iphone-6.7"),  # 14 Pro Max, 15 Plus / Pro Max, 16 Plus
    (393, 852, 3, "iphone-6.1-pro"),  # 14 Pro, 15, 15 Pro, 16
    (428, 926, 3, "iphone-6.7-12"),  # 12 / 13 Pro Max, 14 Plus
    (390, 844, 3, "iphone-6.1"),  # 12, 13, 14, 16e
    (375, 812, 3, "iphone-5.8"),  # X, XS, 11 Pro, 12 / 13 mini
    (414, 896, 3, "iphone-6.5"),  # XS Max, 11 Pro Max
    (414, 896, 2, "iphone-6.1-lcd"),  # XR, 11
    (414, 736, 3, "iphone-5.5"),  # 8 Plus
    (375, 667, 2, "iphone-4.7"),  # SE 2/3, 8
    (1024, 1366, 2, "ipad-12.9"),
    (834, 1194, 2, "ipad-11"),
    (820, 1180, 2, "ipad-10.9"),
    (810, 1080, 2, "ipad-10.2"),
    (744, 1133, 2, "ipad-mini"),
]


def main():
    out = sys.argv[1] if len(sys.argv) > 1 else "frontend/public/splash"
    os.makedirs(out, exist_ok=True)
    browser = _find_browser()
    master = _render_master(browser, build_svg(squircle=True, maskable=False), 512)

    marks: dict[int, Image.Image] = {}
    links = []
    for w, h, dpr, name in DEVICES:
        px = MARK_PT * dpr
        if px not in marks:
            marks[px] = master.resize((px, px), Image.Resampling.LANCZOS)
        canvas = Image.new("RGB", (w * dpr, h * dpr), BG)
        mark = marks[px]
        left = (w * dpr - px) // 2
        top = (h * dpr - px) // 2
        canvas.paste(mark, (left, top), mark)

        filename = f"{name}.png"
        filepath = os.path.join(out, filename)
        canvas.save(filepath, "PNG", optimize=True)
        size = os.path.getsize(filepath)
        print(f"  {filename}: {w * dpr}x{h * dpr}, {size // 1024} KB", file=sys.stderr)
        links.append(
            f'    <link rel="apple-touch-startup-image" href="%BASE_URL%splash/{filename}" '
            f'media="(device-width: {w}px) and (device-height: {h}px) and '
            f'(-webkit-device-pixel-ratio: {dpr}) and (orientation: portrait)" />'
        )
    print("\n".join(links))


if __name__ == "__main__":
    main()
