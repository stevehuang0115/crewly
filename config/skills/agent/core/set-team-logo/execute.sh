#!/bin/bash
# Set the logo of your team: an emoji, a colour, or a picture file.
set -euo pipefail
SCRIPT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
source "${SCRIPT_DIR}/../../_common/lib.sh"

# Largest picture the machine keeps, as a data URL (characters).
MAX_CHARS=24576

print_usage() {
  cat <<'EOF_USAGE'
Usage:
  bash execute.sh --emoji "🎬"
  bash execute.sh --image /path/to/logo.png
  bash execute.sh --color "#2563eb"
  bash execute.sh --clear

Options:
  --emoji         One emoji
  --image         A picture file (PNG, JPEG, WebP; others where the computer can read them).
                  It is cut to its middle square and shrunk to 96 px.
  --color         A colour, #rrggbb (the team's first letter stands on it)
  --clear         Back to the default
  --team          Team name or id (default: your own team; only the orchestrator sets another team's)
  --help | -h     Show this help
EOF_USAGE
}

TYPE=""
VALUE=""
TEAM=""

pick() {
  [ -z "$TYPE" ] || error_exit "Give one of --emoji, --image, --color, --clear."
  TYPE="$1"
  VALUE="$2"
}

while [[ $# -gt 0 ]]; do
  case "$1" in
    --emoji|--image|--color|--team)
      [[ $# -ge 2 && -n "$2" ]] || error_exit "Flag $1 needs a value. Use --help for usage." ;;
  esac
  case "$1" in
    --emoji) pick emoji "$2"; shift 2 ;;
    --image) pick image "$2"; shift 2 ;;
    --color) pick color "$2"; shift 2 ;;
    --clear) pick clear ""; shift ;;
    --team) TEAM="$2"; shift 2 ;;
    --help|-h) print_usage; exit 0 ;;
    *) error_exit "Unknown option: $1. Use --help for usage." ;;
  esac
done
[ -n "$TYPE" ] || error_exit "Give one of --emoji, --image, --color, --clear. Use --help for usage."

# The middle square of a picture, 96 px, as JPEG or PNG. Args: source, target, format, quality.
square() {
  local src="$1" out="$2" format="$3" quality="$4"
  if command -v sips >/dev/null 2>&1; then
    local w h side
    w=$(sips -g pixelWidth "$src" 2>/dev/null | awk '/pixelWidth/{print $2}')
    h=$(sips -g pixelHeight "$src" 2>/dev/null | awk '/pixelHeight/{print $2}')
    [[ "$w" =~ ^[0-9]+$ && "$h" =~ ^[0-9]+$ ]] || return 1
    side=$(( w < h ? w : h ))
    if [ "$format" = "jpeg" ]; then
      sips -c "$side" "$side" -z 96 96 -s format jpeg -s formatOptions "$quality" "$src" --out "$out" >/dev/null 2>&1
    else
      sips -c "$side" "$side" -z 96 96 -s format png "$src" --out "$out" >/dev/null 2>&1
    fi
    return
  fi
  local im=""
  command -v magick >/dev/null 2>&1 && im="magick"
  [ -z "$im" ] && command -v convert >/dev/null 2>&1 && im="convert"
  [ -n "$im" ] || return 2
  "$im" "$src" -auto-orient -resize '96x96^' -gravity center -extent 96x96 -strip -quality "$quality" "${format}:${out}" >/dev/null 2>&1
}

data_url() {
  printf 'data:image/%s;base64,%s' "$1" "$(base64 < "$2" | tr -d '\n\r')"
}

if [ "$TYPE" = "image" ]; then
  [ -f "$VALUE" ] || error_exit "No such file: $VALUE"
  WORK=$(mktemp -d)
  trap 'rm -rf "$WORK"' EXIT
  URL=""
  # PNG keeps a see-through background; a photo that is too heavy that way goes as JPEG.
  for try in "png 100" "jpeg 85" "jpeg 60"; do
    set -- $try
    if square "$VALUE" "$WORK/logo" "$1" "$2" && [ -s "$WORK/logo" ]; then
      URL=$(data_url "$1" "$WORK/logo")
      [ "${#URL}" -le "$MAX_CHARS" ] && break
    fi
  done
  if [ -z "$URL" ]; then
    # No tool to shrink it: a picture that is small enough already goes as it is.
    case "$(printf '%s' "${VALUE##*.}" | tr '[:upper:]' '[:lower:]')" in
      png) KIND=png ;;
      jpg|jpeg) KIND=jpeg ;;
      webp) KIND=webp ;;
      *) error_exit "This picture could not be read. Use a PNG or JPEG file." ;;
    esac
    URL=$(data_url "$KIND" "$VALUE")
  fi
  [ "${#URL}" -le "$MAX_CHARS" ] || error_exit "The picture is too large even when shrunk. Use a simpler one, about 96x96 px."
  VALUE="$URL"
fi

BODY=$(jq -n --arg type "$TYPE" --arg value "$VALUE" --arg team "$TEAM" \
  '{team: (if $team == "" then true else $team end),
    avatar: (if $type == "clear" then null else {type: $type, value: $value} end)}')
api_call POST "/agent-avatars" "$BODY" | jq -c 'if .data.avatar.type == "image" then .data.avatar.value = "(picture)" else . end'
