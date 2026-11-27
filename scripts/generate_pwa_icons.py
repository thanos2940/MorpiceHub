"""Generate high-resolution PWA icons for MorpiceHub (Expanding Beam M)."""

import subprocess
import tempfile
from pathlib import Path
from PIL import Image

ICONS_DIR = Path("frontend/public/icons")
ICONS_DIR.mkdir(parents=True, exist_ok=True)
PUBLIC_DIR = Path("frontend/public")

CHROME_PATHS = [
    Path(r"C:\Program Files\Google\Chrome\Application\chrome.exe"),
    Path(r"C:\Program Files (x86)\Microsoft\Edge\Application\msedge.exe"),
]


def _find_browser() -> str:
    for p in CHROME_PATHS:
        if p.exists():
            return str(p)
    raise FileNotFoundError("Chrome or Edge executable is required to rasterize SVG icons.")


def build_svg(*, squircle: bool = False, maskable: bool = False) -> str:
    """Return the Expanding Beam M SVG scaled for standard, full-bleed, or maskable canvas."""
    # Standard / full-bleed fills comfortably inside ~62% of the tile; maskable shrinks slightly
    # into the Android 80% safe zone (scale 0.84 around center 256,256).
    transform = ' transform="translate(256 256) scale(0.84) translate(-256 -256)"' if maskable else ""
    clip_open = '<g clip-path="url(#squircleClip)">' if squircle else "<g>"
    rim = (
        '<rect x="3" y="3" width="506" height="506" rx="112" ry="112" '
        'fill="none" stroke="url(#tileRim)" stroke-width="3.5"/>'
        if squircle
        else ""
    )

    return f"""<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 512 512" width="512" height="512">
  <defs>
    <radialGradient id="bgBloom" cx="54%" cy="50%" r="58%">
      <stop offset="0%" stop-color="#f27212" stop-opacity="0.24"/>
      <stop offset="50%" stop-color="#d88c5a" stop-opacity="0.07"/>
      <stop offset="100%" stop-color="#141211" stop-opacity="0"/>
    </radialGradient>
    <radialGradient id="bgVig" cx="50%" cy="50%" r="72%">
      <stop offset="58%" stop-color="#141211" stop-opacity="0"/>
      <stop offset="100%" stop-color="#090807" stop-opacity="0.52"/>
    </radialGradient>
    <linearGradient id="tileRim" x1="0" y1="0" x2="0" y2="1">
      <stop offset="0%" stop-color="#fff0e2" stop-opacity="0.22"/>
      <stop offset="40%" stop-color="#d88c5a" stop-opacity="0.07"/>
      <stop offset="100%" stop-color="#000000" stop-opacity="0.35"/>
    </linearGradient>

    <linearGradient id="projBeamGrad" x1="10%" y1="45%" x2="94%" y2="55%">
      <stop offset="0%" stop-color="#fff8f2"/>
      <stop offset="22%" stop-color="#f7ccb0"/>
      <stop offset="56%" stop-color="#f27212"/>
      <stop offset="86%" stop-color="#d88c5a"/>
      <stop offset="100%" stop-color="#b04a14"/>
    </linearGradient>

    <radialGradient id="projCone" cx="18%" cy="50%" r="82%">
      <stop offset="0%" stop-color="#fff8f2" stop-opacity="0.62"/>
      <stop offset="44%" stop-color="#f27212" stop-opacity="0.32"/>
      <stop offset="100%" stop-color="#141211" stop-opacity="0"/>
    </radialGradient>

    <linearGradient id="projRim" x1="10%" y1="20%" x2="90%" y2="80%">
      <stop offset="0%" stop-color="#fff8f2" stop-opacity="0.62"/>
      <stop offset="50%" stop-color="#fff8f2" stop-opacity="0.18"/>
      <stop offset="100%" stop-color="#f27212" stop-opacity="0.08"/>
    </linearGradient>

    <filter id="dropShadow2" x="-25%" y="-25%" width="150%" height="150%">
      <feDropShadow dx="0" dy="14" stdDeviation="18" flood-color="#000000" flood-opacity="0.60"/>
    </filter>
    <filter id="blur2" x="-30%" y="-30%" width="160%" height="160%">
      <feGaussianBlur stdDeviation="16"/>
    </filter>

    <path id="beamM"
      d="M 112 188
         C 112 162, 136 148, 160 160
         C 190 176, 218 210, 240 232
         C 246 238, 254 238, 260 231
         C 288 198, 324 144, 354 122
         C 376 106, 404 120, 404 150
         L 404 362
         C 404 388, 384 400, 366 400
         C 348 400, 336 384, 336 360
         L 336 244
         C 336 236, 330 235, 325 241
         C 302 270, 280 298, 262 314
         C 252 321, 242 320, 232 312
         C 212 295, 192 270, 175 248
         C 170 242, 166 243, 166 251
         L 166 328
         C 166 348, 152 360, 138 360
         C 122 360, 112 346, 112 328
         Z"/>

    <clipPath id="clipBeamM">
      <use href="#beamM"/>
    </clipPath>
    <clipPath id="squircleClip">
      <rect x="0" y="0" width="512" height="512" rx="115" ry="115"/>
    </clipPath>
  </defs>

  {clip_open}
    <rect width="512" height="512" fill="#141211"/>
    <rect width="512" height="512" fill="url(#bgBloom)"/>
    <rect width="512" height="512" fill="url(#bgVig)"/>
    {rim}
    <g{transform} filter="url(#dropShadow2)">
      <use href="#beamM" fill="url(#projBeamGrad)"/>
      <g clip-path="url(#clipBeamM)">
        <ellipse cx="136" cy="256" rx="42" ry="98" fill="#fff8f2" opacity="0.42" filter="url(#blur2)"/>
        <path d="M 100 182 L 425 96 L 425 416 L 100 330 Z" fill="url(#projCone)" filter="url(#blur2)"/>
        <ellipse cx="370" cy="396" rx="115" ry="48" fill="#3a1404" opacity="0.34" filter="url(#blur2)"/>
      </g>
      <use href="#beamM" fill="none" stroke="url(#projRim)" stroke-width="1.8"/>
    </g>
  </g>
</svg>"""


def _render_master(browser: str, svg_text: str, render_size: int = 1024) -> Image.Image:
    scaled_svg = svg_text.replace('width="512" height="512"', f'width="{render_size}" height="{render_size}"', 1)
    with tempfile.TemporaryDirectory() as tmp:
        tmp_dir = Path(tmp)
        html_path = tmp_dir / "icon.html"
        png_path = tmp_dir / "icon.png"
        html_path.write_text(
            f'<!doctype html><html><body style="margin:0;padding:0;background:transparent;overflow:hidden;">{scaled_svg}</body></html>',
            encoding="utf-8",
        )
        subprocess.run(
            [
                browser,
                "--headless=new",
                "--disable-gpu",
                "--hide-scrollbars",
                "--default-background-color=00000000",
                f"--window-size={render_size},{render_size}",
                f"--screenshot={png_path}",
                html_path.as_uri(),
            ],
            check=True,
            capture_output=True,
        )
        return Image.open(png_path).convert("RGBA").copy()


def main():
    browser = _find_browser()
    print("Generating Expanding Beam M PWA icons...")

    squircle_master = _render_master(browser, build_svg(squircle=True, maskable=False), 1024)
    full_master = _render_master(browser, build_svg(squircle=False, maskable=False), 1024)
    maskable_master = _render_master(browser, build_svg(squircle=False, maskable=True), 1024)

    squircle_master.resize((192, 192), Image.Resampling.LANCZOS).save(ICONS_DIR / "icon-192.png", "PNG")
    squircle_master.resize((512, 512), Image.Resampling.LANCZOS).save(ICONS_DIR / "icon-512.png", "PNG")

    maskable_master.resize((192, 192), Image.Resampling.LANCZOS).save(ICONS_DIR / "icon-maskable-192.png", "PNG")
    maskable_master.resize((512, 512), Image.Resampling.LANCZOS).save(ICONS_DIR / "icon-maskable-512.png", "PNG")

    # iOS applies its own squircle mask, so apple-touch-icon is full-bleed
    apple_icon = full_master.resize((180, 180), Image.Resampling.LANCZOS)
    apple_icon.save(ICONS_DIR / "apple-touch-icon.png", "PNG")
    apple_icon.save(PUBLIC_DIR / "apple-touch-icon.png", "PNG")

    squircle_master.resize((32, 32), Image.Resampling.LANCZOS).save(PUBLIC_DIR / "favicon-32x32.png", "PNG")
    squircle_master.resize((48, 48), Image.Resampling.LANCZOS).save(
        PUBLIC_DIR / "favicon.ico", format="ICO", sizes=[(32, 32), (48, 48)]
    )

    print("All PWA icons generated successfully in", ICONS_DIR)


if __name__ == "__main__":
    main()
