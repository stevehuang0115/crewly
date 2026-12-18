#!/usr/bin/env python3
"""Find working sources for the user's topic.

Builds candidate sources from the sections and search keywords in config.json,
adds any candidates proposed by the agent, fetches each one and keeps only those
that return fresh items today. The result is written back to config["sources"].

config["sections"]: [{"id": "news", "title": "News", "kinds": ["google_news", "hn_search"],
                      "keywords": ["ai agent"]}]
"""
import argparse
import json
import re
import sys
import time

import fetch

KEYWORD_KINDS = ("google_news", "hn_search", "github_new", "arxiv_search")


def candidates_from_sections(sections, tech_focus=True):
    """One candidate per (section, search kind, keyword). Hacker News only for tech topics."""
    out = []
    for section in sections:
        for kind in section.get("kinds", ["google_news"]):
            if kind == "hn_search" and not tech_focus:
                continue
            for keyword in section.get("keywords", []):
                out.append({"section": section["id"], "type": kind, "query": keyword,
                            "name": f"{kind}: {keyword}", "limit": 6})
    return out


def resolve_youtube(candidate):
    """Turn a channel URL or @handle into a channel_id."""
    if candidate.get("channel_id"):
        return candidate
    url = candidate.get("url") or f"https://www.youtube.com/@{candidate['handle'].lstrip('@')}"
    page = fetch.http_get(url)
    match = (re.search(r'"externalId":"(UC[\w-]{22})"', page)
             or re.search(r'channel_id=(UC[\w-]{22})', page))
    if not match:
        raise ValueError("no channel id on page")
    return dict(candidate, channel_id=match.group(1))


def verify(candidates, language):
    """Split candidates into (working, rejected) by actually fetching them."""
    working, rejected = [], []
    for candidate in candidates:
        try:
            if candidate["type"] == "youtube":
                candidate = resolve_youtube(candidate)
            count = len(fetch.fetch_source(candidate, language))
        except Exception as e:  # a bad candidate is reported, not fatal
            rejected.append({"name": candidate.get("name"), "reason": str(e)})
            continue
        if count:
            working.append(candidate)
        else:
            rejected.append({"name": candidate.get("name"), "reason": "no fresh items"})
        if candidate["type"] in ("github_new", "arxiv_search", "google_news"):
            time.sleep(3)  # respect unauthenticated rate limits
    return working, rejected


def main():
    """Verify all candidates and save the working ones into the config."""
    parser = argparse.ArgumentParser(description="Discover working sources for a topic.")
    parser.add_argument("--config", required=True)
    parser.add_argument("--candidates", help="JSON list of extra sources proposed by the agent")
    args = parser.parse_args()
    with open(args.config, "r", encoding="utf-8") as f:
        config = json.load(f)
    candidates = candidates_from_sections(config.get("sections", []), config.get("tech_focus", True))
    if args.candidates:
        with open(args.candidates, "r", encoding="utf-8") as f:
            candidates += json.load(f)
    working, rejected = verify(candidates, config.get("language", "en"))
    # A re-run must not lose sources kept earlier: merge by name, new results win.
    tested = {c.get("name") for c in candidates}
    previous = [s for s in config.get("sources", []) if s.get("name") not in tested]
    config["sources"] = previous + working
    with open(args.config, "w", encoding="utf-8") as f:
        json.dump(config, f, ensure_ascii=False, indent=2)
    for r in rejected:
        reason = r["reason"]
        if "403" in reason:
            r["hint"] = "blocks automated readers; drop it, or use the site's RSS feed URL if it has one"
        elif "429" in reason:
            r["hint"] = "rate limited; wait a few minutes and re-run (kept sources are not lost)"
    print(json.dumps({"kept": [s["name"] for s in config["sources"]], "rejected": rejected},
                     ensure_ascii=False, indent=2))
    if not config["sources"]:
        sys.exit(1)


if __name__ == "__main__":
    main()
