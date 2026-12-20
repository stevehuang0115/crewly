#!/usr/bin/env python3
"""Unit tests for awesome-decks scripts/density_check.py."""

from __future__ import annotations

import json
import subprocess
import sys
import tempfile
import unittest
from pathlib import Path

SCRIPT = Path(__file__).resolve().parent / "density_check.py"


def run_audit(html_file: Path, mode: str) -> tuple[int, dict]:
    res = subprocess.run([sys.executable, str(SCRIPT), str(html_file), mode], capture_output=True, text=True)
    data = json.loads(res.stdout if res.stdout.strip() else res.stderr)
    return res.returncode, data


class TestDensityCheck(unittest.TestCase):
    def setUp(self) -> None:
        self.tmp = tempfile.TemporaryDirectory()
        self.root = Path(self.tmp.name)

    def tearDown(self) -> None:
        self.tmp.cleanup()

    def test_minimal_deck_passes_and_excludes_sources_aside(self) -> None:
        deck = self.root / "minimal.html"
        deck.write_text(
            "<section class='slide' id='s-cover'>"
            "<h1>Close the loop faster.</h1>"
            "<p>Small errors compound over distance.</p>"
            "<aside class='src'>" + ("source detail word " * 50) + "</aside>"
            "</section>"
        )
        code, data = run_audit(deck, "minimal")
        self.assertEqual(code, 0)
        self.assertTrue(data["valid"])
        self.assertEqual(data["slides"][0]["words"], 9)
        self.assertTrue(data["slides"][0]["hasSources"])

    def test_over_budget_slide_fails_with_clear_violations(self) -> None:
        deck = self.root / "crowded.html"
        deck.write_text(
            "<section class='slide' id='s-busy'>"
            "<h2>Too many words on one slide</h2>"
            "<ul>"
            "<li>This first bullet has far too many words for a minimal presentation slide</li>"
            "<li>Second bullet</li><li>Third bullet</li><li>Fourth bullet</li>"
            "</ul>"
            "</section>"
        )
        code, data = run_audit(deck, "minimal")
        self.assertEqual(code, 2)
        self.assertFalse(data["valid"])
        self.assertEqual(len(data["violations"]), 1)
        joined = " ".join(data["violations"][0]["issues"])
        self.assertIn("bullets > 3", joined)
        self.assertIn("bullet 1", joined)

    def test_title_budget_and_data_extra_exclusion(self) -> None:
        deck = self.root / "extra.html"
        deck.write_text(
            "<section class='slide' id='s-extra'>"
            "<h2>Short clear title</h2>"
            "<p>Visible copy stays tiny.</p>"
            "<div data-extra='1'>" + ("hover detail word " * 40) + "</div>"
            "</section>"
        )
        code, data = run_audit(deck, "minimal")
        self.assertEqual(code, 0)
        self.assertTrue(data["valid"])
        self.assertEqual(data["slides"][0]["titleWords"], 3)
        self.assertEqual(data["slides"][0]["bodyWords"], 4)


if __name__ == "__main__":
    unittest.main()
