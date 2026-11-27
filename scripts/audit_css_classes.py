"""Find Tailwind colour classes that compile to nothing.

Tailwind fails silently when a colour shade or opacity value does not exist:
no build error, no warning — the class is simply absent from the output and the
element renders unstyled. That is how `bg-cocoa-900/98` (98 is not on the
opacity scale) left two bottom sheets fully transparent, and how defining
`amber` as a flat hex string killed roughly 40 amber/rose classes at once.

Run after `npm run build`, and after any change to the palette:

    cd frontend && npm run build && python ../scripts/audit_css_classes.py

Exits non-zero if anything is dead, so it can gate CI.
"""

from __future__ import annotations

import collections
import re
import sys
from pathlib import Path

FRONTEND = Path(__file__).resolve().parents[1] / "frontend"

PREFIXES = (
    "bg|text|border|ring|shadow|from|to|via|fill|stroke|divide|placeholder|decoration|outline|accent"
)
# Matches e.g. `bg-amber-500/15` but not arbitrary values like `bg-white/[0.06]`,
# which Tailwind always emits.
PATTERN = re.compile(rf"\b((?:{PREFIXES})-[a-z0-9-]+)/(\d{{1,3}})\b")


def main() -> int:
    src = FRONTEND / "src"
    dist = FRONTEND / "dist" / "assets"

    css_files = sorted(dist.glob("*.css"))
    if not css_files:
        print(f"No built CSS in {dist}. Run `npm run build` first.")
        return 2
    css = "".join(f.read_text(encoding="utf-8") for f in css_files)

    used: dict[tuple[str, str], list[str]] = collections.defaultdict(list)
    for path in [*src.rglob("*.tsx"), *src.rglob("*.ts")]:
        for match in PATTERN.finditer(path.read_text(encoding="utf-8")):
            used[(match.group(1), match.group(2))].append(path.name)

    # Class selectors escape the slash: `.bg-amber-500\/15`
    dead = {
        key: sorted(set(files))
        for key, files in used.items()
        if f"{key[0]}\\/{key[1]}" not in css
    }

    print(f"{len(used)} colour/opacity classes checked, {len(dead)} dead")
    for (cls, opacity), files in sorted(dead.items()):
        print(f"  {cls}/{opacity}  <-  {', '.join(files)}")

    if dead:
        print(
            "\nThese render unstyled. Usually the colour has no such shade "
            "(check tailwind.config.js) or the opacity is off-scale."
        )
    return 1 if dead else 0


if __name__ == "__main__":
    sys.exit(main())
