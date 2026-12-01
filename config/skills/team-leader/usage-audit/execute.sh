#!/bin/bash
# Usage audit: where your team's tokens were wasted, and what to change.
#
# Usage:
#   execute.sh [--since 7d] [--until DATE] [--team CE] [--text]
#   execute.sh '{"since":"3d","team":"CE","text":true}'
#
# --text prints only the short summary. Read-only: it changes nothing.
# A team lead sees only its own team (--team defaults to it).
set -euo pipefail
SCRIPT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
source "${SCRIPT_DIR}/../_common/lib.sh"

SINCE=""
UNTIL=""
TEAM=""
TEXT="false"
INPUT_JSON=""

if [[ $# -gt 0 && ${1:0:1} == '{' ]]; then
  INPUT_JSON="$1"
  shift || true
fi

while [[ $# -gt 0 ]]; do
  case "$1" in
    --since) SINCE="$2"; shift 2 ;;
    --until) UNTIL="$2"; shift 2 ;;
    --team)  TEAM="$2";  shift 2 ;;
    --text)  TEXT="true"; shift ;;
    --help|-h)
      echo "Usage: execute.sh [--since 7d] [--until DATE] [--team NAME_OR_ID] [--text]"
      exit 0 ;;
    *) shift ;;
  esac
done

if [[ -n "$INPUT_JSON" ]]; then
  [[ -z "$SINCE" ]] && SINCE=$(echo "$INPUT_JSON" | jq -r '.since // empty' 2>/dev/null || true)
  [[ -z "$UNTIL" ]] && UNTIL=$(echo "$INPUT_JSON" | jq -r '.until // empty' 2>/dev/null || true)
  [[ -z "$TEAM" ]]  && TEAM=$(echo "$INPUT_JSON" | jq -r '.team // empty' 2>/dev/null || true)
  if [[ "$TEXT" != "true" ]]; then TEXT=$(echo "$INPUT_JSON" | jq -r '.text // false' 2>/dev/null || echo false); fi
fi

QUERY=$(jq -rn --arg since "${SINCE:-7d}" --arg until "$UNTIL" --arg team "$TEAM" \
  '[ "since=" + ($since|@uri),
     (if $until != "" then "until=" + ($until|@uri) else empty end),
     (if $team != "" then "team=" + ($team|@uri) else empty end) ] | join("&")')

if ! RESP=$(api_call_full GET "/usage-audit?${QUERY}"); then
  error_exit "Could not run the usage audit"
fi

if [[ "$TEXT" == "true" ]]; then
  printf '%s' "$RESP" | jq -r '.data.summary // .error // "No audit"'
  exit 0
fi

# Compact: the full body repeats each proposal under its finding and lists every session.
printf '%s' "$RESP" | jq '
  if .success then .data | {
    summary, team, window,
    coverage: { transcripts: .coverage.transcripts, sessions: (.coverage.sessions | length), ambiguousTranscripts: .coverage.ambiguousTranscripts },
    totals, byKind, flaggedMessageTokens,
    findings: [ .findings[] | { id, title, metric, count, tokens, share,
                examples: [ .examples[] | { agent, from, at, tokens, workItemId, excerpt } ] } ],
    proposals,
    agents: [ .agents[] | { name, session, tokens, share, avgContext, colleagueWakes, noopWakes, compactions } ],
    workItems, deliverables, trend, notes }
  else . end'
