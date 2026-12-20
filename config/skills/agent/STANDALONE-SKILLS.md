# Using Crewly's general skills without Crewly

Five skills are plain Agent Skill folders (a `SKILL.md` plus the scripts it runs). They need no Crewly server, no `_common/lib.sh` and no Crewly path:

| Skill | Folder | Needs |
|---|---|---|
| pdf-tools | `config/skills/agent/pdf-tools` | jq, python3, Chrome or WeasyPrint |
| transcribe-audio | `config/skills/agent/transcribe-audio` | jq, curl, ffmpeg; whisper-cli or `OPENAI_API_KEY` |
| seo-ops | `config/skills/agent/marketplace/seo-ops` | python3, openssl, `SEO_OPS_GOOGLE_CREDENTIALS` |
| gemini-video | `config/skills/agent/marketplace/gemini-video` | curl, jq, `GEMINI_API_KEY` |
| nano-banana-image | `config/skills/agent/marketplace/nano-banana-image` | curl, jq, `GEMINI_API_KEY` |

## Install (Claude Code and Codex)

Both tools load a skill from a folder that holds `SKILL.md`. Get the folder, then copy it:

```bash
git clone --depth 1 https://github.com/stevehuang0115/crewly.git /tmp/crewly
SKILL=config/skills/agent/pdf-tools          # any folder from the table
NAME=$(basename "$SKILL")

# Claude Code (personal; use .claude/skills/ inside a project to share it)
mkdir -p ~/.claude/skills && cp -R "/tmp/crewly/$SKILL" ~/.claude/skills/"$NAME"

# Codex (user scope; use .agents/skills/ inside a repo)
mkdir -p ~/.agents/skills && cp -R "/tmp/crewly/$SKILL" ~/.agents/skills/"$NAME"
```

Restart the tool if the skill does not appear. Claude Code's docs: https://code.claude.com/docs/en/skills ; Codex's skills docs describe the same folder layout (`$skill-installer` also installs a skill from a GitHub path).

Keys are ordinary environment variables (`GEMINI_API_KEY`, `OPENAI_API_KEY`, `SEO_OPS_GOOGLE_CREDENTIALS`). When a key or tool is missing, the script says which one and how to get it.

Inside Crewly these skills behave as before: `transcribe-audio` also reads the OpenAI key from Crewly settings, and `pdf-tools` / `transcribe-audio` also use the Python venv and binaries Crewly installed.

## Names and models

- `name` in each SKILL.md is the folder name (lowercase letters, digits, hyphens), as the Agent Skills format requires. The readable display name Crewly shows is in the Crewly-only `title` key, which Claude Code and Codex ignore.
- Gemini models: `gemini-video` uses `gemini-3.6-flash` (standard) and `gemini-3.8-flash` (advanced); `nano-banana-image` uses `gemini-3.1-flash-image` and, with `--pro`, `gemini-3-pro-image`. Checked against Google's published model and deprecation pages, not against a live call.
