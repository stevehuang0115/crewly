#!/bin/bash
# =============================================================================
# poll-tasks — Agent polls the Task Pool for available work and claims a match
#
# An idle agent calls this skill to find and claim work from the Task Pool.
# The skill queries available WorkItems, filters by agent capabilities, and
# claims the first matching item. Returns the claimed WorkItem for execution.
#
# Usage:
#   bash execute.sh '{"sessionName":"agent-1","role":"developer","skills":["typescript","react"]}'
#
# Parameters:
#   sessionName  (required) — Agent session name used as claimant ID
#   role         (optional) — Agent role for capability matching (developer, researcher, etc.)
#   skills       (optional) — JSON array of skill tags for fine-grained matching
#   types        (optional) — Comma-separated WorkItemTypes to filter (default: delegate,project_task,review)
#   projectPath  (optional) — Project path for memory persistence
#
# Returns:
#   On claim: { success: true, claimed: true, workItem: {...}, claim: {...} }
#   No match: { success: true, claimed: false, available: 0, message: "..." }
#   Pending:  { success: true, claimed: false, claimPending: true, message: "..." } — the claim timed
#             out and may still land; do not retry, check get-my-tasks later
#   Error:    { error: "..." } on stderr, exit 1
# =============================================================================
set -euo pipefail
SCRIPT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
source "${SCRIPT_DIR}/../../_common/lib.sh"

INPUT=$(read_json_input "${1:-}")
[ -z "$INPUT" ] && error_exit "Usage: execute.sh '{\"sessionName\":\"agent-1\",\"role\":\"developer\"}'"

# ---------------------------------------------------------------------------
# Parse parameters
# ---------------------------------------------------------------------------

SESSION_NAME=$(printf '%s' "$INPUT" | jq -r '.sessionName // empty')
require_param "sessionName" "$SESSION_NAME"

ROLE=$(printf '%s' "$INPUT" | jq -r '.role // empty')
SKILLS_JSON=$(printf '%s' "$INPUT" | jq -c '.skills // []')
TYPES=$(printf '%s' "$INPUT" | jq -r '.types // empty')
PROJECT_PATH=$(printf '%s' "$INPUT" | jq -r '.projectPath // empty')

# ---------------------------------------------------------------------------
# Defaults — which WorkItemTypes this agent can handle, keyed by role
# ---------------------------------------------------------------------------

if [ -z "$TYPES" ]; then
  source "${SCRIPT_DIR}/types-for-role.sh"
  TYPES=$(poll_types_for_role "$ROLE")
fi

# ---------------------------------------------------------------------------
# Step 1: Query available WorkItems from Task Pool
#
# Primary query: owner=agent (normal task-pool queue).
# Fallback query: target=$SESSION_NAME — picks up orchestrator/TL-owned
# WorkItems delegated directly to this agent. Without the fallback,
# direct delegations would never be seen by poll-tasks because they
# do not match owner=agent. (D8 defect: previously the target= query
# only fired on HTTP error from the primary, not on count=0, so direct
# delegations sat in the pool indefinitely while the agent reported
# "no work".)
# ---------------------------------------------------------------------------

QUERY_PARAMS="?types=${TYPES}&owner=agent"

AVAILABLE_RESPONSE=$(api_call_full GET "/task-pool${QUERY_PARAMS}" 2>&1) || {
  # Also try without owner filter — some items may target specific agents
  AVAILABLE_RESPONSE=$(api_call_full GET "/task-pool?types=${TYPES}&target=${SESSION_NAME}" 2>&1) || {
    error_exit "Failed to query Task Pool: ${AVAILABLE_RESPONSE}"
  }
}

AVAILABLE_COUNT=$(printf '%s' "$AVAILABLE_RESPONSE" | jq -r '.count // 0')

# When the primary owner=agent query yields no items, also probe the
# target= namespace before declaring no work. If the fallback returns
# items, they are by definition pinned to this agent — record the first
# item's id so Step 3 can claim it explicitly (the server-side FIFO
# picker filters owner=agent and would otherwise ignore these items).
TARGET_PINNED_ID=""
if [ "$AVAILABLE_COUNT" -eq 0 ]; then
  TARGET_RESPONSE=$(api_call_full GET "/task-pool?types=${TYPES}&target=${SESSION_NAME}" 2>&1) || TARGET_RESPONSE=""
  TARGET_COUNT=$(printf '%s' "$TARGET_RESPONSE" | jq -r '.count // 0' 2>/dev/null || echo 0)
  if [ "$TARGET_COUNT" -gt 0 ]; then
    AVAILABLE_RESPONSE="$TARGET_RESPONSE"
    AVAILABLE_COUNT="$TARGET_COUNT"
    TARGET_PINNED_ID=$(printf '%s' "$TARGET_RESPONSE" | jq -r '(.data // [])[0].id // empty')
  fi
fi

if [ "$AVAILABLE_COUNT" -eq 0 ]; then
  # No available work — return early
  jq -n \
    --argjson count "$AVAILABLE_COUNT" \
    '{success: true, claimed: false, available: $count, message: "No available work items matching agent capabilities"}'
  exit 0
fi

# ---------------------------------------------------------------------------
# Step 2: Skill-based filtering (client-side)
#
# If the agent declared skills (e.g. ["typescript","react"]), we check each
# available item's title + description for keyword overlap. Items whose
# title/description contain at least one of the agent's skills are preferred.
# If no skill-matched item exists, fall back to FIFO (server default).
# ---------------------------------------------------------------------------

SKILL_COUNT=$(printf '%s' "$SKILLS_JSON" | jq 'length')

if [ "$SKILL_COUNT" -gt 0 ]; then
  # Build a regex pattern from skills: typescript|react|...
  SKILL_PATTERN=$(printf '%s' "$SKILLS_JSON" | jq -r 'map(ascii_downcase) | join("|")')

  # Find first item whose title or description matches agent skills
  MATCHED_ITEM=$(printf '%s' "$AVAILABLE_RESPONSE" | jq -c --arg pat "$SKILL_PATTERN" '
    .data // [] |
    map(select(
      ((.title // "") | ascii_downcase | test($pat)) or
      ((.description // "") | ascii_downcase | test($pat))
    )) |
    first // null
  ')

  if [ "$MATCHED_ITEM" != "null" ] && [ -n "$MATCHED_ITEM" ]; then
    # Use target filter to claim this specific item if it has a target
    MATCHED_ID=$(printf '%s' "$MATCHED_ITEM" | jq -r '.id')
  fi
fi

# ---------------------------------------------------------------------------
# Step 3: Claim from the Task Pool
#
# The POST /api/task-pool/claim endpoint handles FIFO selection server-side.
# We pass our agentId and filters so the server picks the best match.
# ---------------------------------------------------------------------------

# When a target-pinned item was found via the fallback query, claim it
# by explicit workItemId — the server-side FIFO picker filters owner=agent
# and would not return orchestrator-owned items via the unfiltered claim.
if [ -n "$TARGET_PINNED_ID" ]; then
  CLAIM_BODY=$(jq -n \
    --arg agentId "$SESSION_NAME" \
    --arg workItemId "$TARGET_PINNED_ID" \
    '{agentId: $agentId, workItemId: $workItemId}')
else
  CLAIM_BODY=$(jq -n \
    --arg agentId "$SESSION_NAME" \
    --arg types "$TYPES" \
    '{
      agentId: $agentId,
      filters: {
        types: ($types | split(","))
      }
    }')
fi

# The claim is a write the server may apply long after this call gives up
# (a slow pool-file rewrite queues behind other writes, crewly#1108). Bound
# the wait and report "pending" instead of failing: a failure invites a blind
# retry, which queues yet another write.
CLAIM_RESPONSE=$(CREWLY_API_MAX_TIME="${POLL_TASKS_CLAIM_MAX_TIME:-90}" api_call POST "/task-pool/claim" "$CLAIM_BODY" 2>&1) || {
  CLAIM_ERROR="$CLAIM_RESPONSE"
  # Timed out (curl 28), no HTTP answer (status 0 / 000) or a gateway timeout:
  # the claim may still land. Do not retry; look at get-my-tasks later.
  if printf '%s' "$CLAIM_ERROR" | grep -Eq 'exit code 28|"status":(0|000|408|502|503|504)[,}]'; then
    jq -n '{success: true, claimed: false, claimPending: true, message: "Claim pending: the server has not answered yet and may still apply it. Do NOT retry the claim; check get-my-tasks in a minute to see whether the work item is yours."}'
    exit 0
  fi
  # 404 = the server refused. Say WHY: a targeted refusal carries a reason code
  # and, when a running item is the cause, that item's id. Never blame "another
  # agent" unless the server said the item is already claimed.
  if printf '%s' "$CLAIM_ERROR" | grep -q '"status":404'; then
    CLAIM_ERR_JSON=$(printf '%s\n' "$CLAIM_ERROR" | grep '"error":true' | tail -n1 || true)
    REASON=$(printf '%s' "$CLAIM_ERR_JSON" | jq -r '.details.reason // empty' 2>/dev/null || true)
    DETAIL=$(printf '%s' "$CLAIM_ERR_JSON" | jq -r '.details.error // empty' 2>/dev/null || true)
    BLOCKING=$(printf '%s' "$CLAIM_ERR_JSON" | jq -r '.details.blockingWorkItemId // empty' 2>/dev/null || true)
    if [ -n "$REASON" ] && [ "$REASON" != "no_match" ]; then
      jq -n --arg reason "$REASON" --arg detail "$DETAIL" --arg blocking "$BLOCKING" --arg target "$TARGET_PINNED_ID" \
        '{success: true, claimed: false, available: 1, reason: $reason, workItemId: $target,
          blockingWorkItemId: (if $blocking == "" then null else $blocking end),
          message: ("Not claimed: " + $detail)}'
    else
      jq -n '{success: true, claimed: false, available: 0, reason: "no_match", message: "No work items available matching this agent"}'
    fi
    exit 0
  fi
  error_exit "Failed to claim from Task Pool: ${CLAIM_ERROR}"
}

# ---------------------------------------------------------------------------
# Step 4: Extract result and return
# ---------------------------------------------------------------------------

WORK_ITEM=$(printf '%s' "$CLAIM_RESPONSE" | jq -c '.data.workItem // null')
CLAIM_OBJ=$(printf '%s' "$CLAIM_RESPONSE" | jq -c '.data.claim // null')

if [ "$WORK_ITEM" = "null" ] || [ -z "$WORK_ITEM" ]; then
  jq -n '{success: true, claimed: false, available: 0, message: "Claim returned no work item"}'
  exit 0
fi

WORK_ITEM_TITLE=$(printf '%s' "$WORK_ITEM" | jq -r '.title // "untitled"')
WORK_ITEM_ID=$(printf '%s' "$WORK_ITEM" | jq -r '.id // "unknown"')
CLAIM_ID=$(printf '%s' "$CLAIM_OBJ" | jq -r '.id // "unknown"')

# Persist the claim as a learning so the agent recovers context on restart.
# Tagged "task-claim" so it does not make the agent's standing page stale.
if [ -n "$PROJECT_PATH" ]; then
  auto_remember "$SESSION_NAME" \
    "Claimed WorkItem '${WORK_ITEM_TITLE}' (id: ${WORK_ITEM_ID}, claim: ${CLAIM_ID}) from Task Pool" \
    "fact" "agent" "$PROJECT_PATH" "task-claim"
fi

# Return structured result
jq -n \
  --argjson workItem "$WORK_ITEM" \
  --argjson claim "$CLAIM_OBJ" \
  --arg workItemId "$WORK_ITEM_ID" \
  --arg claimId "$CLAIM_ID" \
  '{
    success: true,
    claimed: true,
    workItemId: $workItemId,
    claimId: $claimId,
    workItem: $workItem,
    claim: $claim
  }'
