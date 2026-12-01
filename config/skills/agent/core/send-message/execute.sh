#!/bin/bash
# Send a direct message to another agent's terminal session.
# Supports CLI flags (preferred), legacy JSON, stdin pipe, or @filepath.
set -euo pipefail
SCRIPT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
source "${SCRIPT_DIR}/../../_common/lib.sh"

print_usage() {
  cat <<'EOF_USAGE'
Usage:
  # CLI flags (preferred)
  bash execute.sh --to agent-session --message "Please implement feature X"

  # Message from stdin (for multi-line or special characters)
  echo "Implement feature X — it's urgent" | bash execute.sh --to agent-session

  # Message from file
  bash execute.sh --to agent-session --message-file /tmp/task.txt

  # Legacy JSON (backward compatible)
  bash execute.sh '{"to":"agent-session","message":"..."}'

Options:
  --to       | -t   Target agent session name (required)
  --message  | -m   Message text (required unless piped via stdin)
  --message-file    Read message from file path
  --urgent          Hold / plan change for a BUSY agent: shown at its next tool call
                    (honoured only from its lead, its delegator or the orchestrator)
  --fyi             Status note that needs no answer: starts no turn, delivered with
                    the recipient's next turn (within 2 h at the latest)
  --json     | -j   Raw JSON payload (same as legacy)
  --help     | -h   Show this help
EOF_USAGE
}

INPUT_JSON=""
TO=""
MESSAGE=""
URGENT="false"
FYI="false"

# Detect legacy JSON argument
if [[ $# -gt 0 && ${1:0:1} == '{' ]]; then
  INPUT_JSON="$1"
  shift || true
fi

# A value flag at the end of the line (or followed by another of this skill's
# flags) has no value: say so instead of failing on an unset "$2". Any other
# value is kept, so a message may still start with "-".
flag_value() {
  if [[ $# -lt 2 ]]; then
    error_exit "Flag $1 needs a value, e.g. $1 <value>. Use --help for usage."
  fi
  case "$2" in
    --to|-t|--message|-m|--message-file|--json|-j|--help|-h)
      error_exit "Flag $1 needs a value, e.g. $1 <value>. Use --help for usage." ;;
  esac
}

while [[ $# -gt 0 ]]; do
  case "$1" in
    --to|-t|--message|-m|--message-file|--json|-j) flag_value "$@" ;;
  esac
  case "$1" in
    --to|-t)
      TO="$2"
      shift 2
      ;;
    --message|-m)
      MESSAGE="$2"
      shift 2
      ;;
    --message-file)
      MESSAGE="$(cat "$2")"
      shift 2
      ;;
    --json|-j)
      INPUT_JSON="$2"
      shift 2
      ;;
    --urgent)
      URGENT="true"
      shift
      ;;
    --fyi)
      FYI="true"
      shift
      ;;
    --help|-h)
      print_usage
      exit 0
      ;;
    --)
      shift
      break
      ;;
    *)
      if [[ -z "$INPUT_JSON" && ${1:0:1} == '{' ]]; then
        INPUT_JSON="$1"
        shift
      else
        unknown_arg_exit "$1"
      fi
      ;;
  esac
done

# Read from stdin if no message yet
if [ -z "$INPUT_JSON" ] && [ -z "$MESSAGE" ] && [ ! -t 0 ]; then
  STDIN_DATA="$(cat)"
  if [[ ${STDIN_DATA:0:1} == '{' ]]; then
    INPUT_JSON="$STDIN_DATA"
  else
    MESSAGE="$STDIN_DATA"
  fi
fi

# Parse JSON if provided
if [ -n "$INPUT_JSON" ]; then
  INPUT=$(read_json_input "$INPUT_JSON")
  [ -z "$TO" ] && TO=$(printf '%s' "$INPUT" | jq -r '.to // .sessionName // empty')
  [ -z "$MESSAGE" ] && MESSAGE=$(printf '%s' "$INPUT" | jq -r '.message // empty')
  [ "$FYI" = "false" ] && FYI=$(printf '%s' "$INPUT" | jq -r 'if .fyi == true then "true" else "false" end')
fi

require_param "to (--to)" "$TO"
require_param "message (--message)" "$MESSAGE"

BODY=$(jq -n --arg data "$MESSAGE" --arg mode "message" --arg urgent "$URGENT" --arg fyi "$FYI" \
  '{data: $data, mode: $mode}
   + (if $urgent == "true" then {urgent: true} else {} end)
   + (if $fyi == "true" then {fyi: true} else {} end)')

RESP=$(api_call POST "/terminal/${TO}/write" "$BODY")

# A 202 `queued` answer means the message was NOT typed into the recipient's
# session yet: it is held on its queue (recipient mid-turn, daily token cap
# `spendCapped`, agent still starting, session down, …) and delivered
# automatically later (#937). The skill never waits for a busy recipient.
# Say so plainly so the sender neither treats it as read nor resends it.
if printf '%s' "$RESP" | jq -e 'type == "object" and .queued == true' >/dev/null 2>&1; then
  printf '%s' "$RESP" | jq -c --arg to "$TO" '. + {
    delivered: false,
    note: (if .fyi == true
      then "Held as FYI: \($to) gets it with its next turn (within 2 h at the latest); it starts no turn of its own. Do not resend; expect no reply."
      elif .spendCapped == true
      then "Not delivered yet: \($to) has hit its daily token cap and takes no new turns. Your message is queued and is delivered automatically when the cap resets at midnight or the owner boosts it. Do not resend; do not wait on a reply today."
      else "Not delivered yet: \($to) is busy or not ready. Your message is queued\(if .position then " (position \(.position))" else "" end) and is delivered automatically when \($to) is idle. Do not resend and do not wait for it; carry on."
      end)
  }'
elif printf '%s' "$RESP" | jq -e 'type == "object" and .duplicate == true' >/dev/null 2>&1; then
  # The same message to the same agent was sent recently: not delivered again.
  printf '%s' "$RESP" | jq -c --arg to "$TO" '. + {
    note: "Not sent again: you already sent \($to) this exact message recently. Do not resend; wait for a reply if one is needed."
  }'
else
  printf '%s\n' "$RESP"
fi
