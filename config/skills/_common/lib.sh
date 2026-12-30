#!/bin/bash
# =============================================================================
# Crewly Shared Skills Common Library
# Provides common utilities for all bash skills (agent and orchestrator).
# =============================================================================

# Base URL for the Crewly backend API. The backend sets CREWLY_API_URL on
# every agent to the port it actually runs on (#777); without it, fall back to
# the WEB_PORT the server was started with, then the default port.
CREWLY_API_URL="${CREWLY_API_URL:-http://localhost:${WEB_PORT:-8787}}"

# -----------------------------------------------------------------------------
# Non-ASCII text on Windows
#
# Under Git for Windows, bash holds text as UTF-8 but `jq` and `curl` are
# native programs. Windows hands a native program its arguments and its
# environment in the machine's legacy code page (Big5, GBK, 1252, ...), not
# UTF-8, so a Chinese reply passed as `jq --arg`, read as `env.X`, or sent as
# `curl -d` reached Slack as "?w???n?F?G" (2026-11-19, a Traditional Chinese
# Windows PC). Pipes and files carry bytes untouched. So on Windows:
#   - `jq` is wrapped: non-ASCII `--arg` / `--argjson` values and non-ASCII
#     exported variables the filter reads through `env` / `$ENV` travel in a
#     temporary UTF-8 file, and the filter is prefixed to bind them back to
#     the same names. A call without such text runs untouched.
#   - `api_call` sends the request body on stdin instead of as an argument.
# CREWLY_NATIVE_TEXT_SHIM=1 forces this on (tests), =0 forces it off.
# -----------------------------------------------------------------------------
_crewly_native_text_shim() {
  case "${CREWLY_NATIVE_TEXT_SHIM:-}" in
    1) return 0 ;;
    0) return 1 ;;
  esac
  case "${OSTYPE:-}" in
    msys*|cygwin*) return 0 ;;
  esac
  return 1
}

_crewly_has_non_ascii() {
  case "$1" in
    *[![:ascii:]]*) return 0 ;;
  esac
  return 1
}

if _crewly_native_text_shim; then
jq() {
  local -a argv=("$@") out=() kinds=() names=() vals=()
  local argc=$# i=0 fidx=-1 a n v
  while [ "$i" -lt "$argc" ]; do
    a="${argv[$i]}"
    case "$a" in
      --arg|--argjson)
        n="${argv[$((i + 1))]:-}"
        v="${argv[$((i + 2))]:-}"
        if _crewly_has_non_ascii "$v"; then
          kinds+=("${a#--}"); names+=("$n"); vals+=("$v")
        else
          out+=("$a" "$n" "$v")
        fi
        i=$((i + 3))
        ;;
      --slurpfile|--rawfile|--argfile)
        out+=("$a" "${argv[$((i + 1))]:-}" "${argv[$((i + 2))]:-}")
        i=$((i + 3))
        ;;
      -L|--indent)
        out+=("$a" "${argv[$((i + 1))]:-}")
        i=$((i + 2))
        ;;
      -f|--from-file|--|-[!-]*f*)
        # The filter lives in a file (or the arguments are unusual): leave the call alone.
        command jq "$@"
        return $?
        ;;
      -*)
        out+=("$a")
        i=$((i + 1))
        ;;
      *)
        if [ "$fidx" -lt 0 ]; then fidx=${#out[@]}; fi
        out+=("$a")
        i=$((i + 1))
        ;;
    esac
  done
  if [ "$fidx" -lt 0 ]; then
    command jq "$@"
    return $?
  fi
  case "${out[$fidx]}" in
    *env*|*ENV*)
      while IFS= read -r n; do
        if _crewly_has_non_ascii "${!n-}"; then
          kinds+=(env); names+=("$n"); vals+=("${!n}")
        fi
      done < <(compgen -e)
      ;;
  esac
  if [ "${#kinds[@]}" -eq 0 ]; then
    command jq "$@"
    return $?
  fi
  local carrier k rc prefix
  carrier="$(mktemp "${TMPDIR:-/tmp}/crewly-jq.XXXXXX")" || { command jq "$@"; return $?; }
  # kind, name, value triples separated by U+001E, read back by jq from stdin
  # (bytes, so UTF-8 survives).
  if ! for k in "${!kinds[@]}"; do
         printf '%s\036%s\036%s\036' "${kinds[$k]}" "${names[$k]}" "${vals[$k]}"
       done | command jq -Rs '(split("\u001e") | .[:-1]) as $p
         | reduce range(0; $p | length; 3) as $i ({env: {}, arg: {}, argjson: {}}; .[$p[$i]][$p[$i + 1]] = $p[$i + 2])' > "$carrier"; then
    unlink "$carrier" 2>/dev/null || true
    command jq "$@"
    return $?
  fi
  prefix='$__crewly_text[0] as $__crewly_t | ($ENV + $__crewly_t.env) as $ENV | def env: $ENV; '
  for k in "${!kinds[@]}"; do
    case "${kinds[$k]}" in
      arg) prefix="${prefix}\$__crewly_t.arg[\"${names[$k]}\"] as \$${names[$k]} | " ;;
      argjson) prefix="${prefix}(\$__crewly_t.argjson[\"${names[$k]}\"] | fromjson) as \$${names[$k]} | " ;;
    esac
  done
  out[$fidx]="${prefix}${out[$fidx]}"
  local carrier_arg="$carrier"
  if command -v cygpath >/dev/null 2>&1; then carrier_arg="$(cygpath -m "$carrier")"; fi
  rc=0
  command jq --slurpfile __crewly_text "$carrier_arg" "${out[@]}" || rc=$?
  unlink "$carrier" 2>/dev/null || true
  return $rc
}

# For skills that run their own curl: one non-ASCII literal body
# (`-d` / `--data` / `--data-raw` / `--data-binary`, not `@file`) is sent on
# stdin instead. Anything else runs untouched.
curl() {
  local -a argv=("$@") out=()
  local argc=$# i=0 a v body="" moved=0
  while [ "$i" -lt "$argc" ]; do
    a="${argv[$i]}"
    case "$a" in
      -d|--data|--data-raw|--data-binary)
        v="${argv[$((i + 1))]:-}"
        if [ "$a" != "--data-raw" ] && [ "${v:0:1}" = "@" ]; then
          if [ "$v" = "@-" ]; then command curl "$@"; return $?; fi
          out+=("$a" "$v")
        elif _crewly_has_non_ascii "$v"; then
          if [ "$moved" = "1" ]; then command curl "$@"; return $?; fi
          moved=1; body="$v"
          out+=(--data-binary @-)
        else
          out+=("$a" "$v")
        fi
        i=$((i + 2))
        ;;
      *)
        out+=("$a")
        i=$((i + 1))
        ;;
    esac
  done
  if [ "$moved" = "1" ]; then
    printf '%s' "$body" | command curl "${out[@]}"
    return $?
  fi
  command curl "$@"
}
fi

# -----------------------------------------------------------------------------
# Skill output cap (context-cost control)
#
# A single unbounded `api_call` response (70k+ chars from get-team-status,
# wiki-migrate scan, list endpoints, ...) lands verbatim in the calling LLM's
# context and is re-read on every turn until the session is compacted. Any
# body larger than CREWLY_SKILL_MAX_OUTPUT_BYTES is therefore parked on disk
# under $CREWLY_HOME/tmp/skill-output/ and replaced on stdout by a small,
# VALID JSON envelope (so downstream `| jq` still parses):
#   {"truncated":true,"bytes":N,"file":"<path>","head":"<first 4000 chars>","hint":"..."}
#
# Opt out per invocation with CREWLY_SKILL_FULL_OUTPUT=1 or by passing --full
# to a skill (detected at source time below; the flag is NOT stripped, so
# skills that already parse --full keep working). Set
# CREWLY_SKILL_MAX_OUTPUT_BYTES=0 to disable the cap entirely.
# -----------------------------------------------------------------------------
CREWLY_SKILL_MAX_OUTPUT_BYTES="${CREWLY_SKILL_MAX_OUTPUT_BYTES:-60000}"
# Characters of the body preserved inline in the envelope's `head` field.
CREWLY_SKILL_OUTPUT_HEAD_CHARS="${CREWLY_SKILL_OUTPUT_HEAD_CHARS:-4000}"
# Parked outputs older than this (minutes) are deleted on the next api_call.
CREWLY_SKILL_OUTPUT_TTL_MINUTES="${CREWLY_SKILL_OUTPUT_TTL_MINUTES:-1440}"
# Hint printed inside the envelope so the caller knows how to get the rest.
CREWLY_SKILL_OUTPUT_HINT="pass --full or read the file; use jq to select fields"

for _crewly_arg in "$@"; do
  if [ "$_crewly_arg" = "--full" ]; then export CREWLY_SKILL_FULL_OUTPUT=1; fi
done
unset _crewly_arg

# -----------------------------------------------------------------------------
# Universal --file flag preprocessor (#EOF-fix)
#
# Fixes Gemini CLI's "unexpected EOF while looking for matching `'" errors.
#
# Root cause: When an LLM CLI passes JSON as a shell argument, special chars
# inside the JSON (single quotes, backticks, parentheses, $variables) get
# interpreted by the shell BEFORE the script runs, causing parse errors.
#
# Solution: The LLM writes JSON to a temp file, then passes --file <path>.
# This preprocessor detects --file as the first argument, reads the file,
# and replaces the script's positional parameters with the file contents.
# All downstream parsing (read_json_input, custom arg loops) works unchanged.
#
# Usage (by LLM CLI — use heredoc to avoid single-quote EOF issues):
#   cat > /tmp/crewly_input.json << 'CREWLY_EOF'
#   {"summary":"text with 'quotes' and special chars"}
#   CREWLY_EOF
#   bash execute.sh --file /tmp/crewly_input.json
#
# This runs at source-time, so every script that sources lib.sh gets it for free.
# -----------------------------------------------------------------------------
if [ "${1:-}" = "--file" ] && [ -n "${2:-}" ]; then
  if [ -f "$2" ]; then
    _CREWLY_FILE_CONTENT="$(cat "$2")"
    set -- "$_CREWLY_FILE_CONTENT"
    unset _CREWLY_FILE_CONTENT
  else
    echo '{"error":"File not found: '"$2"'"}' >&2
    exit 1
  fi
fi

# -----------------------------------------------------------------------------
# read_json_input [arg]
#
# Reads JSON input from either:
#   1. The provided command-line argument ($1)
#   2. A file path prefixed with @ (e.g. @/tmp/input.json)
#   3. Standard input (stdin) — for piped or heredoc usage
#
# This solves Gemini CLI's run_shell_command escaping issues (#292, #293):
# special characters in JSON (parentheses, quotes, newlines) are mangled
# when passed as shell arguments. Piping via stdin bypasses shell parsing.
#
# Usage in skill scripts:
#   INPUT=$(read_json_input "${1:-}")
# -----------------------------------------------------------------------------
read_json_input() {
  local arg="${1:-}"

  # Option 1: Direct argument provided (non-empty)
  if [ -n "$arg" ]; then
    # Support @filepath syntax: read JSON from file
    if [[ "$arg" == @* ]]; then
      local filepath="${arg:1}"
      if [ -f "$filepath" ]; then
        cat "$filepath"
      else
        echo '{}' >&2
        echo "File not found: $filepath" >&2
        return 1
      fi
    else
      printf '%s' "$arg"
    fi
    return 0
  fi

  # Option 2: Read from stdin (pipe or heredoc)
  if [ ! -t 0 ]; then
    cat
    return 0
  fi

  # Option 3: No input available
  echo ''
  return 0
}

# -----------------------------------------------------------------------------
# _skill_output_dir
# Echoes the directory where oversized skill outputs are parked.
# $CREWLY_HOME falls back to ~/.crewly.
# -----------------------------------------------------------------------------
_skill_output_dir() {
  echo "${CREWLY_HOME:-${HOME}/.crewly}/tmp/skill-output"
}

# -----------------------------------------------------------------------------
# _skill_name
# Best-effort name of the running skill (its directory name, e.g.
# "get-team-status") for the parked-output filename. Falls back to "skill"
# when sourced interactively.
# -----------------------------------------------------------------------------
_skill_name() {
  local script="${BASH_SOURCE[${#BASH_SOURCE[@]}-1]:-$0}"
  local name
  name=$(basename "$(dirname "$script")" 2>/dev/null)
  case "$name" in
    ""|"."|"/"|"_common") name=$(basename "$script" .sh) ;;
  esac
  case "$name" in
    ""|"bash"|"-bash"|"sh"|"zsh") name="skill" ;;
  esac
  printf '%s' "$name" | tr -c 'A-Za-z0-9._-' '_'
}

# -----------------------------------------------------------------------------
# _prune_skill_output
# Cheap housekeeping run at the start of every api_call: delete parked
# outputs older than CREWLY_SKILL_OUTPUT_TTL_MINUTES (default 24h). No-op
# when the directory does not exist yet.
# -----------------------------------------------------------------------------
_prune_skill_output() {
  local dir
  dir=$(_skill_output_dir)
  [ -d "$dir" ] || return 0
  find "$dir" -type f -name '*.json' -mmin "+${CREWLY_SKILL_OUTPUT_TTL_MINUTES:-1440}" -delete 2>/dev/null || true
}

# -----------------------------------------------------------------------------
# _cap_skill_output body
#
# Prints `body` unchanged when it is within CREWLY_SKILL_MAX_OUTPUT_BYTES (or
# the cap is disabled / bypassed). Otherwise parks the full body in
# $CREWLY_HOME/tmp/skill-output/<skill>-<timestamp>.json, prunes parked files
# older than CREWLY_SKILL_OUTPUT_TTL_MINUTES, and prints a valid JSON envelope
# describing where the full payload went. Never fails the caller: if the
# envelope cannot be built (no jq, unwritable dir) the raw body is printed.
# -----------------------------------------------------------------------------
_cap_skill_output() {
  local body="$1"
  local max="${CREWLY_SKILL_MAX_OUTPUT_BYTES:-60000}"

  if [ "${CREWLY_SKILL_FULL_OUTPUT:-}" = "1" ] || ! [ "$max" -gt 0 ] 2>/dev/null; then
    echo "$body"
    return 0
  fi

  local bytes
  bytes=$(printf '%s' "$body" | LC_ALL=C wc -c | tr -d ' ')
  if [ "$bytes" -le "$max" ]; then
    echo "$body"
    return 0
  fi

  local dir
  dir=$(_skill_output_dir)
  if ! mkdir -p "$dir" 2>/dev/null || ! command -v jq >/dev/null 2>&1; then
    echo "$body"
    return 0
  fi

  local file
  file="${dir}/$(_skill_name)-$(date +%Y%m%dT%H%M%S)-$$.json"
  if ! printf '%s' "$body" > "$file" 2>/dev/null; then
    echo "$body"
    return 0
  fi

  local head_chars="${CREWLY_SKILL_OUTPUT_HEAD_CHARS:-4000}"
  # -c: ONE line. Many skills keep only the last line of a response
  # (`tail -n 1`, because api_call may print a warning first); a pretty-printed
  # envelope would leave them with a bare "}" (CREW-160).
  jq -nc \
    --argjson bytes "$bytes" \
    --arg file "$file" \
    --arg head "${body:0:$head_chars}" \
    --arg hint "$CREWLY_SKILL_OUTPUT_HINT" \
    '{truncated: true, bytes: $bytes, file: $file, head: $head, hint: $hint}'
}

# Percent-encode the bytes of an endpoint that a URL cannot carry (anything but
# printable ASCII, and the space), so a session name in Chinese or with accents
# can sit in a path. ASCII, including existing %XX escapes, is left alone.
_crewly_url_escape() {
  local LC_ALL=C
  local s="$1" out="" c hex i
  if [[ "$s" != *[!\!-~]* ]]; then
    printf '%s' "$s"
    return 0
  fi
  for ((i = 0; i < ${#s}; i++)); do
    c="${s:i:1}"
    if [[ "$c" == [\!-~] ]]; then
      out+="$c"
    else
      # bash 3.2 reports high bytes as negative numbers: keep the last two digits
      printf -v hex '%02X' "'$c"
      out+="%${hex: -2}"
    fi
  done
  printf '%s' "$out"
}

# -----------------------------------------------------------------------------
# api_call METHOD endpoint [json_body]
#
# Makes an HTTP request to the Crewly backend API.
# Outputs the response body on success (stdout), subject to the output cap
# (see _cap_skill_output: oversized bodies are parked on disk and replaced by
# a {"truncated":true,...} envelope).
# Outputs a JSON error object on failure (stderr) and returns 1.
# -----------------------------------------------------------------------------
api_call() {
  local method="$1" endpoint="$2" body="${3:-}"
  local url="${CREWLY_API_URL}/api$(_crewly_url_escape "$endpoint")"
  _prune_skill_output
  local args=(-s -w '\n%{http_code}' -X "$method")
  local body_on_stdin=0
  # A binary download (app-data --download): the body goes to CREWLY_API_DOWNLOAD_TO
  # byte for byte and the response headers to CREWLY_API_DOWNLOAD_TO.hdr; stdout stays empty.
  if [ -n "${CREWLY_API_DOWNLOAD_TO:-}" ]; then
    args+=(-o "${CREWLY_API_DOWNLOAD_TO}" -D "${CREWLY_API_DOWNLOAD_TO}.hdr")
  fi
  # Optional ceiling on the whole request (seconds). A caller that can tell
  # "the server is slow" from "it failed" (poll-tasks' claim) sets it; curl
  # then exits 28 instead of hanging until the skill runner kills the call.
  if [ -n "${CREWLY_API_MAX_TIME:-}" ]; then
    args+=(--max-time "$CREWLY_API_MAX_TIME")
  fi
  # A raw file upload (app-data --upload): CREWLY_API_UPLOAD_FILE is sent as the
  # body, byte for byte, with CREWLY_API_UPLOAD_TYPE as its Content-Type and the
  # URI-encoded CREWLY_API_UPLOAD_NAME as X-File-Name. Everything else is JSON.
  if [ -n "${CREWLY_API_UPLOAD_FILE:-}" ]; then
    args+=(-H "Content-Type: ${CREWLY_API_UPLOAD_TYPE:-application/octet-stream}")
    [ -n "${CREWLY_API_UPLOAD_NAME:-}" ] && args+=(-H "X-File-Name: ${CREWLY_API_UPLOAD_NAME}")
    [ -n "${CREWLY_API_UPLOAD_EXPIRES_DAYS:-}" ] && args+=(-H "X-Expires-In-Days: ${CREWLY_API_UPLOAD_EXPIRES_DAYS}")
  else
    args+=(-H "Content-Type: application/json")
  fi
  # Which skill is calling: the folder of the script that was run. The
  # backend counts skill use from it (SkillUsageService), so a team lead can
  # see which skills are used and which never are.
  local _skill_src="${BASH_SOURCE[${#BASH_SOURCE[@]}-1]:-}"
  if [ -n "$_skill_src" ]; then
    local _skill_name
    _skill_name="$(basename "$(dirname "$_skill_src")" 2>/dev/null || true)"
    case "$_skill_name" in
      ''|.|/|_common|*[!A-Za-z0-9._-]*) ;;
      *) args+=(-H "X-Crewly-Skill: $_skill_name") ;;
    esac
  fi
  # Include agent session identity header for heartbeat tracking
  # Use ${VAR:-} pattern to avoid 'unbound variable' error under set -u (nounset)
  # The agent badge (#999): the credential that makes the backend treat this
  # call as this agent. Injected by the harness at launch. Without a valid
  # one, the session header counts only when the backend finds this shell's
  # process under that agent's PTY; terminal writes and API-key reads refuse
  # it otherwise (#1024). Never the owner either way.
  if [ -n "${CREWLY_AGENT_BADGE:-}" ]; then
    args+=(-H "X-Agent-Badge: $CREWLY_AGENT_BADGE")
  fi
  # A command the backend's scheduled-commands runner started (no agent
  # session): it carries a scheduler credential, which lets it deliver a note
  # to an agent (send-message) and nothing else. It is not the owner and not
  # an agent, so it needs no session header and gets no warning below.
  if [ -n "${CREWLY_SCHEDULER_CREDENTIAL:-}" ] && [ -z "${CREWLY_SESSION_NAME:-}" ]; then
    args+=(-H "X-Crewly-Internal: $CREWLY_SCHEDULER_CREDENTIAL")
    if [ -n "${CREWLY_SCHEDULER_NAME:-}" ]; then
      args+=(-H "X-Crewly-Scheduler: $CREWLY_SCHEDULER_NAME")
    fi
  elif [ -n "${CREWLY_SESSION_NAME:-}" ]; then
    args+=(-H "X-Agent-Session: $CREWLY_SESSION_NAME")
    # This shell's pid: the backend walks its parents to the agent PTY it
    # really runs under, and corrects X-Agent-Session when a runtime leaked
    # another agent's CREWLY_SESSION_NAME (Codex's shared app-server did).
    args+=(-H "X-Agent-Pid: $$")
  else
    # Without the identity header the backend treats the call as anonymous:
    # membership checks fail with a misleading 404 and heartbeats are lost.
    # Say so once per call instead of failing silently (2026-09-18, Think
    # Tank: every reply-channel call 404'd for want of this variable).
    echo '{"warning":"CREWLY_SESSION_NAME is not set in this shell — the request is sent without X-Agent-Session; channel replies and heartbeats will not be attributed to you. Prefix the call with CREWLY_SESSION_NAME=<your session name> or restart the agent."}' >&2
  fi
  # What the agent says authorizes an irreversible action, recorded at the
  # moment of the attempt and shown to the owner beside it. Captured here
  # rather than trusted later: an agent that has already sent something has
  # every reason to produce an authorization for it, and one produced
  # afterwards cannot be told apart from one that existed. This one can.
  # Base64 because headers are Latin-1 and these citations quote what the
  # owner actually said, which is frequently not ASCII. Sent raw, a Chinese
  # quote makes curl reject the request outright and the citation is lost —
  # exactly when it matters most.
  if [ -n "${CREWLY_AGENT_AUTHORIZATION:-}" ]; then
    args+=(-H "X-Agent-Authorization: b64:$(printf '%s' "$CREWLY_AGENT_AUTHORIZATION" | base64 | tr -d '\n')")
  fi
  # Which connected Google account the call acts as. One Crewly account can
  # connect several (two Gmail logins, say); without this the backend uses
  # whichever is the default, which is what a single-account install wants.
  if [ -n "${CREWLY_GOOGLE_ACCOUNT:-}" ]; then
    args+=(-H "X-Google-Account: $CREWLY_GOOGLE_ACCOUNT")
  fi
  # What the agent is trying to accomplish, shown in the owner's Chrome
  # takeover banner and the live browser view. Callers export
  # CREWLY_AGENT_GOAL, or pass remote-browser's --goal. Base64 for the same
  # reason as the authorization above: goals are often not ASCII, and a raw
  # newline would end the header.
  if [ -n "${CREWLY_AGENT_GOAL:-}" ]; then
    args+=(-H "X-Agent-Goal: b64:$(printf '%s' "$CREWLY_AGENT_GOAL" | base64 | tr -d '\n')")
  fi
  if [ -n "${CREWLY_API_UPLOAD_FILE:-}" ]; then
    args+=(--data-binary "@${CREWLY_API_UPLOAD_FILE}")
  elif [ -n "$body" ]; then
    # On Windows the body goes on stdin: as an argument it would be re-encoded
    # into the legacy code page (see "Non-ASCII text on Windows" above).
    if _crewly_native_text_shim; then
      body_on_stdin=1
      args+=(--data-binary @-)
    else
      args+=(-d "$body")
    fi
  fi

  local response curl_exit=0
  if [ "$body_on_stdin" = "1" ]; then
    response=$(printf '%s' "$body" | curl "${args[@]}" "$url") || curl_exit=$?
  else
    response=$(curl "${args[@]}" "$url") || curl_exit=$?
  fi

  if [ $curl_exit -ne 0 ]; then
    echo '{"error":true,"status":0,"details":"curl failed with exit code '"$curl_exit"'"}' >&2
    return 1
  fi

  local http_code
  http_code=$(echo "$response" | tail -1)
  local body_content
  body_content=$(echo "$response" | sed '$d')
  # A failed download leaves the error JSON in the target file: report it, then drop the partial file.
  if [ -n "${CREWLY_API_DOWNLOAD_TO:-}" ] && ! { [ "$http_code" -ge 200 ] 2>/dev/null && [ "$http_code" -lt 300 ] 2>/dev/null; }; then
    body_content=$(head -c 4000 "${CREWLY_API_DOWNLOAD_TO}" 2>/dev/null | tr -d '\000')
    rm -f "${CREWLY_API_DOWNLOAD_TO}"
    printf '%s' "$body_content" | jq -e . >/dev/null 2>&1 || body_content=""
  fi

  if [ "$http_code" -ge 200 ] 2>/dev/null && [ "$http_code" -lt 300 ] 2>/dev/null; then
    _cap_skill_output "$body_content"
  else
    echo '{"error":true,"status":'"${http_code}"',"details":'"${body_content:-\"Request failed\"}"'}' >&2
    return 1
  fi
}

# -----------------------------------------------------------------------------
# api_call_full METHOD endpoint [json_body]
#
# api_call for skills that reduce the response THEMSELVES — filter a list to
# the caller's team, count rows, pick one id — and therefore must see all of
# it. The output cap in api_call replaces any body over
# CREWLY_SKILL_MAX_OUTPUT_BYTES with a {"truncated":true,...} envelope, and a
# skill that runs `.data // []` over that envelope reports an EMPTY list with
# success:true (2026-09-21: list-my-followups and cancel-followup saw 0 of
# 335 triggers because GET /triggers was 233 KB). This helper:
#   1. bypasses the cap for this one call;
#   2. if an envelope still comes back (api_call swapped for a test double,
#      or a future cap path), reads the parked file it points at;
#   3. otherwise prints an error object on stderr and returns 1 — never a
#      body the caller could mistake for "no rows".
#
# The full body must not reach the LLM: callers reduce it before printing.
# Do not use this from a skill that echoes the response verbatim — that is
# exactly what the cap exists to prevent.
#
# Usage:
#   if ! RESP=$(api_call_full GET "/triggers"); then error_exit "..."; fi
# -----------------------------------------------------------------------------
api_call_full() {
  local body
  if ! body=$(CREWLY_SKILL_FULL_OUTPUT=1 api_call "$@"); then
    return 1
  fi
  if printf '%s' "$body" | jq -e 'if type == "object" then .truncated == true else false end' >/dev/null 2>&1; then
    local file
    file=$(printf '%s' "$body" | jq -r '.file // empty')
    if [ -n "$file" ] && [ -r "$file" ]; then
      cat "$file"
      echo
      return 0
    fi
    jq -nc --arg m "$1" --arg e "$2" --arg f "$file" \
      '{error: true, truncated: true, details: ("api_call_full \($m) \($e): the response was replaced by a truncated envelope and its parked file (" + $f + ") is unreadable; refusing to return a body that would parse as an empty list")}' >&2
    return 1
  fi
  printf '%s\n' "$body"
}

# -----------------------------------------------------------------------------
# error_exit message
# Prints a JSON error to stderr and exits with code 1.
# -----------------------------------------------------------------------------
error_exit() {
  # Use jq to safely encode the error message (handles quotes, special chars)
  local msg
  msg=$(jq -n --arg e "$1" '{"error": $e}')
  echo "$msg" >&2
  exit 1
}

# -----------------------------------------------------------------------------
# unknown_arg_exit arg
# Reports an unrecognised CLI argument as ONE machine-readable JSON line on
# stderr (always the LAST line, so `| tail -1` still shows it) and exits 2.
# An unknown flag gets the bare message. A bare word (not starting with "-") is almost always text that was split
# because an unescaped double quote ended a --content/--message/--comment
# string, so the hint says nothing was sent and how to avoid it.
# Call this INSTEAD of printing usage afterwards; print usage first if wanted.
# -----------------------------------------------------------------------------
unknown_arg_exit() {
  local arg="${1:-}" msg
  if [[ "$arg" == -* ]]; then
    msg="Unknown argument: ${arg}"
  else
    msg="Unknown argument: ${arg} — nothing was sent. If your text contains double quotes, they ended the string (this word is the rest of it); use --content-file <path>, a heredoc via stdin, or single quotes."
  fi
  jq -cn --arg e "$msg" '{"success":false,"error":$e}' >&2
  exit 2
}

# -----------------------------------------------------------------------------
# require_param name value
# Exits with error if value is empty.
# -----------------------------------------------------------------------------
require_param() {
  if [ -z "$2" ]; then
    error_exit "Missing required parameter: $1"
  fi
}

# -----------------------------------------------------------------------------
# resolve_team_id [session_name]
#
# Resolve the team ID that owns the given session. Defaults to
# $CREWLY_SESSION_NAME. Echoes the team id on stdout and returns 0 on success,
# or returns 1 without output if the session cannot be mapped.
#
# Used by team-scoped skills (schedule-followup, cancel-followup,
# list-my-followups, watch-for-event) to scope lookups and prevent cross-team
# interference.
# -----------------------------------------------------------------------------
resolve_team_id() {
  local session="${1:-${CREWLY_SESSION_NAME:-}}"
  [ -z "$session" ] && return 1
  local teams_dir="${HOME}/.crewly/teams"
  [ ! -d "$teams_dir" ] && return 1
  for config in "$teams_dir"/*/config.json; do
    [ -f "$config" ] || continue
    local found
    found=$(jq -r --arg s "$session" '.members[]? | select(.sessionName == $s) | "found"' "$config" 2>/dev/null | head -1)
    if [ "$found" = "found" ]; then
      basename "$(dirname "$config")"
      return 0
    fi
  done
  return 1
}

# -----------------------------------------------------------------------------
# auto_remember agentId content [category] [scope] [projectPath] [source]
#
# Fire-and-forget persistence of a learning to project memory.
# Non-blocking, non-fatal — errors are logged but do not block execution.
#
# Valid categories:
#   agent scope: fact, pattern, preference
#   project scope: pattern, decision, gotcha, relationship, user_preference
#
# source marks a machine-written note (e.g. "task-claim"); leave it empty for
# knowledge worth keeping on the agent's standing page.
# -----------------------------------------------------------------------------
auto_remember() {
  local agent_id="$1" content="$2"
  local category="${3:-pattern}" scope="${4:-project}"
  local project_path="${5:-}"
  local source_tag="${6:-}"

  # #187: If scope is "project" but projectPath is empty, fall back to "agent" scope
  # to avoid 400 errors from the memory API.
  if [ "$scope" = "project" ] && [ -z "$project_path" ]; then
    scope="agent"
  fi

  local body
  if [ -n "$project_path" ]; then
    body=$(jq -n \
      --arg agentId "$agent_id" \
      --arg content "$content" \
      --arg category "$category" \
      --arg scope "$scope" \
      --arg projectPath "$project_path" \
      '{agentId: $agentId, content: $content, category: $category, scope: $scope, projectPath: $projectPath}')
  else
    body=$(jq -n \
      --arg agentId "$agent_id" \
      --arg content "$content" \
      --arg category "$category" \
      --arg scope "$scope" \
      '{agentId: $agentId, content: $content, category: $category, scope: $scope}')
  fi
  if [ -n "$source_tag" ]; then
    body=$(printf '%s' "$body" | jq --arg source "$source_tag" '. + {metadata: {source: $source}}')
  fi
  local result
  if ! result=$(api_call POST "/memory/remember" "$body" 2>&1); then
    echo "[auto_remember] Warning: failed to persist knowledge (non-fatal): $result" >&2
  fi
}

# -----------------------------------------------------------------------------
# _skill_heartbeat
#
# Fire-and-forget lightweight API heartbeat at the start of every skill
# execution. This ensures the orchestrator heartbeat monitor recognizes that
# a skill is running, preventing false-positive timeout restarts (#194).
# The background curl is non-blocking (~5ms) and errors are silently ignored.
# -----------------------------------------------------------------------------
_skill_heartbeat() {
  local hb_args=(-s -X POST "${CREWLY_API_URL}/api/heartbeat"
    -H "X-Agent-Session: ${CREWLY_SESSION_NAME:-}"
    -H "X-Agent-Pid: $$"
    -H "Content-Type: application/json")
  [ -n "${CREWLY_AGENT_BADGE:-}" ] && hb_args+=(-H "X-Agent-Badge: $CREWLY_AGENT_BADGE")
  curl "${hb_args[@]}" -d '{"source":"skill-start"}' >/dev/null 2>&1 &
}

# -----------------------------------------------------------------------------
# agent_auth_curl_args
#
# For a skill that calls the backend with its own `curl` instead of api_call:
# prints the identity headers as curl arguments, one per line, so they can be
# read into an array without word-splitting surprises:
#   mapfile -t AUTH < <(agent_auth_curl_args)   # bash 4+
#   while IFS= read -r a; do AUTH+=("$a"); done < <(agent_auth_curl_args)  # bash 3.2
#   curl "${AUTH[@]}" ...
# -----------------------------------------------------------------------------
agent_auth_curl_args() {
  if [ -n "${CREWLY_AGENT_BADGE:-}" ]; then printf '%s\n' -H "X-Agent-Badge: $CREWLY_AGENT_BADGE"; fi
  if [ -n "${CREWLY_SESSION_NAME:-}" ]; then printf '%s\n' -H "X-Agent-Session: $CREWLY_SESSION_NAME"; fi
}

# Auto-heartbeat on skill entry when running inside a Crewly agent session
# Use if/fi instead of && to avoid returning exit code 1 when CREWLY_SESSION_NAME
# is empty — that would kill callers running under set -e (pipefail).
if [ -n "${CREWLY_SESSION_NAME:-}" ]; then _skill_heartbeat; fi
