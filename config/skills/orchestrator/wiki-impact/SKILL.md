---
name: Wiki Impact
description: "After something is decided or a fact changes, list the lines across a wiki vault that still state the old thing, so every page can get a dated correction. Use right after recording a decision, a signature, a cancellation or a changed date. Reports only."
version: 1.0.0
category: knowledge
skillType: claude-skill
assignableRoles:
  - orchestrator
  - team-leader
triggers:
  - decision recorded
  - fact changed
  - which pages still say
  - update the wiki after a decision
tags:
  - wiki
  - knowledge
  - decision
execution:
  type: script
  script:
    file: execute.sh
    interpreter: bash
    timeoutMs: 30000
---

# Wiki Impact

A decision gets written down once. The pages that described the old state stay as they were, and the next draft written from them is wrong: a contract signed on 10/12 was still "unsigned" on four pages a quarter later.

Run this **right after** you record a decision or learn that a fact changed. It searches the vault for the lines that still talk about the subject and puts the ones in the old wording first. It never writes.

## Inputs

| Flag | Required | Description |
|---|---|---|
| `--vault <path>` | yes | Absolute vault path (must contain `SCHEMA.md`). |
| `--term <text>` | yes, repeatable | A name of the thing decided about. Give every name it goes by, in every language the vault uses: `--term "STEAM Fun" --term 合同`. A line counts when it holds any one. |
| `--old <text>` | no, repeatable | How the old state was worded: `--old 未签 --old unsigned --old "not signed"`. Lines holding one come first; on a page whose title names the subject they count on their own. |
| `--exclude <page>` | no, repeatable | Vault-relative page to leave out (the page where you recorded the decision). |

```bash
bash execute.sh --vault /path/to/vault --term "STEAM Fun" --term 合同 --old 未签 --old unsigned --exclude llm-curated/ventures/steamfun-contract.md
```

## Output

```json
{
  "success": true,
  "impact": {
    "pagesTouched": 4,
    "oldWordingLines": 5,
    "pages": [
      { "page": "llm-curated/ventures/steamfun.md", "title": "STEAM Fun",
        "lines": [ { "line": 12, "text": "合同状态：未签", "matched": ["合同"], "old": true } ] }
    ]
  }
}
```

`line` is the line in the page body (after the frontmatter); `line: 0` is the page's `summary`.

## What you do with it

1. Open each page and read the lines in context. A match is a candidate, not a verdict: a page may mention the subject without stating the old thing.
2. Where the page states the old thing, **add a dated correction next to it and keep the old wording**: `更正（2026-10-12）：双方已签字。` or `Correction (2026-10-12): signed by both sides.` A line that already carries such a correction is not listed again.
3. Fix the `summary` too when it is listed: it is what search and the index show.
4. If the new fact will itself go out of date (a deadline, "results in early January"), end the sentence with `<!-- check-by: YYYY-MM-DD -->`. `wiki-lint` and the nightly pass raise it when the date passes.
5. **In an owner's personal vault, do not change content pages on your own.** Send the owner the list (page, old line, proposed correction) and change them after a yes.
6. Nothing found with the old wordings does not prove the vault is clean: try the other ways the old state may have been written.
