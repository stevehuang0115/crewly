#!/bin/bash
# CREW-2096: a team list larger than CREWLY_SKILL_MAX_OUTPUT_BYTES must not
# reach a script's jq as the {truncated, ...} envelope.
#   1. Behaviour: four skills against a fake curl and a list over the cap.
#   2. Guard: no script under config/skills parses GET /teams* via plain api_call.
set -uo pipefail

SKILLS_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"
TMP="$(mktemp -d)"
trap 'rm -rf "$TMP"' EXIT
PASS=0
FAIL=0

check() { # name, command...
  local name="$1"; shift
  if "$@" >/dev/null 2>&1; then PASS=$((PASS + 1)); echo "PASS: $name"
  else FAIL=$((FAIL + 1)); echo "FAIL: $name"; fi
}
has() { printf '%s' "$1" | grep -qF -- "$2"; }
lacks() { ! has "$1" "$2"; }

# 40 filler members push the list well past the 2000-byte cap; the entries the
# skills look for come last, so they are not in the envelope's head either.
jq -nc '{success: true, data: [
  {id: "filler", name: "Filler", members: [range(40) | {id: "f\(.)", name: "F\(.)", sessionName: "filler-\(.)", role: "developer", systemPrompt: ("x" * 200)}]},
  {id: "org", name: "Org Parent", members: []},
  {id: "child", name: "Child Team", parentTeamId: "org", members: [{id: "m1", name: "Zed", sessionName: "zed-session", role: "team-leader"}]}
]}' > "$TMP/teams.json"

mkdir -p "$TMP/bin"
cat > "$TMP/bin/curl" <<CURL
#!/bin/bash
case "\$*" in
  *"/api/teams"*) cat "$TMP/teams.json" ;;
  *) printf '{"success":true,"data":[]}\n' ;;
esac
printf '200'
CURL
chmod +x "$TMP/bin/curl"

run() { # script, args...
  local script="$1"; shift
  PATH="$TMP/bin:$PATH" CREWLY_HOME="$TMP/home" CREWLY_API_URL="http://fake.invalid" \
    CREWLY_SESSION_NAME="test" CREWLY_SKILL_MAX_OUTPUT_BYTES=2000 CREWLY_SKILL_FULL_OUTPUT= \
    bash "$SKILLS_DIR/$script" "$@" 2>&1
}

OUT=$(run orchestrator/get-agent-status/execute.sh '{"sessionName":"zed-session"}')
check "get-agent-status returns the agent" test "$(printf '%s' "$OUT" | jq -r '.sessionName' 2>/dev/null)" = "zed-session"
check "get-agent-status does not say not found" lacks "$OUT" "Agent not found"

OUT=$(run orchestrator/get-team-status/execute.sh)
check "get-team-status lists all three teams" test "$(printf '%s' "$OUT" | jq '.data | length' 2>/dev/null)" = "3"
check "get-team-status stays compact" lacks "$OUT" "systemPrompt"

OUT=$(run orchestrator/broadcast-to-org/execute.sh '{"parentTeamId":"org","message":"hi"}')
check "broadcast-to-org finds the parent team" test "$(printf '%s' "$OUT" | jq -r '.childTeams' 2>/dev/null)" = "1"

OUT=$(run orchestrator/design-team/execute.sh --description "a team")
check "design-team lists existing teams" has "$OUT" "- Child Team (1 members)"

# Guard. A call is "parsed" when its reply is captured or piped; a bare
# `api_call GET /teams` line only prints it, where the cap is intended.
EXAMINED=0
OFFENDERS=""
while IFS= read -r file; do
  EXAMINED=$((EXAMINED + 1))
  hits=$(grep -nE 'api_call(_full)?[[:space:]]+GET[[:space:]]+["'\'']?/teams' "$file" \
    | grep -E 'api_call[[:space:]]' \
    | grep -E '\$\(.*api_call|api_call[^|]*\|[^|]' \
    | grep -v 'CREWLY_SKILL_FULL_OUTPUT=1' || true)
  [ -n "$hits" ] && OFFENDERS="${OFFENDERS}${file#"$SKILLS_DIR"/}: ${hits}
"
done < <(grep -rlE 'api_call(_full)?[[:space:]]+GET[[:space:]]+["'\'']?/teams' "$SKILLS_DIR" --include='*.sh' --exclude='*.test.sh')

echo "Guard examined $EXAMINED script(s) that read GET /teams"
check "guard examined at least one script" test "$EXAMINED" -gt 0
[ -n "$OFFENDERS" ] && printf 'Parsed through plain api_call (use api_call_full):\n%s' "$OFFENDERS"
check "no script parses GET /teams through plain api_call" test -z "$OFFENDERS"

echo "$PASS passed, $FAIL failed"
[ "$FAIL" -eq 0 ]
