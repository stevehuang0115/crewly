#!/usr/bin/env python3
"""Render one issue of the daily signal to a self-contained HTML page.

Reads config.json, raw.json (from fetch.py) and issue.json (written by the agent).
Only URLs present in raw.json are published. Past issue.json files in the data
folder drive the date tabs and the trend chart.
"""
import argparse
import datetime as dt
import glob
import html
import json
import os
import re
import shutil
import subprocess
import sys
from email.utils import parsedate_to_datetime

COLORS = ["#C84B31", "#2D6A4F", "#1D4E89", "#B7791F", "#6B4C9A", "#2C7A7B", "#8B5E34", "#7A7A7A", "#A23B72"]

STRINGS = {
    "en": {"title": "Daily Signal", "one": "In one line", "picks": "Worth your time today",
           "more": "Read more", "trend": "Last 7 days by section", "items": "items",
           "coverage": "Read {n} new items from {s} sources; kept {k}.", "deep": "Deep dive",
           "footer": "Powered by", "why": "Why"},
    "zh": {"title": "信号", "one": "今日一句话", "picks": "今天值得你看的",
           "more": "了解更多", "trend": "近 7 天各栏目条数", "items": "条",
           "coverage": "看了 {s} 个来源的 {n} 条新内容，挑出 {k} 条。", "deep": "今日深读",
           "footer": "由以下工具驱动：", "why": "为什么"},
}

CSS = """
body{margin:0;background:#FAF6EE;color:#1F1B16;font:16px/1.7 -apple-system,"PingFang SC",sans-serif}
main{max-width:760px;margin:0 auto;padding:28px 20px 60px}
.serif,h1,h2,h3{font-family:"Songti SC","Noto Serif SC",Georgia,serif}
header{border-bottom:3px double #1F1B16;padding-bottom:12px}
h1{font-size:56px;margin:0;line-height:1.1}.kicker{color:#C84B31;font-size:12px;letter-spacing:3px}
.tabs{display:flex;gap:8px;overflow-x:auto;padding:12px 0;border-bottom:1px solid #DDD3C0}
.tabs a{text-decoration:none;color:#6B6257;padding:2px 10px;border-radius:14px;white-space:nowrap}
.tabs a.on{background:#1F1B16;color:#FAF6EE}
.one{font-size:23px;line-height:1.55;margin:26px 0 8px}
.main-lines li{margin:4px 0}.meta{color:#8A7F70;font-size:13px}
h2{font-size:24px;margin:38px 0 10px;border-bottom:1px solid #1F1B16;padding-bottom:4px}
article{padding:12px 0;border-bottom:1px solid #E6DDCB}article h3{font-size:18px;margin:0 0 4px;line-height:1.45}
article p{margin:4px 0}a{color:#1F1B16}.more{color:#C84B31;font-size:14px;text-decoration:none}
.pick{background:#FFFDF8;border:1px solid #E6DDCB;border-left:4px solid #C84B31;border-radius:6px;padding:14px 16px;margin:12px 0}
.pick p{margin:6px 0}nav{margin:18px 0 0}nav a{display:inline-block;margin:0 12px 4px 0;font-size:14px}
svg{width:100%;height:auto}.legend span{margin-right:14px;font-size:13px;white-space:nowrap}
.legend i{display:inline-block;width:10px;height:10px;margin-right:5px}
.deep p{margin:12px 0}footer{margin-top:40px;color:#8A7F70;font-size:13px;text-align:center}
"""

esc = lambda v: html.escape(str(v or ""), quote=True)


def source_label(item):
    """Return a reader-facing source name and publish date (MM-DD) for a fetched item."""
    kind = item.get("source")
    names = {"hn_search": "Hacker News", "google_news": "Google News",
             "arxiv_search": "arXiv", "github_new": "GitHub"}
    name = names.get(kind) or item.get("origin") or kind or ""
    published = str(item.get("published_at") or "")
    iso = re.match(r"\d{4}-(\d\d-\d\d)", published)
    if iso:
        return f"{name} · {iso.group(1)}"
    try:
        return f"{name} · {parsedate_to_datetime(published):%m-%d}"
    except (TypeError, ValueError):
        return name


def strings_for(language):
    """UI labels for the report language (Chinese or English)."""
    return STRINGS["zh" if str(language).lower().startswith(("zh", "chinese", "中")) else "en"]


def validate(issue, raw):
    """Drop anything whose URL was not fetched; cap picks at 3. Returns dropped count."""
    known = {i["url"] for i in raw.get("items", [])}
    dropped = 0
    for block in [issue] + issue.get("sections", []):
        key = "picks" if block is issue else "items"
        kept = [i for i in block.get(key, []) if i.get("url") in known]
        dropped += len(block.get(key, [])) - len(kept)
        block[key] = kept
    issue["picks"] = issue["picks"][:3]
    sources = {i["url"]: source_label(i) for i in raw.get("items", [])}
    for pick in issue["picks"]:
        pick["source"] = sources.get(pick["url"]) or pick.get("source")
    return dropped


def load_history(data_dir, date):
    """Past issues up to and including date, oldest first."""
    issues = []
    for path in sorted(glob.glob(os.path.join(data_dir, "*-issue.json"))):
        with open(path, "r", encoding="utf-8") as f:
            issue = json.load(f)
        if issue.get("date", "") <= date:
            issues.append(issue)
    return issues[-7:]


def trend_chart(history, sections, label):
    """Stacked bar chart of item counts per section over the last issues (needs 2+)."""
    if len(history) < 2:
        return ""
    ids = [s["id"] for s in sections]
    rows = [(h["date"], [next((len(s["items"]) for s in h.get("sections", []) if s["id"] == i), 0)
                         for i in ids]) for h in history]
    peak = max(sum(v) for _, v in rows) or 1
    bars = []
    for n, (date, values) in enumerate(rows):
        x, y = 30 + n * 100, 170
        for c, v in enumerate(values):
            h = 150 * v / peak
            y -= h
            bars.append(f'<rect x="{x}" y="{y:.1f}" width="60" height="{h:.1f}" fill="{COLORS[c % len(COLORS)]}"/>')
        bars.append(f'<text x="{x + 30}" y="188" font-size="12" text-anchor="middle" fill="#6B6257">{esc(date[5:])}</text>')
        bars.append(f'<text x="{x + 30}" y="{y - 5:.1f}" font-size="12" text-anchor="middle">{sum(values)}</text>')
    legend = "".join(f'<span><i style="background:{COLORS[c % len(COLORS)]}"></i>{esc(s["title"])}</span>'
                     for c, s in enumerate(sections))
    return (f'<h2>{esc(label)}</h2><svg viewBox="0 0 730 196">{"".join(bars)}</svg>'
            f'<div class="legend">{legend}</div>')


def render_page(config, raw, issue, history):
    """Build the HTML of one issue."""
    t = strings_for(config.get("language", "en"))
    zh = t is STRINGS["zh"]
    day = dt.date.fromisoformat(issue["date"])
    weekday = "星期" + "一二三四五六日"[day.weekday()] if zh else day.strftime("%A")
    sections = [s for s in issue.get("sections", []) if s["items"]]
    # distinct stories: a top pick that also sits in a section counts once
    kept = len({i["url"] for i in issue["picks"]} | {i["url"] for s in sections for i in s["items"]})
    link = lambda i: f'<a class="more" href="{esc(i["url"])}" target="_blank" rel="noopener">{t["more"]} →</a>'
    parts = [
        f'<header><div class="kicker">SIGNAL · DAILY　{esc(issue["date"])} {weekday}</div>'
        f'<h1>{esc(config.get("title") or t["title"])}</h1>'
        f'<div class="serif">{esc(config.get("tagline") or config.get("focus"))}</div></header>',
        '<div class="tabs">' + "".join(
            f'<a class="{"on" if h["date"] == issue["date"] else ""}" href="{esc(h["date"])}.html">{esc(h["date"][5:])}</a>'
            for h in reversed(history)) + '</div>',
        f'<p class="one serif">{esc(issue.get("one_line_summary"))}</p>',
        '<ul class="main-lines">' + "".join(f"<li>{esc(m)}</li>" for m in issue.get("mainlines", [])) + '</ul>',
        f'<div class="meta">{t["coverage"].format(n=raw["total_items"], s=len(raw.get("counts", {})), k=kept)}</div>',
        '<nav>' + "".join(f'<a href="#{esc(s["id"])}">{esc(s["title"])}</a>' for s in sections) + '</nav>',
    ]
    if issue["picks"]:
        parts.append(f'<h2>{t["picks"]}</h2>')
        parts += [f'<div class="pick"><h3>{esc(p["title"])}</h3><p>{esc(p.get("why"))}</p><span class="meta">{esc(p.get("source"))}</span>　{link(p)}</div>'
                  for p in issue["picks"]]
    for s in sections:
        parts.append(f'<h2 id="{esc(s["id"])}">{esc(s["title"])}</h2>')
        parts += [f'<article><h3>{esc(i["title"])}</h3><p>{esc(i.get("summary"))}</p>'
                  f'<span class="meta">{esc(i.get("source"))}</span>　{link(i)}</article>' for i in s["items"]]
    deep = issue.get("deep_dive")
    if deep and deep.get("paragraphs"):
        urls = {i["url"] for i in raw["items"]}
        refs = "".join(f'<li><a href="{esc(u)}">{esc(u)}</a></li>' for u in deep.get("sources", []) if u in urls)
        if refs:
            parts.append(f'<section class="deep"><h2>{t["deep"]}：{esc(deep.get("title"))}</h2>'
                         + "".join(f"<p>{esc(p)}</p>" for p in deep["paragraphs"])
                         + f'<ul class="meta">{refs}</ul></section>')
    parts.append(trend_chart(history, issue.get("sections", []), t["trend"]))
    parts.append(f'<footer>{t["footer"]} <a href="https://crewlyai.com">Crewly</a></footer>')
    return (f'<!doctype html><html lang="{"zh" if zh else "en"}"><head><meta charset="utf-8">'
            '<meta name="viewport" content="width=device-width,initial-scale=1">'
            f'<title>{esc(config.get("title") or t["title"])} · {esc(issue["date"])}</title>'
            f'<style>{CSS}</style></head><body><main>{"".join(parts)}</main></body></html>')


def write_pdf(html_path):
    """Print the page to PDF with a local Chrome, if one is installed."""
    chrome = next((c for c in ("/Applications/Google Chrome.app/Contents/MacOS/Google Chrome",
                               shutil.which("google-chrome"), shutil.which("chromium"))
                   if c and os.path.exists(c)), None)
    if not chrome:
        print("PDF skipped: no Chrome found", file=sys.stderr)
        return
    subprocess.run([chrome, "--headless", "--disable-gpu", f"--print-to-pdf={html_path[:-5]}.pdf",
                    "file://" + os.path.abspath(html_path)], check=True, capture_output=True)


def main():
    """Validate the issue, store it and write every page that links to it."""
    parser = argparse.ArgumentParser(description="Render the daily signal page.")
    parser.add_argument("--config", required=True)
    parser.add_argument("--raw", required=True)
    parser.add_argument("--issue", required=True, help="data/<date>-issue.json")
    parser.add_argument("--out-dir", required=True, help="Folder for the HTML reports")
    args = parser.parse_args()
    with open(args.config, "r", encoding="utf-8") as f:
        config = json.load(f)
    with open(args.raw, "r", encoding="utf-8") as f:
        raw = json.load(f)
    with open(args.issue, "r", encoding="utf-8") as f:
        issue = json.load(f)
    dropped = validate(issue, raw)
    with open(args.issue, "w", encoding="utf-8") as f:
        json.dump(issue, f, ensure_ascii=False, indent=2)
    history = load_history(os.path.dirname(os.path.abspath(args.issue)), issue["date"])
    os.makedirs(args.out_dir, exist_ok=True)
    page = render_page(config, raw, issue, history)
    path = os.path.join(args.out_dir, f'{issue["date"]}.html')
    for target in (path, os.path.join(args.out_dir, "index.html")):
        with open(target, "w", encoding="utf-8") as f:
            f.write(page)
    if "pdf" in config.get("format", "html"):
        write_pdf(path)
    print(json.dumps({"report": path, "dropped_unfetched_urls": dropped}))


if __name__ == "__main__":
    main()
