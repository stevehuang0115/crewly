#!/bin/bash
# Tests for usage-audit — run with: bash execute.test.sh
set -u
HERE="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
PASS=0; FAIL=0
check() { local name="$1"; local got="$2"; local want="$3"; if [ "$got" = "$want" ]; then PASS=$((PASS+1)); else FAIL=$((FAIL+1)); echo "FAIL: $name"; echo "  want: $want"; echo "  got:  $got"; fi; }

TMP=$(mktemp -d); trap 'rm -rf "$TMP"' EXIT
mkdir -p "$TMP/skills/team-leader/usage-audit" "$TMP/skills/team-leader/_common"
cp "$HERE/execute.sh" "$TMP/skills/team-leader/usage-audit/execute.sh"
REAL_LIB="$(cd "$HERE/../../_common" && pwd)/lib.sh"
REPORT='{"success":true,"data":{"summary":"Usage audit, CE, last 3 days: 1.94B tokens","team":{"id":"t","name":"CE"},"window":{"days":3},
 "coverage":{"sessions":["a","b"],"transcripts":2,"ambiguousTranscripts":0},"totals":{"tokens":100},"byKind":[],"flaggedMessageTokens":40,
 "findings":[{"id":"ack-replies","title":"Acknowledgements","metric":"m","count":2,"tokens":40,"share":0.4,
   "examples":[{"agent":"Otto","from":"Wren","at":"2026-11-30T00:00:00Z","tokens":20,"excerpt":"收到"}],
   "proposals":[{"route":"team-norm","via":"update-team-norm","normId":"colleague-messages","action":"No acks.","estimatedSavingTokens":40}]}],
 "proposals":{"teamLead":[{"id":"ack-replies","route":"team-norm","via":"update-team-norm","normId":"colleague-messages","action":"No acks.","estimatedSavingTokens":40,"measureKey":"finding:ack-replies"}],"askOwner":[]},
 "measures":{"finding:ack-replies":40},
 "coordination":{"edges":[{"from":"Wren","to":"Otto","messages":2,"tokens":40}],"hub":null,"perDeliverable":null,"statusRelay":{"messages":0,"tokens":0}},
 "followUps":[{"proposalId":"ack-replies","normId":"colleague-messages","metric":"Acknowledgements","baselineDailyTokens":30,"currentDailyTokens":13,"change":-0.567,"verdict":"better","windowStartsBeforeAdoption":false,"measureKey":"finding:ack-replies"}],
 "agents":[{"session":"a","name":"Otto","tokens":100,"share":1,"turns":3,"calls":5,"avgContext":200000,"colleagueWakes":2,"colleagueTokens":40,"noopWakes":1,"compactions":0,"compactionTokens":0}],
 "workItems":[],"deliverables":{"completedWorkItems":1},"trend":{"jump":false},"notes":[]}}'
cat > "$TMP/skills/team-leader/_common/lib.sh" <<'STUB'
source "$REAL_LIB"
api_call() { echo "$1 $2${3:+ $3}" > "$CALL_LOG"; printf '%s' "$REPORT"; }
STUB
export REAL_LIB REPORT CALL_LOG="$TMP/call"

run() { CODE=0; OUT=$(env -u CREWLY_SESSION_NAME bash "$TMP/skills/team-leader/usage-audit/execute.sh" "$@" 2>"$TMP/err") || CODE=$?; }

run
check "default window, no team (the backend uses the caller's)" "$(cat "$CALL_LOG")" "GET /usage-audit?since=7d"
check "exit code" "$CODE" "0"
check "proposals split by route" "$(printf '%s' "$OUT" | jq -c '[.proposals.teamLead[0].normId, (.proposals.askOwner | length)]')" '["colleague-messages",0]'
check "findings keep examples, drop repeated proposals" "$(printf '%s' "$OUT" | jq -c '.findings[0] | [.id, .examples[0].excerpt, has("proposals")]')" '["ack-replies","收到",false]'
check "coverage counts sessions" "$(printf '%s' "$OUT" | jq -c '.coverage.sessions')" "2"
check "proposals keep their ids for --adopt" "$(printf '%s' "$OUT" | jq -c '.proposals.teamLead[0] | [.id, .normId, has("measureKey")]')" '["ack-replies","colleague-messages",false]'
check "follow-ups are shown, the measures map is not" "$(printf '%s' "$OUT" | jq -c '[.followUps[0].verdict, .followUps[0].currentDailyTokens, has("measures")]')" '["better",13,false]'
check "coordination edges are shown" "$(printf '%s' "$OUT" | jq -c '.coordination.edges[0] | [.from, .to, .messages]')" '["Wren","Otto",2]'

run --since 3d --team "CE Team" --until 2026-12-01
check "flags in the query, encoded" "$(cat "$CALL_LOG")" "GET /usage-audit?since=3d&until=2026-12-01&team=CE%20Team"

run '{"since":"24h","team":"CE"}'
check "JSON input" "$(cat "$CALL_LOG")" "GET /usage-audit?since=24h&team=CE"

run --text
check "--text prints the summary only" "$OUT" "Usage audit, CE, last 3 days: 1.94B tokens"

REPORT='{"success":true,"data":{"team":{"id":"t","name":"CE"},"added":[{"proposalId":"status-relay:otto-wren:publish-queue","normId":"handoff-publish-queue","metric":"m","baselineDailyTokens":23000000,"measureKey":"k","adoptedBy":"ce-owen"}],"existing":[]}}'
run --adopt handoff-publish-queue
check "--adopt posts the proposal and the window" "$(cat "$CALL_LOG")" 'POST /usage-audit/adopt {"proposal":"handoff-publish-queue","since":"7d"}'
check "--adopt shows what was recorded" "$(printf '%s' "$OUT" | jq -c '[.team, .adopted[0].normId, .adopted[0].baselineDailyTokens, has("alreadyAdopted")]')" '["CE","handoff-publish-queue",23000000,false]'

run --adopt ack-replies --since 3d --team CE
check "--adopt with window and team" "$(cat "$CALL_LOG")" 'POST /usage-audit/adopt {"proposal":"ack-replies","since":"3d","team":"CE"}'

run '{"adopt":"hub:wren"}'
check "JSON adopt" "$(cat "$CALL_LOG")" 'POST /usage-audit/adopt {"proposal":"hub:wren","since":"7d"}'

REPORT='{"success":true,"data":{"team":{"id":"t","name":"CE"},"removed":[{"proposalId":"ack-replies","normId":"colleague-messages"}]}}'
run --unadopt colleague-messages
check "--unadopt posts the reference" "$(cat "$CALL_LOG")" 'POST /usage-audit/unadopt {"proposal":"colleague-messages"}'
check "--unadopt shows what was removed" "$(printf '%s' "$OUT" | jq -c '.removed[0].proposalId')" '"ack-replies"'

REPORT='{"success":false,"error":"Only the team lead of CE may run the usage audit"}'
run --adopt x
check "--adopt shows a refusal" "$(printf '%s' "$OUT" | jq -r '.error')" "Only the team lead of CE may run the usage audit"

REPORT='{"success":false,"error":"A team lead may audit only its own team (CE)"}'
run --team Other --text
check "--text shows a refusal" "$OUT" "A team lead may audit only its own team (CE)"

echo "=== Results: $PASS passed, $FAIL failed ==="
[ "$FAIL" -eq 0 ]
