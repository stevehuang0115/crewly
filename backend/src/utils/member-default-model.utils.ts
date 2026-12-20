/**
 * Default model for Claude Code team members.
 *
 * A member that has someone above it reviewing its work (its parent member,
 * else the team lead — the same rule the bridge uses to pick a reviewer)
 * runs on Sonnet unless a model was chosen for it. Leads, members with no
 * separate reviewer and the orchestrator get no model here; the launcher
 * then passes {@link claudeUnpinnedModel} (Opus) so they never follow Claude
 * Code's own default. An explicit `modelId` always wins.
 *
 * `CREWLY_MEMBER_DEFAULT_MODEL` replaces `sonnet`; `''` or `off` turns the
 * default off entirely. A member's tier (crewly#1173) comes before this
 * default: explicit `modelId` > tier model > reviewed default > runtime default.
 *
 * @module utils/member-default-model
 */

import { MEMBER_MODEL_DEFAULT_CONSTANTS, ORCHESTRATOR_SESSION_NAME, RUNTIME_TYPES } from '../constants.js';
import type { Team, TeamMember } from '../types/index.js';
import { isTeamLead, pickTeamLead } from './team.utils.js';
import { resolveTierModel } from './model-tier.utils.js';

/** The fields of a member this decision reads. */
type MemberLike = Pick<TeamMember, 'id' | 'sessionName' | 'role' | 'modelId' | 'parentMemberId'> & { runtimeType?: string } &
  Partial<Pick<TeamMember, 'canDelegate' | 'tier'>>;

/** The fields of a team these decisions read. */
type TeamLike = Pick<Team, 'id' | 'name' | 'members' | 'leaderIds' | 'leaderId'> & Partial<Pick<Team, 'tierModels'>>;

/**
 * The model reviewed members get when they have none, after the env override.
 *
 * @param env - Environment (tests)
 * @returns The model name, or null when the default is disabled
 */
export function reviewedMemberDefaultModel(env: NodeJS.ProcessEnv = process.env): string | null {
  const raw = env[MEMBER_MODEL_DEFAULT_CONSTANTS.ENV_OVERRIDE];
  if (raw === undefined) return MEMBER_MODEL_DEFAULT_CONSTANTS.DEFAULT_REVIEWED_MEMBER_MODEL;
  const value = raw.trim();
  if (!value || value.toLowerCase() === 'off') return null;
  return value;
}

/**
 * The model a Claude Code agent launches with when no model was chosen for
 * it, after the env override. Crewly passes it explicitly so the agent does
 * not follow Claude Code's own default, which moves with CLI updates.
 *
 * @param env - Environment (tests)
 * @returns The model name, or null when the pin is disabled
 */
export function claudeUnpinnedModel(env: NodeJS.ProcessEnv = process.env): string | null {
  const raw = env[MEMBER_MODEL_DEFAULT_CONSTANTS.CLAUDE_UNPINNED_ENV_OVERRIDE];
  if (raw === undefined) return MEMBER_MODEL_DEFAULT_CONSTANTS.CLAUDE_UNPINNED_MODEL;
  const value = raw.trim();
  if (!value || value.toLowerCase() === 'off') return null;
  return value;
}

/**
 * The model reviewed Antigravity CLI members get when they have no `modelId`
 * or `tier`, after the env override. Prevents concurrent workers from
 * inheriting a slow/heavy personal default from `~/.gemini/antigravity-cli/settings.json`.
 *
 * @param env - Environment (tests)
 * @returns The model slug, or null when the default is disabled
 */
export function reviewedAntigravityDefaultModel(env: NodeJS.ProcessEnv = process.env): string | null {
  const raw = env[MEMBER_MODEL_DEFAULT_CONSTANTS.ANTIGRAVITY_ENV_OVERRIDE];
  if (raw === undefined) return MEMBER_MODEL_DEFAULT_CONSTANTS.DEFAULT_REVIEWED_ANTIGRAVITY_MODEL;
  const value = raw.trim();
  if (!value || value.toLowerCase() === 'off') return null;
  return value;
}

/**
 * Whether someone other than the member reviews its work: a parent member
 * that exists in the team, or a team lead who is not the member itself.
 * Members that lead (a lead by the team-lead rule in `utils/team.utils`, or a
 * delegating member with no parent) never count as reviewed.
 *
 * @param team - The member's team
 * @param member - The member
 * @returns True when the member has a reviewer above it
 */
export function memberHasReviewer(team: Pick<Team, 'id' | 'name' | 'members' | 'leaderIds' | 'leaderId'>, member: MemberLike): boolean {
  if (isTeamLead(team, member)) return false;
  const members = team.members ?? [];
  const parent = member.parentMemberId ? members.find((m) => m.id === member.parentMemberId) : undefined;
  if (parent && parent.id !== member.id) return true;
  if (member.canDelegate === true && !member.parentMemberId) return false;
  const lead = pickTeamLead(team as Team);
  return !!lead && lead.id !== member.id;
}

/**
 * The model a member should launch with when it has no `modelId` of its
 * own. Returns null when no default applies (explicit model set, not Claude
 * Code, orchestrator, a lead / unreviewed member, or the default disabled).
 *
 * @param team - The member's team
 * @param member - The member
 * @param env - Environment (tests)
 * @returns The default model name, or null
 *
 * @example
 * ```typescript
 * defaultModelForMember(team, worker); // 'sonnet'
 * defaultModelForMember(team, lead);   // null → the launcher passes claudeUnpinnedModel() (opus)
 * ```
 */
export function defaultModelForMember(
  team: TeamLike,
  member: MemberLike,
  env: NodeJS.ProcessEnv = process.env,
): string | null {
  if (member.modelId) return null;
  const runtime = member.runtimeType ?? RUNTIME_TYPES.CLAUDE_CODE;
  if (runtime !== RUNTIME_TYPES.CLAUDE_CODE && runtime !== RUNTIME_TYPES.ANTIGRAVITY_CLI) return null;
  if (member.role === 'orchestrator' || member.sessionName === ORCHESTRATOR_SESSION_NAME) return null;
  if (!memberHasReviewer(team, member)) return null;
  return runtime === RUNTIME_TYPES.ANTIGRAVITY_CLI
    ? reviewedAntigravityDefaultModel(env)
    : reviewedMemberDefaultModel(env);
}

/**
 * The model of a member's tier on a runtime (crewly#1173), or undefined when
 * it has no tier or the runtime has no model for it.
 *
 * @param team - The member's team (its `tierModels` override the global map)
 * @param member - The member
 * @param runtime - Runtime that launches
 * @returns Model id, or undefined
 */
export function tierModelForMember(team: TeamLike, member: MemberLike, runtime: string): string | undefined {
  if (member.role === 'orchestrator' || member.sessionName === ORCHESTRATOR_SESSION_NAME) return undefined;
  return resolveTierModel(runtime, member.tier, team.tierModels);
}

/**
 * The model id a member launches with: its own `modelId` when set, else the
 * model of its tier on its runtime (crewly#1173), else the reviewed-member
 * default from {@link defaultModelForMember}.
 *
 * @param team - The member's team
 * @param member - The member
 * @param env - Environment (tests)
 * @returns Model id to pass to the runtime, or undefined for the runtime's own default
 */
export function effectiveMemberModelId(
  team: TeamLike,
  member: MemberLike,
  env: NodeJS.ProcessEnv = process.env,
): string | undefined {
  if (member.modelId) return member.modelId;
  const tiered = tierModelForMember(team, member, member.runtimeType ?? RUNTIME_TYPES.CLAUDE_CODE);
  if (tiered) return tiered;
  return defaultModelForMember(team, member, env) ?? undefined;
}

/** Model names Claude Code accepts: the aliases, or a full `claude-*` id. */
const CLAUDE_MODEL_PATTERN = /^(sonnet|opus|haiku|opusplan|default|claude-[A-Za-z0-9._:\-[\]]+)$/i;

/** Model slugs Antigravity CLI (`agy --model`) accepts (`gemini-*`). */
const ANTIGRAVITY_MODEL_PATTERN = /^gemini-[A-Za-z0-9._-]+$/i;

/**
 * The model a member launches with when it runs on a fallback runtime (its
 * own runtime is out of usage). The member's `modelId` is kept only when the
 * fallback runtime can use it (a Claude alias / `claude-*` id for Claude Code;
 * a `gemini-*` slug for Antigravity CLI; a Codex `gpt-*` id is ignored).
 * Otherwise its tier's model on the fallback runtime applies (a tier is
 * runtime-neutral, crewly#1173), then the reviewed-member default for that
 * runtime (Sonnet for Claude Code, Flash for Antigravity CLI). Other fallback
 * runtimes without a tier model get no model (their own default).
 *
 * @param team - The member's team
 * @param member - The member (its configured runtime does not matter here)
 * @param fallbackRuntime - The runtime actually launched
 * @param env - Environment (tests)
 * @returns Model id for the fallback runtime, or undefined for its own default
 */
export function fallbackRuntimeModelId(
  team: TeamLike,
  member: MemberLike,
  fallbackRuntime: string,
  env: NodeJS.ProcessEnv = process.env,
): string | undefined {
  const isClaude = fallbackRuntime === RUNTIME_TYPES.CLAUDE_CODE;
  const isAntigravity = fallbackRuntime === RUNTIME_TYPES.ANTIGRAVITY_CLI;
  const own =
    (isClaude && member.modelId && CLAUDE_MODEL_PATTERN.test(member.modelId.trim()))
    || (isAntigravity && member.modelId && ANTIGRAVITY_MODEL_PATTERN.test(member.modelId.trim()))
      ? member.modelId
      : undefined;
  if (own) return own;
  const tiered = tierModelForMember(team, member, fallbackRuntime);
  if (tiered) return tiered;
  if (!isClaude && !isAntigravity) return undefined;
  return defaultModelForMember(team, { ...member, modelId: undefined, runtimeType: fallbackRuntime }, env) ?? undefined;
}
