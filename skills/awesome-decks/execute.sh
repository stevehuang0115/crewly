#!/bin/bash
# Build Awesome Decks — helper CLI for info, starter scaffolding, density audit, and visual verification.
set -euo pipefail

SCRIPT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"

INPUT="${1:-}"
if [ -z "$INPUT" ] && [ ! -t 0 ]; then
  INPUT=$(cat)
fi
if [ -z "$INPUT" ]; then
  INPUT='{"action":"info"}'
fi

ACTION=$(printf '%s' "$INPUT" | jq -r '.action // "info"')

case "$ACTION" in
  info)
    jq -n \
      --arg dir "$SCRIPT_DIR" \
      --arg instructions "${SCRIPT_DIR}/instructions.md" \
      --arg template "${SCRIPT_DIR}/resources/template.html" \
      --arg layouts "${SCRIPT_DIR}/references/layouts.md" \
      --arg motion "${SCRIPT_DIR}/references/motion-design.md" \
      --arg content "${SCRIPT_DIR}/references/content-guide.md" \
      --arg patterns "${SCRIPT_DIR}/references/patterns.md" \
      --arg densityCheck "${SCRIPT_DIR}/scripts/density_check.py" \
      --arg verifier "${SCRIPT_DIR}/scripts/verify-deck.mjs" \
      --arg world3d "${SCRIPT_DIR}/references/world-3d.md" \
      --arg engine3d "${SCRIPT_DIR}/resources/3d" \
      --arg example3d "${SCRIPT_DIR}/examples/reef/story.js" \
      --arg tool3d "${SCRIPT_DIR}/scripts/deck3d.mjs" \
      '{
        success: true,
        id: "awesome-decks",
        name: "Build Awesome Decks",
        actions: ["info", "scaffold", "density-check", "verify", "check-3d", "build-3d", "stills-3d", "verify-3d"],
        dimensions: ["2d", "3d"],
        themes: ["clean-light", "clean-dark", "cinematic-dark", "editorial-warm", "bold-block", "minimal-mono", "soft-pastel", "playful"],
        files: {
          dir: $dir,
          instructions: $instructions,
          template: $template,
          layouts: $layouts,
          motion: $motion,
          content: $content,
          patterns: $patterns,
          densityCheck: $densityCheck,
          verifier: $verifier,
          world3d: $world3d,
          engine3d: $engine3d,
          example3d: $example3d,
          tool3d: $tool3d
        }
      }'
    ;;

  scaffold)
    OUT_DIR=$(printf '%s' "$INPUT" | jq -r '.outDir // empty')
    TITLE=$(printf '%s' "$INPUT" | jq -r '.title // "Untitled Presentation"')
    SUBTITLE=$(printf '%s' "$INPUT" | jq -r '.subtitle // "Story-first interactive HTML deck"')
    THEME=$(printf '%s' "$INPUT" | jq -r '.theme // "editorial-warm"')
    FORCE=$(printf '%s' "$INPUT" | jq -r '.force // false')

    if [ -z "$OUT_DIR" ]; then
      echo '{"success":false,"error":"outDir is required for scaffold action"}' >&2
      exit 1
    fi

    # 2D stays the default so existing callers are unaffected; ask the user before relying on it.
    DIMENSION=$(printf '%s' "$INPUT" | jq -r '.dimension // "2d"')
    case "$DIMENSION" in
      2d) ;;
      3d)
        set -- scaffold "$OUT_DIR"
        if [ "$FORCE" = "true" ]; then set -- "$@" --force; fi
        if [ "$(printf '%s' "$INPUT" | jq -r '.example // false')" = "true" ]; then set -- "$@" --example; fi
        exec node "${SCRIPT_DIR}/scripts/deck3d.mjs" "$@"
        ;;
      *)
        echo '{"success":false,"error":"dimension must be 2d or 3d"}' >&2
        exit 1
        ;;
    esac

    VALID_THEMES="clean-light clean-dark cinematic-dark editorial-warm bold-block minimal-mono soft-pastel playful"
    THEME_OK=0
    for T in $VALID_THEMES; do
      if [ "$THEME" = "$T" ]; then
        THEME_OK=1
        break
      fi
    done
    if [ "$THEME_OK" -ne 1 ]; then
      jq -n --arg theme "$THEME" --arg valid "$VALID_THEMES" \
        '{success:false, error:("Unknown theme: " + $theme), validThemes:($valid | split(" "))}' >&2
      exit 1
    fi

    if [ -f "${OUT_DIR}/index.html" ] && [ "$FORCE" != "true" ]; then
      jq -n --arg path "${OUT_DIR}/index.html" \
        '{success:false, error:("File already exists: " + $path + ". Pass force:true to overwrite.")}' >&2
      exit 1
    fi

    mkdir -p "$OUT_DIR"
    python3 - "${SCRIPT_DIR}/resources/template.html" "${OUT_DIR}/index.html" "$TITLE" "$SUBTITLE" "$THEME" <<'PY'
import html
import sys
from pathlib import Path

src, dst, title, subtitle, theme = sys.argv[1:6]
safe_title = html.escape(title, quote=True)
safe_subtitle = html.escape(subtitle, quote=True)
safe_theme = html.escape(theme, quote=True)
content = Path(src).read_text(encoding="utf-8")
content = content.replace("{{TITLE}}", safe_title).replace("{{SUBTITLE}}", safe_subtitle).replace("{{THEME}}", safe_theme)
Path(dst).write_text(content, encoding="utf-8")
PY

    jq -n --arg path "${OUT_DIR}/index.html" --arg theme "$THEME" \
      '{success: true, created: $path, theme: $theme}'
    ;;

  density-check)
    DECK_FILE=$(printf '%s' "$INPUT" | jq -r '.file // empty')
    MODE=$(printf '%s' "$INPUT" | jq -r '.mode // "balanced"')
    if [ -z "$DECK_FILE" ]; then
      echo '{"success":false,"error":"file is required for density-check action"}' >&2
      exit 1
    fi
    python3 "${SCRIPT_DIR}/scripts/density_check.py" "$DECK_FILE" "$MODE"
    ;;

  verify)
    DECK_DIR=$(printf '%s' "$INPUT" | jq -r '.deckDir // empty')
    OUT_DIR=$(printf '%s' "$INPUT" | jq -r '.outDir // empty')
    if [ -z "$DECK_DIR" ]; then
      echo '{"success":false,"error":"deckDir is required for verify action"}' >&2
      exit 1
    fi
    if [ -z "$OUT_DIR" ]; then
      OUT_DIR="${DECK_DIR}/shots"
    fi
    node "${SCRIPT_DIR}/scripts/verify-deck.mjs" "$DECK_DIR" "$OUT_DIR"
    ;;

  check-3d|build-3d|stills-3d|verify-3d)
    DECK_DIR=$(printf '%s' "$INPUT" | jq -r '.deckDir // empty')
    OUT_DIR=$(printf '%s' "$INPUT" | jq -r '.outDir // empty')
    if [ -z "$DECK_DIR" ]; then
      echo "{\"success\":false,\"error\":\"deckDir is required for ${ACTION} action\"}" >&2
      exit 1
    fi
    if [ -z "$OUT_DIR" ] && { [ "$ACTION" = "build-3d" ] || [ "$ACTION" = "verify-3d" ]; }; then
      echo "{\"success\":false,\"error\":\"outDir is required for ${ACTION} action\"}" >&2
      exit 1
    fi
    set -- "${ACTION%-3d}" "$DECK_DIR"
    if [ -n "$OUT_DIR" ]; then set -- "$@" "$OUT_DIR"; fi
    if [ "$(printf '%s' "$INPUT" | jq -r '.force // false')" = "true" ]; then set -- "$@" --force; fi
    node "${SCRIPT_DIR}/scripts/deck3d.mjs" "$@"
    ;;

  *)
    echo "{\"success\":false,\"error\":\"Unknown action: ${ACTION}. Use: info, scaffold, density-check, verify, check-3d, build-3d, stills-3d, verify-3d\"}" >&2
    exit 1
    ;;
esac
