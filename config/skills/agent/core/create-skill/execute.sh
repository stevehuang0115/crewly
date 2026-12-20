#!/bin/bash
# =============================================================================
# create-skill — scaffold a new skill for your team, or check one.
#
# Creating first looks for an existing skill that covers the same need and
# refuses a near-copy (reason: overlap, with the list): use or extend that
# one. Go on only with --new-because "<why none can be extended>".
# Backed by POST /api/skill-setup/create and /api/skill-setup/check.
#
# Usage:
#   bash execute.sh --name "Weekly Report" --description "…what and when…" [--id weekly-report]
#                   [--category content] [--tags a,b] [--triggers "x,y"] [--script] [--new-because "…"]
#   bash execute.sh --check weekly-report
#   bash execute.sh '{"name":"…","description":"…","withScript":true}'
#   bash execute.sh '{"check":"weekly-report"}'
# =============================================================================
set -euo pipefail
SCRIPT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
source "${SCRIPT_DIR}/../../_common/lib.sh"

print_usage() {
  cat <<'EOF_USAGE'
Usage:
  bash execute.sh --name "<name>" --description "<what it does and when to use it>" [options]
  bash execute.sh --check <skill-id>

Options:
  --name          Skill name (required to create)
  --description   What it does AND when to use it, 20+ characters (required to create)
  --id            kebab-case id (default: from the name; required for a non-latin name)
  --category      Category (default: custom)
  --tags          Comma-separated tags
  --triggers      Comma-separated phrases that should bring this skill to mind
  --script        Also scaffold execute.sh and execute.test.sh
  --new-because   Why no existing skill can be extended (required when one overlaps)
  --check         Lint, test and scan a skill made on this machine
  --help | -h     Show this help
EOF_USAGE
}

INPUT_JSON=""; NAME=""; DESC=""; ID=""; CATEGORY=""; TAGS=""; TRIGGERS=""; SCRIPT=false; BECAUSE=""; CHECK=""
if [[ $# -gt 0 && ${1:0:1} == '{' ]]; then INPUT_JSON="$1"; shift || true; fi
while [[ $# -gt 0 ]]; do
  case "$1" in
    --name)        [ $# -ge 2 ] || error_exit "--name requires a value"; NAME="$2"; shift 2 ;;
    --description) [ $# -ge 2 ] || error_exit "--description requires a value"; DESC="$2"; shift 2 ;;
    --id)          [ $# -ge 2 ] || error_exit "--id requires a value"; ID="$2"; shift 2 ;;
    --category)    [ $# -ge 2 ] || error_exit "--category requires a value"; CATEGORY="$2"; shift 2 ;;
    --tags)        [ $# -ge 2 ] || error_exit "--tags requires a value"; TAGS="$2"; shift 2 ;;
    --triggers)    [ $# -ge 2 ] || error_exit "--triggers requires a value"; TRIGGERS="$2"; shift 2 ;;
    --script)      SCRIPT=true; shift ;;
    --new-because) [ $# -ge 2 ] || error_exit "--new-because requires a value"; BECAUSE="$2"; shift 2 ;;
    --check)       [ $# -ge 2 ] || error_exit "--check requires a skill id"; CHECK="$2"; shift 2 ;;
    --help|-h)     print_usage; exit 0 ;;
    *) unknown_arg_exit "$1" ;;
  esac
done
if [ -n "$INPUT_JSON" ]; then
  INPUT=$(read_json_input "$INPUT_JSON")
  [ -z "$CHECK" ] && CHECK=$(printf '%s' "$INPUT" | jq -r '.check // empty')
  [ -z "$NAME" ] && NAME=$(printf '%s' "$INPUT" | jq -r '.name // empty')
  [ -z "$DESC" ] && DESC=$(printf '%s' "$INPUT" | jq -r '.description // empty')
  [ -z "$ID" ] && ID=$(printf '%s' "$INPUT" | jq -r '.id // empty')
  [ -z "$CATEGORY" ] && CATEGORY=$(printf '%s' "$INPUT" | jq -r '.category // empty')
  [ -z "$TAGS" ] && TAGS=$(printf '%s' "$INPUT" | jq -r '(.tags // []) | if type == "array" then join(",") else . end')
  [ -z "$TRIGGERS" ] && TRIGGERS=$(printf '%s' "$INPUT" | jq -r '(.triggers // []) | if type == "array" then join(",") else . end')
  [ -z "$BECAUSE" ] && BECAUSE=$(printf '%s' "$INPUT" | jq -r '.newBecause // empty')
  [ "$(printf '%s' "$INPUT" | jq -r '.withScript // false')" = "true" ] && SCRIPT=true
fi

if [ -n "$CHECK" ]; then
  ENDPOINT="/skill-setup/check"
  BODY=$(jq -cn --arg id "$CHECK" '{id: $id}')
else
  require_param "name (--name)" "$NAME"
  require_param "description (--description)" "$DESC"
  ENDPOINT="/skill-setup/create"
  BODY=$(jq -cn --arg name "$NAME" --arg description "$DESC" --arg id "$ID" --arg category "$CATEGORY" \
    --arg tags "$TAGS" --arg triggers "$TRIGGERS" --arg because "$BECAUSE" --argjson script "$SCRIPT" \
    'def list($s): $s | split(",") | map(gsub("^\\s+|\\s+$"; "")) | map(select(length > 0));
     {name: $name, description: $description}
     + (if $id != "" then {id: $id} else {} end)
     + (if $category != "" then {category: $category} else {} end)
     + (if $tags != "" then {tags: list($tags)} else {} end)
     + (if $triggers != "" then {triggers: list($triggers)} else {} end)
     + (if $script then {withScript: true} else {} end)
     + (if $because != "" then {newBecause: $because} else {} end)')
fi

ERR_FILE=$(mktemp); trap 'rm -f "$ERR_FILE"' EXIT
RESPONSE=$(api_call POST "$ENDPOINT" "$BODY" 2>"$ERR_FILE") || {
  ERR=$(tail -n 1 "$ERR_FILE")
  printf '%s' "$ERR" | jq -c '{success: false,
      reason: (.details.code // "failed"),
      error: (.details.error // .error // "request failed")}
    + (if .details.overlaps then {overlaps: .details.overlaps} else {} end)' 2>/dev/null \
    || jq -cn --arg e "$ERR" '{success: false, reason: "failed", error: $e}'
  exit 1
}

printf '%s' "$RESPONSE" | jq -c '.data | {success: true} + .'
