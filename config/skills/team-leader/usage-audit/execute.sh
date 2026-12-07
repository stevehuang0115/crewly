#!/bin/bash
# Usage audit: where your team's tokens were wasted, and what to change.
#
# Usage:
#   execute.sh [--since 7d] [--until DATE] [--team CE] [--text]
#   execute.sh --adopt <proposalId|normId> [--since 7d] [--team CE]
#   execute.sh --unadopt <proposalId|normId> [--team CE]
#   execute.sh '{"since":"3d","team":"CE","text":true}'
#   execute.sh '{"adopt":"handoff-publish-queue"}'
#
# --text prints only the short summary. The audit is read-only.
# --adopt records that you adopted a proposal (its baseline comes from the
# audit of the same window), so later audits report its follow-up;
# --unadopt forgets it once you reverted the norm. These write only your
# team's private adoption store.
# A team lead sees only its own team (--team defaults to it).
set -euo pipefail
SCRIPT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
source "${SCRIPT_DIR}/../_common/lib.sh"

SINCE=""
UNTIL=""
TEAM=""
TEXT="false"
ADOPT=""
UNADOPT=""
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
    --adopt) ADOPT="$2"; shift 2 ;;
    --unadopt) UNADOPT="$2"; shift 2 ;;
    --help|-h)
      echo "Usage: execute.sh [--since 7d] [--until DATE] [--team NAME_OR_ID] [--text] | --adopt <proposalId|normId> | --unadopt <proposalId|normId>"
      exit 0 ;;
    *) shift ;;
  esac
done

if [[ -n "$INPUT_JSON" ]]; then
  [[ -z "$SINCE" ]] && SINCE=$(echo "$INPUT_JSON" | jq -r '.since // empty' 2>/dev/null || true)
  [[ -z "$UNTIL" ]] && UNTIL=$(echo "$INPUT_JSON" | jq -r '.until // empty' 2>/dev/null || true)
  [[ -z "$TEAM" ]]  && TEAM=$(echo "$INPUT_JSON" | jq -r '.team // empty' 2>/dev/null || true)
  [[ -z "$ADOPT" ]] && ADOPT=$(echo "$INPUT_JSON" | jq -r '.adopt // empty' 2>/dev/null || true)
  [[ -z "$UNADOPT" ]] && UNADOPT=$(echo "$INPUT_JSON" | jq -r '.unadopt // empty' 2>/dev/null || true)
  if [[ "$TEXT" != "true" ]]; then TEXT=$(echo "$INPUT_JSON" | jq -r '.text // false' 2>/dev/null || echo false); fi
fi

if [[ -n "$ADOPT" || -n "$UNADOPT" ]]; then
  if [[ -n "$ADOPT" ]]; then
    BODY=$(jq -nc --arg p "$ADOPT" --arg since "${SINCE:-7d}" --arg until "$UNTIL" --arg team "$TEAM" \
      '{proposal: $p, since: $since} + (if $until != "" then {until: $until} else {} end) + (if $team != "" then {team: $team} else {} end)')
    ENDPOINT="/usage-audit/adopt"
  else
    BODY=$(jq -nc --arg p "$UNADOPT" --arg team "$TEAM" '{proposal: $p} + (if $team != "" then {team: $team} else {} end)')
    ENDPOINT="/usage-audit/unadopt"
  fi
  if ! RESP=$(api_call_full POST "$ENDPOINT" "$BODY"); then
    error_exit "Could not record the adoption"
  fi
  printf '%s' "$RESP" | jq '
    if .success then .data | {
      team: .team.name,
      adopted: [ (.added // [])[] | { proposalId, normId, metric, baselineDailyTokens } ],
      alreadyAdopted: [ (.existing // [])[] | { proposalId, normId, adoptedAt, baselineDailyTokens } ],
      removed: [ (.removed // [])[] | { proposalId, normId } ] }
      | with_entries(select(.value != []))
    else . end'
  exit 0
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
    proposals: { teamLead: [ .proposals.teamLead[] | { id, normId, action, estimatedSavingTokens, savingBasis } ],
                 askOwner: [ .proposals.askOwner[] | { id, action, estimatedSavingTokens, savingBasis, ownerSkills } ] },
    followUps: [ (.followUps // [])[] | { proposalId, normId, metric, baselineDailyTokens, currentDailyTokens, change, verdict, windowStartsBeforeAdoption } ],
    coordination: (.coordination // null),
    statusRelay: ([ .findings[] | select(.id == "status-relay") | .groups ] | first // null),
    agents: [ .agents[] | { name, session, tokens, share, avgContext, colleagueWakes, noopWakes, compactions } ],
    workItems, deliverables, trend, notes }
  else . end'
