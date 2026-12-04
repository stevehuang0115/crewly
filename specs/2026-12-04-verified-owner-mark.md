# Verified-owner mark on chat rows

Approval checks (WhatsApp send, Docs comment send, third-party skill install,
harness sign-in, team cold launch, team move) take the owner's recent words from
chat history. A row counts only when its channel proved who sent it.

## Rule

- `metadata.ownerVerified` is written only from the `ownerVerified` argument of
  `recordTurn` / `sendMessage`, only on `user` rows. The store removes the key
  from any caller metadata and from later metadata patches.
- `getRecentOwnerMessageContents` requires the mark. Readers that are not
  approvals (onboarding checklist, reply language) pass `includeUnverified`.

## Who sets it

| Channel | Marked when |
|---|---|
| Slack (agent DM, team room, orchestrator) | sender passes `isConfiguredDecisionOwner`, the one Slack owner rule: the installer when known, else `slack.allowedUserIds`, else nobody. Never an agent's post or a handed-over copy. |
| Slack backfill | same, and the post is at most 10 minutes old (the row is dated at backfill time) |
| Dashboard / portal / phone chat | the request is authenticated as the owner |
| Cloud Talk, Drive mode | the turn was fetched from Cloud; Drive answers only for the owner's own words |
| WhatsApp | direct chat on a non-empty `allowedContacts` |
| Telegram | sender on a non-empty `allowedUserIds` |
| Google Chat | sender account id (`users/<id>`) is in `CREWLY_GCHAT_OWNER_IDS` (comma-separated) |

Meeting write-backs, canvas messages and app comment rows are not marked.

## Behaviour change

Rows stored before this change are unmarked, so a confirmation given before the
update has to be repeated. A channel with no way to tell who the owner is (no
list, no installer) can still chat, but cannot confirm actions; use the
dashboard or portal.
