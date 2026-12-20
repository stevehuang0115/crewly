#!/bin/bash
# Tests for team-stats: argument handling and the endpoint it builds.
set -euo pipefail
SCRIPT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
PASS=0; FAIL=0
assert_eq() { if [ "$2" = "$3" ]; then echo "PASS: $1"; PASS=$((PASS+1)); else echo "FAIL: $1 — expected '$2', got '$3'"; FAIL=$((FAIL+1)); fi; }
assert_contains() { if [[ "$3" == *"$2"* ]]; then echo "PASS: $1"; PASS=$((PASS+1)); else echo "FAIL: $1 — expected '$2' in: $3"; FAIL=$((FAIL+1)); fi; }

export CREWLY_SKILL_DRY_RUN=1
assert_eq "own team, default days" "GET /task-pool/team-stats" "$(bash "$SCRIPT_DIR/execute.sh")"
assert_eq "days" "GET /task-pool/team-stats?days=7" "$(bash "$SCRIPT_DIR/execute.sh" --days 7)"
assert_eq "team name is encoded" "GET /task-pool/team-stats?team=Innovation%20Team&days=14" "$(bash "$SCRIPT_DIR/execute.sh" --team 'Innovation Team' --days 14)"
assert_eq "CJK team name" "GET /task-pool/team-stats?team=%E5%B8%82%E5%9C%BA" "$(bash "$SCRIPT_DIR/execute.sh" --team 市场)"
assert_eq "JSON argument" "GET /task-pool/team-stats?team=Marketing&days=7" "$(bash "$SCRIPT_DIR/execute.sh" '{"team":"Marketing","days":7}')"
assert_eq "flags override JSON" "GET /task-pool/team-stats?team=App" "$(bash "$SCRIPT_DIR/execute.sh" '{"team":"Marketing"}' --team App)"
assert_contains "unknown flag is an error" "Unknown option: --month" "$(bash "$SCRIPT_DIR/execute.sh" --month 3 2>&1 || true)"
assert_contains "--team needs a value" "--team requires a value" "$(bash "$SCRIPT_DIR/execute.sh" --team 2>&1 || true)"
assert_contains "help" "Read notes and records" "$(bash "$SCRIPT_DIR/execute.sh" --help)"

echo "=== Results: $PASS passed, $FAIL failed ==="
[ "$FAIL" -eq 0 ]
