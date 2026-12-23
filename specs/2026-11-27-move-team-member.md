# Move an agent to another team

CREW-1309. Until now a team could only gain a new member or delete one, so
splitting a team meant new agents with no memory. A move keeps the agent.

Not `specs/2026-10-12-team-move.md`, which moves a whole team to another
machine.

## Interface

- `POST /api/teams/:fromTeamId/members/:memberId/move`
  `{ toTeamId, allowLead?, asLead?, leadMode?, parentMemberId? }`
  — the owner or the orchestrator (`rejectNonOwnerOrOrchestrator`); other
  callers are refused.
- Orchestrator skill `move-team-member --member <name|session> --to <team>
  [--from <team>] [--as-lead | --co-lead] [--allow-lead] [--reports-to <member>]`.
- Service: `services/team/team-member-move.service.ts`.

## The member entry

The target stores the same entry: id, name, role, session name, runtime, model
and reasoning settings. Exceptions, all fields that pointed into the old team:

- `agentId` is pinned from the source team **before** the write. A member
  stored without one would otherwise get an id derived from the target's name
  and lose its memory.
- `parentMemberId` / `subordinateIds` are dropped: both pointed at members of
  the old team. In the old team, whoever reported to the member loses that
  manager (named in `warnings`) and its former manager's `subordinateIds`
  lose it. In the target the member reports to `parentMemberId` from the
  request when one is given (it must be a member of the target, not the member
  itself, and is not combined with `asLead`: `invalid_parent`, 400); otherwise
  to the lead of a hierarchical target, and to nobody on a flat one.
- In the prompt, only the generated sentence `You are N, a R on the T team.`
  is renamed. Custom prompt text is kept as written.

Agent and memory directories are keyed by session name and are not touched.

## What follows the member

| Record | Rule |
|--------|------|
| Work items | Open ones aimed at the member whose `metadata.teamId` is the old team |
| Triggers (followups, watchers) | Old-team triggers aimed at the member, waking or rechecking (`forWorkItemId`) one of its moved work items, or created by it with no other target. The trigger's `teamId` (and a `teamId` in its work item template) becomes the new team, so archiving or deleting the old team, which cancels every trigger filed under it, no longer takes them |
| Tickets | Open ones (not `done` / `cancelled`) assigned to the member and filed under the old team, when the new team works on the ticket's project. The assignee is the session name and does not change; the ticket's Log gets a line |
| Cron tasks | The member's tasks move to the new team's store (same ids); orchestrator tasks naming the old team for it are renamed |
| Owner decisions | Open ones the member asked, except cards about the team itself (model tier changes) |
| Session restore state | `teamId` |
| Prompt file | Written under the new team, removed from the old one |

Stays with the old team: its team-spec triggers (`managedBy: 'team-spec'`, or
an unmarked old row the team's `triggers` spec still names; a warning names
any aimed at the member, and the team's spec is the place to change it),
finished work, activity and delegation history, `metadata.origin` (where a
request came from), the team's wiki, norms and SOPs. A ticket of a project the
new team does not work on stays filed under the old team and is named in
`warnings`: add the project to the new team or reassign it. Requests have no
team field.

Slack: an agent's Slack identity (`slack-agent-identities.json`) and the
rosters of ad-hoc rooms are keyed by session name, so both are untouched. Team
channel rosters follow the `team-saved` event: the member joins the new team's
channel conversation and its bot is invited there; it leaves the old team's
conversation, and its bot stays in that Slack channel (nobody is removed from
Slack by a move).

Usage: an agent's own daily cap and its usage history are keyed by session
name and follow it. A team cap (`teamCapsTokens`), a `team:<id>` boost and the
team's model tier state are keyed by team id and stay with each team: from the
move on the member counts toward, and is bound by, the new team's (a team's
usage today is summed over its current members, so the member's tokens of the
day move with it). The member's own `tier` is part of its entry and moves;
which model that tier means is the new team's `tierModels`. A tier change the
old team applied to the member stays in the old team's tier history and is not
followed up there.

## Refusals

Checked before any write: unknown source, target or member; same team; the
target holds a *different* entry with the member's id or session name
(`already_in_target`; the same agent in both teams is resumed, see
Consistency); archived target; the orchestrator team or agent; a
temporary member (its headcount and expiry belong to the old team); the source
lead, unless the target already names it lead, `allowLead` is set, or
`asLead` leaves the source another lead; a member
that is **busy or starting**. A running idle member can be moved: the result
says `restartRequired`, because its session still holds the old context. The
move never stops or starts a session. A session whose activity cannot be read
counts as busy.

## Leading the target (`asLead`)

After the move the member is made THE lead of the target through
`applyTeamLead`, the code behind `set-team-lead`: former target leads are
replaced (named in `warnings`) and on a hierarchical team report to the new
lead. With `leadMode: "add"` (`--co-lead`) the member becomes one more lead
instead and the target keeps the leads it has. The role is not changed.

A lead that leaves is taken out of the old team's `leaderIds`, and `leaderId`
becomes the first lead that is left. When no named lead is left both fields
are removed, so the role rule decides again; `warnings` says who leads the old
team now, or that nobody does. A source lead then moves without `allowLead`
while the source **currently has another lead**; the sole lead still needs it.
If the lead change fails the member stays moved, `leadOfTarget` is false and a
warning says to run `set-team-lead`.

## Empty teams

`POST /api/teams` accepts `members: []` (the array and the name stay
required), so a target can be created before anyone is moved into it. A
hierarchical team still needs a lead at creation. An empty team has no lead;
starting it starts nothing; its Slack channel, when one is auto-created,
gets its members from the first move whose roster sync sees them.

### A team named like an existing channel

A new team's channel name is derived from its name (prefix + slug). When that
name already exists:

- **It is one of this machine's ad-hoc rooms** (e.g. team "CE Posts" and the
  room `mini-ce-posts`): the room becomes the team channel. Its mapping is
  changed in place, so the Slack channel has one mapping and keeps its huddle
  and history; the roster is the team's members plus the room's other agents,
  which stay as **guests** (below); nothing is posted; no bot is removed. The
  room leaves the Crewly channels list.
- **It exists in Slack but is not mapped here**: it is linked.
- **It is another team's channel**: refused, the team gets no channel.

`POST /api/slack/team-channels { teamId, slackChannelId }` follows the same
rules for a channel this machine already maps, so a room can be handed to a
team by its channel id when the names do not line up.

A channel is only created or converted automatically when the team is
created while Slack is connected and `autoCreate` is on. A team created with
Slack disconnected, or with `autoCreate` off, gets no channel and its room
stays an ad-hoc room: link it afterwards with the same explicit call
(`POST /api/slack/team-channels { teamId }`, or with `slackChannelId` to name
the room).

#### Guests of a team channel

An agent of another team that sits in a team's channel (the parent team's lead
in the rooms that became "CE Posts" / "CE Visa") is a guest: its session is
listed in `guestSessions` on the channel's mapping.

- **Roster**: every roster sync sets the huddle to *team members ∪ guests*, so
  saving the team never takes a guest out. A team with no members keeps its
  guests.
- **Who is a guest**: at conversion, each room agent that is not a member of
  the team and still exists on this machine (a room entry whose agent is gone
  is not carried over). Later, `POST /api/slack/team-channels/:teamId/guests
  { session }` adds one (its bot is invited when it has one) and `DELETE
  /api/slack/team-channels/:teamId/guests/:session` takes one out (its bot is
  left in Slack). Same access as the other `team-channels` routes.
- **When a guest goes**: at a roster sync, when it has become a member of the
  team (it is then on the roster as a member). A guest whose agent is in no
  team is dropped only after **three roster syncs in a row** that each read
  every team config and did not find it; the count is stored on the mapping
  (`guestMisses`) and one sync that finds the agent clears it. A read that
  skipped an unreadable team, failed, or returned no team at all counts for
  nothing, so a transient read failure removes nobody. The same rule holds at
  conversion: on a partial read every room agent is carried over.
- **Roster syncs are serialised per team**, so two team saves in quick
  succession apply their rosters in order.
- **Tickets**: the owner's message in a team channel is ticketed on the team's
  machine, with or without guests. The one exception, for a channel with
  guests only: Cloud's presence says another machine has the message (its
  agent is awake in the room, it owns the room for this message, or Cloud
  named it to wake someone) *and* nobody here hears it — then that machine
  files the ticket. A message nobody is awake for anywhere is still ticketed
  here.
- **Routing**: a guest is on the roster like a member, and is there to be
  asked. An `@` of it (by name or by its bot) is addressed to it and it must
  answer. A reply in a thread goes to whoever spoke last in that thread,
  guest or not. A message that `@`s nobody is the **team's**, exactly as in a
  channel without guests: it is offered to one awake member of the team (the
  lead when awake, else the awake member that spoke last, else the first by
  session name) and the others, guests included, get it as context. When no
  member of the team is awake the team's lead is woken — also when a guest
  is awake: an awake guest never takes the team's un-`@`'d messages. Only a
  team that has no member in the channel leaves them to its guests.
- **What changes for the room**: as an ad-hoc room, an un-`@`'d message with
  nobody awake went to the lead of the first team with an agent in the room —
  for the CE rooms, the CE lead. As a team channel it goes to the child
  team's lead, awake or not. The CE lead still answers what is addressed to
  it and the threads it is in.

In the first two cases the mapping is stored with `autoCreated: false`. Such a
channel is not Crewly's: it is not renamed when the team is renamed, its
purpose is not rewritten, and it is **not archived** when the team is archived
or deleted (only the mapping and the huddle go). The same now holds for a
channel linked by hand. Only a channel Crewly created for the team is archived
with it.

## Guarantees

- Same agent: member id, session name, pinned `agentId`, memory and agent
  directory are never rewritten.
- A refusal changes nothing. A busy or starting member, and a temporary one,
  are refused.
- The move never stops, starts, restarts or messages a session. A running idle
  member keeps running with the old team's context until someone restarts it
  (`restartRequired: true`).
- The member is in exactly one of the two teams afterwards, or the error says
  to run the same move again. No message ever advises deleting a member:
  `DELETE` member stops the session and cleans the agent's files.
- Nothing is removed from Slack and no Slack channel is archived.

## Consistency

- Moves run one at a time.
- **Every team write of the move is made on a fresh read.**
  `storage.updateTeam(teamId, mutate)` reads the config under the team's
  operation lock, applies the change and writes, so neither the attach to the
  target nor the detach from the source can write back a copy that was read
  before somebody else changed the team. The mutator is synchronous: the lock
  is held while it runs and is not re-entrant, so a mutator that returned a
  promise (and could await another save of the same team) is refused and
  nothing is written.
- The target config is written first, then the source. If the source write
  fails, the target write is undone. If the undo fails too, the error says to
  run the same move again. The member is never lost.
- **Other writers cannot undo a move.** Many callers still do
  `getTeams()` → change → `saveTeam(team)`. `saveTeam` now merges membership
  three ways for a team object that came from `getTeams()`: the members the
  caller added or removed since its read are applied to the member list on
  disk; a member someone else moved in meanwhile is kept, one someone else
  moved out is not put back (parent/subordinate links and lead ids are
  trimmed to match, and a moved-in lead keeps its lead). A team object that
  did not come from `getTeams()` (a new team, a spread copy) is written as
  given. On top of that the status writers that touch one member —
  `updateAgentStatus`, registration (`registerMemberActive`), the activity
  monitor's dead-session sweep, the activity-status poll and the `starting`
  write of start-member — use `updateTeam` and change only that member's
  fields. So does deleting a project (it only unlinks the project from its
  teams). The activity-status poll writes what it found only to a member
  that still has the session it looked at: a session found gone makes the
  member `inactive` when it is still `active`, and a member restarted or
  starting again meanwhile is left alone. Registration reads the teams once
  more when the member is no longer in the team it was found in (moved
  meanwhile). The start/stop team paths still go through `saveTeam` and rely
  on the merge. Restoring an archived team (`team-move-archive`) writes the
  archived config as a whole on purpose: the team was detached at archive
  time, so there is no stored team to merge with.
- Both configs are read again afterwards as a last check.
- **A member listed in both teams is repaired by moving it again.** When the
  target already holds the same member id with the same session, the call
  resumes the move: the target entry is left as it is, the member is taken
  out of the source, and the record updates run (they are idempotent). The
  lead, temporary and busy checks do not apply to a resume. The result says
  `resumed: true`. `GET /api/teams/members-in-two-teams` lists such members
  (read only), and the backend logs a warning for them at startup.
- Record updates run after the move. One that fails is reported in `warnings`
  and does not undo the move.
- **Cron stores.** `moveMemberTasks` reads and writes each store under that
  store's lock. The minute tick (and the `nextRunAt` self-heal) no longer
  writes back the store it read: it applies only the fields it changed on
  each task (`lastRunAt`, `nextRunAt`, skip fields) to a fresh read under the
  same lock, and when a task has moved to another store meanwhile it records
  the run there. So a tick cannot re-add moved tasks to the old store, drop
  them from the new one, or fire one twice. Create, update and delete of a
  task and the one-time migration of the legacy global store take the same
  lock for their read-modify-write, so none of them can write over a move
  or over each other. The lock is not re-entrant; no path takes one store's
  lock twice: two store locks are only nested as global → team (migration)
  or team → team in sorted file order (a move), and a move within one team
  returns at once.
- **Recovery uses the current team.** The session restore state is saved to
  disk as soon as the move changes it. The context-window monitor, the
  heartbeat monitor and the suspend/rehydrate path noted the team when the
  session started; before they recreate a session they now look the member up
  in the team configs (`currentTeamIdOf`) and use the team that lists it. If
  no team lists it (an empty or failed read), the noted team is used.
- **Moving several agents**: do not start, stop or restart agents between the
  moves. Move all, check both teams (and `members-in-two-teams`), restart at
  the end.

## Next start

The start reads the team from storage, so the member gets the new team's lead,
teammates and charter. If the new team works in another project, the session
starts in that folder, and the runtime may not resume the previous
conversation. Memory is unaffected; the result warns.
