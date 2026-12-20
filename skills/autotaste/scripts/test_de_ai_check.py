#!/usr/bin/env python3
"""Unit tests for de_ai_check.py."""

import unittest
import sys
from pathlib import Path

sys.path.insert(0, str(Path(__file__).resolve().parent))
import de_ai_check as mod


class TestDeAiCheck(unittest.TestCase):
    def test_zh_post_flags_ai_tells_and_passes_clean_text(self) -> None:
        sloppy = "在 AI 飞速发展的今天，这不仅是工具，而是底层逻辑的重塑。值得一提的是，未来已来。"
        res = mod.scan_text(sloppy, "zh-post")
        rules = {f["rule"] for f in res["flags"]}
        self.assertIn("zh-grand-opener", rules)
        self.assertIn("zh-not-a-but-b", rules)
        self.assertIn("zh-corporate-buzz", rules)
        self.assertIn("zh-translationese", rules)

        clean = "昨天我试了三个本地脚本，发现只有第二个能稳定跑完。前两个在文件名带空格时会直接报错。"
        res_clean = mod.scan_text(clean, "zh-post")
        self.assertEqual(res_clean["flagCount"], 0)

    def test_en_post_flags_stock_vocab_and_em_dash_spam(self) -> None:
        sloppy = (
            "In today's fast-paced landscape, let's delve into a pivotal testament. "
            "It's not just speed—it's trust—and it's seamless—really."
        )
        res = mod.scan_text(sloppy, "en-post")
        rules = {f["rule"] for f in res["flags"]}
        self.assertIn("en-throat-clear", rules)
        self.assertIn("en-stock-vocab", rules)
        self.assertIn("en-em-dash-density", rules)

    def test_zh_spoken_detects_staccato_and_low_connectors(self) -> None:
        robotic = (
            "别指望提示词。所以，三件事赶紧查。\n"
            "我停掉了。\n钱退回了。\n但我怕了。\n"
            "这件事告诉我们很多道理，大家以后做任何系统之前都要先检查权限边界和外部接口。"
        )
        res = mod.scan_text(robotic, "zh-spoken")
        rules = {f["rule"] for f in res["flags"]}
        self.assertIn("spoken-slogan-opener", rules)
        self.assertIn("spoken-verdict-suoyi", rules)
        self.assertIn("spoken-staccato", rules)

    def test_compare_fact_lock_catches_dropped_number_or_url(self) -> None:
        orig = "On 2026-12-13, we spent $1,500 and cut latency by 42% (see https://example.com/a)."
        good_rewrite = "On 2026-12-13 we paid $1500 and dropped latency 42% — details at https://example.com/a."
        bad_rewrite = "Last week we spent a lot and cut latency almost in half."

        r_good = mod.compare_texts(orig, good_rewrite, "en-post")
        self.assertTrue(r_good["factsPreserved"], r_good)

        r_bad = mod.compare_texts(orig, bad_rewrite, "en-post")
        self.assertFalse(r_bad["factsPreserved"])
        self.assertIn("$1500", r_bad["missingFacts"])
        self.assertIn("42%", r_bad["missingFacts"])
        self.assertIn("https://example.com/a", r_bad["missingFacts"])


if __name__ == "__main__":
    unittest.main()
