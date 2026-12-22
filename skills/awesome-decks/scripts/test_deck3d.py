#!/usr/bin/env python3
"""Tests for the 3D mode: scaffold, story checks, bundling, and a real headless Chrome run of the starter."""

from __future__ import annotations

import json
import re
import subprocess
import tempfile
import unittest
from pathlib import Path

SKILL_DIR = Path(__file__).resolve().parent.parent
EXECUTE = SKILL_DIR / "execute.sh"
TOOL = SKILL_DIR / "scripts" / "deck3d.mjs"


def run_skill(payload: dict) -> subprocess.CompletedProcess[str]:
    return subprocess.run(["bash", str(EXECUTE), json.dumps(payload)], capture_output=True, text=True)


class TestDeck3D(unittest.TestCase):
    def setUp(self) -> None:
        self.tmp = tempfile.TemporaryDirectory()
        self.root = Path(self.tmp.name)
        self.src = self.root / "src"
        self.out = self.root / "out"

    def tearDown(self) -> None:
        self.tmp.cleanup()

    def scaffold(self, **extra: object) -> None:
        res = run_skill({"action": "scaffold", "dimension": "3d", "outDir": str(self.src), **extra})
        self.assertEqual(res.returncode, 0, res.stderr)

    def edit(self, old: str, new: str) -> None:
        story = self.src / "story.js"
        text = story.read_text(encoding="utf-8")
        self.assertIn(old, text)
        story.write_text(text.replace(old, new, 1), encoding="utf-8")

    def check(self) -> subprocess.CompletedProcess[str]:
        return subprocess.run(["node", str(TOOL), "check", str(self.src)], capture_output=True, text=True)

    def test_scaffold_refuses_overwrite_and_rejects_unknown_dimension(self) -> None:
        self.scaffold()
        again = run_skill({"action": "scaffold", "dimension": "3d", "outDir": str(self.src)})
        self.assertNotEqual(again.returncode, 0)
        self.scaffold(force=True)
        self.assertNotEqual(run_skill({"action": "scaffold", "dimension": "4d", "outDir": str(self.root / "x")}).returncode, 0)

    def build(self, **extra: object) -> subprocess.CompletedProcess[str]:
        return run_skill({"action": "build-3d", "deckDir": str(self.src), "outDir": str(self.out), **extra})

    def test_scaffold_keeps_an_existing_2d_deck_or_engine_folder(self) -> None:
        self.assertEqual(run_skill({"action": "scaffold", "outDir": str(self.src), "title": "My 2D deck"}).returncode, 0)
        before = (self.src / "index.html").read_text(encoding="utf-8")
        res = run_skill({"action": "scaffold", "dimension": "3d", "outDir": str(self.src)})
        self.assertNotEqual(res.returncode, 0)
        self.assertIn("index.html", res.stderr)
        self.assertEqual((self.src / "index.html").read_text(encoding="utf-8"), before)
        self.assertFalse((self.src / "story.js").exists())
        other = self.root / "other"
        (other / "engine").mkdir(parents=True)
        self.assertNotEqual(run_skill({"action": "scaffold", "dimension": "3d", "outDir": str(other)}).returncode, 0)
        self.scaffold(force=True)
        self.assertIn("engine/three.min.js", (self.src / "index.html").read_text(encoding="utf-8"))

    def test_build_refuses_a_folder_that_is_not_a_built_deck(self) -> None:
        self.scaffold()
        self.out.mkdir()
        page = self.out / "index.html"
        page.write_text("someone else's page", encoding="utf-8")
        self.assertNotEqual(self.build().returncode, 0)
        self.assertEqual(page.read_text(encoding="utf-8"), "someone else's page")
        self.assertEqual([p.name for p in self.out.iterdir()], ["index.html"])
        self.assertNotEqual(run_skill({"action": "stills-3d", "deckDir": str(self.out)}).returncode, 0)
        self.assertEqual(self.build(force=True).returncode, 0)
        self.assertEqual(self.build().returncode, 0, "rebuilding an earlier build needs no force")

    def test_cited_urls_pass_and_external_assets_fail(self) -> None:
        field = "src: 'Placeholder. Name the source, the date and the caveats.'"
        for cited in (
            "src: 'https://example.com/report.pdf'",
            "src: 'Annual report, https://example.com/a?b=1 (2030)'",
            "src: '<a href=\"https://example.com/report\">Annual report</a>'",
        ):
            self.scaffold(force=True)
            self.edit(field, cited)
            res = self.build()
            self.assertEqual(res.returncode, 0, f"{cited}\n{res.stderr}")
        for loaded in (
            "src: '<img src=\"https://example.com/a.png\">'",
            "src: '<img alt=\"x\" src=//example.com/a.png>'",
            "src: '<b style=\"background:url(https://example.com/a.png)\">x</b>'",
            "src: 'x', draw: () => { new Image().src = 'https://example.com/a.png'; }",
            "src: 'x', load: () => fetch('https://example.com/data.json')",
        ):
            self.scaffold(force=True)
            self.edit(field, loaded)
            res = self.build()
            self.assertNotEqual(res.returncode, 0, loaded)
            self.assertIn("example.com", res.stderr, loaded)
        self.scaffold(force=True)
        self.edit("/* , logo: 'assets/logo.png', font: '…' */", ", logo: 'https://example.com/a.png'")
        self.assertIn("external assets", self.build().stderr)

    def test_starter_and_example_pass_story_checks(self) -> None:
        self.scaffold()
        self.assertEqual(self.check().returncode, 0, self.check().stderr)
        self.scaffold(example=True, force=True)
        self.assertEqual(self.check().returncode, 0, self.check().stderr)

    def test_checks_catch_wrong_counts_missing_sources_and_long_text(self) -> None:
        self.scaffold()
        self.edit("n: 180", "n: 181")
        self.assertIn("parts add up to 301, n is 300", self.check().stderr)
        self.scaffold(force=True)
        self.edit("src: 'Placeholder. Name the source, the date and the caveats.'", "src: ''")
        self.assertIn("without a source", self.check().stderr)
        self.scaffold(force=True)
        self.edit("What the tubes measure", "word " * 60)
        self.assertIn("words on screen", self.check().stderr)
        self.scaffold(force=True)
        self.edit("set: { trend:", "set: { trnd:")
        self.assertIn('"trnd" matches no object', self.check().stderr)

    def test_build_is_offline_and_ships_the_licence(self) -> None:
        self.scaffold()
        self.edit("Replace this title", "R&D <b>2030</b>")
        res = run_skill({"action": "build-3d", "deckDir": str(self.src), "outDir": str(self.out)})
        self.assertEqual(res.returncode, 0, res.stderr)
        page = (self.out / "index.html").read_text(encoding="utf-8")
        self.assertIn("<title>R&amp;D &lt;b&gt;2030&lt;/b&gt;</title>", page)
        self.assertIsNone(re.search(r"(src|href)=[\"']https?:", page))
        self.assertTrue((self.out / "THREE-LICENSE.txt").exists())

    def test_starter_runs_in_chrome(self) -> None:
        """Full verifier on the 6-step starter. Needs Chrome with WebGL 2; takes about two minutes."""
        self.scaffold()
        keep = self.out / "stills" / "photo99.jpg"
        stale = self.out / "stills" / "w99.jpg"
        for payload in ({"action": "build-3d", "deckDir": str(self.src), "outDir": str(self.out)}, {"action": "stills-3d", "deckDir": str(self.out)}, {"action": "verify-3d", "deckDir": str(self.out), "outDir": str(self.root / "shots")}):
            if payload["action"] == "stills-3d":
                keep.parent.mkdir()
                keep.touch()
                stale.touch()
            res = run_skill(payload)
            self.assertEqual(res.returncode, 0, f"{payload['action']}\n{res.stdout}\n{res.stderr}")
        self.assertIn("ALL PASS", res.stdout)
        self.assertTrue(keep.exists(), "stills must only delete its own files")
        self.assertFalse(stale.exists())


if __name__ == "__main__":
    unittest.main()
