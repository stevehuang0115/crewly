#!/bin/bash
# team-stats — tasks finished and owner answers for a team, recent days
# against what is on record before. Look here before asking the owner for a
# number about the team's own work.
set -euo pipefail
SCRIPT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
source "${SCRIPT_DIR}/../../_common/lib.sh"

print_usage() {
  cat <<'EOF_USAGE'
Usage:
  bash execute.sh                     Your own team, last 30 days against before
  bash execute.sh --days 7            Last 7 days against before (1-365)
  bash execute.sh --team Marketing    Another team, by name or id
  bash execute.sh '{"team":"Marketing","days":7}'

Output: { success, stats: { team, recent, before, byMonth, records, notes } }
  Read notes and records: they say what is counted and since when.
EOF_USAGE
}

TEAM=""; DAYS=""
if [[ $# -gt 0 && ${1:0:1} == '{' ]]; then
  J="$1"; shift
  TEAM=$(printf '%s' "$J" | jq -r '.team // empty')
  DAYS=$(printf '%s' "$J" | jq -r '.days // empty')
fi
while [[ $# -gt 0 ]]; do
  case "$1" in
    --team|-t) [ $# -ge 2 ] || error_exit "--team requires a value"; TEAM="$2"; shift 2 ;;
    --days|-d) [ $# -ge 2 ] || error_exit "--days requires a value"; DAYS="$2"; shift 2 ;;
    --help|-h) print_usage; exit 0 ;;
    *) error_exit "Unknown option: $1 (see --help)" ;;
  esac
done

QS=""
[ -n "$TEAM" ] && QS="team=$(printf '%s' "$TEAM" | jq -sRr @uri)"
[ -n "$DAYS" ] && QS="${QS:+$QS&}days=$(printf '%s' "$DAYS" | jq -sRr @uri)"
ENDPOINT="/task-pool/team-stats${QS:+?$QS}"
if [ "${CREWLY_SKILL_DRY_RUN:-}" = "1" ]; then
  echo "GET $ENDPOINT"
  exit 0
fi
api_call GET "$ENDPOINT" | jq '{success, stats: .data}'
