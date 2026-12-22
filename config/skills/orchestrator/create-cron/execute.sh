#!/bin/bash
# Create a recurring cron task for an agent
set -euo pipefail
SCRIPT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
source "${SCRIPT_DIR}/../_common/lib.sh"

INPUT=$(read_json_input "${1:-}")
[ -z "$INPUT" ] && error_exit "Usage: execute.sh '{\"cronExpression\":\"0 9 * * *\",\"timezone\":\"Asia/Shanghai\",\"targetAgent\":\"agent-session\",\"targetTeamId\":\"team-id\",\"taskDescription\":\"Daily report\"}'"

CRON=$(printf '%s' "$INPUT" | jq -r '.cronExpression // empty')
TZ_VAL=$(printf '%s' "$INPUT" | jq -r '.timezone // "UTC"')
TARGET=$(printf '%s' "$INPUT" | jq -r '.targetAgent // empty')
TEAM=$(printf '%s' "$INPUT" | jq -r '.targetTeamId // empty')
DESC=$(printf '%s' "$INPUT" | jq -r '.taskDescription // empty')
WORKFLOW=$(printf '%s' "$INPUT" | jq -c '.workflow // empty')
require_param "cronExpression" "$CRON"
require_param "targetTeamId" "$TEAM"

if [ -n "$WORKFLOW" ]; then
  # The schedule starts the workflow itself: no agent and no prompt are needed.
  BODY=$(jq -n \
    --arg cron "$CRON" --arg tz "$TZ_VAL" \
    --arg target "$TARGET" --arg team "$TEAM" \
    --arg desc "$DESC" --argjson workflow "$WORKFLOW" \
    '{cronExpression: $cron, timezone: $tz, targetTeamId: $team, workflow: $workflow, createdBy: "orchestrator"}
     + (if $target != "" then {targetAgent: $target} else {} end)
     + (if $desc != "" then {taskDescription: $desc} else {} end)')
else
  require_param "targetAgent" "$TARGET"
  require_param "taskDescription" "$DESC"
  BODY=$(jq -n \
    --arg cron "$CRON" --arg tz "$TZ_VAL" \
    --arg target "$TARGET" --arg team "$TEAM" \
    --arg desc "$DESC" \
    '{cronExpression: $cron, timezone: $tz, targetAgent: $target, targetTeamId: $team, taskDescription: $desc, createdBy: "orchestrator"}')
fi

api_call POST "/cron-tasks" "$BODY"
