#!/usr/bin/env python3
"""De-AI Writing Checker & Fact-Lock Diff.

Zero-dependency local script for the `de-ai-writing` skill.
1) Scans a Chinese post (`zh-post`), English post (`en-post`), or spoken
   script (`zh-spoken`) for concrete AI tells and rhythm anomalies.
2) In `--compare <orig> <rewrite>` mode, runs a Fact-Lock Diff to verify that
   no numbers, currency amounts, percentages, dates, or URLs were dropped or
   silently altered during rewriting.

Usage:
  python3 de_ai_check.py draft.md --mode en-post
  python3 de_ai_check.py --compare orig.md rewrite.md --mode zh-spoken
"""

from __future__ import annotations

import argparse
import json
import re
import sys
from pathlib import Path
from typing import Dict, List, Set, Tuple

ZH_POST_RULES: List[Tuple[str, str, str]] = [
    ("zh-grand-opener", r"(?:在[^。！？\n]{0,16}(?:飞速发展|竞争激烈|不断演进)的今天|随着[^。！？\n]{0,16}进入深水区)", "Grand background opener; cut straight to the concrete point."),
    ("zh-not-a-but-b", r"(?:不是|不仅是|不只是)[^。！？\n]{1,26}[，,]\s*(?:而)?是", "Binary '不是/不仅是A，而是B' cliché; state B directly or explain the mechanism."),
    ("zh-corporate-buzz", r"(?:底层逻辑|全方位赋能|深度融合|范式转移|新纪元|核心痛点|不可忽视|至关重要|抓手|里程碑式)", "Abstract buzzword; replace with a concrete verb or observable fact."),
    ("zh-translationese", r"(?:在[^。！？\n]{1,14}的场景下|值得一提的是|毫无疑问|归根结底|综上所述|让我们拭目以待|未来已来)", "Translationese or textbook wrap-up; state the point plainly."),
    ("zh-assistant-filler", r"(?:这是一个非常好的问题|别担心[，,]\s*其实很简单)", "Chatbot assistant filler; delete."),
]

EN_POST_RULES: List[Tuple[str, str, str]] = [
    ("en-throat-clear", r"\b(?:in today's (?:fast-paced|rapidly evolving)|here's the thing|let's dive in|it's worth noting that|at the end of the day)\b", "Throat-clearing filler; start with the claim or fact."),
    ("en-stock-vocab", r"\b(?:delve|tapestry|pivotal|paramount|testament|beacon|game[- ]changer|synergy|holistic|seamless|robust|underscores?)\b", "Stock LLM vocabulary; use a plain, specific word."),
    ("en-not-x-but-y", r"\b(?:it's|this is|that's)?\s*not (?:just |merely |only )?[^.!?\n]{2,45}(?:—|--|;|,)\s*(?:it's|but)\b", "Binary 'not X, but Y' contrast; state Y directly."),
    ("en-formal-transition", r"(?:^|\.\s+)(?:Moreover|Furthermore|Additionally|Crucially|Ultimately|In conclusion),", "Stiff essay transition; drop or use a plain connector."),
]

ZH_SPOKEN_EXTRA_RULES: List[Tuple[str, str, str]] = [
    ("spoken-slogan-opener", r"^(?:别|不要|要把|真正的|最重要的)[^。\n]{2,28}。", "Slogan/rule opener; open with what happened or what you saw."),
    ("spoken-bare-list", r"(?:^|\n)\s*[一二三四五][，,、]|[一二三四五]件事|[一二三四五]步", "Bare written list; use spoken sequence (第一个 / 然后第二个)."),
    ("spoken-order-viewer", r"(?:你现在就|今天先|赶紧|马上去|别指望|你要先|记得要)", "Command aimed at viewer; reframe as what you do yourself."),
    ("spoken-verdict-suoyi", r"所以[，,]", "Written '所以，' verdict; use spoken '所以我觉得 / 所以就是'."),
    ("spoken-bookish-q", r"(?:究竟|是否|何以|难道|抑或)[^。！？\n]*[？?]", "Bookish closing question; use a plain spoken question."),
]

SPOKEN_CONNECTORS = ["然后", "就是", "对吧", "我觉得", "可能", "其实", "比如说", "吧"]


def strip_markdown_meta(text: str) -> str:
    """Remove fenced code blocks and bracketed editorial notes like 【...】."""
    no_code = re.sub(r"```[\s\S]*?```", "", text)
    no_notes = re.sub(r"【[^】]*】", "", no_code)
    return no_notes


def extract_fact_tokens(text: str) -> Set[str]:
    """Extract numbers, currency amounts, percentages, dates, and URLs."""
    tokens: Set[str] = set()
    for url in re.findall(r"https?://[^\s)\]>\"']+", text):
        tokens.add(url.rstrip(".,;:"))
    # Strip URLs before scanning numbers so URL digits aren't double-counted
    no_urls = re.sub(r"https?://\S+", " ", text)
    # Remove markdown heading numbers / list markers only at line start? Keep all meaningful numbers.
    for m in re.findall(r"(?:\$\d[\d,]*(?:\.\d+)?[kKmMbB]?|\d[\d,]*(?:\.\d+)?%|\d{4}-\d{2}-\d{2}|\d{1,2}/\d{1,2}(?:/\d{2,4})?|\d+(?:\.\d+)?)", no_urls):
        tokens.add(m.replace(",", ""))
    return tokens


def scan_text(text: str, mode: str) -> Dict[str, object]:
    """Scan a single text for mode-specific AI tells and rhythm signals."""
    body = strip_markdown_meta(text)
    lines = [ln for ln in body.splitlines() if ln.strip()]
    flags: List[Dict[str, object]] = []

    if mode == "en-post":
        rules = EN_POST_RULES
        re_flags = re.IGNORECASE
    elif mode == "zh-spoken":
        rules = ZH_POST_RULES + ZH_SPOKEN_EXTRA_RULES
        re_flags = 0
    else:
        rules = ZH_POST_RULES
        re_flags = 0

    for idx, ln in enumerate(lines, 1):
        for rule_id, pat, advice in rules:
            if re.search(pat, ln, re_flags):
                flags.append({
                    "line": idx,
                    "rule": rule_id,
                    "excerpt": ln.strip()[:80],
                    "advice": advice,
                })

    metrics: Dict[str, object] = {}
    if mode == "en-post":
        em_dashes = body.count("—") + body.count("--")
        words = len(re.findall(r"[A-Za-z0-9']+", body))
        metrics["words"] = words
        metrics["emDashes"] = em_dashes
        if em_dashes >= 3 and words < 300:
            flags.append({
                "line": 0,
                "rule": "en-em-dash-density",
                "excerpt": f"{em_dashes} em-dashes in {words} words",
                "advice": "Too many em-dashes; replace some with periods, commas, or parentheses.",
            })
    else:
        chars = len(re.sub(r"\s+", "", body)) or 1
        metrics["chars"] = chars
        if mode == "zh-spoken":
            sents = [s for s in re.split(r"[。！？!?\n]+", body) if s.strip()]
            run = 0
            staccato_runs = 0
            for s in sents:
                if len(re.sub(r"\s+", "", s)) <= 8:
                    run += 1
                    if run == 3:
                        staccato_runs += 1
                else:
                    run = 0
            conn_total = sum(len(re.findall(c, body)) for c in SPOKEN_CONNECTORS)
            conn_per_1k = round(conn_total / chars * 1000, 1)
            metrics["staccatoRuns"] = staccato_runs
            metrics["connectorsPer1k"] = conn_per_1k
            if staccato_runs > 0:
                flags.append({
                    "line": 0,
                    "rule": "spoken-staccato",
                    "excerpt": f"{staccato_runs} run(s) of 3+ short sentences (<=8 chars)",
                    "advice": "Chain short clauses naturally with 然后 / 就是.",
                })
            if chars >= 120 and conn_per_1k < 15.0:
                flags.append({
                    "line": 0,
                    "rule": "spoken-low-connectors",
                    "excerpt": f"{conn_per_1k} spoken connectors per 1k chars (target >= 15)",
                    "advice": "Reads like an essay; add natural spoken connectors (然后/就是/对吧/我觉得).",
                })

    return {
        "mode": mode,
        "flagCount": len(flags),
        "flags": flags,
        "metrics": metrics,
    }


def compare_texts(orig_text: str, rewrite_text: str, mode: str) -> Dict[str, object]:
    """Compare original vs rewrite for AI-tell reduction and Fact-Lock preservation."""
    orig_scan = scan_text(orig_text, mode)
    new_scan = scan_text(rewrite_text, mode)
    orig_facts = extract_fact_tokens(strip_markdown_meta(orig_text))
    new_facts = extract_fact_tokens(strip_markdown_meta(rewrite_text))
    missing_facts = sorted(orig_facts - new_facts)
    added_facts = sorted(new_facts - orig_facts)
    return {
        "mode": mode,
        "originalFlags": orig_scan["flagCount"],
        "rewriteFlags": new_scan["flagCount"],
        "rewriteScan": new_scan,
        "factsPreserved": len(missing_facts) == 0,
        "missingFacts": missing_facts,
        "addedFacts": added_facts,
    }


def main() -> int:
    ap = argparse.ArgumentParser(description="De-AI writing checker and fact-lock diff.")
    ap.add_argument("file", nargs="?", help="Draft file to scan (single-file mode).")
    ap.add_argument("--compare", nargs=2, metavar=("ORIG", "REWRITE"), help="Compare original vs rewrite.")
    ap.add_argument("--mode", choices=["zh-post", "en-post", "zh-spoken"], default="zh-post")
    args = ap.parse_args()

    if args.compare:
        orig_p, new_p = Path(args.compare[0]), Path(args.compare[1])
        res = compare_texts(orig_p.read_text(encoding="utf-8"), new_p.read_text(encoding="utf-8"), args.mode)
        print(json.dumps(res, ensure_ascii=False, indent=2))
        return 0 if res["factsPreserved"] else 2

    if not args.file:
        ap.error("Provide a file path or --compare ORIG REWRITE.")
    p = Path(args.file)
    res = scan_text(p.read_text(encoding="utf-8"), args.mode)
    print(json.dumps(res, ensure_ascii=False, indent=2))
    return 0 if res["flagCount"] == 0 else 1


if __name__ == "__main__":
    sys.exit(main())
