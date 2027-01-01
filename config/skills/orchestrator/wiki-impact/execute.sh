#!/bin/bash
# wiki-impact — after a decision, the lines across a vault that still talk
# about its subject, old wordings first. Reads only.
#
# Usage:
#   bash execute.sh --vault /path --term "STEAM Fun" --term 合同 --old 未签 [--exclude llm-curated/x.md]
set -euo pipefail
SCRIPT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
source "${SCRIPT_DIR}/../../_common/lib.sh"

INPUT_JSON=""
VAULT_PATH=""
TERMS='[]'
OLDS='[]'
EXCLUDES='[]'

push() { jq -c --arg v "$2" '. + [$v]' <<<"$1"; }

if [[ $# -gt 0 && ${1:0:1} == '{' ]]; then
  INPUT_JSON="$1"; shift || true
fi

while [[ $# -gt 0 ]]; do
  case "$1" in
    --vault|-v)   VAULT_PATH="$2"; shift 2 ;;
    --term|-t)    TERMS=$(push "$TERMS" "$2"); shift 2 ;;
    --old|-o)     OLDS=$(push "$OLDS" "$2"); shift 2 ;;
    --exclude|-x) EXCLUDES=$(push "$EXCLUDES" "$2"); shift 2 ;;
    --json|-j)    INPUT_JSON="$2"; shift 2 ;;
    --help|-h)
      cat <<HELP
Usage:
  execute.sh --vault <path> --term <name> [--term <name>…] [--old <old wording>…] [--exclude <page>…]

Lists the lines in the vault that still talk about what was decided, the
ones in the old wording first. Makes no changes and no LLM calls.
HELP
      exit 0 ;;
    --) shift; break ;;
    *)
      if [[ -z "$INPUT_JSON" && ${1:0:1} == '{' ]]; then INPUT_JSON="$1"; shift
      else unknown_arg_exit "$1"; fi ;;
  esac
done

if [ -n "$INPUT_JSON" ]; then
  INPUT=$(read_json_input "$INPUT_JSON")
  [ -z "$VAULT_PATH" ] && VAULT_PATH=$(printf '%s' "$INPUT" | jq -r '.vaultPath // empty')
  [ "$TERMS" = '[]' ] && TERMS=$(printf '%s' "$INPUT" | jq -c '.terms // []')
  [ "$OLDS" = '[]' ] && OLDS=$(printf '%s' "$INPUT" | jq -c '.oldPhrases // []')
  [ "$EXCLUDES" = '[]' ] && EXCLUDES=$(printf '%s' "$INPUT" | jq -c '.exclude // []')
fi

require_param "vaultPath (--vault)" "$VAULT_PATH"
if [ "$TERMS" = '[]' ]; then
  error_exit "At least one --term is required: a name of the thing that was decided about."
fi

export _WI_V="$VAULT_PATH"
BODY=$(jq -n --argjson t "$TERMS" --argjson o "$OLDS" --argjson x "$EXCLUDES" '{vaultPath: env._WI_V, terms: $t, oldPhrases: $o, exclude: $x}')
unset _WI_V

api_call POST "/wiki/impact" "$BODY"
