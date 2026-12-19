#!/bin/bash
# =============================================================================
# Crewly Plugin data helpers (specs/2026-12-19-crewly-plugin.md section 3)
#
#   plugin_setting <plugin-id> <key> [default]
#   plugin_prompt  <plugin-id> <name> [default-file]
#
# Settings and prompt edits live in ~/.crewly/plugin-data/<id>/, outside the
# plugin's install folder, so they survive updates. The location is fixed: no
# environment variable is needed, so a skill started from anywhere finds them.
# Works without a Crewly server. A missing plugin, file or key is not an error:
# plugin_setting prints the default you passed and exits 0.
# Needs jq for plugin_setting; without it the default is printed.
# =============================================================================

_plugin_data_dir() { printf '%s/.crewly/plugin-data' "${HOME:-}"; }

# Plugin ids and prompt names are plain words: no slash, no dots.
_plugin_valid_id() { [[ "$1" =~ ^[a-z0-9][a-z0-9-]{0,63}$ ]]; }
_plugin_valid_name() { [[ "$1" =~ ^[a-z0-9][a-z0-9_-]{0,63}$ ]]; }
_plugin_valid_key() { [[ "$1" =~ ^[A-Za-z][A-Za-z0-9_]{0,63}$ ]]; }

plugin_setting() {
  local id="${1:-}" key="${2:-}" default="${3:-}"
  if ! _plugin_valid_id "$id" || ! _plugin_valid_key "$key"; then
    echo "plugin_setting: invalid plugin id or key" >&2
    return 2
  fi
  local file value
  file="$(_plugin_data_dir)/$id/settings.json"
  # Every command that can fail sits in an `if` condition, so a caller running
  # under `set -e` is never aborted by a missing, broken or non-object file.
  # `has` tells "key absent" from "value is an empty string".
  if [ -f "$file" ] && command -v jq >/dev/null 2>&1 \
    && jq -e --arg k "$key" 'has($k) and .[$k] != null' "$file" >/dev/null 2>&1 \
    && value="$(jq -r --arg k "$key" '.[$k] | tostring' "$file" 2>/dev/null)"; then
    printf '%s\n' "$value"
    return 0
  fi
  printf '%s\n' "$default"
  return 0
}

plugin_prompt() {
  local id="${1:-}" name="${2:-}" default_file="${3:-}"
  if ! _plugin_valid_id "$id" || ! _plugin_valid_name "$name"; then
    echo "plugin_prompt: invalid plugin id or prompt name" >&2
    return 2
  fi
  local base f
  base="$(_plugin_data_dir)/$id"
  # Read at call time, never cached: an edit applies to the next run.
  for f in "$base/prompts/$name.md" "$base/prompts-default/$name.md" "$default_file"; do
    if [ -n "$f" ] && [ -f "$f" ]; then
      cat "$f"
      return 0
    fi
  done
  echo "plugin_prompt: no prompt '$name' for plugin '$id'" >&2
  return 1
}
