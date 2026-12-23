#!/bin/bash
# Upgrade Crewly on the owner's word. Upgrading is the owner's decision:
# POST /api/system/upgrade lets an agent through only right after the owner
# asked that agent for it in a message, and only "when idle"
# (backend/src/services/system/owner-asked.ts). Otherwise it answers 403 and
# this script prints that refusal.
set -euo pipefail
SCRIPT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
source "${SCRIPT_DIR}/../_common/lib.sh"

api_call POST "/system/upgrade" '{"when":"idle"}'
