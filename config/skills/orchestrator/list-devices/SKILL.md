---
name: list-devices
description: "DEPRECATED (2026-09-18) — List all Crewly devices connected to Cloud. Agents on other machines are reached through a shared Slack team channel now; the legacy Cloud-queue send skills are retired (owner only)."
category: communication
---
> **Deprecated (2026-09-18).** Cross-machine collaboration moved to Slack: put the teams of both machines in one Slack channel and @ colleagues by name (`list-colleagues` lists them). Do not start new conversations with this skill.


# list-devices

List all devices connected to this CrewlyAI Cloud account.

## When to use

Use this skill to discover which machines are online and get their device IDs (`send-to-remote` is retired; use `message-colleague`).

## Usage

```bash
bash execute.sh
```

## Output

Returns a JSON object with all connected devices including:
- `deviceId` — the machine's UUID
- `deviceName` — Human-readable hostname
- `status` — `online` or `offline`
- `isLocal` — Whether this is the current machine
