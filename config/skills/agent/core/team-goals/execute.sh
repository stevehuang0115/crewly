#!/bin/bash
# Read a team's goals, or record where one of their results is now.
set -euo pipefail
SCRIPT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
source "${SCRIPT_DIR}/../../_common/lib.sh"

print_usage() {
  cat <<'EOF_USAGE'
Usage:
  bash execute.sh --team <team id>
  bash execute.sh --team <team id> --goal <goal id> --result <result id> --value 640

Options:
  --team      The team's id (yours is in your prompt)
  --goal      A goal's id, from the list
  --result    A result's id, from the list
  --value     Where the result is now (a number you measured)
  --help | -h Show this help
EOF_USAGE
}

TEAM=""
GOAL=""
RESULT=""
VALUE=""
while [[ $# -gt 0 ]]; do
  case "$1" in
    --team|--goal|--result|--value) [[ $# -ge 2 && -n "$2" ]] || error_exit "Flag $1 needs a value. Use --help for usage." ;;
  esac
  case "$1" in
    --team) TEAM="$2"; shift 2 ;;
    --goal) GOAL="$2"; shift 2 ;;
    --result) RESULT="$2"; shift 2 ;;
    --value) VALUE="$2"; shift 2 ;;
    --help|-h) print_usage; exit 0 ;;
    *) error_exit "Unknown option: $1. Use --help for usage." ;;
  esac
done
require_param "team (--team)" "$TEAM"
for id in "$TEAM" "$GOAL" "$RESULT"; do
  [[ -z "$id" || "$id" =~ ^[A-Za-z0-9][A-Za-z0-9._-]*$ ]] || error_exit "Not an id: $id"
done

if [ -z "$GOAL$RESULT$VALUE" ]; then
  api_call GET "/team-goals/${TEAM}"
  exit 0
fi
require_param "goal (--goal)" "$GOAL"
require_param "result (--result)" "$RESULT"
[[ "$VALUE" =~ ^-?[0-9]+(\.[0-9]+)?$ ]] || error_exit "--value must be a plain number, e.g. 640 or 12.5"
api_call POST "/team-goals/${TEAM}/${GOAL}/results/${RESULT}" "$(jq -n --argjson v "$VALUE" '{current: $v}')"
