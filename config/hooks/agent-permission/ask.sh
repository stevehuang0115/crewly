#!/usr/bin/env bash
# Crewly permission-ask hook — lets the owner answer a Claude Code permission
# dialog (or the agent's multiple-choice question) from a decision card.
#
# Spec: specs/2026-12-22-agent-permission-levels.md
#
# Wired by the backend into the per-session settings file, only for agents at
# the `ask-risky` / `ask-all` permission levels, for:
#   PermissionRequest (every tool)       -> kind "permission"
#   PreToolUse, matcher AskUserQuestion  -> kind "question"
#
# Usage: bash ask.sh            # hook JSON on stdin
#
# It asks the local backend (POST /api/agent-permissions/ask) and waits. The
# backend holds the request until the owner answers the card, then this
# script prints Claude Code's hook JSON for that answer:
#   allow  -> {"hookSpecificOutput":{"hookEventName":"PermissionRequest","decision":{"behavior":"allow"}}}
#   deny   -> ...{"decision":{"behavior":"deny","message":"<why>"}}
#   answer -> {"hookSpecificOutput":{"hookEventName":"PreToolUse","permissionDecision":"allow",
#              "updatedInput":{"questions":<as received>,"answers":{"<question>":"<label>"}}}}
# With no answer (not answered in time, the backend is down, any error) it
# prints nothing and exits 0: the dialog in the agent's terminal handles it.
# A subagent's tool call (stdin has agent_id) is treated like the agent's own.
#
# PRIVACY: the stdin JSON can hold file contents, edit text, prompts and a
# transcript path. This script sends exactly: the tool name, and from
# tool_input ONLY
#   - Bash: `command`, cut to 2000 characters
#   - Write / Edit / MultiEdit / NotebookEdit / Read: the file path
#   - AskUserQuestion: each question's text, header, option labels and
#     descriptions (300 characters each) and its multiSelect flag
#   - any other tool: nothing
# Never `content`, `old_string`, `new_string` or anything else. Nothing from
# stdin is printed except, for an answered question, the questions exactly as
# Claude Code sent them (it requires them back). The POST goes to the local
# backend only. All JSON is built by jq or node, never by pasting text.

set -u

INPUT="$(cat)"
SESSION="${CREWLY_SESSION_NAME:-}"
API_URL="${CREWLY_API_URL:-http://localhost:${WEB_PORT:-8787}}"

# No session => nobody to ask on behalf of.
[ -z "$SESSION" ] && exit 0

# The reduction and the output both run in node when jq is missing.
NODE_REDUCE='
	let s = "";
	process.stdin.on("data", (c) => { s += c; });
	process.stdin.on("end", () => {
		try {
			const o = JSON.parse(s);
			if (!o || typeof o !== "object" || Array.isArray(o)) return;
			const name = o.tool_name;
			if (typeof name !== "string" || !/^[A-Za-z0-9_.:-]{1,128}$/.test(name)) return;
			const t = o.tool_input && typeof o.tool_input === "object" && !Array.isArray(o.tool_input) ? o.tool_input : {};
			const str = (v, n) => (typeof v === "string" ? v.slice(0, n) : undefined);
			const clean = (x) => Object.fromEntries(Object.entries(x).filter(([, v]) => v !== undefined));
			let kind;
			let input = {};
			if (o.hook_event_name === "PermissionRequest") {
				kind = "permission";
				if (name === "Bash") input = clean({ command: str(t.command, 2000) });
				else if (["Write", "Edit", "MultiEdit", "NotebookEdit", "Read"].includes(name)) input = clean({ file_path: str(t.file_path ?? t.notebook_path, 2000) });
			} else if (o.hook_event_name === "PreToolUse" && name === "AskUserQuestion") {
				kind = "question";
				const qs = Array.isArray(t.questions) ? t.questions : [];
				input = {
					questions: qs.filter((q) => q && typeof q === "object" && !Array.isArray(q)).map((q) => clean({
						question: str(q.question, 300),
						header: str(q.header, 300),
						options: (Array.isArray(q.options) ? q.options : []).filter((p) => p && typeof p === "object").map((p) => clean({ label: str(p.label, 300), description: str(p.description, 300) })),
						multiSelect: q.multiSelect === true ? true : undefined,
					})),
				};
			} else return;
			process.stdout.write(JSON.stringify({ kind, toolName: name, toolInput: input }));
		} catch { /* not JSON: ask nothing */ }
	});'

NODE_OUTPUT='
	const read = (fd) => { try { return JSON.parse(require("fs").readFileSync(fd, "utf8")); } catch { return null; } };
	const r = read(0);
	let o = null;
	try { o = JSON.parse(process.env.CREWLY_HOOK_INPUT || ""); } catch { o = null; }
	const a = r && typeof r === "object" ? r.answer : null;
	if (!a || typeof a !== "object" || !o || typeof o !== "object") process.exit(0);
	const kind = process.argv[1];
	let out = null;
	if (kind === "permission" && a.behavior === "allow") {
		out = { hookSpecificOutput: { hookEventName: "PermissionRequest", decision: { behavior: "allow" } } };
	} else if (kind === "permission" && a.behavior === "deny") {
		out = { hookSpecificOutput: { hookEventName: "PermissionRequest", decision: { behavior: "deny", message: typeof a.message === "string" && a.message ? a.message : "The owner said not to do this." } } };
	} else if (kind === "question" && a.behavior === "answer" && typeof a.label === "string" && a.label) {
		const qs = o.tool_input && Array.isArray(o.tool_input.questions) ? o.tool_input.questions : null;
		const q = qs && qs.length === 1 && qs[0] && typeof qs[0].question === "string" ? qs[0] : null;
		if (q) {
			// The backend saw the text cut to 300 characters: answer with the full original.
			const full = (Array.isArray(q.options) ? q.options : []).map((p) => (p && typeof p.label === "string" ? p.label : "")).find((l) => l && l.slice(0, 300) === a.label);
			out = { hookSpecificOutput: { hookEventName: "PreToolUse", permissionDecision: "allow", updatedInput: { questions: qs, answers: { [q.question]: full || a.label } } } };
		}
	}
	if (out) process.stdout.write(JSON.stringify(out));'

# The request body: {"kind","toolName","toolInput"} holding only the fields
# listed in the header. Prints nothing for any other event or a bad payload.
request_body() {
	if command -v jq >/dev/null 2>&1; then
		printf '%s' "$INPUT" | jq -c '
			def str(n): if type == "string" then .[0:n] else null end;
			def clean: with_entries(select(.value != null));
			if type != "object" then empty
			elif ((.tool_name | type) != "string") or ((.tool_name | test("^[A-Za-z0-9_.:-]{1,128}$")) | not) then empty
			else
				. as $o
				| (if ($o.tool_input | type) == "object" then $o.tool_input else {} end) as $t
				| if $o.hook_event_name == "PermissionRequest" then
					{kind: "permission", toolName: $o.tool_name, toolInput: (
						if $o.tool_name == "Bash" then ({command: ($t.command | str(2000))} | clean)
						elif ($o.tool_name | IN("Write", "Edit", "MultiEdit", "NotebookEdit", "Read")) then ({file_path: (($t.file_path // $t.notebook_path) | str(2000))} | clean)
						else {} end)}
				elif $o.hook_event_name == "PreToolUse" and $o.tool_name == "AskUserQuestion" then
					{kind: "question", toolName: $o.tool_name, toolInput: {questions: [
						(if ($t.questions | type) == "array" then $t.questions[] else empty end)
						| select(type == "object")
						| ({
							question: (.question | str(300)),
							header: (.header | str(300)),
							options: [(if (.options | type) == "array" then .options[] else empty end) | select(type == "object") | ({label: (.label | str(300)), description: (.description | str(300))} | clean)],
							multiSelect: (if .multiSelect == true then true else null end)
						} | clean)
					]}}
				else empty end
			end' 2>/dev/null
	elif command -v node >/dev/null 2>&1; then
		printf '%s' "$INPUT" | node -e "$NODE_REDUCE" 2>/dev/null
	fi
}

BODY="$(request_body)"
[ -z "$BODY" ] && exit 0
case "$BODY" in
	'{"kind":"permission"'*) KIND="permission" ;;
	'{"kind":"question"'*) KIND="question" ;;
	*) exit 0 ;;
esac

ARGS=(-s --max-time 1560 -X POST "$API_URL/api/agent-permissions/ask"
	-o - -w '\n%{http_code}'
	-H "Content-Type: application/json"
	-H "User-Agent: crewly-agent-permission-hook/1"
	-H "X-Agent-Session: $SESSION")
# The agent badge (#999): the credential behind X-Agent-Session.
if [ -n "${CREWLY_AGENT_BADGE:-}" ]; then
	ARGS+=(-H "X-Agent-Badge: $CREWLY_AGENT_BADGE")
fi
if [ -n "${CREWLY_AGENT_AUTHORIZATION:-}" ]; then
	ARGS+=(-H "X-Agent-Authorization: b64:$(printf '%s' "$CREWLY_AGENT_AUTHORIZATION" | base64 | tr -d '\n')")
fi

RAW="$(printf '%s' "$BODY" | curl "${ARGS[@]}" --data-binary @- 2>/dev/null)" || exit 0
STATUS="${RAW##*$'\n'}"
RESPONSE="${RAW%$'\n'*}"
[ "$STATUS" = "200" ] || exit 0
[ -z "$RESPONSE" ] && exit 0

# Print the hook JSON for the answer; nothing when there is none.
if command -v jq >/dev/null 2>&1; then
	printf '%s' "$INPUT" | jq -c --arg kind "$KIND" --argjson r "$RESPONSE" '
		. as $o
		| (if ($r | type) == "object" then $r.answer else null end) as $a
		| if ($a | type) != "object" then empty
		elif $kind == "permission" and $a.behavior == "allow" then
			{hookSpecificOutput: {hookEventName: "PermissionRequest", decision: {behavior: "allow"}}}
		elif $kind == "permission" and $a.behavior == "deny" then
			{hookSpecificOutput: {hookEventName: "PermissionRequest", decision: {behavior: "deny", message: (if ($a.message | type) == "string" and ($a.message | length) > 0 then $a.message else "The owner said not to do this." end)}}}
		elif $kind == "question" and $a.behavior == "answer" and ($a.label | type) == "string" and ($a.label | length) > 0
			and ($o.tool_input.questions | type) == "array" and ($o.tool_input.questions | length) == 1
			and ($o.tool_input.questions[0] | type) == "object" and ($o.tool_input.questions[0].question | type) == "string" then
			$o.tool_input.questions as $qs
			# The backend saw the text cut to 300 characters: answer with the full original.
			| ([($qs[0].options // [])[] | select(type == "object") | .label | select(type == "string") | select(.[0:300] == $a.label)] | first // $a.label) as $label
			| {hookSpecificOutput: {hookEventName: "PreToolUse", permissionDecision: "allow", updatedInput: {questions: $qs, answers: {($qs[0].question): $label}}}}
		else empty end' 2>/dev/null || true
elif command -v node >/dev/null 2>&1; then
	# Only an answered question needs the original input (its questions).
	HOOK_INPUT='{}'
	[ "$KIND" = "question" ] && HOOK_INPUT="$INPUT"
	printf '%s' "$RESPONSE" | CREWLY_HOOK_INPUT="$HOOK_INPUT" node -e "$NODE_OUTPUT" "$KIND" 2>/dev/null || true
fi
exit 0
