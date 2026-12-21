#!/bin/bash
# Tests for publish-app — run with: bash execute.test.sh
# Python HTTP stub as the backend; asserts the request the skill sends and
# the JSON it prints. Exit 0 on pass.
set -u
HERE="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
EXEC="$HERE/execute.sh"
PASS=0; FAIL=0
check() {
  local name="$1"; local got="$2"; local want="$3"
  if [ "$got" = "$want" ]; then PASS=$((PASS+1)); else FAIL=$((FAIL+1)); echo "FAIL: $name"; echo "  want: $want"; echo "  got:  $got"; fi
}

PORT=18841
STUB_LOG="$(mktemp)"; export STUB_LOG; export STUB_PORT="$PORT"
python3 -u <<'PY' >/dev/null 2>&1 &
from http.server import BaseHTTPRequestHandler, HTTPServer
import json, os
LOG = os.environ['STUB_LOG']; PORT = int(os.environ['STUB_PORT'])
class H(BaseHTTPRequestHandler):
    def _reply(self, method, data=None):
        open(LOG, 'w').write(json.dumps({'method': method, 'path': self.path, 'body': data,
            'badge': self.headers.get('X-Agent-Badge'), 'session': self.headers.get('X-Agent-Session')}))
        def send(code, obj):
            self.send_response(code); self.send_header('Content-Type', 'application/json'); self.end_headers()
            self.wfile.write(json.dumps(obj).encode())
        if (data or {}).get('name') == 'nologin':
            return send(409, {'success': False, 'error': 'not_logged_in', 'message': 'not signed in', 'hint': 'crewly cloud login'})
        if self.path == '/api/apps/publish' and data.get('publicRequest') and data.get('name') == 'Crewly Login':
            return send(400, {'success': False, 'error': 'validation', 'message': 'A public app\'s name may not contain "crewly".'})
        if self.path == '/api/apps/publish':
            out = {'appId': '28au74d9cj', 'name': data.get('name', 'x'), 'url': 'https://apps.crewlyai.com/28au74d9cj',
                'version': 3, 'created': False, 'notified': bool(data.get('notify'))}
            if data.get('notify'):
                out.update({'card': 'signed', 'cardPlace': 'owner-dm', 'linkId': 'lnk_1', 'linkExpiresAt': 'e', 'signedUrl': 'https://apps.crewlyai.com/28au74d9cj?k=LEAK'})
            if data.get('publicRequest'):
                if data['publicRequest'].get('note') == 'fail':
                    out.update({'publicRequested': False, 'publicError': 'old cloud'})
                else:
                    out.update({'publicRequested': True, 'notified': True, 'card': 'signed'})
            if data.get('name') == 'WasPublic':
                out.update({'publicPaused': True, 'publicPausedMessage': 'owner must re-approve'})
            return send(200, {'success': True, 'data': out})
        if self.path == '/api/apps/28au74d9cj/share':
            return send(200, {'success': True, 'data': {'appId': '28au74d9cj', 'name': 'G', 'url': 'https://apps.crewlyai.com/28au74d9cj?k=LEAK', 'visibility': 'private',
                'publicRequestPending': False, 'notified': True, 'card': 'signed', 'cardPlace': 'owner-dm', 'linkId': 'lnk_2', 'linkExpiresAt': 'e'}})
        if self.path == '/api/apps/28au74d9cj/links' and method == 'GET':
            return send(200, {'success': True, 'data': [{'linkId': 'lnk_1', 'active': True, 'uses': 2, 'createdAt': 'c', 'expiresAt': 'e', 'lastUsedAt': None, 'revokedAt': None, 'createdBy': 'dev-ella', 'url': 'LEAK'}]})
        if self.path == '/api/apps/28au74d9cj/links' and method == 'DELETE':
            return send(200, {'success': True, 'data': {'revoked': 3}})
        if self.path == '/api/apps/28au74d9cj/links/lnk_1':
            return send(200, {'success': True, 'data': {'revoked': True}})
        if self.path == '/api/apps/28au74d9cj/links/nope':
            return send(404, {'success': False, 'error': 'not_found', 'message': 'No such link.'})
        if self.path == '/api/apps/28au74d9cj/visibility-request' and method == 'POST':
            return send(200, {'success': True, 'data': {'appId': '28au74d9cj', 'visibility': 'private', 'publicRequest': dict(data, requestedBy='dev-ella'),
                'message': 'x', 'notified': True, 'card': 'signed', 'cardPlace': 'owner-dm', 'linkId': 'lnk_3'}})
        if self.path == '/api/apps/28au74d9cj/visibility-request' and method == 'DELETE':
            return send(200, {'success': True, 'data': {'appId': '28au74d9cj', 'cancelled': True, 'visibility': 'private'}})
        if self.path == '/api/apps/28au74d9cj/capability-request' and method == 'POST':
            return send(200, {'success': True, 'data': {'appId': '28au74d9cj', 'requested': True, 'message': 'Requested: x', 'capabilities': [], 'capabilityRequest': dict(data)}})
        if self.path == '/api/apps/28au74d9cj/capability-request' and method == 'DELETE':
            return send(200, {'success': True, 'data': {'appId': '28au74d9cj', 'cancelled': True}})
        if self.path == '/api/apps/28au74d9cj/thumbnail/refresh':
            return send(200, {'success': True, 'data': {'appId': '28au74d9cj', 'captured': True, 'bytes': 1234}})
        if self.path == '/api/apps/bcdfghjkmn/thumbnail/refresh':
            return send(200, {'success': True, 'data': {'appId': 'bcdfghjkmn', 'captured': False, 'reason': 'no_browser', 'message': 'No Chrome'}})
        if self.path == '/api/apps/28au74d9cj/make-private':
            return send(200, {'success': True, 'data': {'appId': '28au74d9cj', 'visibility': 'private'}})
        if self.path == '/api/apps/28au74d9cj/template-request':
            if data.get('description') == 'leaky':
                return send(422, {'success': False, 'error': 'unsafe_content', 'message': 'Not made into a template: app.js:3 — Google API key (AIza…(39 chars))',
                    'findings': [{'path': 'app.js', 'line': 3, 'kind': 'secret', 'what': 'Google API key', 'excerpt': 'AIza…(39 chars)'}]})
            return send(200, {'success': True, 'data': {'requested': True, 'decisionId': 'D-7', 'templateId': 'tpl-abcdefghij', 'version': 1,
                'previewUrl': 'https://apps.crewlyai.com/_t/tpl-abcdefghij?d=t', 'listedVersion': None, 'files': 3, 'excluded': ['data records'], 'message': 'Asked the owner'}})
        if self.path == '/api/apps/templates/mine':
            return send(200, {'success': True, 'data': {'templates': [{'templateId': 'tpl-abcdefghij', 'name': 'Chores', 'status': 'listed', 'installs': 4, 'authorName': None,
                'listed': {'version': 2}, 'draft': None, 'sourceAppId': 'x'}]}})
        if self.path == '/api/apps/templates/tpl-abcdefghij/unlist':
            return send(200, {'success': True, 'data': {'templateId': 'tpl-abcdefghij', 'status': 'unlisted'}})
        if self.path.endswith('/owner') and method == 'PUT':
            if data.get('owner') == 'channel:#nope':
                return send(400, {'success': False, 'error': 'validation', 'message': 'No channel "#nope" on this machine.'})
            return send(200, {'success': True, 'data': {'appId': '28au74d9cj', 'owner': {'kind': 'channel', 'explicit': True, 'name': '#daily-brief'}, 'previous': None}})
        if method == 'DELETE' and self.path == '/api/apps/28au74d9cj':
            return send(200, {'success': True, 'data': {'appId': '28au74d9cj', 'deleted': True}})
        if method == 'DELETE' and self.path == '/api/apps/bcdfghjkmn':
            return send(403, {'success': False, 'error': 'forbidden', 'message': 'This app is public, so only the owner can delete it.'})
        if method == 'DELETE' and self.path.startswith('/api/apps/28au74d9cj/versions/'):
            vn = int(self.path.rsplit('/', 1)[1])
            if vn == 11:
                return send(409, {'success': False, 'error': 'conflict', 'message': 'Version 11 is the live version of this app and cannot be deleted.'})
            if vn == 99:
                return send(404, {'success': False, 'error': 'not_found', 'message': 'Version 99 does not exist (or was already deleted).'})
            return send(200, {'success': True, 'data': {'appId': '28au74d9cj', 'version': vn, 'deleted': True, 'freedBytes': vn * 1000}})
        if self.path == '/api/apps/28au74d9cj/transfer':
            return send(200, {'success': True, 'data': {'appId': '28au74d9cj', 'name': 'G', 'publisher': data['toSession'], 'previous': 'dev-ella', 'changed': True, 'notified': [data['toSession']]}})
        if self.path.endswith('/rollback'):
            paused = {'publicPaused': True, 'publicPausedMessage': 'owner must re-approve', 'visibility': 'private'} if data['version'] == 9 else {}
            return send(200, {'success': True, 'data': dict({'appId': '28au74d9cj', 'currentVersion': data['version']}, **paused)})
        if self.path.endswith('/versions'):
            return send(200, {'success': True, 'data': [{'version': 2, 'current': True, 'note': None, 'files': 1, 'totalBytes': 9, 'createdAt': 't', 'entry': 'index.html'}]})
        if self.path == '/api/apps/usage':
            if self.headers.get('X-Agent-Session') == 'dev-empty':
                return send(200, {'success': True, 'data': {'apps': [], 'examined': {'apps': 0, 'versions': 0, 'records': 0, 'files': 0}, 'appsBytes': 0, 'otherBytes': 0, 'totalBytes': 0, 'limitBytes': 1000}})
            return send(200, {'success': True, 'data': {'apps': [
                {'appId': 'a', 'name': 'Small', 'team': 'Alpha', 'status': 'live', 'visibility': 'private', 'versions': {'bytes': 5, 'count': 1}, 'records': {'bytes': 0, 'count': 0}, 'files': {'bytes': 0, 'count': 0}, 'totalBytes': 5},
                {'appId': 'b', 'name': 'Big', 'team': None, 'status': 'live', 'visibility': 'public', 'versions': {'bytes': 10, 'count': 2}, 'records': {'bytes': 5, 'count': 1}, 'files': {'bytes': 700, 'count': 3}, 'totalBytes': 715}],
                'examined': {'apps': 2, 'versions': 3, 'records': 1, 'files': 3}, 'appsBytes': 720, 'otherBytes': 30, 'totalBytes': 750, 'limitBytes': 1000}})
        if self.path == '/api/apps':
            return send(200, {'success': True, 'data': [{'appId': 'a', 'name': 'A', 'url': 'u', 'agentSession': 's', 'team': 'Alpha', 'currentVersion': 1, 'source': '/x'},
                {'appId': 'b', 'name': 'B', 'deleted': True}]})
        send(404, {'success': False, 'error': 'not_found'})
    def do_GET(self): self._reply('GET')
    def do_DELETE(self): self._reply('DELETE')
    def do_POST(self):
        n = int(self.headers.get('content-length', '0')); body = self.rfile.read(n).decode() if n else ''
        self._reply('POST', json.loads(body or '{}'))
    def do_PUT(self):
        n = int(self.headers.get('content-length', '0')); body = self.rfile.read(n).decode() if n else ''
        self._reply('PUT', json.loads(body or '{}'))
    def log_message(self, *a, **k): pass
HTTPServer(('127.0.0.1', PORT), H).serve_forever()
PY
STUB_PID=$!
disown "$STUB_PID" 2>/dev/null || true
WORK="$(mktemp -d)"
trap 'kill "$STUB_PID" >/dev/null 2>&1; rm -rf "$STUB_LOG" "$WORK"' EXIT
for i in $(seq 1 30); do curl -s -o /dev/null -m 0.2 "http://127.0.0.1:${PORT}/" 2>/dev/null && break; sleep 0.1; done

mkdir -p "$WORK/home/.crewly"
ENVS=(CREWLY_API_URL="http://127.0.0.1:${PORT}" CREWLY_SESSION_NAME=dev-ella CREWLY_AGENT_BADGE=badge1 CREWLY_PROJECT_PATH="$WORK" HOME="$WORK/home" CREWLY_HOME="$WORK/home/.crewly")
run() { env "${ENVS[@]}" bash "$EXEC" "$@" 2>/dev/null; }
run_err() { env "${ENVS[@]}" bash "$EXEC" "$@" 2>&1 >/dev/null; }

APPDIR="$WORK/groceries"
mkdir -p "$APPDIR/js" "$APPDIR/.git" "$APPDIR/node_modules/x"
printf '<h1>hi</h1>' > "$APPDIR/index.html"
printf 'console.log(1)' > "$APPDIR/js/app.js"
printf 'SECRET=1' > "$APPDIR/.env"
printf 'x' > "$APPDIR/.git/config"
printf 'x' > "$APPDIR/node_modules/x/i.js"

OUT=$(run --dir "$APPDIR" --name "Groceries" --note "first" --notify)
check "publish: output (card fields, never the signed link)" "$OUT" '{"success":true,"appId":"28au74d9cj","name":"Groceries","url":"https://apps.crewlyai.com/28au74d9cj","version":3,"created":false,"notified":true,"card":"signed","cardPlace":"owner-dm","linkId":"lnk_1","linkExpiresAt":"e"}'
check "publish: files (no dotfiles / node_modules)" "$(jq -c '[.body.files[].path]' "$STUB_LOG")" '["index.html","js/app.js"]'
check "publish: content is base64" "$(jq -r '.body.files[0].contentBase64' "$STUB_LOG" | base64 --decode 2>/dev/null || jq -r '.body.files[0].contentBase64' "$STUB_LOG" | base64 -D)" '<h1>hi</h1>'
check "publish: options" "$(jq -c '{name: .body.name, note: .body.note, notify: .body.notify, sourceSet: (.body.source | endswith("groceries"))}' "$STUB_LOG")" '{"name":"Groceries","note":"first","notify":true,"sourceSet":true}'
check "publish: agent identity headers" "$(jq -c '{badge, session}' "$STUB_LOG")" '{"badge":"badge1","session":"dev-ella"}'

printf '<p>t</p>' > "$WORK/timer.html"
run --html "$WORK/timer.html" --app 28au74d9cj >/dev/null
check "single file → index.html, explicit app" "$(jq -c '{paths: [.body.files[].path], appId: .body.appId, notify: (.body.notify // false)}' "$STUB_LOG")" '{"paths":["index.html"],"appId":"28au74d9cj","notify":false}'

OUT=$(run_err --html "$WORK/timer.txt" || true)
check "missing file refused" "$(printf '%s' "$OUT" | grep -c 'file not found')" "1"
mkdir -p "$WORK/noindex"; printf 'x' > "$WORK/noindex/a.html"
OUT=$(run_err --dir "$WORK/noindex" || true)
check "dir without entry refused" "$(printf '%s' "$OUT" | grep -c 'index.html is not in')" "1"

# The bundle root must be a real path inside the project, never Crewly's home.
OUTSIDE="$(mktemp -d)"; printf '<p>o</p>' > "$OUTSIDE/index.html"
OUT=$(run_err --dir "$OUTSIDE" || true)
check "dir outside the project refused" "$(printf '%s' "$OUT" | grep -c 'outside your project directory')" "1"
ln -s "$APPDIR" "$WORK/link-app"
OUT=$(run_err --dir "$WORK/link-app" || true)
check "symlinked dir refused" "$(printf '%s' "$OUT" | grep -c 'symbolic link')" "1"
ln -s "$WORK/timer.html" "$WORK/link.html"
OUT=$(run_err --html "$WORK/link.html" || true)
check "symlinked html refused" "$(printf '%s' "$OUT" | grep -c 'symbolic link')" "1"
mkdir -p "$WORK/home/.crewly/cloud"; printf '<p>c</p>' > "$WORK/home/.crewly/cloud/index.html"
OUT=$(env "${ENVS[@]}" CREWLY_PROJECT_PATH="$WORK/home" bash "$EXEC" --dir "$WORK/home/.crewly/cloud" 2>&1 >/dev/null || true)
check "Crewly home refused even inside the project" "$(printf '%s' "$OUT" | grep -c "inside Crewly's home")" "1"
ln -s "$OUTSIDE/index.html" "$APPDIR/escape.html"
run --dir "$APPDIR" >/dev/null
check "symlinks inside the bundle are not followed" "$(jq -c '[.body.files[].path]' "$STUB_LOG")" '["index.html","js/app.js"]'
rm -rf "$OUTSIDE"

OUT=$(run --app 28au74d9cj --rollback 2)
check "rollback: output" "$OUT" '{"success":true,"appId":"28au74d9cj","url":"https://apps.crewlyai.com/28au74d9cj","currentVersion":2}'
check "rollback: request" "$(jq -c '{path, body}' "$STUB_LOG")" '{"path":"/api/apps/28au74d9cj/rollback","body":{"version":2}}'

OUT=$(run --app 28au74d9cj --delete-version 4,5,6)
check "delete-version: output" "$OUT" '{"success":true,"appId":"28au74d9cj","deletedVersions":[{"version":4,"freedBytes":4000},{"version":5,"freedBytes":5000},{"version":6,"freedBytes":6000}],"totalFreedBytes":15000}'
check "delete-version: last request" "$(jq -c '{method, path}' "$STUB_LOG")" '{"method":"DELETE","path":"/api/apps/28au74d9cj/versions/6"}'
OUT=$(run --app 28au74d9cj --delete-version 7,11,8 || true)
check "delete-version: stops at the live version" "$(printf '%s\n' "$OUT" | head -n 1)" '{"success":false,"deletedBeforeFailure":[{"version":7,"freedBytes":7000}],"failedVersion":11,"freedBytesBeforeFailure":7000}'
check "delete-version: refusal shown, 8 never requested" "$(printf '%s\n' "$OUT" | grep -c 'live version'):$(jq -r .path "$STUB_LOG")" "1:/api/apps/28au74d9cj/versions/11"
OUT=$(run --app 28au74d9cj --delete-version 99 || true)
check "delete-version: unknown version is a clean refusal" "$(printf '%s' "$OUT" | grep -c 'does not exist')" "1"
check "delete-version needs --app" "$(run_err --delete-version 4 | grep -c -- '--app is required with --delete-version')" "1"
check "delete-version: not with --delete" "$(run_err --app 28au74d9cj --delete --delete-version 4 | grep -c -- 'cannot be combined')" "1"
for bad in "" "4,,5" "a" "4,5," "0" "4,4" "-1" "4 5"; do
  : > "$STUB_LOG"
  check "delete-version rejects '$bad' before any DELETE" "$(run_err --app 28au74d9cj --delete-version "$bad" | grep -c -- 'delete-version')$(jq -r '.method + " " + .path' "$STUB_LOG")" "1POST /api/heartbeat"
done

OUT=$(run --app 28au74d9cj --transfer-to edu-game-milo-13e8d3ca)
check "transfer: output" "$OUT" '{"success":true,"appId":"28au74d9cj","publisher":"edu-game-milo-13e8d3ca","previous":"dev-ella","changed":true,"notified":["edu-game-milo-13e8d3ca"]}'
check "transfer: request" "$(jq -c '{path, body}' "$STUB_LOG")" '{"path":"/api/apps/28au74d9cj/transfer","body":{"toSession":"edu-game-milo-13e8d3ca"}}'
check "transfer needs --app" "$(run_err --transfer-to x | grep -c -- '--app is required with --transfer-to')" "1"

OUT=$(run --app 28au74d9cj --delete)
check "delete: output" "$OUT" '{"success":true,"appId":"28au74d9cj","deleted":true}'
check "delete: request" "$(jq -c '{method, path}' "$STUB_LOG")" '{"method":"DELETE","path":"/api/apps/28au74d9cj"}'
check "delete needs --app" "$(run_err --delete | grep -c -- '--app is required with --delete')" "1"
OUT=$(run --app bcdfghjkmn --delete || true)
check "delete: public app refused" "$(printf '%s' "$OUT" | jq -r '.success, .reason' | tr '\n' ' ')" "false forbidden "

OUT=$(run --app 28au74d9cj --versions)
check "versions" "$OUT" '{"success":true,"versions":[{"version":2,"current":true,"note":null,"files":1,"totalBytes":9,"createdAt":"t"}]}'
OUT=$(run --list)
check "list hides deleted" "$OUT" '{"success":true,"apps":[{"appId":"a","name":"A","url":"u","agent":"s","team":"Alpha","currentVersion":1,"source":"/x"}]}'

OUT=$(run --dir "$APPDIR" --name nologin; true)
check "backend error mapped" "$OUT" '{"success":false,"status":409,"reason":"not_logged_in","message":"not signed in","hint":"crewly cloud login"}'

# --- P3: signed links, link management, public requests -----------------------
OUT=$(run --app 28au74d9cj --share --ttl-days 14)
check "share: output never carries the signed link" "$OUT" '{"success":true,"appId":"28au74d9cj","url":"https://apps.crewlyai.com/28au74d9cj","visibility":"private","publicRequestPending":false,"notified":true,"card":"signed","cardPlace":"owner-dm","linkId":"lnk_2","linkExpiresAt":"e"}'
check "share: request" "$(jq -c '{method, path, body}' "$STUB_LOG")" '{"method":"POST","path":"/api/apps/28au74d9cj/share","body":{"ttlDays":14}}'
OUT=$(run_err --app 28au74d9cj --share --ttl-days 31 || true)
check "share: ttl out of range refused" "$(printf '%s' "$OUT" | grep -c 'ttl-days must be 1-30')" "1"
OUT=$(run_err --share || true)
check "share: needs --app" "$(printf '%s' "$OUT" | grep -c 'app <appId> is required')" "1"

OUT=$(run --app 28au74d9cj --links)
check "links: listed without urls" "$OUT" '{"success":true,"links":[{"linkId":"lnk_1","active":true,"uses":2,"createdAt":"c","expiresAt":"e","lastUsedAt":null,"revokedAt":null,"createdBy":"dev-ella"}]}'
OUT=$(run --app 28au74d9cj --revoke-link lnk_1)
check "revoke-link" "$OUT" '{"success":true,"linkId":"lnk_1","revoked":true}'
check "revoke-link: request" "$(jq -c '{method, path}' "$STUB_LOG")" '{"method":"DELETE","path":"/api/apps/28au74d9cj/links/lnk_1"}'
OUT=$(run --app 28au74d9cj --revoke-link nope; true)
check "revoke-link: unknown link" "$(printf '%s' "$OUT" | jq -c '{success, reason}')" '{"success":false,"reason":"not_found"}'
OUT=$(run_err --app 28au74d9cj --revoke-link '../x' || true)
check "revoke-link: bad id refused" "$(printf '%s' "$OUT" | grep -c 'link id')" "1"
OUT=$(run --app 28au74d9cj --revoke-links)
check "revoke-links" "$OUT" '{"success":true,"revoked":3}'
check "revoke-links: request" "$(jq -c '{method, path}' "$STUB_LOG")" '{"method":"DELETE","path":"/api/apps/28au74d9cj/links"}'

OUT=$(run --app 28au74d9cj --public --public-read "items, stats,items" --public-submit votes --public-note "class poll")
check "public request: output says the owner approves" "$OUT" '{"success":true,"appId":"28au74d9cj","url":"https://apps.crewlyai.com/28au74d9cj","requested":true,"message":"Requested: the owner approves it by opening the app. It stays private until they do; you cannot make it public yourself.","visibility":"private","publicRequest":{"publicRead":["items","stats"],"publicSubmit":["votes"],"note":"class poll"},"notified":true,"card":"signed","cardPlace":"owner-dm","linkId":"lnk_3"}'
check "public request: body" "$(jq -c '{path, body}' "$STUB_LOG")" '{"path":"/api/apps/28au74d9cj/visibility-request","body":{"publicRead":["items","stats"],"publicSubmit":["votes"],"note":"class poll"}}'
OUT=$(run_err --app 28au74d9cj --public || true)
check "public request: needs collections" "$(printf '%s' "$OUT" | grep -c 'public-read and/or --public-submit')" "1"
OUT=$(run_err --app 28au74d9cj --public-read 'bad.name' || true)
check "public request: bad collection refused" "$(printf '%s' "$OUT" | grep -c 'is not a collection name')" "1"
MANY=$(seq -s, 1 21 | sed 's/\([0-9]*\)/c\1/g')
OUT=$(run_err --app 28au74d9cj --public-submit "$MANY" || true)
check "public request: at most 20" "$(printf '%s' "$OUT" | grep -c 'at most 20')" "1"

run --dir "$APPDIR" --public-read items >/dev/null
check "publish + public: request in the publish body" "$(jq -c '{publicRequest: .body.publicRequest, notify: (.body.notify // false)}' "$STUB_LOG")" '{"publicRequest":{"publicRead":["items"],"publicSubmit":[]},"notify":false}'
OUT=$(run --dir "$APPDIR" --public-read items)
check "publish + public: output" "$(printf '%s' "$OUT" | jq -c '{publicRequested, message, card}')" '{"publicRequested":true,"message":"Requested: the owner approves it by opening the app. It stays private until they do; you cannot make it public yourself.","card":"signed"}'
OUT=$(run --dir "$APPDIR" --public-read items --public-note fail)
check "publish + public: soft failure" "$(printf '%s' "$OUT" | jq -c '{success, publicRequested, publicError}')" '{"success":true,"publicRequested":false,"publicError":"old cloud"}'

OUT=$(run --dir "$APPDIR" --name WasPublic)
check "publish of a public app: publicPaused" "$(printf '%s' "$OUT" | jq -c '{success, publicPaused, publicPausedMessage}')" '{"success":true,"publicPaused":true,"publicPausedMessage":"owner must re-approve"}'
OUT=$(run --app 28au74d9cj --rollback 9)
check "rollback of a public app: publicPaused" "$OUT" '{"success":true,"appId":"28au74d9cj","url":"https://apps.crewlyai.com/28au74d9cj","currentVersion":9,"publicPaused":true,"message":"owner must re-approve"}'
OUT=$(run --dir "$APPDIR" --name "Crewly Login" --public-read items || true)
check "publish + public with a refused name: clear error" "$(printf '%s' "$OUT" | jq -c '{success, status, reason}')" '{"success":false,"status":400,"reason":"validation"}'
check "publish + public with a refused name: message" "$(printf '%s' "$OUT" | jq -r '.message' | grep -c 'may not contain')" "1"

OUT=$(run --app 28au74d9cj --cancel-public)
check "cancel-public" "$OUT" '{"success":true,"appId":"28au74d9cj","cancelled":true,"visibility":"private"}'
check "cancel-public: request" "$(jq -c '{method, path}' "$STUB_LOG")" '{"method":"DELETE","path":"/api/apps/28au74d9cj/visibility-request"}'
OUT=$(run --app 28au74d9cj --capability microphone --capability-note "noise meter")
check "capability: output" "$OUT" '{"success":true,"appId":"28au74d9cj","requested":true,"message":"Requested: x","capabilityRequest":{"capabilities":"microphone","note":"noise meter"}}'
check "capability: request" "$(jq -c '{method, path, body}' "$STUB_LOG")" '{"method":"POST","path":"/api/apps/28au74d9cj/capability-request","body":{"capabilities":"microphone","note":"noise meter"}}'
OUT=$(run --app 28au74d9cj --cancel-capability)
check "cancel-capability" "$OUT" '{"success":true,"appId":"28au74d9cj","cancelled":true}'
OUT=$(run --app 28au74d9cj --private)
check "private" "$OUT" '{"success":true,"appId":"28au74d9cj","visibility":"private"}'
check "private: request" "$(jq -c '{method, path}' "$STUB_LOG")" '{"method":"POST","path":"/api/apps/28au74d9cj/make-private"}'
OUT=$(run_err --app 28au74d9cj --share --links || true)
check "one action at a time" "$(printf '%s' "$OUT" | grep -c 'at a time')" "1"
OUT=$(run_err --dir "$APPDIR" --private || true)
check "--private is not a publish option" "$(printf '%s' "$OUT" | grep -c 'act on an app')" "1"

OUT=$(run --app 28au74d9cj --refresh-thumbnail)
check "refresh-thumbnail" "$OUT" '{"success":true,"appId":"28au74d9cj","captured":true,"bytes":1234}'
check "refresh-thumbnail: request" "$(jq -c '{method, path}' "$STUB_LOG")" '{"method":"POST","path":"/api/apps/28au74d9cj/thumbnail/refresh"}'
OUT=$(run --app bcdfghjkmn --refresh-thumbnail || true)
check "refresh-thumbnail without a browser" "$OUT" '{"success":false,"appId":"bcdfghjkmn","captured":false,"reason":"no_browser","message":"No Chrome"}'
OUT=$(run_err --dir "$APPDIR" --refresh-thumbnail || true)
check "--refresh-thumbnail is not a publish option" "$(printf '%s' "$OUT" | grep -c 'act on an app')" "1"

# --owner (crewly-services apps/SPEC.md §15)
OUT=$(run --app 28au74d9cj --owner 'channel:#daily-brief')
check "owner alone: output" "$OUT" '{"success":true,"appId":"28au74d9cj","owner":{"kind":"channel","name":"#daily-brief","default":false}}'
check "owner alone: request" "$(jq -c '{method, path, body}' "$STUB_LOG")" '{"method":"PUT","path":"/api/apps/28au74d9cj/owner","body":{"owner":"channel:#daily-brief"}}'
check "owner alone needs --app" "$(run_err --owner 'team:dev' | grep -c -- '--app is required with --owner')" "1"
OUT=$(run --dir "$APPDIR" --owner 'channel:#daily-brief')
check "publish + owner: set after the publish" "$(printf '%s' "$OUT" | jq -c '{success, owner}')" '{"success":true,"owner":{"kind":"channel","name":"#daily-brief","default":false}}'
check "publish + owner: last request is the owner change" "$(jq -r '.method + " " + .path' "$STUB_LOG")" "PUT /api/apps/28au74d9cj/owner"
OUT=$(run --dir "$APPDIR" --owner 'channel:#nope')
check "publish + bad owner: publish still succeeds, ownerError says why" "$(printf '%s' "$OUT" | jq -c '{success, ownerError}')" '{"success":true,"ownerError":"No channel \"#nope\" on this machine."}'

# --- Marketplace templates ----------------------------------------------------
printf '{"chores":[{"title":"Feed the cat"}]}' > "$WORK/sample.json"
OUT=$(run --app 28au74d9cj --as-template --description "Kids' chores" --tags chores,kids --category family --author Steve --sample-data "$WORK/sample.json")
check "as-template: asks the owner (output)" "$OUT" '{"success":true,"requested":true,"appId":"28au74d9cj","templateId":"tpl-abcdefghij","version":1,"decisionId":"D-7","previewUrl":"https://apps.crewlyai.com/_t/tpl-abcdefghij?d=t","listedVersion":null,"files":3,"excluded":["data records"],"message":"Asked the owner"}'
check "as-template: request" "$(jq -c '{method, path, body, session}' "$STUB_LOG")" '{"method":"POST","path":"/api/apps/28au74d9cj/template-request","body":{"description":"Kids'"'"' chores","category":"family","tags":"chores,kids","author":"Steve","sampleData":{"chores":[{"title":"Feed the cat"}]}},"session":"dev-ella"}'
OUT=$(run --app 28au74d9cj --as-template --description leaky; true)
check "as-template: a refused scan lists the findings" "$OUT" '{"success":false,"status":422,"reason":"unsafe_content","message":"Not made into a template: app.js:3 — Google API key (AIza…(39 chars))","hint":"","findings":[{"path":"app.js","line":3,"kind":"secret","what":"Google API key","excerpt":"AIza…(39 chars)"}]}'
check "as-template needs --description" "$(run_err --app 28au74d9cj --as-template | grep -c -- 'needs --description')" "1"
check "as-template needs --app" "$(run_err --as-template --description x | grep -c -- 'needs --app')" "1"
check "as-template is not a publish option" "$(run_err --dir "$APPDIR" --as-template --description x | grep -c -- 'publish it first')" "1"
printf '[1]' > "$WORK/bad.json"
check "as-template: sample data must be an object" "$(run_err --app 28au74d9cj --as-template --description x --sample-data "$WORK/bad.json" | grep -c -- 'must be a JSON object')" "1"
OUT=$(run --my-templates)
check "my-templates" "$OUT" '{"success":true,"templates":[{"templateId":"tpl-abcdefghij","name":"Chores","status":"listed","installs":4,"authorName":null,"listedVersion":2,"draftVersion":null}]}'
OUT=$(run --unlist-template tpl-abcdefghij)
check "unlist-template" "$OUT" '{"success":true,"templateId":"tpl-abcdefghij","status":"unlisted"}'
check "unlist-template: bad id refused" "$(run_err --unlist-template ../x | grep -c 'template id')" "1"

# --usage: largest first, the owning team shown, the examined counts and the account total printed.
OUT=$(run --usage)
check "usage: sorted largest first with team and examined" "$(printf '%s' "$OUT" | jq -c '{names: [.apps[].name], team: .apps[1].team, ex: .examined.apps, t: .totalBytes, o: .otherBytes}')" '{"names":["Big","Small"],"team":"Alpha","ex":2,"t":750,"o":30}'
check "usage: path" "$(jq -r .path "$STUB_LOG")" "/api/apps/usage"
OUT=$(env "${ENVS[@]}" CREWLY_SESSION_NAME=dev-empty bash "$EXEC" --usage 2>&1; true)
check "usage: nothing examined is refused, never 0 MB" "$(printf '%s' "$OUT" | grep -c 'examined no apps')" "1"
check "usage: refusal prints no total" "$(printf '%s' "$OUT" | grep -c 'totalBytes')" "0"

echo "publish-app: $PASS passed, $FAIL failed"
[ "$FAIL" -eq 0 ]
