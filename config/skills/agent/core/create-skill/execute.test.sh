#!/bin/bash
# Tests for create-skill — run with: bash execute.test.sh </dev/null
# A python HTTP stub plays the backend; asserts the request and the output shape.
set -u
HERE="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
EXEC="$HERE/execute.sh"
PASS=0; FAIL=0
check() {
  local name="$1"; local got="$2"; local want="$3"
  if [ "$got" = "$want" ]; then PASS=$((PASS+1)); else FAIL=$((FAIL+1)); echo "FAIL: $name"; echo "  want: $want"; echo "  got:  $got"; fi
}

PORT=18861
STUB_LOG="$(mktemp)"; export STUB_LOG; export STUB_PORT="$PORT"
python3 -u <<'PY' >/dev/null 2>&1 &
from http.server import BaseHTTPRequestHandler, HTTPServer
import json, os
LOG = os.environ['STUB_LOG']; PORT = int(os.environ['STUB_PORT'])
class H(BaseHTTPRequestHandler):
    def reply(self, code, body):
        self.send_response(code); self.send_header('Content-Type', 'application/json'); self.end_headers()
        self.wfile.write(json.dumps(body).encode())
    def do_POST(self):
        body = json.loads(self.rfile.read(int(self.headers.get('Content-Length', 0))) or b'{}')
        open(LOG, 'w').write(json.dumps({'path': self.path, 'body': body}))
        if self.path.endswith('/check'):
            return self.reply(200, {'success': True, 'data': {'skillId': body['id'], 'ok': True, 'errors': [], 'warnings': [], 'tests': 'none', 'next': 'passes'}})
        if body.get('name') == 'PDF Reader' and not body.get('newBecause'):
            return self.reply(409, {'success': False, 'code': 'overlap', 'error': 'Existing skills already cover this', 'overlaps': [{'id': 'pdf-tools'}]})
        self.reply(201, {'success': True, 'data': {'skillId': body.get('id') or 'weekly-report', 'skillDir': '/h/skills/weekly-report', 'files': ['SKILL.md'], 'overlapped': [], 'next': 'Replace every TODO'}})
    def log_message(self, *a, **k): pass
HTTPServer(('127.0.0.1', PORT), H).serve_forever()
PY
STUB_PID=$!
disown "$STUB_PID" 2>/dev/null || true
trap 'kill "$STUB_PID" >/dev/null 2>&1; rm -f "$STUB_LOG"' EXIT
for i in $(seq 1 30); do curl -s -o /dev/null -m 0.2 "http://127.0.0.1:${PORT}/" 2>/dev/null && break; sleep 0.1; done

run() { CREWLY_SESSION_NAME=test-agent CREWLY_API_URL="http://127.0.0.1:${PORT}" bash "$EXEC" "$@" 2>/dev/null; }
run_err() { CREWLY_SESSION_NAME=test-agent CREWLY_API_URL="http://127.0.0.1:${PORT}" bash "$EXEC" "$@" 2>&1 >/dev/null | jq -rs 'last.error' 2>/dev/null; }

OUT=$(run --name "Weekly Report" --description "How the team writes the weekly report and when" --tags "report, weekly" --script)
check "create: path" "$(jq -r .path "$STUB_LOG")" "/api/skill-setup/create"
check "create: body" "$(jq -c .body "$STUB_LOG")" '{"name":"Weekly Report","description":"How the team writes the weekly report and when","tags":["report","weekly"],"withScript":true}'
check "create: output" "$(printf '%s' "$OUT" | jq -c '{success, skillId, files}')" '{"success":true,"skillId":"weekly-report","files":["SKILL.md"]}'

OUT=$(run --name "PDF Reader" --description "Read text out of PDF files when needed"); RC=$?
check "overlap: exit 1 with the reason and the list" "$RC $(printf '%s' "$OUT" | jq -c '{reason, overlaps}')" '1 {"reason":"overlap","overlaps":[{"id":"pdf-tools"}]}'

OUT=$(run --name "PDF Reader" --description "Read text out of PDF files when needed" --new-because "pdf-tools cannot read scanned forms and its owner declined")
check "overlap: reason sent" "$(jq -r .body.newBecause "$STUB_LOG")" "pdf-tools cannot read scanned forms and its owner declined"
check "overlap: created with a reason" "$(printf '%s' "$OUT" | jq -r .success)" "true"

OUT=$(run '{"name":"每周汇报","id":"weekly-brief","description":"团队每周汇报的写法和使用时机说明","triggers":["周报"]}')
check "json input" "$(jq -c .body "$STUB_LOG")" '{"name":"每周汇报","description":"团队每周汇报的写法和使用时机说明","id":"weekly-brief","triggers":["周报"]}'

OUT=$(run --check weekly-report)
check "check: path and body" "$(jq -c '{path, body}' "$STUB_LOG")" '{"path":"/api/skill-setup/check","body":{"id":"weekly-report"}}'
check "check: output" "$(printf '%s' "$OUT" | jq -c '{success, ok, tests}')" '{"success":true,"ok":true,"tests":"none"}'

check "missing name" "$(run_err --description "x")" "Missing required parameter: name (--name)"

echo "=== Results: $PASS passed, $FAIL failed ==="
[ "$FAIL" -eq 0 ]
