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

Checked before any write: unknown source, target or member; same team; target
already lists the member; archived target; the orchestrator team or agent; a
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
- **When a guest goes**: at a roster sync, when its agent no longer exists in
  any team on this machine, or when it has become a member of the team (it is
  then on the roster as a member).
- **Routing**: a guest is on the roster like a member. An `@` of it (by name
  or by its bot) is addressed to it and it must answer. A reply in a thread
  goes to whoever spoke last in that thread, guest or not. A message that
  `@`s nobody is offered to one awake agent of the channel: the team's lead
  when awake, else the awake agent that spoke last in the channel (a guest
  included), else the first by session name; the others get it as context.
  When nobody is awake, the **team's** lead is woken, never a guest; only a
  team that has no member in the channel falls back to the room rule (the
  lead of the first team that has an agent there).
- **What changes for the room**: as an ad-hoc room, an un-`@`'d message with
  nobody awake went to the lead of the first team with an agent in the room —
  for the CE rooms, the CE lead. As a team channel it goes to the child
  team's lead. The CE lead still answers what is addressed to it, the threads
  it is in, and un-`@`'d messages while it is the one awake.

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
  which team to clean up.
- Nothing is removed from Slack and no Slack channel is archived.

## Consistency

- Moves run one at a time.
- The target config is written first, then the source. If the source write
  fails, the target write is undone. If the undo fails too, the error names the
  team that must be cleaned up. The member is never lost.
- Both configs are read again afterwards: a status write that read the old team
  before the move could save the old member list over it. This narrows the
  window; team writes have no cross-team lock.
- Record updates run after the move. One that fails is reported in `warnings`
  and does not undo the move.

## Next start

The start reads the team from storage, so the member gets the new team's lead,
teammates and charter. If the new team works in another project, the session
starts in that folder, and the runtime may not resume the previous
conversation. Memory is unaffected; the result warns.
