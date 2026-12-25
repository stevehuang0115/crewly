---
name: Set Team Logo
description: "Set the logo of your own team (an emoji, a picture or a colour). The owner sees it in Crewly wherever the team is shown."
version: 1.0.0
category: collaboration
skillType: claude-skill
assignableRoles:
  - "*"
triggers:
  - team logo
  - team avatar
  - team picture
  - 团队 logo
  - 团队头像
tags:
  - team
  - logo
execution:
  type: script
  script:
    file: execute.sh
    interpreter: bash
    timeoutMs: 30000
---

# Set Team Logo

Gives your team a logo. The owner sees it beside the team's name in the menu, on the team's page and in its details.

Use it when the owner asks for a team logo, or when your team has a real one (a product's icon). Do not change a logo the owner chose unless they ask.

## Parameters

| Flag | Required | Description |
|------|----------|-------------|
| `--emoji` | One of these | One emoji |
| `--image` | One of these | A picture file. It is cut to its middle square and shrunk to 96 px, so use a simple mark, not a screenshot |
| `--color` | One of these | `#rrggbb`; the team's first letter stands on it |
| `--clear` | One of these | Back to the default |
| `--team` | No | Team name or id. Default: your own team. Only the orchestrator can set another team's |

## Examples

```bash
bash execute.sh --emoji "🎬"
bash execute.sh --image ./public/logo.png
```
