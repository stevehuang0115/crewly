#!/bin/bash
# Tests for plugin-data.sh and the plugin-setting / plugin-prompt wrappers.
# Runs under plain bash with a throwaway HOME, no Crewly server, no CREWLY_* vars.
set -u
HERE="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
PASS=0; FAIL=0
T="$(mktemp -d)"; trap 'rm -rf "$T"' EXIT
export HOME="$T/home"; mkdir -p "$HOME"
unset CREWLY_API_URL

check() { # name expected actual
  if [ "$2" = "$3" ]; then PASS=$((PASS+1)); echo "PASS: $1"; else FAIL=$((FAIL+1)); echo "FAIL: $1 (expected '$2', got '$3')"; fi
}
D="$HOME/.crewly/plugin-data"

# Missing plugin: default, exit 0.
out="$("$HERE/plugin-setting" video-studio clipLength 8)"; rc=$?
check "missing plugin returns default" "8" "$out"; check "missing plugin exits 0" "0" "$rc"
out="$("$HERE/plugin-setting" video-studio clipLength)"; rc=$?
check "missing plugin, no default: empty" "" "$out"; check "no default exits 0" "0" "$rc"

mkdir -p "$D/video-studio/prompts" "$D/video-studio/prompts-default"
echo '{"clipLength":12,"burnCaptions":false,"style":"calm"}' > "$D/video-studio/settings.json"
check "reads number" "12" "$("$HERE/plugin-setting" video-studio clipLength 8)"
check "reads false boolean" "false" "$("$HERE/plugin-setting" video-studio burnCaptions true)"
check "reads string" "calm" "$("$HERE/plugin-setting" video-studio style x)"
check "missing key returns default" "9" "$("$HERE/plugin-setting" video-studio other 9)"
echo 'not json' > "$D/video-studio/settings.json"
check "broken file returns default" "8" "$("$HERE/plugin-setting" video-studio clipLength 8)"

# Empty string stored is a value, not "absent".
echo '{"caption":"","n":0,"flag":false}' > "$D/video-studio/settings.json"
check "stored empty string is returned, not the default" "" "$("$HERE/plugin-setting" video-studio caption DEF)"
check "stored 0 is returned" "0" "$("$HERE/plugin-setting" video-studio n 5)"
echo '{"caption":null}' > "$D/video-studio/settings.json"
check "stored null falls back to the default" "DEF" "$("$HERE/plugin-setting" video-studio caption DEF)"

# A broken or non-object file must not abort a caller running under set -euo pipefail.
for bad in 'not json' '[1,2]' 'null' '"str"'; do
  printf '%s' "$bad" > "$D/video-studio/settings.json"
  out="$(bash -c "set -euo pipefail; . '$HERE/plugin-data.sh'; plugin_setting video-studio clipLength 8; echo after" 2>&1)"; rc=$?
  check "direct call under set -e, file '$bad': default then continues" "8
after" "$out"; check "direct call under set -e, file '$bad': exit 0" "0" "$rc"
done

# Traversal and bad names are refused.
"$HERE/plugin-setting" '../x' key d >/dev/null 2>&1; check "traversal id refused" "2" "$?"
"$HERE/plugin-setting" video-studio 'a/b' d >/dev/null 2>&1; check "bad key refused" "2" "$?"
"$HERE/plugin-prompt" video-studio '../../etc/passwd' >/dev/null 2>&1; check "traversal prompt refused" "2" "$?"

# Prompt order: override, mirror of the default, default-file argument.
echo "shipped" > "$D/video-studio/prompts-default/storyboard.md"
check "mirror used without override" "shipped" "$("$HERE/plugin-prompt" video-studio storyboard)"
echo "mine" > "$D/video-studio/prompts/storyboard.md"
check "override wins" "mine" "$("$HERE/plugin-prompt" video-studio storyboard)"
echo "from file" > "$T/default.md"
check "default-file used when plugin has nothing" "from file" "$("$HERE/plugin-prompt" other-plugin x "$T/default.md")"
"$HERE/plugin-prompt" other-plugin x >/dev/null 2>&1; check "nothing found exits 1" "1" "$?"

# Sourcing works from another directory with a different cwd.
out="$(cd / && bash -c ". '$HERE/plugin-data.sh'; plugin_prompt video-studio storyboard")"
check "sourced helper, other cwd" "mine" "$out"

echo "$PASS passed, $FAIL failed"
[ "$FAIL" -eq 0 ]
