#!/usr/bin/env bash
# Crewly agent-status hook — tells the backend when Claude Code is waiting on
# the user (a permission prompt or a question) and when it stops waiting, and
# where it is in its turn (turn start/end, tool calls, subagents).
#
# Spec: specs/2026-09-26-agent-waiting-on-human.md (#815, hook ingestion);
# specs/2026-10-02-restart-busy-and-resume.md (runtime turn state).
#
# Wired by the backend into the per-session settings file it already passes
# with `claude --settings <file>` (the control-plane guard's file) for:
#   Notification, PermissionRequest, Stop, UserPromptSubmit, PreToolUse,
#   PostToolUse, PostToolUseFailure, SubagentStart, SubagentStop, SessionStart
#
# Usage: bash report.sh            # hook JSON on stdin
#
# PRIVACY: the stdin JSON can hold tool_input, file contents, prompts and a
# transcript path, any of which may contain secrets. This script extracts
# exactly six TOP-LEVEL fields — hook_event_name, notification_type and
# source (kept only as plain identifiers, [A-Za-z_], max 64 chars), tool_use_id and
# agent_id (kept only as [A-Za-z0-9_-], max 128 chars), and tool_name for
# PostToolUse (kept only as [A-Za-z0-9_-], max 64 chars; never tool_input) —
# and sends those plus the session name (PostToolUseFailure is treated like PostToolUse: tool name and
# tool-use id only, never the error text; the backend pairs it with its PreToolUse for tool timing). agent_id is also sent for PostToolUse
# (Claude Code sets it only for a subagent's tool call). Nothing else from stdin is sent,
# printed or logged.
#
# Team-lead nudge (crewly#1083, specs/2026-10-04-tl-delegation.md §2): for
# PostToolUse the backend may answer `additionalContext` (a short English
# note for a team lead doing hands-on work); it is printed as Claude Code's
# hookSpecificOutput.additionalContext. Only that one string field of the
# response is used. The same channel hands a busy agent an owner message
# waiting in its Crewly queue at the next tool boundary (main agent only).
#
# Owner board (crewly#1247): for PreToolUse ONLY, the script also sends the tool
# name and a `toolInput` object holding at most four top-level string fields of
# tool_input — file_path/notebook_path/path (as filePath), command, url and (WebSearch only) query, each cut to 600
# characters. The backend reduces them at once to "what kind of work" (a repo-relative
# path, the executable and subcommand, host + path) and never stores or logs the
# raw values; the POST goes to the local backend only. `CREWLY_BOARD_PUSH=0` in
# the agent's environment stops the script sending `toolInput` at all.
#
# It never blocks or slows the agent: every path exits 0, and the POST has a
# 2-second ceiling. A failed POST is dropped silently (the backend's screen
# detection still covers the state).

set -u

INPUT="$(cat)"
SESSION="${CREWLY_SESSION_NAME:-}"
API_URL="${CREWLY_API_URL:-http://localhost:${WEB_PORT:-8787}}"

# No session => nothing to attribute the event to.
[ -z "$SESSION" ] && exit 0

# Pull one TOP-LEVEL string field out of the JSON without echoing the rest.
# Only a real JSON parser can tell a top-level key from the same key nested in
# tool_input (a regex cannot: `"hook_event_name":"Stop"` inside a command would
# spoof the event). So: jq, else node's JSON.parse, else nothing — the event is
# dropped and the backend's screen detection still covers the state.
NAME_PATTERN='^[A-Za-z_]{1,64}$'
field() {
	local name="$1" pattern="${2:-$NAME_PATTERN}" value=""
	if command -v jq >/dev/null 2>&1; then
		value="$(printf '%s' "$INPUT" | jq -r --arg k "$name" 'if type == "object" then (.[$k] // empty | select(type == "string")) else empty end' 2>/dev/null)"
	elif command -v node >/dev/null 2>&1; then
		value="$(printf '%s' "$INPUT" | node -e '
			let s = "";
			process.stdin.on("data", (c) => { s += c; });
			process.stdin.on("end", () => {
				try {
					const o = JSON.parse(s);
					const v = o && typeof o === "object" && !Array.isArray(o) ? o[process.argv[1]] : undefined;
					if (typeof v === "string") process.stdout.write(v);
				} catch { /* not JSON: send nothing */ }
			});' "$name" 2>/dev/null)"
	fi
	# Keep only a plain identifier; anything else is discarded, not sanitised.
	if printf '%s' "$value" | grep -Eq "$pattern"; then
		printf '%s' "$value"
	fi
}

# Pick the board's tool_input fields (see the header). Prints a compact JSON
# object, or nothing. Top-level `tool_input` only.
tool_input_json() {
	if command -v jq >/dev/null 2>&1; then
		printf '%s' "$INPUT" | jq -c 'if type == "object" and (.tool_input | type) == "object" then (. as $root | .tool_input | {filePath: (.file_path // .notebook_path // .path), command: .command, url: .url, query: (if $root.tool_name == "WebSearch" then .query else null end)} | with_entries(select(.value | type == "string")) | with_entries(.value |= .[0:600]) | select(length > 0)) else empty end' 2>/dev/null
	elif command -v node >/dev/null 2>&1; then
		printf '%s' "$INPUT" | node -e '
			let s = "";
			process.stdin.on("data", (c) => { s += c; });
			process.stdin.on("end", () => {
				try {
					const o = JSON.parse(s);
					const t = o && typeof o === "object" && !Array.isArray(o) ? o.tool_input : undefined;
					if (!t || typeof t !== "object" || Array.isArray(t)) return;
					const out = {};
					for (const [k, v] of [["filePath", t.file_path ?? t.notebook_path ?? t.path], ["command", t.command], ["url", t.url], ["query", o.tool_name === "WebSearch" ? t.query : undefined]]) {
						if (typeof v === "string") out[k] = v.slice(0, 600);
					}
					if (Object.keys(out).length > 0) process.stdout.write(JSON.stringify(out));
				} catch { /* not JSON: send nothing */ }
			});' 2>/dev/null
	fi
}

EVENT="$(field hook_event_name)"
[ -z "$EVENT" ] && exit 0
NOTIFICATION_TYPE="$(field notification_type)"
ID_PATTERN='^[A-Za-z0-9_-]{1,128}$'
TOOL_USE_ID=""
AGENT_ID=""
SOURCE=""
TOOL_NAME=""
TOOL_INPUT=""
case "$EVENT" in
	PreToolUse)
		TOOL_USE_ID="$(field tool_use_id "$ID_PATTERN")"
		TOOL_NAME="$(field tool_name '^[A-Za-z0-9_-]{1,64}$')"
		if [ "${CREWLY_BOARD_PUSH:-1}" != "0" ]; then TOOL_INPUT="$(tool_input_json)"; fi
		;;
	PostToolUse|PostToolUseFailure)
		TOOL_USE_ID="$(field tool_use_id "$ID_PATTERN")"
		TOOL_NAME="$(field tool_name '^[A-Za-z0-9_-]{1,64}$')"
		# Set only inside a subagent: its context is not the agent's, so the
		# backend hands owner messages to the main agent's tool calls only.
		AGENT_ID="$(field agent_id "$ID_PATTERN")"
		;;
	SubagentStart|SubagentStop) AGENT_ID="$(field agent_id "$ID_PATTERN")" ;;
	SessionStart) SOURCE="$(field source)" ;;
esac

BODY="{\"event\":\"$EVENT\""
[ -n "$NOTIFICATION_TYPE" ] && BODY="$BODY,\"notificationType\":\"$NOTIFICATION_TYPE\""
[ -n "$TOOL_USE_ID" ] && BODY="$BODY,\"toolUseId\":\"$TOOL_USE_ID\""
[ -n "$AGENT_ID" ] && BODY="$BODY,\"agentId\":\"$AGENT_ID\""
[ -n "$SOURCE" ] && BODY="$BODY,\"source\":\"$SOURCE\""
[ -n "$TOOL_NAME" ] && BODY="$BODY,\"toolName\":\"$TOOL_NAME\""
[ -n "$TOOL_INPUT" ] && BODY="$BODY,\"toolInput\":$TOOL_INPUT"
BODY="$BODY}"

ARGS=(-s --max-time 2 -X POST "$API_URL/api/agent-hooks"
	-H "Content-Type: application/json"
	-H "User-Agent: crewly-agent-status-hook/1"
	-H "X-Agent-Session: $SESSION")
# The agent badge (#999): the credential behind X-Agent-Session.
if [ -n "${CREWLY_AGENT_BADGE:-}" ]; then
	ARGS+=(-H "X-Agent-Badge: $CREWLY_AGENT_BADGE")
fi
if [ -n "${CREWLY_AGENT_AUTHORIZATION:-}" ]; then
	ARGS+=(-H "X-Agent-Authorization: b64:$(printf '%s' "$CREWLY_AGENT_AUTHORIZATION" | base64 | tr -d '\n')")
fi

# Only a PostToolUse with a tool name, or a SessionStart after a compact or
# clear (the orchestrator gets its team roster back, specs/2026-10-10-team-
# roster.md), can get a note back; everything else discards the response.
WANTS_NOTE="false"
if [ "$EVENT" = "PostToolUse" ] && [ -n "$TOOL_NAME" ]; then WANTS_NOTE="true"; fi
if [ "$EVENT" = "SessionStart" ] && { [ "$SOURCE" = "compact" ] || [ "$SOURCE" = "clear" ]; }; then WANTS_NOTE="true"; fi
if [ "$WANTS_NOTE" != "true" ]; then
	curl "${ARGS[@]}" -o /dev/null --data "$BODY" >/dev/null 2>&1 || true
	exit 0
fi

RESPONSE="$(curl "${ARGS[@]}" --data "$BODY" 2>/dev/null || true)"
[ -z "$RESPONSE" ] && exit 0
# Print {"hookSpecificOutput":{"hookEventName":"<event>","additionalContext":<note>}}
# when the response carries a string additionalContext; nothing otherwise.
if command -v jq >/dev/null 2>&1; then
	printf '%s' "$RESPONSE" | jq -c --arg ev "$EVENT" 'if type == "object" and (.additionalContext | type) == "string" and (.additionalContext | length) > 0 then {hookSpecificOutput: {hookEventName: $ev, additionalContext: .additionalContext}} else empty end' 2>/dev/null || true
elif command -v node >/dev/null 2>&1; then
	printf '%s' "$RESPONSE" | node -e '
		let s = "";
		process.stdin.on("data", (c) => { s += c; });
		process.stdin.on("end", () => {
			try {
				const o = JSON.parse(s);
				if (o && typeof o.additionalContext === "string" && o.additionalContext.length > 0) {
					process.stdout.write(JSON.stringify({ hookSpecificOutput: { hookEventName: process.argv[1], additionalContext: o.additionalContext } }));
				}
			} catch { /* not JSON: no note */ }
		});' "$EVENT" 2>/dev/null || true
fi
exit 0
