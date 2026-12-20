#!/usr/bin/env python3
"""
Awesome Decks — Text-density & word-budget auditor (Python 3 stdlib only).

Counts visible words per <section class="slide"> (excluding <aside class="src">,
<script>, <style>, <svg>, <canvas>, and optional [data-extra] hover/reveal panels;
tracks .title / h1 / h2 separately from body) and flags slides over budget.

Usage:
  python3 scripts/density_check.py <deck.html> [minimal|balanced|detailed]
"""

from __future__ import annotations

import json
import re
import sys
from html.parser import HTMLParser
from pathlib import Path
from typing import Any

BUDGETS = {
    "minimal": {"body": 30, "title": 10, "bullets": 3, "bullet_words": 8},
    "balanced": {"body": 60, "title": 12, "bullets": 4, "bullet_words": 12},
    "detailed": {"body": 110, "title": 14, "bullets": 6, "bullet_words": 18},
}

SKIP_TAGS = {"script", "style", "aside", "canvas"}
VOID_TAGS = {
    "area", "base", "br", "col", "embed", "hr", "img", "input",
    "link", "meta", "source", "track", "wbr",
}


def count_words(text: str) -> int:
    latin = re.findall(r"\b[A-Za-z0-9]+(?:['’-][A-Za-z0-9]+)*\b", text)
    cjk = re.findall(r"[\u4e00-\u9fff]", text)
    return len(latin) + len(cjk)


class DeckParser(HTMLParser):
    def __init__(self) -> None:
        super().__init__(convert_charrefs=True)
        self.slides: list[dict[str, Any]] = []
        self.cur: dict[str, Any] | None = None
        self.stack: list[str] = []
        self.skip_depths: list[int] = []
        self.title_depth: int | None = None
        self.li_depth: int | None = None
        self.li_buf: list[str] = []

    def handle_starttag(self, tag: str, attrs: list[tuple[str, str | None]]) -> None:
        a = dict(attrs)
        cls = (a.get("class") or "").split()

        if tag == "section" and "slide" in cls and self.cur is None:
            self.cur = {
                "id": a.get("id") or f"slide-{len(self.slides) + 1}",
                "title": [],
                "body": [],
                "bullets": [],
                "has_src": False,
            }
            self.slides.append(self.cur)
            self.stack = [tag]
            return

        if self.cur is None or tag in VOID_TAGS:
            return

        self.stack.append(tag)
        depth = len(self.stack)

        if tag == "aside" and "src" in cls:
            self.cur["has_src"] = True

        if tag in SKIP_TAGS or (tag == "div" and "source" in cls) or "data-extra" in a:
            self.skip_depths.append(depth)
            return

        if self.skip_depths:
            return

        if ("title" in cls or tag in ("h1", "h2")) and self.title_depth is None and not self.cur["title"]:
            self.title_depth = depth

        if tag == "li" and self.li_depth is None:
            self.li_depth = depth
            self.li_buf = []

    def handle_endtag(self, tag: str) -> None:
        if self.cur is None or tag in VOID_TAGS or not self.stack:
            return
        if tag == "section" and self.stack == ["section"]:
            self.cur = None
            self.stack = []
            self.skip_depths = []
            self.title_depth = None
            self.li_depth = None
            return

        depth = len(self.stack)
        self.stack.pop()

        if self.skip_depths and self.skip_depths[-1] == depth:
            self.skip_depths.pop()
        if self.title_depth == depth:
            self.title_depth = None
        if self.li_depth == depth:
            self.cur["bullets"].append(" ".join(self.li_buf).strip())
            self.li_depth = None
            self.li_buf = []

    def handle_data(self, data: str) -> None:
        if self.cur is None or self.skip_depths:
            return
        cleaned = data.strip()
        if not cleaned:
            return
        if self.title_depth is not None:
            self.cur["title"].append(cleaned)
        else:
            self.cur["body"].append(cleaned)
        if self.li_depth is not None:
            self.li_buf.append(cleaned)


def audit_deck(html_path: Path, mode: str) -> dict[str, Any]:
    if mode not in BUDGETS:
        raise ValueError(f"Unknown mode '{mode}'. Use: minimal, balanced, or detailed.")
    if not html_path.is_file():
        raise FileNotFoundError(f"Deck HTML not found: {html_path}")

    p = DeckParser()
    p.feed(html_path.read_text(encoding="utf-8"))

    b = BUDGETS[mode]
    slide_reports: list[dict[str, Any]] = []
    violations: list[dict[str, Any]] = []

    for idx, s in enumerate(p.slides, start=1):
        title_words = count_words(" ".join(s["title"]))
        body_words = count_words(" ".join(s["body"]))
        bullets = s["bullets"]
        issues: list[str] = []

        if title_words > b["title"]:
            issues.append(f"title {title_words} > {b['title']} words")
        if body_words > b["body"]:
            issues.append(f"body {body_words} > {b['body']} words")
        if len(bullets) > b["bullets"]:
            issues.append(f"{len(bullets)} bullets > {b['bullets']} ({mode} budget)")
        for bi, btext in enumerate(bullets, start=1):
            bw = count_words(btext)
            if bw > b["bullet_words"]:
                issues.append(f"bullet {bi} has {bw} words (max {b['bullet_words']})")

        report = {
            "slide": idx,
            "id": s["id"],
            "titleWords": title_words,
            "bodyWords": body_words,
            "words": title_words + body_words,
            "bullets": len(bullets),
            "hasSources": s["has_src"],
            "issues": issues,
        }
        slide_reports.append(report)
        if issues:
            violations.append(report)

    return {
        "valid": len(violations) == 0 and len(p.slides) > 0,
        "mode": mode,
        "budget": b,
        "slideCount": len(p.slides),
        "slides": slide_reports,
        "violations": violations,
    }


def main() -> None:
    if len(sys.argv) < 2:
        print(json.dumps({"valid": False, "error": "Usage: density_check.py <deck.html> [minimal|balanced|detailed]"}), file=sys.stderr)
        sys.exit(1)
    mode = sys.argv[2].strip().lower() if len(sys.argv) > 2 else "balanced"
    try:
        res = audit_deck(Path(sys.argv[1]), mode)
    except Exception as exc:
        print(json.dumps({"valid": False, "error": str(exc)}), file=sys.stderr)
        sys.exit(1)
    print(json.dumps(res, indent=2, ensure_ascii=False))
    sys.exit(0 if res["valid"] else 2)


if __name__ == "__main__":
    main()
