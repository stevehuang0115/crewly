#!/usr/bin/env bash
# Team change ledger: every change to a team's SOPs and norms is recorded, and
# the version it replaced is kept, so the team can judge a change a week later
# and take it back with one command.
#
#   <team home>/changes/ledger.jsonl      one JSON line per change
#   <team home>/changes/versions/<id>.md  the file as it was before change <id>
#
# Source after lib.sh (uses jq and error_exit).

TEAM_CHANGE_DIR="changes"
# A team with more norms than this is asked to merge or retire before adding.
TEAM_NORM_LIMIT="${CREWLY_TEAM_NORM_LIMIT:-30}"

# sha256 of a file, or empty when it does not exist.
team_change_hash() {
  [ -f "$1" ] || { printf ''; return 0; }
  if command -v shasum >/dev/null 2>&1; then shasum -a 256 "$1" | cut -d' ' -f1
  else sha256sum "$1" | cut -d' ' -f1; fi
}

# Refuse a change that does not say why it is made and how to tell it worked.
team_change_require() {
  local reason="$1" watch="$2"
  [ -n "$reason" ] && [ -n "$watch" ] && return 0
  error_exit "reason and watch are required. reason: the evidence for this change (what went wrong or kept repeating, with the task or date). watch: what to look at in a week to know it worked (for example \"tasks sent back with no reason: 2 this week, expect 0\"). The team retro lists this change with both and asks you to keep or revert it."
}

# Start a change to <team home>/<rel path>: keeps the current version.
# Sets TC_ID, TC_BEFORE_HASH, TC_BACKUP (empty when the file is new).
team_change_begin() {
  local team_home="$1" rel="$2"
  local dir="${team_home}/${TEAM_CHANGE_DIR}/versions"
  mkdir -p "$dir"
  TC_ID="c-$(date +%Y%m%d-%H%M%S)-$(printf '%04x' $((RANDOM % 65536)))"
  TC_BEFORE_HASH=$(team_change_hash "${team_home}/${rel}")
  TC_BACKUP=""
  if [ -f "${team_home}/${rel}" ]; then
    cp "${team_home}/${rel}" "${dir}/${TC_ID}.md"
    TC_BACKUP="${TEAM_CHANGE_DIR}/versions/${TC_ID}.md"
  fi
}

# Record the change started by team_change_begin.
# Args: team_home kind target rel action by reason watch [refers_to]
team_change_commit() {
  local team_home="$1" kind="$2" target="$3" rel="$4" action="$5" by="$6" reason="$7" watch="$8" refers="${9:-}"
  local after
  after=$(team_change_hash "${team_home}/${rel}")
  jq -nc \
    --arg id "$TC_ID" --arg at "$(date -u +%Y-%m-%dT%H:%M:%SZ)" --arg kind "$kind" --arg target "$target" \
    --arg path "$rel" --arg action "$action" --arg by "$by" --arg reason "$reason" --arg watch "$watch" \
    --arg beforeHash "$TC_BEFORE_HASH" --arg afterHash "$after" --arg backup "$TC_BACKUP" --arg refers "$refers" \
    '{id: $id, at: $at, kind: $kind, target: $target, path: $path, action: $action, by: $by, reason: $reason, watch: $watch, beforeHash: $beforeHash, afterHash: $afterHash}
     + (if $backup != "" then {backup: $backup} else {} end)
     + (if $refers != "" then {refersTo: $refers} else {} end)' \
    >> "${team_home}/${TEAM_CHANGE_DIR}/ledger.jsonl"
}
