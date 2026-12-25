#!/bin/bash
# Tests for set-team-logo: a COPY of execute.sh under a stubbed api_call.
set -euo pipefail
SCRIPT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
PASS=0
FAIL=0
BOX=$(mktemp -d)
trap 'rm -rf "$BOX"' EXIT
mkdir -p "$BOX/_common" "$BOX/core/set-team-logo"
REAL_LIB="$(cd "$SCRIPT_DIR/../.." && pwd)/_common/lib.sh"
cat > "$BOX/_common/lib.sh" <<STUB
source "$REAL_LIB"
api_call() {
  printf '%s %s %s' "\$1" "\$2" "\$3" > "$BOX/call"
  printf '%s' "\$3" | jq -c '{success: true, data: {session: "team.t1", avatar: .avatar}}'
}
STUB
cp "$SCRIPT_DIR/execute.sh" "$BOX/core/set-team-logo/execute.sh"
run() { : > "$BOX/call"; bash "$BOX/core/set-team-logo/execute.sh" "$@" > "$BOX/out" 2> "$BOX/err"; }
check() { if eval "$2"; then PASS=$((PASS + 1)); else FAIL=$((FAIL + 1)); echo "FAIL: $1"; cat "$BOX/call" "$BOX/out" "$BOX/err" | cut -c1-300; fi; }
body() { sed 's/^POST \/agent-avatars //' "$BOX/call"; }

run --emoji "🎬"
check "an emoji for the caller's own team" '[ "$(body | jq -c .)" = "{\"team\":true,\"avatar\":{\"type\":\"emoji\",\"value\":\"🎬\"}}" ]'
run --clear --team "Flopost"
check "back to the default, for a named team" '[ "$(body | jq -c .)" = "{\"team\":\"Flopost\",\"avatar\":null}" ]'

# A 1x1 PNG.
printf 'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNk+M9QDwADhgGAWjR9awAAAABJRU5ErkJggg==' | { base64 -d 2>/dev/null || base64 -D; } > "$BOX/logo.png"
run --image "$BOX/logo.png"
check "a picture goes as a data URL within the limit" 'body | jq -e ".avatar.type == \"image\" and (.avatar.value | test(\"^data:image/(png|jpeg);base64,[A-Za-z0-9+/]+=*$\")) and (.avatar.value | length <= 24576)" >/dev/null'
check "the picture is not printed back" 'grep -q "(picture)" "$BOX/out" && ! grep -q "base64" "$BOX/out"'

if run --image "$BOX/none.png"; then R=0; else R=1; fi
check "a missing file is refused before anything is sent" '[ "$R" = 1 ] && [ ! -s "$BOX/call" ]'
if run --emoji "🎬" --color "#112233"; then R=0; else R=1; fi
check "two choices are refused" '[ "$R" = 1 ] && [ ! -s "$BOX/call" ]'
if run; then R=0; else R=1; fi
check "no choice is refused" '[ "$R" = 1 ]'

echo "passed: $PASS, failed: $FAIL"
[ "$FAIL" -eq 0 ]
