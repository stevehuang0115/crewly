#!/bin/bash
# Tests for gmail-send — run with: bash execute.test.sh
# Spins up a python HTTP stub as the backend, asserts the request body the
# skill sends, the JSON it prints, and that dry-run makes NO request.
set -u
HERE="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
EXEC="$HERE/execute.sh"
PASS=0; FAIL=0
# Same identity wherever the test runs; the stub stands in for the backend.
export CREWLY_SESSION_NAME="gmail-send-test"; unset CREWLY_AGENT_BADGE
check() {
  local name="$1"; local got="$2"; local want="$3"
  if [ "$got" = "$want" ]; then PASS=$((PASS+1)); else FAIL=$((FAIL+1)); echo "FAIL: $name"; echo "  want: $want"; echo "  got:  $got"; fi
}

PORT=18803
STUB_LOG="$(mktemp)"; export STUB_LOG; export STUB_PORT="$PORT"
python3 -u <<'PY' >/dev/null 2>&1 &
from http.server import BaseHTTPRequestHandler, HTTPServer
import json, os
LOG = os.environ['STUB_LOG']; PORT = int(os.environ['STUB_PORT'])
class H(BaseHTTPRequestHandler):
    def do_POST(self):
        n = int(self.headers.get('content-length', '0')); body = self.rfile.read(n).decode() if n else ''
        if self.path == '/api/heartbeat':  # every skill pings on start; not a send
            self.send_response(200); self.end_headers(); return
        data = json.loads(body or '{}')
        open(LOG, 'w').write(json.dumps({'method': 'POST', 'path': self.path, 'body': data}))
        if data.get('to') == 'no-compose@example.com':
            self.send_response(403); self.send_header('Content-Type', 'application/json'); self.end_headers()
            self.wfile.write(json.dumps({'success': False, 'error': 'reauth_required', 'message': 'Request had insufficient authentication scopes.', 'hint': 'A reconnect link was sent to the owner in Slack. Tell them in one line that you need them to tap it.', 'reconnectLinkSent': True}).encode()); return
        if data.get('to') == 'no-grant@example.com':
            self.send_response(409); self.send_header('Content-Type', 'application/json'); self.end_headers()
            self.wfile.write(json.dumps({'success': False, 'error': 'not_connected', 'message': 'no grant', 'hint': 'https://cloud/start?token=j'}).encode()); return
        out = {'id': 's1', 'threadId': data.get('threadId', 'tNew'), 'labelIds': ['SENT']}
        # 'old-backend@' behaves like a backend that ignores attachmentPaths.
        if data.get('attachmentPaths') and data.get('to') != 'old-backend@example.com':
            out['attachments'] = [{'filename': os.path.basename(p), 'size': os.path.getsize(p)} for p in data['attachmentPaths']]
        self.send_response(200); self.send_header('Content-Type', 'application/json'); self.end_headers()
        self.wfile.write(json.dumps({'success': True, 'data': out}).encode())
    def do_PUT(self):
        n = int(self.headers.get('content-length', '0')); body = self.rfile.read(n).decode() if n else ''
        open(LOG, 'w').write(json.dumps({'method': 'PUT', 'path': self.path, 'body': json.loads(body or '{}')}))
        if self.path.endswith('/foreign'):
            self.send_response(404); self.send_header('Content-Type', 'application/json'); self.end_headers()
            self.wfile.write(json.dumps({'success': False, 'error': 'not_your_draft', 'message': 'gmail-send did not create this draft'}).encode()); return
        out = {'drafted': True, 'updated': True, 'draftId': 'd1', 'pendingId': 'p2', 'approvalCard': True, 'message': 'Draft updated. NOT sent.'}
        self.send_response(200); self.send_header('Content-Type', 'application/json'); self.end_headers()
        self.wfile.write(json.dumps({'success': True, 'data': out}).encode())
    def do_DELETE(self):
        open(LOG, 'w').write(json.dumps({'method': 'DELETE', 'path': self.path}))
        self.send_response(200); self.send_header('Content-Type', 'application/json'); self.end_headers()
        self.wfile.write(json.dumps({'success': True, 'data': {'deleted': True, 'draftId': 'd1', 'message': 'Deleted.'}}).encode())
    def log_message(self, *a, **k): pass
HTTPServer(('127.0.0.1', PORT), H).serve_forever()
PY
STUB_PID=$!
disown "$STUB_PID" 2>/dev/null || true
trap 'kill "$STUB_PID" >/dev/null 2>&1; rm -f "$STUB_LOG"' EXIT
for i in $(seq 1 30); do curl -s -o /dev/null -m 0.2 "http://127.0.0.1:${PORT}/" 2>/dev/null && break; sleep 0.1; done

run() { CREWLY_API_URL="http://127.0.0.1:${PORT}" CREWLY_GMAIL_SEND_DRY_RUN="" bash "$EXEC" "$@" 2>/dev/null; }
run_err() { CREWLY_API_URL="http://127.0.0.1:${PORT}" CREWLY_GMAIL_SEND_DRY_RUN="" bash "$EXEC" "$@" 2>&1 >/dev/null | jq -r '.error' 2>/dev/null; }

# --- send with all fields ---
OUT=$(run --to ann@example.com --cc bob@example.com --subject "Re: 第三季度" --text "Looks good" --thread-id t1 --in-reply-to "<abc@x>")
check "send: output" "$OUT" '{"success":true,"id":"s1","threadId":"t1"}'
check "send: path" "$(jq -r .path "$STUB_LOG")" "/api/google/gmail/send"
check "send: body" "$(jq -c .body "$STUB_LOG")" '{"to":"ann@example.com","subject":"Re: 第三季度","text":"Looks good","cc":"bob@example.com","threadId":"t1","inReplyTo":"<abc@x>"}'

# --- minimal + JSON input + text file ---
TMP=$(mktemp); printf 'line one\nline two' > "$TMP"
OUT=$(run '{"to":"a@b.c","subject":"Hi"}' --text-file "$TMP"); rm -f "$TMP"
check "json+file: output" "$OUT" '{"success":true,"id":"s1","threadId":"tNew"}'
check "json+file: body omits optional keys" "$(jq -c .body "$STUB_LOG")" '{"to":"a@b.c","subject":"Hi","text":"line one\nline two"}'

# --- dry run via env: no request, preview printed ---
: > "$STUB_LOG"
OUT=$(CREWLY_API_URL="http://127.0.0.1:${PORT}" CREWLY_GMAIL_SEND_DRY_RUN=1 bash "$EXEC" --to a@b.c --cc c@d.e --subject "Hi" --text "hello" --in-reply-to "<m@x>" 2>/dev/null); RC=$?
check "env dry-run: exit 0" "$RC" "0"
check "env dry-run: preview" "$OUT" '{"success":true,"dryRun":true,"preview":"To: a@b.c\nCc: c@d.e\nSubject: Hi\nIn-Reply-To: <m@x>\n\nhello"}'
check "env dry-run: no request made" "$(cat "$STUB_LOG")" ""

# --- dry run via flag ---
OUT=$(run --to a@b.c --subject "Hi" --text "x" --dry-run)
check "flag dry-run: preview" "$OUT" '{"success":true,"dryRun":true,"preview":"To: a@b.c\nSubject: Hi\n\nx"}'
check "flag dry-run: no request made" "$(cat "$STUB_LOG")" ""

# --- dry run still validates ---
check "dry-run without --to refuses" "$(CREWLY_GMAIL_SEND_DRY_RUN=1 run_err --subject Hi --text x)" "Missing required parameter: to (--to)"

# --- backend 409 ---
OUT=$(CREWLY_API_URL="http://127.0.0.1:${PORT}" CREWLY_GMAIL_SEND_DRY_RUN="" bash "$EXEC" --to no-grant@example.com --subject Hi --text x 2>/dev/null); RC=$?
check "409: exit code" "$RC" "1"
check "409: reason + hint" "$OUT" '{"success":false,"reason":"not_connected","hint":"https://cloud/start?token=j","message":"no grant"}'

# --- backend 403: draft scope missing; the harness already sent the owner a card ---
OUT=$(CREWLY_API_URL="http://127.0.0.1:${PORT}" CREWLY_GMAIL_SEND_DRY_RUN="" bash "$EXEC" --to no-compose@example.com --subject Hi --text x 2>/dev/null); RC=$?
check "403 reauth: exit code" "$RC" "1"
check "403 reauth: reason" "$(printf '%s' "$OUT" | jq -r .reason)" "reauth_required"
check "403 reauth: says the link went to Slack" "$(printf '%s' "$OUT" | jq -r '.hint | startswith("A reconnect link was sent to the owner in Slack")')" "true"
check "403 reauth: flag" "$(printf '%s' "$OUT" | jq -r .reconnectLinkSent)" "true"
check "403 reauth: never sends the owner to Connections" "$(printf '%s' "$OUT" | grep -c Connections)" "0"

# --- validation (nothing sent) ---
: > "$STUB_LOG"
check "missing to errors" "$(run_err --subject Hi --text x)" "Missing required parameter: to (--to)"
check "missing subject errors" "$(run_err --to a@b.c --text x)" "Missing required parameter: subject (--subject)"
check "missing text errors" "$(run_err --to a@b.c --subject Hi)" "Missing required parameter: text (--text or --text-file)"
check "missing text file errors" "$(run_err --to a@b.c --subject Hi --text-file /nonexistent/x.txt)" "text file not found: /nonexistent/x.txt"
check "validation: no request made" "$(cat "$STUB_LOG")" ""
check "unknown option errors" "$(run_err --bogus 1)" "Unknown argument: --bogus"

# --- attachments (CREW-1376) ---
DIR=$(cd "$(mktemp -d)" && pwd -P); printf 'AAA' > "$DIR/a.pdf"; printf 'BB' > "$DIR/报价 单.csv"
OUT=$(cd "$DIR" && run --to a@b.c --subject Hi --text x --attach "$DIR/a.pdf" --attach "报价 单.csv")
check "attach: both paths sent, relative made absolute" "$(jq -c .body.attachmentPaths "$STUB_LOG")" "[\"$DIR/a.pdf\",\"$DIR/报价 单.csv\"]"
check "attach: result lists what was attached" "$(printf '%s' "$OUT" | jq -c .attachments)" '[{"filename":"a.pdf","size":3},{"filename":"报价 单.csv","size":2}]'
run "{\"to\":\"a@b.c\",\"subject\":\"Hi\",\"text\":\"x\",\"attach\":[\"$DIR/a.pdf\"]}" >/dev/null
check "attach: JSON list" "$(jq -c .body.attachmentPaths "$STUB_LOG")" "[\"$DIR/a.pdf\"]"
run "{\"to\":\"a@b.c\",\"subject\":\"Hi\",\"text\":\"x\",\"attach\":\"$DIR/a.pdf\"}" >/dev/null
check "attach: JSON single string" "$(jq -c .body.attachmentPaths "$STUB_LOG")" "[\"$DIR/a.pdf\"]"
: > "$STUB_LOG"
check "attach: bad JSON value is an error, not no files" "$(run_err '{"to":"a@b.c","subject":"Hi","text":"x","attach":{"p":"a"}}')" '"attach" must be a file path or a list of file paths'
check "attach: missing file" "$(run_err --to a@b.c --subject Hi --text x --attach "$DIR/none.pdf")" "attachment not found: $DIR/none.pdf"
check "attach: directory" "$(run_err --to a@b.c --subject Hi --text x --attach "$DIR")" "attachment is not a regular file: $DIR"
check "attach: empty value" "$(run_err --to a@b.c --subject Hi --text x --attach "")" "--attach requires a file path"
OUT=$(run --to a@b.c --subject Hi --text x --attach "$DIR/a.pdf" --dry-run)
check "attach: dry-run preview" "$(printf '%s' "$OUT" | jq -r .preview)" "$(printf 'To: a@b.c\nSubject: Hi\nAttachment: a.pdf (3 B)\n\nx')"
check "attach: refusals and dry-run make no request" "$(cat "$STUB_LOG")" ""
OUT=$(run --to old-backend@example.com --subject Hi --text x --attach "$DIR/a.pdf"); RC=$?
check "attach: old backend is a failure" "$RC/$(printf '%s' "$OUT" | jq -r '"\(.success)/\(.reason)"')" "1/false/attachments_missing"
rm -rf "$DIR"

# --- update / delete a draft this skill made ---
OUT=$(run --update-draft d1 --to a@b.c --subject Hi --text "New text"); RC=$?
check "update: PUT to the draft path" "$(jq -r '.method + " " + .path' "$STUB_LOG")" "PUT /api/google/gmail/drafts/d1"
check "update: body is the new content" "$(jq -c .body "$STUB_LOG")" '{"to":"a@b.c","subject":"Hi","text":"New text"}'
check "update: result" "$RC/$(printf '%s' "$OUT" | jq -c '[.success,.drafted,.draftId,.pendingId,.approvalCard]')" '0/[true,true,"d1","p2",true]'
OUT=$(run --update-draft foreign --to a@b.c --subject Hi --text x); RC=$?
check "update: foreign draft is a failure" "$RC/$(printf '%s' "$OUT" | jq -r .success)" "1/false"
: > "$STUB_LOG"
OUT=$(run --update-draft d1 --to a@b.c --subject Hi --text x --dry-run)
check "update: dry-run makes no request" "$(cat "$STUB_LOG")" ""
OUT=$(run --delete-draft d1)
check "delete: DELETE to the draft path" "$(jq -r '.method + " " + .path' "$STUB_LOG")" "DELETE /api/google/gmail/drafts/d1"
check "delete: result" "$(printf '%s' "$OUT" | jq -c '[.success,.deleted,.draftId]')" '[true,true,"d1"]'
: > "$STUB_LOG"
run --delete-draft d1 --dry-run >/dev/null
check "delete: dry-run makes no request" "$(cat "$STUB_LOG")" ""
check "delete: needs an id" "$(run_err --delete-draft)" "--delete-draft requires a draft id"
check "update and delete together are refused" "$(run_err --update-draft a --delete-draft b)" "use --update-draft or --delete-draft, not both"

echo "=== Results: $PASS passed, $FAIL failed ==="
[ "$FAIL" -eq 0 ]
