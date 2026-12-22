#!/bin/bash
# =============================================================================
# gmail-send — Send an email from the owner's Gmail
#
# Backed by POST /api/google/gmail/send. Refuses without --to and --subject.
# With --dry-run or CREWLY_GMAIL_SEND_DRY_RUN=1 nothing is sent and no
# request is made: the message preview is printed instead.
#
# Usage:
#   bash execute.sh --to a@b.c --subject "Hi" --text "Hello" [--cc x@y.z]
#                   [--thread-id <id>] [--in-reply-to "<msgid>"]
#                   [--attach <path>]... [--dry-run]
#   bash execute.sh '{"to":"a@b.c","subject":"Hi","text":"Hello"}'
# =============================================================================
set -euo pipefail
SCRIPT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
source "${SCRIPT_DIR}/../../_common/lib.sh"

print_usage() {
  cat <<'EOF_USAGE'
Usage:
  bash execute.sh --to a@b.c --subject "Hi" --text "Hello" [--cc x@y.z]
                  [--thread-id <gmail thread id>] [--in-reply-to "<message-id>"]
                  [--attach <path>]... [--dry-run]
  bash execute.sh '{"to":"a@b.c","subject":"Hi","text":"Hello"}'

Options:
  --to            Recipient(s), comma-separated (required)
  --subject       Subject (required)
  --text          Plain-text body (or --text-file <path>)
  --text-file     Read the body from a file
  --cc            Cc recipient(s)
  --thread-id     Reply inside this Gmail thread
  --in-reply-to   Message-ID being answered (sets In-Reply-To / References)
  --attach        Attach a local file; repeat for more (25 MB total).
                  JSON input: "attach": ["a.pdf","b.pdf"]
  --update-draft  Replace the draft you made earlier (its draftId) with this content;
                  the owner gets a new card for the new version
  --delete-draft  Delete a draft you made earlier (its draftId); needs no other options
  --dry-run       Preview only; nothing is sent (also: CREWLY_GMAIL_SEND_DRY_RUN=1)
  --account     Which connected Google account to act as (default: your primary)
  --help | -h     Show this help
EOF_USAGE
}

INPUT_JSON=""
TO=""; CC=""; SUBJECT=""; TEXT=""; TEXT_FILE=""; THREAD_ID=""; IN_REPLY_TO=""
ATTACH=()
DRY_RUN="${CREWLY_GMAIL_SEND_DRY_RUN:-}"

if [[ $# -gt 0 && ${1:0:1} == '{' ]]; then
  INPUT_JSON="$1"
  shift || true
fi

ACCOUNT=""; UPDATE_DRAFT=""; DELETE_DRAFT=""
while [[ $# -gt 0 ]]; do
  case "$1" in
    --to)          [ $# -ge 2 ] || error_exit "--to requires a value";          TO="$2";          shift 2 ;;
    --cc)          [ $# -ge 2 ] || error_exit "--cc requires a value";          CC="$2";          shift 2 ;;
    --subject)     [ $# -ge 2 ] || error_exit "--subject requires a value";     SUBJECT="$2";     shift 2 ;;
    --text|--body) [ $# -ge 2 ] || error_exit "--text requires a value";        TEXT="$2";        shift 2 ;;
    --text-file)   [ $# -ge 2 ] || error_exit "--text-file requires a value";   TEXT_FILE="$2";   shift 2 ;;
    --thread-id)   [ $# -ge 2 ] || error_exit "--thread-id requires a value";   THREAD_ID="$2";   shift 2 ;;
    --in-reply-to) [ $# -ge 2 ] || error_exit "--in-reply-to requires a value"; IN_REPLY_TO="$2"; shift 2 ;;
    --attach)      [ $# -ge 2 ] && [ -n "$2" ] || error_exit "--attach requires a file path"; ATTACH+=("$2"); shift 2 ;;
    --update-draft) [ $# -ge 2 ] && [ -n "$2" ] || error_exit "--update-draft requires a draft id"; UPDATE_DRAFT="$2"; shift 2 ;;
    --delete-draft) [ $# -ge 2 ] && [ -n "$2" ] || error_exit "--delete-draft requires a draft id"; DELETE_DRAFT="$2"; shift 2 ;;
    --dry-run)     DRY_RUN=1; shift ;;
    --account)  [ $# -ge 2 ] || error_exit "--account requires a value"; ACCOUNT="$2"; shift 2 ;;
    --help|-h)     print_usage; exit 0 ;;
    *) unknown_arg_exit "$1" ;;
  esac
done

if [ -n "$INPUT_JSON" ]; then
  INPUT=$(read_json_input "$INPUT_JSON")
  [ -z "$TO" ]          && TO=$(printf '%s' "$INPUT" | jq -r '.to // empty')
  [ -z "$CC" ]          && CC=$(printf '%s' "$INPUT" | jq -r '.cc // empty')
  [ -z "$SUBJECT" ]     && SUBJECT=$(printf '%s' "$INPUT" | jq -r '.subject // empty')
  [ -z "$TEXT" ]        && TEXT=$(printf '%s' "$INPUT" | jq -r '.text // .body // empty')
  [ -z "$THREAD_ID" ]   && THREAD_ID=$(printf '%s' "$INPUT" | jq -r '.threadId // empty')
  [ -z "$IN_REPLY_TO" ] && IN_REPLY_TO=$(printf '%s' "$INPUT" | jq -r '.inReplyTo // empty')
  [ -z "$DRY_RUN" ]     && DRY_RUN=$(printf '%s' "$INPUT" | jq -r 'if .dryRun == true then "1" else "" end')
  [ -z "$ACCOUNT" ] && ACCOUNT=$(printf '%s' "$INPUT" | jq -r '.account // empty')
  if [ "${#ATTACH[@]}" -eq 0 ]; then
    # "attach": a path or a list of paths. Anything else is an error, never "no files".
    JSON_ATTACH=$(printf '%s' "$INPUT" | jq -r '(.attach // .attachments // []) | (if type == "string" then [.] else . end)
      | if type == "array" and all(.[]; type == "string" and . != "" and (contains("\n") | not)) then .[] else error("bad attach") end' 2>/dev/null) \
      || error_exit '"attach" must be a file path or a list of file paths'
    while IFS= read -r file; do
      [ -n "$file" ] && ATTACH+=("$file")
    done <<< "$JSON_ATTACH"
  fi
fi
# Route the call at one connected Google account; unset means the default.
[ -n "$ACCOUNT" ] && export CREWLY_GOOGLE_ACCOUNT="$ACCOUNT"

if [ -n "$TEXT_FILE" ]; then
  [ -f "$TEXT_FILE" ] || error_exit "text file not found: $TEXT_FILE"
  TEXT=$(cat "$TEXT_FILE")
fi

if [ -n "$UPDATE_DRAFT" ] && [ -n "$DELETE_DRAFT" ]; then
  error_exit "use --update-draft or --delete-draft, not both"
fi

# Delete a draft this skill made. The backend refuses any draft it did not create.
if [ -n "$DELETE_DRAFT" ]; then
  if [ "$DRY_RUN" = "1" ]; then
    jq -cn --arg d "$DELETE_DRAFT" '{success: true, dryRun: true, preview: ("Would delete draft " + $d)}'
    exit 0
  fi
  RESPONSE=$(api_call DELETE "/google/gmail/drafts/${DELETE_DRAFT}" 2>&1) || {
    printf '%s' "$RESPONSE" | jq -c '{success: false, reason: (.details.error // .details // .error // "unknown"), hint: (.details.hint // ""), message: (.details.message // "")}' 2>/dev/null \
      || jq -n --arg r "$RESPONSE" '{success: false, reason: $r}'
    exit 1
  }
  printf '%s' "$RESPONSE" | jq -c '{success: (.success // false), deleted: (.data.deleted // false), draftId: .data.draftId, message: .data.message}'
  exit 0
fi

require_param "to (--to)" "$TO"
require_param "subject (--subject)" "$SUBJECT"
require_param "text (--text or --text-file)" "$TEXT"

# The backend reads the files, so it needs absolute paths. It is also what
# decides which files may be attached; this only catches the obvious early.
ATTACH_JSON='[]'
ATTACH_PREVIEW=""
if [ "${#ATTACH[@]}" -gt 0 ]; then
  for file in "${ATTACH[@]}"; do
    case "$file" in /*) ;; *) file="${PWD}/${file}" ;; esac
    [ -e "$file" ] || error_exit "attachment not found: $file"
    [ -f "$file" ] || error_exit "attachment is not a regular file: $file"
    ATTACH_JSON=$(printf '%s' "$ATTACH_JSON" | jq -c --arg p "$file" '. + [$p]')
    ATTACH_PREVIEW="${ATTACH_PREVIEW}
Attachment: $(basename "$file") ($(wc -c < "$file" | tr -d ' ') B)"
  done
fi

# Dry run: no request leaves this machine. Print a readable preview of the
# headers and body exactly as they will be sent.
if [ "$DRY_RUN" = "1" ]; then
  PREVIEW="To: ${TO}"
  [ -n "$CC" ] && PREVIEW="${PREVIEW}
Cc: ${CC}"
  PREVIEW="${PREVIEW}
Subject: ${SUBJECT}"
  [ -n "$IN_REPLY_TO" ] && PREVIEW="${PREVIEW}
In-Reply-To: ${IN_REPLY_TO}"
  [ -n "$THREAD_ID" ] && PREVIEW="${PREVIEW}
X-Gmail-Thread: ${THREAD_ID}"
  PREVIEW="${PREVIEW}${ATTACH_PREVIEW}"
  PREVIEW="${PREVIEW}

${TEXT}"
  jq -cn --arg p "$PREVIEW" '{success: true, dryRun: true, preview: $p}'
  exit 0
fi

BODY=$(jq -cn --arg to "$TO" --arg cc "$CC" --arg subject "$SUBJECT" --arg text "$TEXT" \
  --arg threadId "$THREAD_ID" --arg inReplyTo "$IN_REPLY_TO" --argjson attachments "$ATTACH_JSON" \
  '{to: $to, subject: $subject, text: $text}
   + (if $cc != "" then {cc: $cc} else {} end)
   + (if $threadId != "" then {threadId: $threadId} else {} end)
   + (if $inReplyTo != "" then {inReplyTo: $inReplyTo} else {} end)
   + (if ($attachments | length) > 0 then {attachmentPaths: $attachments} else {} end)')

if [ -n "$UPDATE_DRAFT" ]; then
  RESPONSE=$(api_call PUT "/google/gmail/drafts/${UPDATE_DRAFT}" "$BODY" 2>&1)
else
  RESPONSE=$(api_call POST "/google/gmail/send" "$BODY" 2>&1)
fi || {
  printf '%s' "$RESPONSE" | jq -c '{success: false, reason: (.details.error // .details // .error // "unknown"), hint: (.details.hint // ""), message: (.details.message // "")} + (if .details.reconnectLinkSent == true then {reconnectLinkSent: true} else {} end)' 2>/dev/null \
    || jq -n --arg r "$RESPONSE" '{success: false, reason: $r}'
  exit 1
}

# A backend older than this skill ignores attachmentPaths and makes the mail
# without the files. That must never read as success.
WANTED=$(printf '%s' "$ATTACH_JSON" | jq 'length')
GOT=$(printf '%s' "$RESPONSE" | jq '.data.attachments // [] | length' 2>/dev/null || echo 0)
if [ "$WANTED" -ne "$GOT" ]; then
  printf '%s' "$RESPONSE" | jq -c --arg m "Asked for ${WANTED} attachment(s) but the backend attached ${GOT}: it is older than this skill. A draft (or mail) may now exist WITHOUT the files. Tell the owner not to send it; restart Crewly on the current version and retry." \
    '{success: false, reason: "attachments_missing", message: $m, draftId: .data.draftId, pendingId: .data.pendingId}'
  exit 1
fi

printf '%s' "$RESPONSE" | jq -c '{success: (.success // false), id: .data.id, threadId: .data.threadId}
  + (if .data.attachments then {attachments: .data.attachments} else {} end)
  + (if .data.drafted == true then {drafted: true, draftId: .data.draftId, pendingId: .data.pendingId, approvalCard: (.data.approvalCard // false), message: .data.message} else {} end)'
