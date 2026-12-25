#!/bin/bash
# List a plugin you made in the owner's Toolbox, on this machine only.
set -euo pipefail
SCRIPT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
source "${SCRIPT_DIR}/../../_common/lib.sh"

print_usage() {
  cat <<'EOF_USAGE'
Usage:
  bash execute.sh --dir /path/to/my-plugin

Options:
  --dir       The plugin's folder, with a plugin.json in it
  --help | -h Show this help
EOF_USAGE
}

DIR=""
while [[ $# -gt 0 ]]; do
  case "$1" in
    --dir) [[ $# -ge 2 && -n "$2" ]] || error_exit "Flag --dir needs a value."; DIR="$2"; shift 2 ;;
    --help|-h) print_usage; exit 0 ;;
    *) error_exit "Unknown option: $1. Use --help for usage." ;;
  esac
done
require_param "dir (--dir)" "$DIR"
[ -f "$DIR/plugin.json" ] || error_exit "No plugin.json in $DIR"
DIR="$(cd "$DIR" && pwd)"
api_call POST "/crewly-plugins/own" "$(jq -n --arg dir "$DIR" '{dir: $dir}')"
