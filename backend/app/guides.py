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


_H2_RE = re.compile(r"^##\s+(.+?)\s*$")
_FENCE_RE = re.compile(r"^\s*```")


def _strip_accents(text: str) -> str:
    decomposed = unicodedata.normalize("NFD", text or "")
    return "".join(ch for ch in decomposed if unicodedata.category(ch) != "Mn")


def _slugify_heading(heading: str) -> str:
    tokens = [t.lower() for t in _WORD.findall(_strip_accents(heading))]
    return "-".join(tokens)


def _term_stem(term: str) -> str | None:
    """Return a conservative stem prefix for inflected Greek/English terms."""
    if len(term) >= 6:
        return term[: max(5, len(term) - 3)]
    if len(term) == 5 and term.endswith(("s", "ς")):
        return term[:-1]
    return None


@dataclass
class GuideSection:
    heading: str
    slug: str
    content: str


def _parse_sections(body: str) -> tuple[str, list[GuideSection]]:
    """Split a markdown guide body into preamble and ordered `##` sections.

    Preserves the exact verbatim markdown of every section (including its `##`
    heading line) without dropping any text.
    """
    lines = body.splitlines()
    starts: list[tuple[int, str]] = []
    in_fence = False
    for idx, line in enumerate(lines):
        if _FENCE_RE.match(line):
            in_fence = not in_fence
            continue
        if in_fence:
            continue
        match = _H2_RE.match(line)
        if match:
            starts.append((idx, match.group(1).strip()))

    if not starts:
        return body.strip(), []

    preamble = "\n".join(lines[: starts[0][0]]).strip()
    sections: list[GuideSection] = []
    seen_slugs: dict[str, int] = {}

    for pos, (start_idx, heading) in enumerate(starts):
        end_idx = starts[pos + 1][0] if pos + 1 < len(starts) else len(lines)
        chunk = "\n".join(lines[start_idx:end_idx]).strip()
        base_slug = _slugify_heading(heading) or f"section-{pos + 1}"
        count = seen_slugs.get(base_slug, 0) + 1
        seen_slugs[base_slug] = count
        slug = base_slug if count == 1 else f"{base_slug}-{count}"
        sections.append(GuideSection(heading=heading, slug=slug, content=chunk))

    return preamble, sections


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
    preamble: str = ""
    sections: list[GuideSection] = field(default_factory=list)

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

    def section_headings(self) -> list[str]:
        return [sec.heading for sec in self.sections]

    def find_section(self, section: str) -> GuideSection | None:
        """Match a section by slug, exact heading, or substring (accent-insensitive)."""
        raw = (section or "").strip()
        if not raw or not self.sections:
            return None
        norm_q = _strip_accents(raw).lower()
        slug_q = _slugify_heading(raw)

        for sec in self.sections:
            if (slug_q and sec.slug == slug_q) or _strip_accents(sec.heading).strip().lower() == norm_q:
                return sec

        substring_matches = [
            sec
            for sec in self.sections
            if norm_q in _strip_accents(sec.heading).lower() or (slug_q and slug_q in sec.slug)
        ]
        if substring_matches:
            substring_matches.sort(key=lambda s: len(s.heading))
            return substring_matches[0]
        return None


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
            body = post.content.strip()
            preamble, sections = _parse_sections(body)
            guide = Guide(
                id=guide_id,
                locale=locale,
                title=str(meta.get("title", guide_id)),
                summary=str(meta.get("summary", "")),
                body=body,
                tags=[str(t) for t in (meta.get("tags") or [])],
                icon=str(meta.get("icon", "book")),
                order=int(meta.get("order", 100)),
                preamble=preamble,
                sections=sections,
            )
            _cache[_key(guide_id, locale)] = guide

        _loaded = True
        log.info("Loaded %d guide documents", len(_cache))
        return _cache


def _score_guide_sections(guide: Guide, query: str) -> list[tuple[int, int, GuideSection]]:
    """Score every `##` section of `guide` against `query` (accent-insensitive)."""
    if not guide.sections:
        return []
    terms = {t.lower() for t in _WORD.findall(_strip_accents(query)) if len(t) > 2}
    if not terms:
        return []

    scored: list[tuple[int, int, GuideSection]] = []
    for idx, sec in enumerate(guide.sections):
        h_norm = _strip_accents(sec.heading).lower()
        body_lines = sec.content.splitlines()[1:]
        b_norm = _strip_accents("\n".join(body_lines)).lower()
        h_words = _WORD.findall(h_norm)
        b_words = _WORD.findall(b_norm)

        score = 0
        matched_terms = 0
        for term in terms:
            stem = _term_stem(term)
            h_hit = False
            b_hit = False

            if term in h_norm:
                score += 10
                h_hit = True
            elif stem and any(w.startswith(stem) for w in h_words):
                score += 8
                h_hit = True

            if term in b_norm:
                extra = min(b_norm.count(term) - 1, 2)
                score += 3 + extra
                b_hit = True
            elif stem:
                cnt = sum(1 for w in b_words if w.startswith(stem))
                if cnt:
                    score += 2 + min(cnt - 1, 2)
                    b_hit = True

            if h_hit or b_hit:
                matched_terms += 1

        if matched_terms >= 2:
            score += 4 * (matched_terms - 1)

        scored.append((score, idx, sec))

    scored.sort(key=lambda item: (-item[0], item[1]))
    return scored


def match_guide_sections(
    guide: Guide,
    query: str,
    *,
    max_sections: int = 2,
    min_score: int = 4,
) -> list[GuideSection]:
    """Return the highest-scoring verbatim section(s) of `guide` for `query`.

    Returns an empty list when no section exceeds `min_score` or when the query
    is broad enough to tie across more than `max_sections` sections, signalling
    callers to fall back to the full guide body.
    """
    scored = _score_guide_sections(guide, query)
    top_score = scored[0][0] if scored else 0

    # If the user queried in the alternate locale (e.g. English query while
    # locale is Greek), check the sibling translation when section structure is
    # 1-to-1 and map winning indices back to `guide.sections`.
    other_locale = "en" if guide.locale == "el" else "el"
    sibling = load_guides().get(_key(guide.id, other_locale))
    if sibling is not None and len(sibling.sections) == len(guide.sections):
        sibling_scored = _score_guide_sections(sibling, query)
        sibling_top = sibling_scored[0][0] if sibling_scored else 0
        if sibling_top > top_score:
            scored = [(sc, idx, guide.sections[idx]) for sc, idx, _ in sibling_scored]
            top_score = sibling_top

    if not scored or top_score < min_score:
        return []

    winners = [
        item for item in scored if item[0] >= min_score and item[0] >= top_score * 0.7
    ]
    if len(winners) > max_sections:
        return []

    winners.sort(key=lambda item: item[1])
    return [sec for _, _, sec in winners]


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
