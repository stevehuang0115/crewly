#!/bin/bash
# The team's change ledger for SOPs and norms: list changes, record a verdict
# (keep), take one back (revert), or retire an SOP or norm.
set -euo pipefail
SCRIPT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
source "${SCRIPT_DIR}/../../_common/lib.sh"
source "${SCRIPT_DIR}/../../../_common/team-change.sh"

CREWLY_HOME="${HOME}/.crewly"

INPUT=$(read_json_input "${1:-}")
[ -z "$INPUT" ] && INPUT='{}'

ACTION=$(printf '%s' "$INPUT" | jq -r '.action // "list"')
CHANGE_ID=$(printf '%s' "$INPUT" | jq -r '.changeId // empty')
KIND=$(printf '%s' "$INPUT" | jq -r '.kind // empty')
TARGET=$(printf '%s' "$INPUT" | jq -r '.id // empty')
REASON=$(printf '%s' "$INPUT" | jq -r '.reason // empty')
DAYS=$(printf '%s' "$INPUT" | jq -r '.days // 30')
TEAM_ID=$(printf '%s' "$INPUT" | jq -r '.teamId // empty')
SESSION_NAME=$(printf '%s' "$INPUT" | jq -r '.sessionName // empty')

if [ -z "$TEAM_ID" ]; then
  TEAM_ID=$(resolve_team_id "$SESSION_NAME") || error_exit "Could not resolve teamId. Provide teamId or sessionName."
fi
case "$TEAM_ID" in */*|.*) error_exit "Invalid teamId" ;; esac

TEAM_HOME="${CREWLY_HOME}/teams/${TEAM_ID}"
LEDGER="${TEAM_HOME}/${TEAM_CHANGE_DIR}/ledger.jsonl"
BY="${SESSION_NAME:-${CREWLY_SESSION_NAME:-unknown}}"

# The ledger as one JSON array (empty when there is none yet).
ledger() { if [ -f "$LEDGER" ]; then jq -sc '.' "$LEDGER"; else printf '[]'; fi; }

# One entry by id, or empty.
entry() { ledger | jq -c --arg id "$1" 'map(select(.id == $id)) | .[0] // empty'; }

# The verdict recorded for a change: "kept", "reverted" or empty.
verdict() {
  ledger | jq -r --arg id "$1" 'map(select(.refersTo == $id and (.action == "kept" or .action == "reverted"))) | last | .action // empty'
}

case "$ACTION" in
  list)
    ledger | jq --argjson days "$DAYS" '
      (now - $days * 86400) as $since
      | . as $all
      | [ $all[] | select(.action == "created" or .action == "updated" or .action == "retired")
          | select((.at | fromdateiso8601) >= $since)
          | . as $c
          | {id, at, kind, target, action, by, reason, watch,
             verdict: ([ $all[] | select(.refersTo == $c.id and (.action == "kept" or .action == "reverted")) ] | last | .action // "none yet"),
             ageDays: (((now - (.at | fromdateiso8601)) / 86400) | floor)} ]
      | {success: true, count: length, changes: .}'
    ;;

  keep)
    require_param "changeId" "$CHANGE_ID"
    [ -z "$REASON" ] && error_exit "reason is required: what you looked at and what it showed (the number from the change's \"watch\", before and after)."
    E=$(entry "$CHANGE_ID"); [ -z "$E" ] && error_exit "No change ${CHANGE_ID} in this team's ledger. Run team-changes with action list."
    [ "$(verdict "$CHANGE_ID")" = "reverted" ] && error_exit "Change ${CHANGE_ID} was already reverted."
    REL=$(printf '%s' "$E" | jq -r '.path')
    mkdir -p "${TEAM_HOME}/${TEAM_CHANGE_DIR}/versions"
    TC_ID="c-$(date +%Y%m%d-%H%M%S)-$(printf '%04x' $((RANDOM % 65536)))"
    TC_BEFORE_HASH=$(team_change_hash "${TEAM_HOME}/${REL}")
    TC_BACKUP=""
    team_change_commit "$TEAM_HOME" "$(printf '%s' "$E" | jq -r '.kind')" "$(printf '%s' "$E" | jq -r '.target')" "$REL" "kept" "$BY" "$REASON" "" "$CHANGE_ID"
    jq -n --arg id "$CHANGE_ID" '{success: true, action: "kept", changeId: $id}'
    ;;

  revert)
    require_param "changeId" "$CHANGE_ID"
    [ -z "$REASON" ] && error_exit "reason is required: what showed that the change did not help."
    E=$(entry "$CHANGE_ID"); [ -z "$E" ] && error_exit "No change ${CHANGE_ID} in this team's ledger. Run team-changes with action list."
    E_ACTION=$(printf '%s' "$E" | jq -r '.action')
    case "$E_ACTION" in created|updated|retired) ;; *) error_exit "Change ${CHANGE_ID} is a \"${E_ACTION}\" record, not a change to a file." ;; esac
    [ "$(verdict "$CHANGE_ID")" = "reverted" ] && error_exit "Change ${CHANGE_ID} was already reverted."
    REL=$(printf '%s' "$E" | jq -r '.path')
    FILE="${TEAM_HOME}/${REL}"
    NOW_HASH=$(team_change_hash "$FILE")
    if [ "$NOW_HASH" != "$(printf '%s' "$E" | jq -r '.afterHash')" ]; then
      error_exit "${REL} was changed again after ${CHANGE_ID}, so reverting it would also discard the later change. Revert the later change first (team-changes with action list shows them), or write the version you want with the update tool."
    fi
    BACKUP=$(printf '%s' "$E" | jq -r '.backup // empty')
    team_change_begin "$TEAM_HOME" "$REL"
    if [ -n "$BACKUP" ]; then
      [ -f "${TEAM_HOME}/${BACKUP}" ] || error_exit "The earlier version (${BACKUP}) is missing, so ${CHANGE_ID} cannot be reverted automatically."
      mkdir -p "$(dirname "$FILE")"
      cp "${TEAM_HOME}/${BACKUP}" "$FILE"
    else
      rm -f "$FILE"
    fi
    team_change_commit "$TEAM_HOME" "$(printf '%s' "$E" | jq -r '.kind')" "$(printf '%s' "$E" | jq -r '.target')" "$REL" "reverted" "$BY" "$REASON" "" "$CHANGE_ID"
    jq -n --arg id "$CHANGE_ID" --arg path "$FILE" --arg restored "$([ -n "$BACKUP" ] && echo "the version before the change" || echo "nothing: the file did not exist before, so it was removed")" \
      '{success: true, action: "reverted", changeId: $id, path: $path, restored: $restored}'
    ;;

  retire)
    case "$KIND" in sop) SUB="sops" ;; norm) SUB="norms" ;; *) error_exit "kind must be \"sop\" or \"norm\"." ;; esac
    require_param "id" "$TARGET"
    [ -z "$REASON" ] && error_exit "reason is required: why the team no longer needs it (merged into which one, or what replaced it)."
    case "$TARGET" in *..*|/*) error_exit "Invalid id" ;; esac
    REL="${SUB}/${TARGET%.md}.md"
    [ -f "${TEAM_HOME}/${REL}" ] || error_exit "No ${KIND} at ${REL}."
    team_change_begin "$TEAM_HOME" "$REL"
    rm -f "${TEAM_HOME}/${REL}"
    team_change_commit "$TEAM_HOME" "$KIND" "${TARGET%.md}" "$REL" "retired" "$BY" "$REASON" "the team works without it"
    jq -n --arg id "$TC_ID" --arg rel "$REL" '{success: true, action: "retired", changeId: $id, path: $rel, undo: "team-changes with action revert and this changeId"}'
    ;;

  *) error_exit "Unknown action \"${ACTION}\". Use list, keep, revert or retire." ;;
esac
