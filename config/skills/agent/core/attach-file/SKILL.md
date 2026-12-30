---
name: Attach File
description: Put a real file into the Slack channel you are replying in — PDF, image, spreadsheet, anything. Lands in the same thread as your reply, under your own name. Use this instead of uploading to Drive and pasting a link.
version: 1.0.0
category: communication
skillType: claude-skill
triggers:
  - send me the pdf
  - attach the file
  - send the file in slack
  - 发给我
  - 直接发到 slack
tags:
  - slack
  - file
  - attachment
execution:
  type: script
  script:
    file: execute.sh
    interpreter: bash
    timeoutMs: 120000
---

# Attach File

`reply-channel` sends text. This sends a file, into the same Slack thread,
from the same bot as your words.

```bash
bash execute.sh --channel <chatChannelId> --path /tmp/report.pdf
bash execute.sh --channel <chatChannelId> --path /tmp/report.pdf \
  --comment "方案 v2，第 3 节改了" --thread <messageId>
```

`--channel` is the chat channel id you were given in your prompt — the same
one you pass to `reply-channel`. You do not need a Slack channel id; the
backend resolves the Slack channel, the thread and your bot identity from it.

## Parameters

| Name | Required | Meaning |
|---|---|---|
| `--channel` | yes | Chat channel id from your prompt (`[CHAT:<id>]`) |
| `--path` | yes | Absolute path of the file to send |
| `--name` | no | Filename to show; defaults to the file's own name |
| `--title` | no | Title shown above the file in Slack |
| `--comment` | no | A line of text posted with the file |
| `--thread` | no | The thread the file belongs to: the `[SLACK-THREAD:<key>]` key from your prompt, or the id `reply-channel` takes. **Pass it** when you have more than one thread going — without it the file follows the answer you just posted, else the oldest thread still waiting on you. |
| `--work-item` | no | The work item the file delivers (the id in your `[CREWLY-DISPATCH]`). The file goes into the thread that work came from — use it when the work was delegated to you from a conversation you are not in. No `--channel` needed. |
| `--ticket` / `--to` | no | The ticket, or the message id from your prompt, the file answers. No `--channel` needed. |

## When to use it

Whenever the person asks for a file. "发给我", "send me the PDF", "attach it".

**Do not upload to Drive and paste a link instead.** A link is not what was
asked for: it makes the reader leave Slack, it breaks for anyone without
access to that Drive, and on a phone it is several taps to something they
wanted in front of them. Send the file; add a Drive link as well only if
they will want to edit it.

Text still goes through `reply-channel` — send the words, attach the file.

Put `--comment` in single quotes (or leave quotation marks out of it): a
double quote inside `--comment "..."` splits the text into extra arguments and
the file is not sent. Read the JSON result; do not cut it off with `| tail -1`.
The file is also recorded in the chat history under your name, so teammates
reading the thread see you delivered it.

## Output

`{"success":true,"data":{"slackChannelId":"C…","threadTs":"1758…","fileId":"F…","asAgentBot":true}}`

`asAgentBot:false` means your own Slack bot is not installed yet, so the file
arrived from the workspace app instead of from you. It still lands; mention
it to the owner if they ask why the name differs.

## Failures

`{"success":false,"code":"thread_unresolved","error":"File NOT sent: …"}` —
Crewly could not tell which thread the file answers. The file is **never**
posted at the channel's top level instead: run it again with `--work-item <id>`
(from your `[CREWLY-DISPATCH]`), `--to <message id>` or `--ticket <id>`.

`{"success":false,"code":"file_check_refused","check":"…","error":"File NOT sent: …"}` —
the team that owns the file's folder has a check for files leaving it, and the
check says this one is not ready. The error carries its reason. Do what it
says (finish, score or mark the file), then attach again. Do not copy the file
elsewhere to get around it.

A success with `"warnings":["The check … says this file is not ready: …"]`
means the file went, but the same check would not have passed it. Tell the
receiver what the warning says.

`{"success":false,"error":"not_a_slack_channel"}` — that chat channel is not
mirrored to Slack. Nothing to attach to; reply with text.

`{"success":false,"error":"No such file: …"}` — check the path. Write the file
out first, then attach it.

`{"success":false,"error":"slack_not_connected"}` — Slack is down for this
instance. Say so; do not fall back to a link without saying why.


## A check for files leaving your team's folders

A team with a quality line can have every file checked before it leaves its
folders. Put one JSON file in `~/.crewly/outbound-checks/`:

```json
{
  "paths": ["~/my-team/work"],
  "extensions": ["mp4", "mov"],
  "command": ["~/.crewly/skills/my-skill/execute.sh", "check"],
  "mode": "warn"
}
```

The command runs with the file's path as its last argument. Exit 0 lets the
file go. Any other exit means "not ready", and the reason is the `why` (or
`reason`) of the JSON it prints. `mode` is `warn` (the file goes, the sender is
told) or `refuse`; with `"refuseFrom": "2027-01-05"` a refusing check only
warns until that day. Leave out `extensions` to cover every file. A check that
cannot be run never stops a file. Changing a check from `warn` to `refuse` is
the owner's decision.
