#!/usr/bin/env bash
# Daily Signal — schedule helper for macOS (launchd) and Linux (cron).
# Runs Claude Code (`claude -p`) at the hour/minute configured in <workspace>/config.json.
set -euo pipefail

WORKSPACE="$HOME/daily-signal"
SKILL_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"
MODE="dry-run"
CLI_BIN="${DAILY_SIGNAL_CLI:-claude}"

while [[ $# -gt 0 ]]; do
  case "$1" in
    --workspace) WORKSPACE="$2"; shift 2 ;;
    --skill-dir) SKILL_DIR="$2"; shift 2 ;;
    --cli) CLI_BIN="$2"; shift 2 ;;
    --install) MODE="install"; shift ;;
    --dry-run) MODE="dry-run"; shift ;;
    -h|--help) echo "Usage: $0 [--workspace DIR] [--skill-dir DIR] [--cli BIN] [--dry-run|--install]"; exit 0 ;;
    *) echo "Unknown arg: $1" >&2; exit 1 ;;
  esac
done

CONFIG="$WORKSPACE/config.json"
if [[ ! -f "$CONFIG" ]]; then
  echo "Error: $CONFIG not found. Run the first-run setup interview first." >&2
  exit 1
fi

HOUR=$(python3 -c 'import json,sys; c=json.load(open(sys.argv[1])); print(int(c.get("schedule",{}).get("hour",8)))' "$CONFIG")
MINUTE=$(python3 -c 'import json,sys; c=json.load(open(sys.argv[1])); print(int(c.get("schedule",{}).get("minute",30)))' "$CONFIG")

WORKSPACE="$(cd "$WORKSPACE" && pwd)"
CONFIG="$WORKSPACE/config.json"
PROMPT="Read $SKILL_DIR/SKILL.md and run Step 2 (Daily Run) for workspace $WORKSPACE using $CONFIG. This is an unattended run: do not ask questions."
# Unattended runs cannot answer permission prompts: allow only what Step 2 needs.
# Edits are limited to the workspace (acceptEdits); Python is limited to the three skill scripts.
ALLOWED="Read(/$SKILL_DIR/**),Bash(python3 $SKILL_DIR/scripts/fetch.py:*),Bash(python3 $SKILL_DIR/scripts/render.py:*),Bash(python3 $SKILL_DIR/scripts/discover.py:*),WebFetch,WebSearch"
LOG_FILE="$WORKSPACE/daily-signal.log"
OS="$(uname -s)"

if [[ "$OS" == "Darwin" ]]; then
  PLIST="$HOME/Library/LaunchAgents/com.daily-signal.run.plist"
  CLI_PATH="$(command -v "$CLI_BIN" || echo "/usr/local/bin/$CLI_BIN")"
  CONTENT=$(cat <<EOF
<?xml version="1.0" encoding="UTF-8"?>
<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">
<plist version="1.0">
<dict>
  <key>Label</key><string>com.daily-signal.run</string>
  <key>ProgramArguments</key>
  <array>
    <string>$CLI_PATH</string>
    <string>-p</string>
    <string>$PROMPT</string>
    <string>--permission-mode</string>
    <string>acceptEdits</string>
    <string>--allowedTools</string>
    <string>$ALLOWED</string>
  </array>
  <key>WorkingDirectory</key><string>$WORKSPACE</string>
  <key>EnvironmentVariables</key>
  <dict><key>PATH</key><string>$PATH</string></dict>
  <key>StartCalendarInterval</key>
  <dict>
    <key>Hour</key><integer>$HOUR</integer>
    <key>Minute</key><integer>$MINUTE</integer>
  </dict>
  <key>StandardOutPath</key><string>$LOG_FILE</string>
  <key>StandardErrorPath</key><string>$LOG_FILE</string>
</dict>
</plist>
EOF
)
  if [[ "$MODE" == "dry-run" ]]; then
    echo "# macOS launchd preview ($PLIST):"
    echo "$CONTENT"
  else
    mkdir -p "$HOME/Library/LaunchAgents"
    printf '%s\n' "$CONTENT" > "$PLIST"
    launchctl unload "$PLIST" 2>/dev/null || true
    launchctl load "$PLIST"
    echo "Installed and loaded $PLIST (runs daily at $(printf '%02d:%02d' "$HOUR" "$MINUTE"))."
  fi
else
  CLI_PATH="$(command -v "$CLI_BIN" || echo "$CLI_BIN")"
  CRON_LINE="$MINUTE $HOUR * * * cd \"$WORKSPACE\" && PATH=\"$PATH\" \"$CLI_PATH\" -p \"$PROMPT\" --permission-mode acceptEdits --allowedTools \"$ALLOWED\" >> \"$LOG_FILE\" 2>&1 # daily-signal-skill"
  if [[ "$MODE" == "dry-run" ]]; then
    echo "# Linux cron preview:"
    echo "$CRON_LINE"
  else
    (crontab -l 2>/dev/null | grep -v '# daily-signal-skill'; echo "$CRON_LINE") | crontab -
    echo "Installed crontab entry (runs daily at $(printf '%02d:%02d' "$HOUR" "$MINUTE"))."
  fi
fi
