"""Tutorial loading, indexing and search.

Deliberately no vector database. At this scale — a few dozen short documents —
a compact index injected into the agent's system prompt plus a `get_guide` tool
beats retrieval-augmented generation on every axis that matters: no extra
service, no embedding drift, and a search you can reason about when it returns
the wrong thing.

Files are `content/guides/<id>.<locale>.md` with YAML frontmatter, so a guide
and its translation share an id and can be swapped by locale.
"""

from __future__ import annotations

import logging
import re
import threading
import unicodedata
from dataclasses import dataclass, field

import frontmatter

from app.config import settings

log = logging.getLogger(__name__)

_WORD = re.compile(r"[\wͰ-Ͽἀ-῿]+", re.UNICODE)


def _strip_accents(text: str) -> str:
    decomposed = unicodedata.normalize("NFD", text or "")
    return "".join(ch for ch in decomposed if unicodedata.category(ch) != "Mn")


@dataclass
class Guide:
    id: str
    locale: str
    title: str
    summary: str
    body: str
    tags: list[str] = field(default_factory=list)
    icon: str = "book"
    order: int = 100

    def as_index_entry(self) -> dict:
        return {
            "id": self.id,
            "locale": self.locale,
            "title": self.title,
            "summary": self.summary,
            "tags": self.tags,
            "icon": self.icon,
            "order": self.order,
        }

    def as_full(self) -> dict:
        return {**self.as_index_entry(), "body": self.body}


_cache: dict[str, Guide] = {}
_lock = threading.Lock()
_loaded = False


def _key(guide_id: str, locale: str) -> str:
    return f"{guide_id}:{locale}"


def load_guides(force: bool = False) -> dict[str, Guide]:
    """Parse every guide from disk. Cached; `force` re-reads.

    The content directory is mounted read-only into the container, so the owner
    can edit tutorials and reload without a rebuild.
    """
    global _loaded
    with _lock:
        if _loaded and not force:
            return _cache

        _cache.clear()
        directory = settings.content_dir / "guides"
        if not directory.is_dir():
            log.warning("No guides directory at %s", directory)
            _loaded = True
            return _cache

        for path in sorted(directory.glob("*.md")):
            # `pin-libraries.el.md` -> id "pin-libraries", locale "el"
            stem_parts = path.name[: -len(".md")].rsplit(".", 1)
            if len(stem_parts) == 2 and stem_parts[1] in {"el", "en"}:
                guide_id, locale = stem_parts
            else:
                guide_id, locale = stem_parts[0], settings.default_locale

            try:
                post = frontmatter.load(path, encoding="utf-8")
            except Exception as exc:  # noqa: BLE001 - one bad file must not break all
                log.error("Skipping unreadable guide %s: %s", path.name, exc)
                continue

            meta = post.metadata
            guide = Guide(
                id=guide_id,
                locale=locale,
                title=str(meta.get("title", guide_id)),
                summary=str(meta.get("summary", "")),
                body=post.content.strip(),
                tags=[str(t) for t in (meta.get("tags") or [])],
                icon=str(meta.get("icon", "book")),
                order=int(meta.get("order", 100)),
            )
            _cache[_key(guide_id, locale)] = guide

        _loaded = True
        log.info("Loaded %d guide documents", len(_cache))
        return _cache


def list_guides(locale: str) -> list[Guide]:
    """Guides for a locale, falling back to the other language when a
    translation is missing so nothing silently disappears."""
    guides = load_guides()
    other = "en" if locale == "el" else "el"

    by_id: dict[str, Guide] = {}
    for guide in guides.values():
        if guide.locale == locale:
            by_id[guide.id] = guide
    for guide in guides.values():
        if guide.locale == other and guide.id not in by_id:
            by_id[guide.id] = guide

    return sorted(by_id.values(), key=lambda g: (g.order, g.title))


def get_guide(guide_id: str, locale: str) -> Guide | None:
    guides = load_guides()
    other = "en" if locale == "el" else "el"
    return guides.get(_key(guide_id, locale)) or guides.get(_key(guide_id, other))


def search_guides(query: str, locale: str, limit: int = 3) -> list[Guide]:
    """Keyword scoring across title, tags, summary and body (accent-insensitive).

    Weighted so a title match outranks an incidental body mention, which is
    what makes "subtitles" return the subtitle guide rather than every document
    that happens to mention them.
    """
    terms = {t.lower() for t in _WORD.findall(_strip_accents(query)) if len(t) > 2}
    if not terms:
        return []

    scored: list[tuple[int, Guide]] = []
    for guide in list_guides(locale):
        haystack_title = _strip_accents(guide.title).lower()
        haystack_tags = _strip_accents(" ".join(guide.tags)).lower()
        haystack_summary = _strip_accents(guide.summary).lower()
        haystack_body = _strip_accents(guide.body).lower()

        score = 0
        for term in terms:
            if term in haystack_title:
                score += 10
            if term in haystack_tags:
                score += 6
            if term in haystack_summary:
                score += 3
            if term in haystack_body:
                score += 1

        if score:
            scored.append((score, guide))

    scored.sort(key=lambda pair: (-pair[0], pair[1].order))
    return [guide for _, guide in scored[:limit]]


def guide_index_for_prompt(locale: str) -> str:
    """Compact catalogue injected into the agent's system instruction.

    Small enough to send every turn, complete enough that the model can pick a
    guide by id without a search round-trip.
    """
    lines = []
    for guide in list_guides(locale):
        summary = guide.summary or guide.title
        lines.append(f"- {guide.id}: {guide.title} — {summary}")
    return "\n".join(lines) if lines else "(no guides available)"
