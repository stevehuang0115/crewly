#!/bin/bash
# Mark a folder as intermediate work that may be cleaned once it sits unused.
set -euo pipefail
SCRIPT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
source "${SCRIPT_DIR}/../../_common/lib.sh"

print_usage() {
  cat <<'EOF_USAGE'
Usage:
  bash execute.sh --path /path/to/folder [--after-days 30] [--label "what it is"]

Options:
  --path        The folder that holds intermediate files
  --after-days  Days without a change after which it may be cleaned (default 30)
  --label       What the owner reads on their storage page
  --help | -h   Show this help
EOF_USAGE
}

DIR=""; DAYS="30"; LABEL=""
while [[ $# -gt 0 ]]; do
  case "$1" in
    --path) [[ $# -ge 2 && -n "$2" ]] || error_exit "Flag --path needs a value."; DIR="$2"; shift 2 ;;
    --after-days) [[ $# -ge 2 && -n "$2" ]] || error_exit "Flag --after-days needs a value."; DAYS="$2"; shift 2 ;;
    --label) [[ $# -ge 2 && -n "$2" ]] || error_exit "Flag --label needs a value."; LABEL="$2"; shift 2 ;;
    --help|-h) print_usage; exit 0 ;;
    *) error_exit "Unknown option: $1. Use --help for usage." ;;
  esac
done
require_param "path (--path)" "$DIR"
[[ "$DAYS" =~ ^[0-9]+$ && "$DAYS" -ge 1 ]] || error_exit "--after-days must be a whole number of days, 1 or more."
[ -d "$DIR" ] || error_exit "Not a folder: $DIR"
DIR="$(cd "$DIR" && pwd)"
api_call POST "/cleanup/intermediates" "$(jq -n --arg path "$DIR" --argjson days "$DAYS" --arg label "$LABEL" '{path: $path, afterDays: $days} + (if $label == "" then {} else {label: $label} end)')"
