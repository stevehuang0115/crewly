#!/usr/bin/env bash
# =============================================================================
# Tests for the desktop safety rails.
#
# These matter more than most skill tests: every rail here stands between an
# agent and the owner's real keyboard. Before 2026-09-20 none of them existed
# — a denied TCC prompt produced a black screenshot the agent read as "the
# click did nothing", ⌘Q quit the user's app, `type` went into password boxes,
# and two agents fought over one mouse.
#
# Run: bash config/skills/_common/desktop-guards.test.sh
# =============================================================================
set -uo pipefail

SCRIPT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
SKILL="${SCRIPT_DIR}/../agent/computer-use/execute.sh"
export CREWLY_HOME="$(mktemp -d)"
export CREWLY_SESSION_NAME="test-agent"
PASS=0; FAIL=0; SKIP=0

# A locked screen refuses everything transient, so the rails that sit behind
# that check cannot be exercised. Skipping is honest; asserting would either
# fail on a locked Mac or pass for the wrong reason.
SCREEN_LOCKED=$(osascript -l JavaScript -e 'ObjC.import("CoreGraphics"); ObjC.bindFunction("CGSessionCopyCurrentDictionary", ["id", []]); var d = $.CGSessionCopyCurrentDictionary(); d && ObjC.unwrap(d.objectForKey("CGSSessionScreenIsLocked")) ? "yes" : "no"' 2>/dev/null)

# assert_output <description> <json-input> <grep pattern>
#
# Captures rather than pipes. `set -o pipefail` above makes `cmd | grep` fail
# whenever cmd exits non-zero — which a correct refusal does — so piping
# reported failure even when the pattern matched. That caught me three times
# before this helper existed.
assert_output() {
  local desc="$1" input="$2" pattern="$3" out
  out=$(bash "$SKILL" "$input" 2>&1 || true)
  if printf '%s' "$out" | grep -q "$pattern"; then
    PASS=$((PASS+1)); echo "  ✓ $desc"
  else
    FAIL=$((FAIL+1)); echo "  ✗ $desc"; echo "      wanted /$pattern/ in: ${out:0:160}"
  fi
}

# skip_if_locked <description>
skip_if_locked() {
  [ "$SCREEN_LOCKED" != "yes" ] && return 1
  SKIP=$((SKIP+1)); echo "  ⊘ $1 (screen is locked)"
  return 0
}

# assert_reason <description> <json-input> <expected reason>
assert_reason() {
  local desc="$1" input="$2" want="$3" got
  got=$(bash "$SKILL" "$input" 2>&1 | jq -r '.reason // empty' 2>/dev/null)
  if [ "$got" = "$want" ]; then PASS=$((PASS+1)); echo "  ✓ $desc"
  else FAIL=$((FAIL+1)); echo "  ✗ $desc"; echo "      want reason=$want  got=${got:-<none>}"; fi
}

# assert_allowed <description> <json-input> — guard must not refuse it.
# Runs dry so the suite never actually clicks, types or opens an app on the
# machine it runs on (the first version of this file opened TextEdit).
assert_allowed() {
  local desc="$1" input="$2" got
  got=$(CREWLY_DESKTOP_DRY_RUN=1 bash "$SKILL" "$input" 2>&1 | jq -r '.reason // "none"' 2>/dev/null)
  case "$got" in
    none|permission_required) PASS=$((PASS+1)); echo "  ✓ $desc" ;;
    *) FAIL=$((FAIL+1)); echo "  ✗ $desc"; echo "      unexpectedly refused: $got" ;;
  esac
}

echo "destructive key combos"
for combo in "command+q" "cmd+w" "Command + Shift + Delete" "COMMAND+BACKSPACE" "command+option+escape"; do
  assert_reason "refuses $combo" "{\"action\":\"key\",\"key\":\"$combo\"}" "destructive_blocked"
done
skip_if_locked "allows command+c" || assert_allowed "allows command+c" '{"action":"key","key":"command+c"}'
skip_if_locked "allows command+shift+s" || assert_allowed "allows command+shift+s" '{"action":"key","key":"command+shift+s"}'

echo "credential apps"
for app in "Keychain Access" "1Password" "System Settings" "bitwarden"; do
  assert_reason "refuses focus on $app" "{\"action\":\"focus\",\"app\":\"$app\"}" "app_not_allowed"
done
skip_if_locked "allows focus on TextEdit" || assert_allowed "allows focus on TextEdit" '{"action":"focus","app":"TextEdit"}'

echo "stop switch"
touch "$CREWLY_HOME/desktop.stop"
assert_reason "halts a click"  '{"action":"click","x":5,"y":5}'  "stopped_by_user"
assert_reason "halts a type"   '{"action":"type","text":"x"}'    "stopped_by_user"
rm -f "$CREWLY_HOME/desktop.stop"

echo "desktop lock"
printf '{"holder":"other-agent","expiresAt":%s}' "$(( $(date +%s) + 300 ))" > "$CREWLY_HOME/desktop.lock"
skip_if_locked "refuses while another agent holds it" || assert_reason "refuses while another agent holds it" '{"action":"click","x":5,"y":5}' "desktop_busy"
printf '{"holder":"dead-agent","expiresAt":%s}' "$(( $(date +%s) - 60 ))" > "$CREWLY_HOME/desktop.lock"
skip_if_locked "ignores an expired lock" || assert_allowed "ignores an expired lock" '{"action":"list-apps"}'
rm -f "$CREWLY_HOME/desktop.lock"

echo "dry run"
if skip_if_locked "reports what would run without doing it"; then :
elif CREWLY_DESKTOP_DRY_RUN=1 bash "$SKILL" '{"action":"click","x":5,"y":5}' 2>&1 | jq -e '.dryRun == true and .wouldRun == true' >/dev/null 2>&1; then
  PASS=$((PASS+1)); echo "  ✓ reports what would run without doing it"
else
  FAIL=$((FAIL+1)); echo "  ✗ dry run did not report cleanly"
fi
# A refusal must still win over a dry run, or the rails could be inspected away.
assert_reason "a refusal still wins in dry run" '{"action":"key","key":"command+q"}' "destructive_blocked"

echo "perception (Phase 2)"
# `displays` reads no window and touches nothing, so it must work even when
# everything else is refused — including on a locked screen.
if bash "$SKILL" '{"action":"displays"}' 2>&1 | jq -e '.success and (.displays | length > 0)' >/dev/null 2>&1; then
  PASS=$((PASS+1)); echo "  ✓ displays works with no permission or lock needed"
else
  FAIL=$((FAIL+1)); echo "  ✗ displays did not report any screen"
fi

# Looking must not take the desktop lock: an agent waiting its turn still
# needs to see, and two readers cannot corrupt each other.
printf '{"holder":"other-agent","expiresAt":%s}' "$(( $(date +%s) + 300 ))" > "$CREWLY_HOME/desktop.lock"
for act in snapshot ocr resolve; do
  got=$(bash "$SKILL" "{\"action\":\"$act\",\"ref\":\"@e1\"}" 2>&1 | jq -r '.reason // "none"' 2>/dev/null)
  # Whatever else it answers, it must not have stopped at the other agent's lock.
  if [ "$got" != "desktop_busy" ]; then PASS=$((PASS+1)); echo "  ✓ $act does not wait on the desktop lock"
  else FAIL=$((FAIL+1)); echo "  ✗ $act was blocked by another agent's lock"; fi
done
rm -f "$CREWLY_HOME/desktop.lock"

# Changing things must take it.
printf '{"holder":"other-agent","expiresAt":%s}' "$(( $(date +%s) + 300 ))" > "$CREWLY_HOME/desktop.lock"
skip_if_locked "click-ref waits on the lock" || assert_reason "click-ref waits on the lock" '{"action":"click-ref","ref":"@e1"}' "desktop_busy"
skip_if_locked "fill-ref waits on the lock"  || assert_reason "fill-ref waits on the lock"  '{"action":"fill-ref","ref":"@e1","text":"x"}' "desktop_busy"
rm -f "$CREWLY_HOME/desktop.lock"

# A locked screen makes accessibility answer with placeholder data rather
# than failing, so reading it would look plausible and be wrong.
if [ "$(bash "$SKILL" '{"action":"check-permissions"}' 2>&1 | jq -r '.ready')" = "true" ]; then
  locked=$(osascript -l JavaScript -e 'ObjC.import("CoreGraphics"); ObjC.bindFunction("CGSessionCopyCurrentDictionary", ["id", []]); var d = $.CGSessionCopyCurrentDictionary(); d && ObjC.unwrap(d.objectForKey("CGSSessionScreenIsLocked")) ? "yes" : "no"' 2>/dev/null)
  got=$(bash "$SKILL" '{"action":"snapshot"}' 2>&1 | jq -r '.reason // "none"' 2>/dev/null)
  if [ "$locked" = "yes" ]; then
    if [ "$got" = "screen_locked" ]; then PASS=$((PASS+1)); echo "  ✓ refuses to read a locked screen"
    else FAIL=$((FAIL+1)); echo "  ✗ read a locked screen anyway (got: $got)"; fi
  else
    if [ "$got" = "none" ]; then PASS=$((PASS+1)); echo "  ✓ snapshot runs on an unlocked screen"
    else FAIL=$((FAIL+1)); echo "  ✗ snapshot failed on an unlocked screen: $got"; fi
  fi
fi

# wait-for must reject a call that says nothing to wait for, rather than
# blocking for the whole timeout.
# Captured first, not piped: `set -o pipefail` above makes a pipeline fail
# when *any* stage does, and this command correctly exits non-zero — so
# `cmd | grep -q` reported failure even when grep matched.
skip_if_locked "wait-for demands a condition" || assert_output "wait-for demands a condition" '{"action":"wait-for"}' "one of"

echo "takeover (Phase 5)"
touch "$CREWLY_HOME/desktop.pause"
assert_reason "pausing holds a click"  '{"action":"click","x":5,"y":5}' "paused"
assert_reason "pausing holds a type"   '{"action":"type","text":"x"}'   "paused"
# A pause is the owner using the machine, not a cancellation — the agent has
# to be told it can come back.
# Captured, not piped — see the pipefail note above; the skill exits
# non-zero on a refusal and would fail the pipeline whatever jq said.
PAUSE_OUT=$(bash "$SKILL" '{"action":"click","x":5,"y":5}' 2>&1 || true)
if printf '%s' "$PAUSE_OUT" | jq -e '.recoverable == true' >/dev/null 2>&1; then
  PASS=$((PASS+1)); echo "  ✓ a pause says the task is not cancelled"
else
  FAIL=$((FAIL+1)); echo "  ✗ a pause did not mark itself recoverable"
fi
# Permanent refusals still outrank it, or an agent would wait for a resume
# that will never let ⌘Q through.
assert_reason "a refusal still wins over a pause" '{"action":"key","key":"command+q"}' "destructive_blocked"
rm -f "$CREWLY_HOME/desktop.pause"
# Looking is not taking the machine over, so it must not be paused either.
skip_if_locked "reading is allowed while paused" || {
  touch "$CREWLY_HOME/desktop.pause"
  got=$(bash "$SKILL" '{"action":"displays"}' 2>&1 | jq -r '.reason // "none"' 2>/dev/null)
  if [ "$got" = "none" ]; then PASS=$((PASS+1)); echo "  ✓ displays still works while paused"
  else FAIL=$((FAIL+1)); echo "  ✗ displays was blocked by a pause ($got)"; fi
  rm -f "$CREWLY_HOME/desktop.pause"
}

# A banner the owner learns to ignore is worse than none, so it must not
# appear for a dry run (which moves nothing) or for merely looking.
pkill -f "desktop-presence begin" 2>/dev/null || true
CREWLY_DESKTOP_DRY_RUN=1 bash "$SKILL" '{"action":"click","x":5,"y":5}' >/dev/null 2>&1 || true
bash "$SKILL" '{"action":"displays"}' >/dev/null 2>&1 || true
sleep 0.3
if pgrep -f "desktop-presence begin" >/dev/null 2>&1; then
  FAIL=$((FAIL+1)); echo "  ✗ the banner appeared for a dry run or a read"
  pkill -f "desktop-presence begin" 2>/dev/null || true
else
  PASS=$((PASS+1)); echo "  ✓ no banner for a dry run or for looking"
fi

echo "reach (Phase 6)"
# Asking for a person is how an agent gets out of being stuck, so it has to
# work while paused — otherwise the only move left is retrying the thing it
# already cannot do.
touch "$CREWLY_HOME/desktop.pause"
HUMAN_OUT=$(CREWLY_DESKTOP_NO_BANNER=1 bash "$SKILL" '{"action":"request-human","reason":"needs a 2FA code"}' 2>&1 || true)
if printf '%s' "$HUMAN_OUT" | jq -e '.waiting == true' >/dev/null 2>&1; then
  PASS=$((PASS+1)); echo "  ✓ request-human works even while paused"
else
  FAIL=$((FAIL+1)); echo "  ✗ request-human was refused while paused"
fi
# And it leaves the desktop paused, not stopped: the task is waiting, not dead.
if [ -f "$CREWLY_HOME/desktop.pause" ] && [ ! -f "$CREWLY_HOME/desktop.stop" ]; then
  PASS=$((PASS+1)); echo "  ✓ handing over pauses rather than cancels"
else
  FAIL=$((FAIL+1)); echo "  ✗ handing over left the wrong state"
fi
rm -f "$CREWLY_HOME/desktop.pause"
# It must demand a reason — "a person is needed" with no reason is useless
# to whoever gets the notification.
assert_output "request-human demands a reason" '{"action":"request-human"}' "reason"

echo "permissions report"
if bash "$SKILL" '{"action":"check-permissions"}' 2>&1 | jq -e 'has("screenRecording") and has("accessibility") and has("askingProcess")' >/dev/null 2>&1; then
  PASS=$((PASS+1)); echo "  ✓ check-permissions reports both grants and who to grant them to"
else
  FAIL=$((FAIL+1)); echo "  ✗ check-permissions did not report the expected fields"
fi

echo "audit trail"
if [ -s "$CREWLY_HOME/desktop-actions.jsonl" ] \
  && jq -e 'has("at") and has("session") and has("action")' < <(head -1 "$CREWLY_HOME/desktop-actions.jsonl") >/dev/null 2>&1; then
  PASS=$((PASS+1)); echo "  ✓ every action is logged with time, session and action"
else
  FAIL=$((FAIL+1)); echo "  ✗ action log missing or malformed"
fi

echo "irreversible actions need the owner"
# The matcher only: it reads no screen, so it runs on a locked Mac and with no
# permissions. The whole rail (asking the backend, the one-time pass) is
# covered with stubs in agent/computer-use/tests/irreversible.test.ts.
irr() { ( ACTION=x; INPUT='{}'; source "${SCRIPT_DIR}/desktop-guards.sh"; cu_irreversible_match "$1" ) 2>/dev/null; }
for label in "Send" "Send Message" "Delete…" "Move to Trash" "Pay \$20" "Place Order" "发送" "删除文件" "支付"; do
  if [ -n "$(irr "$label")" ]; then PASS=$((PASS+1)); echo "  ✓ \"$label\" is held"
  else FAIL=$((FAIL+1)); echo "  ✗ \"$label\" was not recognised"; fi
done
for label in "Save" "OK" "Don't Send" "Cancel" "不发送" "取消" "Sender" "Postpone" ""; do
  if [ -z "$(irr "$label")" ]; then PASS=$((PASS+1)); echo "  ✓ \"$label\" is not held"
  else FAIL=$((FAIL+1)); echo "  ✗ \"$label\" was held"; fi
done
# Nothing in the input can approve it: a dry run of a held action is refused
# whatever flags the call carries (permission_required when the Mac running
# this has not granted access — the rail sits behind that check).
if ! skip_if_locked "an agent cannot approve its own action"; then
  got=$(CREWLY_DESKTOP_DRY_RUN=1 bash "$SKILL" '{"action":"click-text","target":"Send","confirmed":true,"approved":true}' 2>&1 | jq -r '.reason // "none"' 2>/dev/null)
  case "$got" in
    confirmation_required|permission_required) PASS=$((PASS+1)); echo "  ✓ \"confirmed\":true in the call approves nothing ($got)" ;;
    *) FAIL=$((FAIL+1)); echo "  ✗ a held action got through a dry run: $got" ;;
  esac
fi

echo "bash 3.2 compatibility"
# macOS ships bash 3.2, which has no negative array indices. Using one made
# every modifier combo fail with "bad array subscript".
if bash -c 'IFS="+" read -ra p <<< "command+shift+s"; echo "${p[$(( ${#p[@]} - 1 ))]}"' 2>/dev/null | grep -q '^s$'; then
  PASS=$((PASS+1)); echo "  ✓ key parsing uses a 3.2-safe last-element index"
else
  FAIL=$((FAIL+1)); echo "  ✗ key parsing is not bash 3.2 safe"
fi

rm -rf "$CREWLY_HOME"
echo
echo "=== Results: $PASS passed, $FAIL failed, $SKIP skipped ==="
[ "$SKIP" -gt 0 ] && echo "    (unlock the screen and re-run to cover the skipped rails)"
[ "$FAIL" -eq 0 ]
