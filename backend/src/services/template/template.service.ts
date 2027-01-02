/**
 * Template Service
 *
 * Loads, lists, and applies team templates from config/templates/.
 * Supports both the new TeamTemplate format (with verificationPipeline)
 * and legacy flat JSON format (backward compatible).
 *
 * @module services/template/template
 */

import { brandUrl } from '../../../../config/brand.js';
import { readFileSync, readdirSync, existsSync, statSync, mkdirSync, copyFileSync, writeFileSync } from 'fs';
import { join, resolve } from 'path';
import { LoggerService } from '../core/logger.service.js';
import { getCrewlyHomePath } from '../core/crewly-home.utils.js';
import { randomUUID } from 'crypto';
import type { TeamTemplate, TemplateRole, TemplateOnboarding } from '../../types/team-template.types.js';
import { isValidTeamTemplate, isValidTemplateCategory, isValidTemplateOnboarding } from '../../types/team-template.types.js';
import type { TeamMember, Team, TeamMemberRole } from '../../types/index.js';
import { SkillTierService, type SkillTierInfo } from '../skill/skill-tier.service.js';
import { type CloudTier, CLOUD_CONSTANTS } from '../../constants.js';
import { resolveTemplateDirs } from '../bundle/bundle-catalog.js';

// =============================================================================
// Constants
// =============================================================================

const logger = LoggerService.getInstance().createComponentLogger('TemplateService');

/** Default path to templates directory */
const DEFAULT_TEMPLATES_DIR = resolve(process.cwd(), 'config/templates');

/**
 * Convert a kebab-case role id into a human display name used as a member's
 * default name when a roles-format template omits an explicit `defaultName`
 * (e.g. `"team-lead"` → `"Team Lead"`).
 *
 * @param roleId - The kebab-case role identifier.
 * @returns A title-cased, space-separated name.
 */
function humanizeRoleId(roleId: string): string {
  return roleId
    .split('-')
    .map((p) => (p.length ? p[0].toUpperCase() + p.slice(1) : p))
    .join(' ');
}

/** Verification pipeline for templates that don't define one. */
const DEFAULT_PIPELINE = {
  name: 'Manual Review',
  steps: [{
    id: 'manual',
    name: 'Manual Review',
    description: 'Team leader reviews output manually',
    method: 'manual_review',
    critical: true,
    config: {},
  }],
  passPolicy: 'all',
  maxRetries: 1,
} as TeamTemplate['verificationPipeline'];

/**
 * Build a TeamTemplate from roles-format JSON, filling what it leaves out
 * (role counts and levels, runtime, verification pipeline). An unknown
 * category — a vertical such as "education" — becomes `custom`.
 *
 * @param data - Parsed template JSON with a `roles` array
 * @param id - Template id to use
 * @returns The normalized template
 */
// eslint-disable-next-line @typescript-eslint/no-explicit-any -- parsed template JSON
function rolesFormatTemplate(data: Record<string, any>, id: string): TeamTemplate {
  const roles: TemplateRole[] = data.roles.map((r: Record<string, unknown>) => ({
    ...(r as object),
    role: String(r.role ?? 'developer'),
    label: String(r.label ?? r.role ?? 'Member'),
    defaultName: String(r.defaultName ?? humanizeRoleId(String(r.role ?? 'member'))),
    count: typeof r.count === 'number' ? r.count : 1,
    hierarchyLevel: typeof r.hierarchyLevel === 'number' ? r.hierarchyLevel : 2,
    canDelegate: r.canDelegate === true,
    defaultSkills: Array.isArray(r.defaultSkills) ? (r.defaultSkills as string[]) : [],
  })) as TemplateRole[];

  return {
    id,
    name: data.name,
    description: data.description ?? '',
    category: isValidTemplateCategory(data.category) ? data.category : 'custom',
    version: data.version ?? '0.1.0',
    hierarchical: typeof data.hierarchical === 'boolean'
      ? data.hierarchical
      : roles.some((r) => r.canDelegate),
    roles,
    defaultRuntime: data.defaultRuntime ?? 'claude-code',
    verificationPipeline: data.verificationPipeline ?? DEFAULT_PIPELINE,
    ...(typeof data.requiredTier === 'string' ? { requiredTier: data.requiredTier as TeamTemplate['requiredTier'] } : {}),
    ...(Array.isArray(data.tags) ? { tags: data.tags } : {}),
    ...(isValidTemplateOnboarding(data.onboarding) ? { onboarding: data.onboarding } : {}),
    // Solution bundle section (specs/solution-bundles.md), validated
    // and applied by services/bundle; carried so callers can see it.
    ...(data.bundle && typeof data.bundle === 'object' ? { bundle: data.bundle } : {}),
  };
}

// =============================================================================
// Types
// =============================================================================

/** Result of creating a team from a template */
export interface CreateFromTemplateResult {
  /** The created team */
  team: Team;
  /** Template ID used */
  templateId: string;
  /** Number of members created */
  memberCount: number;
}

/** Template source — local disk */
export type TemplateSource = 'local';

/** Minimal template summary for listing */
export interface TemplateSummary {
  id: string;
  name: string;
  description: string;
  category: string;
  hierarchical: boolean;
  roleCount: number;
  version: string;
  tags?: string[];
  icon?: string;
  /** Where this template was loaded from */
  source: TemplateSource;
  /** Minimum tier required to use this template */
  requiredTier?: CloudTier;
  /** First-run starter metadata (only on onboarding starters) */
  onboarding?: TemplateOnboarding;
}

// =============================================================================
// Service
// =============================================================================

/**
 * TemplateService manages team templates.
 * Loads templates from config/templates/ directory, provides
 * listing/querying, and creates teams from templates.
 *
 * Singleton pattern matching other Crewly services.
 */
export class TemplateService {
  private static instance: TemplateService | null = null;

  /** Loaded templates indexed by ID */
  private templates: Map<string, TeamTemplate> = new Map();

  /** Templates directory path */
  private templatesDir: string;

  /**
   * Templates loaded from `CREWLY_TEMPLATE_DIRS` (e.g. Crewly Pro's): id →
   * the directory they came from, where their norms live.
   */
  private extraRoots: Map<string, string> = new Map();

  /** Whether templates have been loaded */
  private loaded: boolean = false;

  private constructor(templatesDir?: string) {
    this.templatesDir = templatesDir ?? DEFAULT_TEMPLATES_DIR;
  }

  /**
   * Get the singleton instance.
   *
   * @param templatesDir - Optional override for templates directory
   * @returns The singleton instance
   */
  static getInstance(templatesDir?: string): TemplateService {
    if (!TemplateService.instance) {
      TemplateService.instance = new TemplateService(templatesDir);
    }
    return TemplateService.instance;
  }

  /**
   * Clear the singleton instance (for testing).
   */
  static clearInstance(): void {
    TemplateService.instance = null;
  }

  /**
   * Load all templates from the templates directory.
   * Scans for template.json files in subdirectories and
   * legacy flat JSON files at the root level.
   *
   * @returns Number of templates loaded
   */
  loadTemplates(): number {
    this.templates.clear();
    this.extraRoots.clear();

    // The base dir first, then every `CREWLY_TEMPLATE_DIRS` entry (Crewly Pro
    // points it at its paid templates). A base template keeps its id: an
    // extra dir can add templates, never replace one.
    const [baseDir, ...extraDirs] = resolveTemplateDirs([this.templatesDir]);
    this.loadTemplatesFrom(baseDir);
    for (const dir of extraDirs) {
      const before = new Map(this.templates);
      this.loadTemplatesFrom(dir);
      for (const id of this.templates.keys()) {
        if (!before.has(id)) this.extraRoots.set(id, dir);
      }
      for (const [id, template] of before) this.templates.set(id, template);
    }

    this.loaded = true;
    return this.templates.size;
  }

  /**
   * Load every template in one directory into the registry.
   *
   * @param dir - Directory holding `<id>/template.json` subdirs and/or flat JSON files
   */
  private loadTemplatesFrom(dir: string): void {
    if (!existsSync(dir)) return;

    for (const entry of readdirSync(dir)) {
      const fullPath = join(dir, entry);
      let stat;
      try {
        stat = statSync(fullPath);
      } catch {
        continue; // a broken link or unreadable entry is not a template
      }

      if (stat.isDirectory()) {
        // Check for template.json in subdirectory (new format)
        const templateJsonPath = join(fullPath, 'template.json');
        if (existsSync(templateJsonPath)) {
          this.loadTemplateFile(templateJsonPath, entry);
        }
      } else if (entry.endsWith('.json') && !entry.startsWith('.')) {
        // Legacy flat JSON at root level
        this.loadLegacyTemplate(fullPath, entry);
      }
    }
  }

  /**
   * Templates that came from `CREWLY_TEMPLATE_DIRS` rather than the OSS
   * templates dir — on a Crewly Pro install, the paid templates. Onboarding
   * offers these alongside its built-in recommendations.
   *
   * @returns The extra templates, in load order
   */
  listExtraTemplates(): TeamTemplate[] {
    if (!this.loaded) this.loadTemplates();
    return Array.from(this.templates.values()).filter((t) => this.extraRoots.has(t.id));
  }

  /**
   * The directory a template's own files (template.json, norms/) are in.
   *
   * @param templateId - Template ID
   * @returns `<templates dir>/<id>`
   */
  private templateHome(templateId: string): string {
    return join(this.extraRoots.get(templateId) ?? this.templatesDir, templateId);
  }

  /**
   * List local templates as summaries.
   *
   * @returns Array of local template summaries
   */
  listTemplates(): TemplateSummary[] {
    if (!this.loaded) this.loadTemplates();

    return Array.from(this.templates.values()).map(t => ({
      id: t.id,
      name: t.name,
      description: t.description,
      category: t.category,
      hierarchical: t.hierarchical,
      roleCount: t.roles.length,
      version: t.version,
      tags: t.tags,
      icon: t.icon,
      source: 'local' as TemplateSource,
      requiredTier: t.requiredTier as CloudTier | undefined,
      ...(t.onboarding ? { onboarding: t.onboarding } : {}),
    }));
  }

  /**
   * The first-run starter templates (those with `onboarding` metadata),
   * ordered by `onboarding.order`.
   *
   * @returns Starter templates, first-shown first
   *
   * @example
   * ```ts
   * const [recommended] = TemplateService.getInstance().listOnboardingStarters();
   * ```
   */
  listOnboardingStarters(): TeamTemplate[] {
    if (!this.loaded) this.loadTemplates();
    return Array.from(this.templates.values())
      .filter((t): t is TeamTemplate & { onboarding: TemplateOnboarding } => !!t.onboarding)
      .sort((a, b) => a.onboarding.order - b.onboarding.order);
  }


  /**
   * Get a specific template by ID.
   *
   * @param id - Template ID
   * @returns The template, or null if not found
   */
  getTemplate(id: string): TeamTemplate | null {
    if (!this.loaded) this.loadTemplates();
    return this.templates.get(id) ?? null;
  }

  /**
   * Create a team from a template.
   * Generates TeamMember objects with IDs, session names,
   * and hierarchy fields based on the template's role definitions.
   *
   * @param templateId - ID of the template to use
   * @param teamName - Name for the new team
   * @param nameOverrides - Optional map of role to custom name
   * @returns The created team result, or null if template not found
   */
  createTeamFromTemplate(
    templateId: string,
    teamName: string,
    nameOverrides?: Record<string, string>,
    userTier?: CloudTier
  ): CreateFromTemplateResult | null {
    const template = this.getTemplate(templateId);
    if (!template) return null;

    // Check if user's tier is sufficient for this template
    const effectiveTier = userTier || (CLOUD_CONSTANTS.TIERS.FREE as CloudTier);
    if (template.requiredTier) {
      const tierService = SkillTierService.getInstance();
      if (!tierService.isTierSufficient(effectiveTier, template.requiredTier as CloudTier)) {
        throw new Error(
          `Template "${template.name}" requires ${template.requiredTier} plan. ` +
          `Current plan: ${effectiveTier}. Upgrade at ${brandUrl('https://crewlyai.com/pricing')}`
        );
      }
    }

    const members: TeamMember[] = [];
    const memberIdsByRole = new Map<string, string[]>();

    // Resolve skills with tier-based graceful degradation
    const tierService = SkillTierService.getInstance();

    // First pass: create all members
    for (const role of template.roles) {
      const roleMembers: string[] = [];

      // Apply skill tier filtering for this role
      let resolvedSkills = role.defaultSkills;
      if (role.defaultSkills.length > 0) {
        const skillInfos: SkillTierInfo[] = role.defaultSkills.map(id => ({
          id,
          // Skills without requiredTier are free by default
        }));
        const resolution = tierService.resolveSkills(skillInfos, effectiveTier);
        resolvedSkills = resolution.skills.map(s => s.id);

        if (resolution.degraded.length > 0) {
          logger.info('Skills degraded for role due to tier', {
            templateId,
            role: role.role,
            userTier: effectiveTier,
            degraded: resolution.degraded.map(d => d.original),
          });
        }
      }

      for (let i = 0; i < role.count; i++) {
        const memberId = randomUUID();
        const suffix = role.count > 1 ? `${i + 1}` : '';
        const name = nameOverrides?.[role.role]
          ?? `${role.defaultName}${suffix}`;

        const member: TeamMember = {
          id: memberId,
          name,
          sessionName: '',
          role: role.role as TeamMemberRole,
          systemPrompt: role.promptAdditions ?? '',
          agentStatus: 'inactive',
          workingStatus: 'idle',
          runtimeType: role.runtimeOverride ?? template.defaultRuntime,
          hierarchyLevel: role.hierarchyLevel,
          canDelegate: role.canDelegate,
          skillOverrides: resolvedSkills.length > 0 ? resolvedSkills : undefined,
          excludedRoleSkills: role.excludedSkills,
          createdAt: new Date().toISOString(),
          updatedAt: new Date().toISOString(),
          // Organization Model fields from template role
          jobTitle: role.jobTitle,
          jobDescription: role.jobDescription,
          ownershipScope: role.ownershipScope,
          responsibilityType: role.responsibilityType,
          autonomyLevel: role.autonomyLevel,
          expertId: role.expertId,
          domainSOP: role.domainSOP,
          riskPolicy: role.riskPolicy,
        };

        members.push(member);
        roleMembers.push(memberId);
      }

      memberIdsByRole.set(role.role, roleMembers);
    }

    // Second pass: wire up hierarchy (parentMemberId, subordinateIds)
    for (const role of template.roles) {
      const currentIds = memberIdsByRole.get(role.role) ?? [];
      if (role.reportsTo) {
        const parentIds = memberIdsByRole.get(role.reportsTo) ?? [];
        if (parentIds.length > 0) {
          const parentId = parentIds[0]; // Each child reports to first member of parent role
          for (const childId of currentIds) {
            const child = members.find(m => m.id === childId);
            if (child) child.parentMemberId = parentId;
          }
          // Update parent's subordinateIds
          const parent = members.find(m => m.id === parentId);
          if (parent) {
            parent.subordinateIds = [...(parent.subordinateIds ?? []), ...currentIds];
          }
        }
      }
    }

    // Find leader ID
    const leaderRole = template.roles.find(r => r.canDelegate && r.hierarchyLevel === 1);
    const leaderIds = leaderRole ? memberIdsByRole.get(leaderRole.role) : undefined;
    const leaderId = leaderIds?.[0];

    const team: Team = {
      id: randomUUID(),
      name: teamName,
      description: template.description,
      members,
      projectIds: [],
      hierarchical: template.hierarchical,
      leaderId,
      templateId: template.id,
      createdAt: new Date().toISOString(),
      updatedAt: new Date().toISOString(),
      // Organization Model fields from template
      mission: template.mission,
      ownershipScope: template.ownershipScope,
      serviceContract: template.serviceContract,
    };

    // Copy norms from template to team directory
    this.copyTeamNorms(template.id, team.id);

    return {
      team,
      templateId: template.id,
      memberCount: members.length,
    };
  }

  /**
   * Copy norms files from a template to the team's norms directory.
   *
   * Copies config/templates/{templateId}/norms/*.md to ~/.crewly/teams/{teamId}/norms/.
   * Also copies the norms config from template.json into the team's config.json.
   *
   * @param templateId - Source template ID
   * @param teamId - Target team ID
   */
  private copyTeamNorms(templateId: string, teamId: string): void {
    try {
      const normsSourceDir = join(this.templateHome(templateId), 'norms');
      if (!existsSync(normsSourceDir)) return;

      const normsFiles = readdirSync(normsSourceDir).filter(f => f.endsWith('.md'));
      if (normsFiles.length === 0) return;

      const crewlyHome = getCrewlyHomePath();
      const normsTargetDir = join(crewlyHome, 'teams', teamId, 'norms');
      mkdirSync(normsTargetDir, { recursive: true });

      for (const file of normsFiles) {
        copyFileSync(join(normsSourceDir, file), join(normsTargetDir, file));
      }

      // Copy norms config from template.json into team config
      const template = this.getTemplate(templateId);
      if (template) {
        const teamConfigPath = join(crewlyHome, 'teams', teamId, 'config.json');
        if (existsSync(teamConfigPath)) {
          try {
            const config = JSON.parse(readFileSync(teamConfigPath, 'utf-8'));
            const templateJson = this.loadTemplateJson(templateId);
            if (templateJson?.norms) {
              config.norms = templateJson.norms;
              writeFileSync(teamConfigPath, JSON.stringify(config, null, 2));
            }
          } catch {
            // Best-effort — config update failure doesn't block team creation
          }
        }
      }

      logger.info('Copied team norms from template', {
        templateId,
        teamId,
        normsCount: normsFiles.length,
        files: normsFiles,
      });
    } catch (err) {
      logger.warn('Failed to copy team norms (non-fatal)', {
        templateId,
        teamId,
        error: err instanceof Error ? err.message : String(err),
      });
    }
  }

  /**
   * Load the raw template.json for a template (including norms config).
   *
   * @param templateId - Template ID
   * @returns Parsed template.json or null
   */
  private loadTemplateJson(templateId: string): Record<string, unknown> | null {
    try {
      const jsonPath = join(this.templateHome(templateId), 'template.json');
      if (!existsSync(jsonPath)) return null;
      return JSON.parse(readFileSync(jsonPath, 'utf-8'));
    } catch {
      return null;
    }
  }

  /**
   * Get the number of loaded templates.
   *
   * @returns Template count
   */
  getTemplateCount(): number {
    return this.templates.size;
  }

  // ===========================================================================
  // Private helpers
  // ===========================================================================

  /**
   * Load a new-format template.json file.
   *
   * @param filePath - Absolute path to the template.json file
   * @param dirName - Directory name containing the template
   */
  private loadTemplateFile(filePath: string, dirName: string): void {
    try {
      const content = readFileSync(filePath, 'utf-8');
      const data = JSON.parse(content);

      // Check if it's already the new format (has verificationPipeline)
      if (isValidTeamTemplate(data)) {
        this.templates.set(data.id, data);
        return;
      }

      // A roles-format template that leaves out optional fields (no
      // verificationPipeline, a vertical as its category — most of Crewly
      // Pro's): fill the defaults instead of dropping it.
      if (Array.isArray(data.roles) && data.roles.length > 0 && typeof data.name === 'string') {
        const template = rolesFormatTemplate(data, typeof data.id === 'string' ? data.id : dirName);
        this.templates.set(template.id, template);
        return;
      }

      // Metadata-only template.json (no roles): nothing to create a team from
    } catch (error) {
      logger.warn('Skipped invalid template file', { dirName, filePath, error: error instanceof Error ? error.message : String(error) });
    }
  }

  /**
   * Load a legacy flat JSON template (e.g., web-dev-team.json).
   * Converts to TeamTemplate format with sensible defaults.
   *
   * @param filePath - Absolute path to the JSON file
   * @param fileName - File name of the template
   */
  private loadLegacyTemplate(filePath: string, fileName: string): void {
    try {
      const content = readFileSync(filePath, 'utf-8');
      const data = JSON.parse(content);

      if (!data.name) return;
      const id = data.id ?? fileName.replace('.json', '');

      // New roles-format flat template (e.g. a hierarchical team with a
      // delegating leader): the `roles` array is already in TeamTemplate
      // shape, so its real hierarchy (hierarchyLevel / canDelegate /
      // reportsTo), skills and runtime survive. Previously these files were
      // silently SKIPPED because the loader only accepted `members[]`.
      if (Array.isArray(data.roles)) {
        this.templates.set(id, rolesFormatTemplate(data, id));
        return;
      }

      // Legacy members[] format (e.g. web-dev-team.json): convert members→roles.
      if (!Array.isArray(data.members)) return;

      const roles: TemplateRole[] = data.members.map((m: { name: string; role: string; systemPrompt?: string }, i: number) => ({
        role: m.role ?? 'developer',
        label: m.name ?? `Member ${i + 1}`,
        defaultName: m.name ?? `Member ${i + 1}`,
        count: 1,
        hierarchyLevel: 2,
        canDelegate: false,
        defaultSkills: [],
        promptAdditions: m.systemPrompt,
      }));

      const template: TeamTemplate = {
        id,
        name: data.name,
        description: data.description ?? '',
        category: 'custom',
        version: '0.1.0',
        hierarchical: false,
        roles,
        defaultRuntime: 'claude-code',
        verificationPipeline: DEFAULT_PIPELINE,
        ...(isValidTemplateOnboarding(data.onboarding) ? { onboarding: data.onboarding } : {}),
      };

      this.templates.set(id, template);
    } catch (error) {
      logger.warn('Skipped invalid legacy template', { fileName, filePath, error: error instanceof Error ? error.message : String(error) });
    }
  }
}
