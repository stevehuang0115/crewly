#!/usr/bin/env python3
"""
Daily Signal — zero-dependency fetcher (Python 3 stdlib only).
Fetches fresh public items from News (Hacker News + RSS), GitHub Search API,
YouTube channel Atom RSS feeds, and optional arXiv RSS without paid API keys.
"""

import argparse
import email.utils
import datetime as dt
import json
import os
import re
import sys
import time
import urllib.error
import urllib.parse
import urllib.request
import xml.etree.ElementTree as ET

USER_AGENT = "daily-signal-skill/3.0 (+https://github.com/stevehuang0115/crewly/tree/main/skills/daily-signal)"
BROWSER_USER_AGENT = "Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/124.0 Safari/537.36"
STOPWORDS = {"the", "a", "an", "of", "to", "in", "for", "and", "on", "with", "is", "as", "at", "by", "its", "after", "from"}


def title_tokens(title):
    """Lowercase word set of a title without stopwords, for event matching."""
    title = re.sub(r"\s+-\s+[^-]{2,40}$", "", title or "")  # drop Google News " - Outlet" suffix
    title = re.sub(r"^STAT\+:\s*", "", title)
    return {w for w in re.findall(r"[\w$.]+", title.lower()) if w not in STOPWORDS and len(w) > 1}


def same_event(a, b):
    """True when two titles share most of their words (same story from two outlets)."""
    ta, tb = title_tokens(a), title_tokens(b)
    if not ta or not tb:
        return False
    return len(ta & tb) / min(len(ta), len(tb)) >= 0.6 and len(ta & tb) >= 3


def http_get(url, headers=None, timeout=15):
    req_headers = {"User-Agent": USER_AGENT}
    if headers:
        req_headers.update(headers)
    for attempt in range(3):
        req = urllib.request.Request(url, headers=req_headers)
        try:
            with urllib.request.urlopen(req, timeout=timeout) as resp:
                return resp.read().decode("utf-8", errors="replace")
        except urllib.error.HTTPError as e:
            if e.code == 429 and attempt == 0:  # rate limited: wait once and retry
                ra = e.headers.get("Retry-After")
                time.sleep(int(ra) if ra and ra.isdigit() else 8)
            elif e.code == 403 and attempt == 0:  # some sites only block unknown agents
                req_headers["User-Agent"] = BROWSER_USER_AGENT
            else:
                raise


def clean_html(text):
    if not text:
        return ""
    text = re.sub(r"<[^>]+>", " ", text)
    text = re.sub(r"\s+", " ", text).strip()
    return text[:400]


def fetch_hacker_news(limit):
    items = []
    ids = json.loads(http_get("https://hacker-news.firebaseio.com/v0/topstories.json"))[: limit * 2]
    for story_id in ids:
        if len(items) >= limit:
            break
        try:
            s = json.loads(http_get(f"https://hacker-news.firebaseio.com/v0/item/{story_id}.json", timeout=8))
            if not s or s.get("type") != "story" or not s.get("title"):
                continue
            url = s.get("url") or f"https://news.ycombinator.com/item?id={story_id}"
            published = dt.datetime.fromtimestamp(s.get("time", 0), tz=dt.timezone.utc).isoformat()
            items.append({
                "source": "news",
                "origin": "Hacker News",
                "title": s["title"].strip(),
                "url": url,
                "summary": f"{s.get('score', 0)} points, {s.get('descendants', 0)} comments on Hacker News.",
                "published_at": published,
            })
        except Exception:
            continue
    return items


def fetch_rss_feed(name, url, limit, source_type="news"):
    items = []
    xml_text = http_get(url)
    root = ET.fromstring(xml_text)

    # Standard RSS 2.0
    rss_items = root.findall(".//item")
    if rss_items:
        for el in rss_items[:limit]:
            title = (el.findtext("title") or "").strip()
            link = (el.findtext("link") or "").strip()
            desc = clean_html(el.findtext("description") or "")
            pub = (el.findtext("pubDate") or "").strip()
            if title and link:
                items.append({
                    "source": source_type,
                    "origin": name,
                    "title": title,
                    "url": link,
                    "summary": desc,
                    "published_at": pub,
                })
        return items

    # Atom feed (used by YouTube channels and some blogs)
    ns = {
        "atom": "http://www.w3.org/2005/Atom",
        "media": "http://search.yahoo.com/mrss/",
    }
    entries = root.findall("atom:entry", ns)
    for el in entries[:limit]:
        title = (el.findtext("atom:title", default="", namespaces=ns) or "").strip()
        link_el = el.find("atom:link", ns)
        link = link_el.attrib.get("href", "").strip() if link_el is not None else ""
        pub = (el.findtext("atom:published", default="", namespaces=ns) or "").strip()
        desc = clean_html(
            el.findtext("media:group/media:description", default="", namespaces=ns)
            or el.findtext("atom:summary", default="", namespaces=ns)
            or el.findtext("atom:content", default="", namespaces=ns)
            or ""
        )
        if title and link:
            items.append({
                "source": source_type,
                "origin": name,
                "title": title,
                "url": link,
                "summary": desc,
                "published_at": pub,
            })
    return items


def parse_date(value):
    """Parse an RFC 822 or ISO 8601 date into an aware datetime, or None."""
    if not value:
        return None
    try:
        d = email.utils.parsedate_to_datetime(value)
    except (TypeError, ValueError):
        d = None
    if d is None:
        try:
            d = dt.datetime.fromisoformat(value.replace("Z", "+00:00"))
        except ValueError:
            return None
    return d if d.tzinfo else d.replace(tzinfo=dt.timezone.utc)


def is_fresh(item, max_age_days):
    """True when the item is younger than max_age_days (undated items pass)."""
    d = parse_date(item.get("published_at", ""))
    if d is None:
        return True
    return dt.datetime.now(dt.timezone.utc) - d <= dt.timedelta(days=max_age_days)


def build_url(source, language):
    """Return the feed/API URL for a keyless source definition."""
    q = urllib.parse.quote(source.get("query", ""))
    kind = source["type"]
    if kind == "rss":
        return source["url"]
    if kind == "youtube":
        return f"https://www.youtube.com/feeds/videos.xml?channel_id={source['channel_id']}"
    if kind == "google_news":
        lang = source.get("lang") or language
        if lang.lower().startswith(("zh", "chinese")):
            params = "hl=zh-CN&gl=CN&ceid=CN:zh-Hans"
        else:
            params = "hl=en-US&gl=US&ceid=US:en"
        return f"https://news.google.com/rss/search?q={q}+when:2d&{params}"
    if kind == "arxiv_search":
        return (f"https://export.arxiv.org/api/query?search_query=all:%22{q}%22"
                "&sortBy=submittedDate&sortOrder=descending&max_results=15")
    raise ValueError(f"unknown source type: {kind}")


def fetch_hn_search(source, limit):
    """Recent Hacker News stories matching a query, most points first."""
    since = int((dt.datetime.now(dt.timezone.utc) - dt.timedelta(days=3)).timestamp())
    q = urllib.parse.quote(source.get("query", ""))
    url = ("https://hn.algolia.com/api/v1/search?tags=story&hitsPerPage=30"
           f"&query={q}&numericFilters=created_at_i>{since}")
    hits = json.loads(http_get(url)).get("hits", [])
    hits.sort(key=lambda h: h.get("points") or 0, reverse=True)
    return [{
        "title": h.get("title", ""),
        "url": h.get("url") or f"https://news.ycombinator.com/item?id={h['objectID']}",
        "summary": f"{h.get('points') or 0} points, {h.get('num_comments') or 0} comments on Hacker News",
        "published_at": h.get("created_at", ""),
    } for h in hits[:limit] if h.get("title")]


def fetch_github_new(source, limit):
    """Repositories CREATED in the last N days (new projects, not old favourites)."""
    days = int(source.get("days_back", 14))
    since = (dt.datetime.now(dt.timezone.utc) - dt.timedelta(days=days)).strftime("%Y-%m-%d")
    headers = {"Accept": "application/vnd.github+json"}
    token = os.environ.get("GITHUB_TOKEN", "").strip()
    if token:
        headers["Authorization"] = f"Bearer {token}"
    q = urllib.parse.quote(f"{source.get('query', '')} created:>{since}")
    url = f"https://api.github.com/search/repositories?q={q}&sort=stars&order=desc&per_page={limit}"
    return [{
        "title": f"{r['full_name']} ({r.get('stargazers_count', 0):,} stars)",
        "url": r.get("html_url", ""),
        "summary": (r.get("description") or "")[:400],
        "published_at": r.get("created_at", ""),
    } for r in json.loads(http_get(url, headers=headers)).get("items", [])]


def fetch_source(source, language):
    """Fetch the fresh items of one source definition."""
    limit = int(source.get("limit", 8))
    name = source.get("name") or source["type"]
    kind = source["type"]
    if kind == "hn_search":
        items = fetch_hn_search(source, limit)
    elif kind == "github_new":
        items = fetch_github_new(source, limit)
    else:
        items = fetch_rss_feed(name, build_url(source, language), 40)
        max_age = float(source.get("max_age_days", 14 if kind in ("youtube", "arxiv_search") else 3))
        items = [i for i in items if is_fresh(i, max_age)][:limit]
    for item in items:
        item.update({"source": kind, "origin": name, "section": source["section"]})
    return items


def main():
    """Fetch every configured source and write the raw item list."""
    parser = argparse.ArgumentParser(description="Fetch daily signal items from public sources.")
    parser.add_argument("--config", required=True, help="Path to config.json")
    parser.add_argument("--out", required=True, help="Output JSON path for raw fetched items")
    args = parser.parse_args()

    with open(args.config, "r", encoding="utf-8") as f:
        config = json.load(f)

    items, counts, errors, seen = [], {}, [], set()
    for source in config.get("sources", []):
        name = source.get("name") or source.get("type")
        try:
            got = fetch_source(source, config.get("language", "en"))
        except Exception as e:  # one broken source must not stop the run
            errors.append({"source": name, "error": str(e)})
            continue
        counts[name] = len(got)
        for item in got:
            if item["url"] in seen:
                continue
            seen.add(item["url"])
            twin = next((k for k in items if same_event(k.get("title"), item.get("title"))), None)
            if twin:  # same event from another outlet: keep one item, remember the others
                twin.setdefault("also_reported_by", []).append(
                    {"origin": item.get("origin"), "title": item.get("title"), "url": item["url"]})
                continue
            items.append(item)

    payload = {
        "fetched_at": dt.datetime.now(dt.timezone.utc).isoformat(),
        "date": dt.datetime.now().strftime("%Y-%m-%d"),
        "focus": config.get("focus", ""),
        "counts": counts,
        "total_items": len(items),
        "errors": errors,
        "items": items,
    }
    os.makedirs(os.path.dirname(os.path.abspath(args.out)), exist_ok=True)
    with open(args.out, "w", encoding="utf-8") as f:
        json.dump(payload, f, ensure_ascii=False, indent=2)
    print(json.dumps({"out": args.out, "counts": counts, "total_items": len(items),
                      "errors": errors}, ensure_ascii=False))
    if not items:
        sys.exit(1)


if __name__ == "__main__":
    main()
