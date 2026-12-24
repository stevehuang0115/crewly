import * as fs from 'fs/promises';
import { syncPausedTeams, notePausedTeam, noteTeamDeleted } from '../team/team-pause.registry.js';
import * as path from 'path';
import { existsSync, mkdirSync, watch, FSWatcher } from 'fs';
import { promisify } from 'util';
import { exec } from 'child_process';
import { Team, TeamMember, Project, ScheduledCheck, ScheduledMessage, MessageDeliveryLog } from '../../types/index.js';
import { TeamModel, ProjectModel, ScheduledMessageModel, MessageDeliveryLogModel } from '../../models/index.js';
import { v4 as uuidv4 } from 'uuid';
import { CREWLY_CONSTANTS, PROJECT_TICKET_CONSTANTS, RUNTIME_TYPES, type AgentStatus, type WorkingStatus, type RuntimeType } from '../../constants.js';
import { LoggerService, ComponentLogger } from './logger.service.js';
import { TeamsBackupService } from './teams-backup.service.js';
import { getCrewlyHomePath } from './crewly-home.utils.js';
import { atomicWriteFile, withOperationLock } from '../../utils/file-io.utils.js';
import { atomicWriteJsonWithGuard } from '../../utils/integrity-guarded-write.utils.js';
import { addGeminiTrustedFolders, getProjectTrustPaths } from '../../utils/gemini-trusted-folders.js';
import { deriveMemberSessionName, memberAgentId } from '../../utils/member-session-name.utils.js';
import { normalizeTeamLeaderIds } from '../../utils/team.utils.js';
import {
  StateInvariantViolation,
  isForceEmptyBootActive,
  FORCE_EMPTY_BOOT_ENV,
} from './state-invariant.types.js';

/**
 * Storage-level events emitted after a team is persisted or removed.
 * Subscribers (e.g. {@link TeamTriggerReconciler}) use these to converge
 * side systems without pulling StorageService into a cross-cutting tangle.
 */
export type StorageEvent =
  | {
      kind: 'team-saved';
      team: Team;
      /**
       * True when this save created the team's config file (first save);
       * false on updates. Lets subscribers react to "a new team exists"
       * without treating every status write as a creation.
       */
      created: boolean;
    }
  | { kind: 'team-deleted'; teamId: string }
  /**
   * The team was moved to another machine (crewly#1189). Local schedulers must
   * let go of it like a deleted team, but Slack and Cloud must NOT treat it as
   * a delete: its channel stays and its agent apps now belong to the target.
   */
  | { kind: 'team-moved-away'; teamId: string };

export type StorageListener = (event: StorageEvent) => Promise<void> | void;

/** Options of {@link StorageService.saveProject}. */
export interface SaveProjectOptions {
  /** `'replace'`: this write owns `ticketAutopilot` and may change it; otherwise the stored settings are kept */
  ticketAutopilot?: 'replace';
  /** Who writes, for the log (default: the calling function, from the stack) */
  caller?: string;
}

/**
 * The calling function of `saveProject`, read from a stack trace.
 *
 * @param stack - `new Error().stack` taken inside `saveProject`
 * @returns A short "function (file:line)" label, or 'unknown'
 */
function callerFromStack(stack: string | undefined): string {
  const frames = (stack ?? '').split('\n').slice(1).map((l) => l.trim()).filter((l) => l.startsWith('at '));
  const frame = frames.find((l) => !l.includes('saveProject') && !l.includes('storage.service')) ?? '';
  return frame.replace(/^at /, '').replace(/\(?.*\/([^/]+:\d+):\d+\)?$/, (m, f) => f).trim() || 'unknown';
}

export class StorageService {
  private static instance: StorageService | null = null;
  private static instanceHome: string | null = null;

  private crewlyHome: string;
  /** @deprecated Use teamsDir instead - kept for migration */
  private teamsFile: string;
  /** Directory containing individual team files */
  private teamsDir: string;
  /** Orchestrator status file */
  private orchestratorFile: string;
  private projectsFile: string;
  private runtimeFile: string;
  private scheduledMessagesFile: string;
  private deliveryLogsFile: string;
  private recurringChecksFile: string;
  private oneTimeChecksFile: string;
  private logger: ComponentLogger;
  /**
   * Member ids each team object had when this service handed it out or last
   * wrote it (see `keepMembershipChangesOfOthers`).
   */
  private readonly membersAsRead = new WeakMap<Team, ReadonlySet<string>>();
  /** Flag to track if migration has been performed */
  private migrationDone: boolean = false;
  /** Debounce timer for teams backup to avoid I/O storms */
  private backupDebounceTimer: NodeJS.Timeout | null = null;
  private readonly BACKUP_DEBOUNCE_MS = 2000;

  /**
   * Listeners registered via {@link onStorageEvent}. Empty by default so
   * existing call-sites pay zero cost; listeners are fired-and-forgotten
   * to keep save/delete latency unchanged.
   */
  private listeners: StorageListener[] = [];

  constructor(crewlyHome?: string) {
    this.logger = LoggerService.getInstance().createComponentLogger('StorageService');
    this.crewlyHome = crewlyHome || getCrewlyHomePath();
    this.teamsFile = path.join(this.crewlyHome, 'teams.json'); // Legacy, kept for migration
    this.teamsDir = path.join(this.crewlyHome, 'teams');
    // Orchestrator now uses directory structure: teams/orchestrator/config.json
    this.orchestratorFile = path.join(this.teamsDir, 'orchestrator', 'config.json');
    this.projectsFile = path.join(this.crewlyHome, 'projects.json');
    this.runtimeFile = path.join(this.crewlyHome, 'runtime.json');
    this.scheduledMessagesFile = path.join(this.crewlyHome, 'scheduled-messages.json');
    this.deliveryLogsFile = path.join(this.crewlyHome, 'message-delivery-logs.json');
    this.recurringChecksFile = path.join(this.crewlyHome, 'recurring-checks.json');
    this.oneTimeChecksFile = path.join(this.crewlyHome, 'one-time-checks.json');

    this.ensureDirectories();
    this.logger.info('StorageService initialized', { crewlyHome: this.crewlyHome });
  }

  /**
   * Get singleton instance of StorageService to prevent multiple instances
   * from interfering with each other's file operations
   */
  public static getInstance(crewlyHome?: string): StorageService {
    const homeDir = crewlyHome || getCrewlyHomePath();
    
    // Return existing instance if it matches the same home directory
    if (StorageService.instance && StorageService.instanceHome === homeDir) {
      return StorageService.instance;
    }
    
    // Create new instance if none exists or home directory changed
    StorageService.instance = new StorageService(homeDir);
    StorageService.instanceHome = homeDir;
    
    return StorageService.instance;
  }

  /**
   * Clear singleton instance (useful for testing)
   */
  public static clearInstance(): void {
    StorageService.instance = null;
    StorageService.instanceHome = null;
  }

  /**
   * Get the crewly home directory path.
   * Used by SchedulerService to locate orphaned temp files for cleanup (#217).
   *
   * @returns Absolute path to the crewly home directory (e.g. ~/.crewly)
   */
  getCrewlyHome(): string {
    return this.crewlyHome;
  }

  /**
   * Boot-time state invariant check (C1 of the 2026-05-03 persistence-fix
   * spec). Compares the current on-disk team count to the latest backup
   * snapshot. If the live state is empty but a non-empty backup exists,
   * the invariant has been violated — the backend is refusing to boot
   * rather than serving an "empty teams" UI that the user might "fix"
   * by re-creating teams against the wiped state.
   *
   * Operators can override via `CREWLY_FORCE_EMPTY_BOOT=1` env var for
   * legitimate first-boot or explicit-reset scenarios.
   *
   * Best-effort: failures inside the backup-status read path log a
   * warning and do NOT block boot — the invariant should never become a
   * boot-time hard dependency itself.
   *
   * @throws {StateInvariantViolation} when live teams are empty but the
   *   most-recent backup snapshot has data, and the override env var
   *   is not set.
   */
  async verifyStateInvariantOnBoot(): Promise<void> {
    let currentTeams: Team[];
    try {
      currentTeams = await this.getTeams();
    } catch (loadError) {
      // If we can't even load teams, defer to the existing error path —
      // do not synthesize a violation from a load failure.
      this.logger.warn('Boot invariant check could not load teams; skipping check', {
        error: loadError instanceof Error ? loadError.message : String(loadError),
      });
      return;
    }

    let backupStatus;
    try {
      const backupService = TeamsBackupService.getInstance(this.crewlyHome);
      backupStatus = await backupService.getBackupStatus(currentTeams);
    } catch (statusError) {
      // Backup-status read failure is non-fatal: better to boot than to
      // wedge the process on a transient I/O issue with the backup file.
      this.logger.warn(
        'Boot invariant check could not read backup status; skipping check',
        { error: statusError instanceof Error ? statusError.message : String(statusError) }
      );
      return;
    }

    if (!backupStatus.hasMismatch) {
      this.logger.info('Boot invariant check passed', {
        currentTeamCount: backupStatus.currentTeamCount,
        backupTeamCount: backupStatus.backupTeamCount,
      });
      return;
    }

    // hasMismatch === true → currentTeams.length === 0 && backupTeams.length > 0
    if (isForceEmptyBootActive()) {
      this.logger.warn(
        'STATE INVARIANT VIOLATED but FORCE_EMPTY_BOOT override active — booting anyway',
        {
          envVar: FORCE_EMPTY_BOOT_ENV,
          backupTeamCount: backupStatus.backupTeamCount,
          backupTimestamp: backupStatus.backupTimestamp,
        }
      );
      return;
    }

    this.logger.error('STATE INVARIANT VIOLATED: empty teams but backup has data', {
      currentTeamCount: backupStatus.currentTeamCount,
      backupTeamCount: backupStatus.backupTeamCount,
      backupTimestamp: backupStatus.backupTimestamp,
    });
    throw new StateInvariantViolation(
      `Refusing to start: teams directory is empty but backup contains ` +
        `${backupStatus.backupTeamCount} teams (snapshot ${backupStatus.backupTimestamp ?? 'unknown'}). ` +
        `Restore from POST /api/teams/backup/restore (live) or POST /api/teams/backup/restore/:slot (rotating snapshot), ` +
        `or set ${FORCE_EMPTY_BOOT_ENV}=1 to override.`,
      {
        currentTeamCount: backupStatus.currentTeamCount,
        backupTeamCount: backupStatus.backupTeamCount,
        backupTimestamp: backupStatus.backupTimestamp,
      }
    );
  }

  /**
   * Ensures the crewly home and teams directories exist, creating them if necessary
   */
  private ensureDirectories(): void {
    if (!existsSync(this.crewlyHome)) {
      mkdirSync(this.crewlyHome, { recursive: true });
    }
    if (!existsSync(this.teamsDir)) {
      mkdirSync(this.teamsDir, { recursive: true });
    }
    // Ensure orchestrator directory exists
    const orchestratorDir = path.join(this.teamsDir, 'orchestrator');
    if (!existsSync(orchestratorDir)) {
      mkdirSync(orchestratorDir, { recursive: true });
    }
  }

  /**
   * Get the directory path for a team.
   *
   * @param teamId - The team ID
   * @returns Path to the team directory
   */
  getTeamDir(teamId: string): string {
    return path.join(this.teamsDir, teamId);
  }

  /**
   * Get the prompts directory path for a team.
   *
   * @param teamId - The team ID
   * @returns Path to the team's prompts directory
   */
  getTeamPromptsDir(teamId: string): string {
    return path.join(this.teamsDir, teamId, 'prompts');
  }

  /**
   * Get the prompt file path for a team member.
   *
   * @param teamId - The team ID
   * @param memberId - The member ID
   * @returns Path to the member's prompt file
   */
  getMemberPromptPath(teamId: string, memberId: string): string {
    return path.join(this.getTeamPromptsDir(teamId), `${memberId}.md`);
  }

  /**
   * Get the orchestrator prompt file path.
   *
   * @returns Path to the orchestrator's prompt file
   */
  getOrchestratorPromptPath(): string {
    return path.join(this.teamsDir, 'orchestrator', 'prompt.md');
  }

  /**
   * Migrate from old storage formats to new directory structure.
   * Handles: teams.json -> teams/{team-id}/config.json
   *          teams/{team-id}.json -> teams/{team-id}/config.json
   *          teams/orchestrator.json -> teams/orchestrator/config.json
   */
  private async migrateFromLegacyTeamsFile(): Promise<void> {
    if (this.migrationDone) {
      return;
    }
    this.migrationDone = true;

    // Migration 1: From old teams.json (single file with all teams)
    if (existsSync(this.teamsFile)) {
      try {
        const content = await fs.readFile(this.teamsFile, 'utf-8');
        const data = JSON.parse(content);

        // Migrate orchestrator to directory structure
        if (data.orchestrator) {
          const orchestratorDir = path.join(this.teamsDir, 'orchestrator');
          if (!existsSync(orchestratorDir)) {
            mkdirSync(orchestratorDir, { recursive: true });
          }
          if (!existsSync(this.orchestratorFile)) {
            await atomicWriteFile(this.orchestratorFile, JSON.stringify(data.orchestrator, null, 2));
            this.logger.info('Migrated orchestrator to directory structure');
          }
        }

        // Migrate teams to directory structure
        const teams = data.teams || (Array.isArray(data) ? data : []);
        for (const team of teams) {
          if (team.id) {
            await this.migrateTeamToDirectory(team);
          }
        }

        // Backup legacy file
        const backupPath = `${this.teamsFile}.migrated.${Date.now()}`;
        await fs.rename(this.teamsFile, backupPath);
        this.logger.info('Legacy teams.json backed up after migration', { backupPath });
      } catch (error) {
        this.logger.warn('Error during legacy teams.json migration (non-fatal)', {
          error: error instanceof Error ? error.message : String(error),
        });
      }
    }

    // Migration 2: From flat team files (teams/{team-id}.json) to directory structure
    await this.migrateFlatTeamFiles();

    // Migration 3: From flat orchestrator file (teams/orchestrator.json) to directory
    const flatOrchestratorFile = path.join(this.teamsDir, 'orchestrator.json');
    if (existsSync(flatOrchestratorFile) && !existsSync(this.orchestratorFile)) {
      try {
        const content = await fs.readFile(flatOrchestratorFile, 'utf-8');
        const orchestrator = JSON.parse(content);
        const orchestratorDir = path.join(this.teamsDir, 'orchestrator');
        if (!existsSync(orchestratorDir)) {
          mkdirSync(orchestratorDir, { recursive: true });
        }
        await atomicWriteFile(this.orchestratorFile, JSON.stringify(orchestrator, null, 2));
        await fs.rename(flatOrchestratorFile, `${flatOrchestratorFile}.migrated.${Date.now()}`);
        this.logger.info('Migrated flat orchestrator.json to directory structure');
      } catch (error) {
        this.logger.warn('Error migrating flat orchestrator.json (non-fatal)', {
          error: error instanceof Error ? error.message : String(error),
        });
      }
    }
  }

  /**
   * Migrate flat team files (teams/{team-id}.json) to directory structure (teams/{team-id}/config.json).
   */
  private async migrateFlatTeamFiles(): Promise<void> {
    try {
      const files = await fs.readdir(this.teamsDir);
      for (const file of files) {
        // Skip directories and non-json files
        if (!file.endsWith('.json') || file === 'orchestrator.json') continue;

        const filePath = path.join(this.teamsDir, file);
        const stat = await fs.stat(filePath);
        if (stat.isDirectory()) continue;

        try {
          const content = await fs.readFile(filePath, 'utf-8');
          const team = JSON.parse(content);
          if (team.id) {
            await this.migrateTeamToDirectory(team);
            // Backup flat file
            await fs.rename(filePath, `${filePath}.migrated.${Date.now()}`);
            this.logger.info('Migrated flat team file to directory', { teamId: team.id });
          }
        } catch (error) {
          this.logger.warn('Error migrating flat team file (non-fatal)', {
            file,
            error: error instanceof Error ? error.message : String(error),
          });
        }
      }
    } catch (error) {
      this.logger.warn('Error scanning for flat team files (non-fatal)', {
        error: error instanceof Error ? error.message : String(error),
      });
    }
  }

  /**
   * Migrate a team to the new directory structure.
   * Creates teams/{team-id}/config.json and teams/{team-id}/prompts/{member-id}.md
   */
  private async migrateTeamToDirectory(team: Team): Promise<void> {
    const teamDir = this.getTeamDir(team.id);
    const teamConfigFile = path.join(teamDir, 'config.json');
    const promptsDir = this.getTeamPromptsDir(team.id);

    // Create team directory structure
    if (!existsSync(teamDir)) {
      mkdirSync(teamDir, { recursive: true });
    }
    if (!existsSync(promptsDir)) {
      mkdirSync(promptsDir, { recursive: true });
    }

    // Save team config (without inline prompts if they exist)
    if (!existsSync(teamConfigFile)) {
      await atomicWriteFile(teamConfigFile, JSON.stringify(team, null, 2));
    }

    // Extract member prompts to individual files
    for (const member of team.members || []) {
      if (member.systemPrompt) {
        const promptPath = this.getMemberPromptPath(team.id, member.id);
        if (!existsSync(promptPath)) {
          await atomicWriteFile(promptPath, member.systemPrompt);
          this.logger.debug('Extracted member prompt to file', {
            teamId: team.id,
            memberId: member.id,
            promptPath,
          });
        }
      }
    }

    this.logger.info('Migrated team to directory structure', {
      teamId: team.id,
      teamName: team.name,
      memberCount: team.members?.length || 0,
    });
  }

  /**
   * Creates default orchestrator configuration object
   * @returns Default orchestrator settings with inactive status
   */
  private createDefaultOrchestrator() {
    return {
      sessionName: CREWLY_CONSTANTS.SESSIONS.ORCHESTRATOR_NAME,
      agentStatus: CREWLY_CONSTANTS.AGENT_STATUSES.INACTIVE,
      workingStatus: CREWLY_CONSTANTS.WORKING_STATUSES.IDLE,
      runtimeType: RUNTIME_TYPES.CLAUDE_CODE,
      createdAt: new Date().toISOString(),
      updatedAt: new Date().toISOString()
    };
  }

  /**
   * Ensures a storage file exists and is valid JSON, creating or recovering it if needed
   * @param filePath - Path to the storage file
   * @param defaultContent - Default content to use if file needs to be created/recovered
   */
  private async ensureFile(filePath: string, defaultContent: unknown = []): Promise<void> {
    const fileName = path.basename(filePath);

    if (!existsSync(filePath)) {
      this.logger.info('Creating new storage file', { file: fileName });
      await atomicWriteFile(filePath, JSON.stringify(defaultContent, null, 2));
    } else {
      // File exists - validate it's not corrupted
      try {
        const content = await fs.readFile(filePath, 'utf-8');
        const parsed = JSON.parse(content);

        // If file is empty or has invalid content (null/undefined), reinitialize with defaults
        if (!content.trim() || parsed === null || parsed === undefined) {
          this.logger.warn('Storage file exists but appears empty/corrupted, creating backup and initializing with defaults', {
            file: fileName,
            contentLength: content?.length || 0,
          });
          // Backup even empty files for debugging
          const backupPath = `${filePath}.empty.${Date.now()}`;
          try {
            await fs.copyFile(filePath, backupPath);
            this.logger.info('Backed up empty file', { backupPath });
          } catch {
            // Ignore backup errors
          }
          await atomicWriteFile(filePath, JSON.stringify(defaultContent, null, 2));
        }
      } catch (error) {
        // File exists but can't be parsed - back it up and create new one
        this.logger.warn('Storage file exists but cannot be parsed, backing up and reinitializing', {
          file: fileName,
          error: error instanceof Error ? error.message : String(error),
        });
        const backupPath = `${filePath}.backup.${Date.now()}`;
        try {
          await fs.copyFile(filePath, backupPath);
          this.logger.info('Backed up corrupted file', { backupPath });
        } catch (backupError) {
          this.logger.error('Failed to backup corrupted file', {
            error: backupError instanceof Error ? backupError.message : String(backupError),
          });
        }
        await atomicWriteFile(filePath, JSON.stringify(defaultContent, null, 2));
      }
    }
  }

  // Team management
  /**
   * Get all teams from team directories.
   * Each team is stored as teams/{teamId}/config.json for isolation.
   *
   * @returns Array of all teams
   */
  /**
   * Give every existing member its permanent agent id (one-time migration,
   * idempotent): the session it runs under now, else the one its current
   * name derives. Nothing that already points at an agent changes.
   *
   * @returns Number of members that got an id
   */
  async ensureAgentIds(): Promise<number> {
    let assigned = 0;
    for (const team of await this.getTeams()) {
      const missing = (team.members || []).filter((m) => !m.agentId);
      if (missing.length === 0) continue;
      assigned += missing.length;
      await this.saveTeam(team);
    }
    if (assigned > 0) this.logger.info('Assigned permanent agent ids', { assigned });
    return assigned;
  }

  async getTeams(): Promise<Team[]> {
    return (await this.getTeamsWithStatus()).teams;
  }

  /**
   * Every team, and whether that is all of them. `getTeams()` skips a team
   * whose config cannot be read and answers `[]` when the directory cannot be
   * listed, so its result alone never proves that something is gone.
   *
   * @returns The teams that could be read; `complete` is false when any team
   *   was skipped or the read failed
   */
  async getTeamsWithStatus(): Promise<{ teams: Team[]; complete: boolean }> {
    try {
      // Migrate from legacy format if needed
      await this.migrateFromLegacyTeamsFile();

      // Ensure teams directory exists
      if (!existsSync(this.teamsDir)) {
        mkdirSync(this.teamsDir, { recursive: true });
        return { teams: [], complete: true };
      }
      let complete = true;

      // Read all team directories
      const entries = await fs.readdir(this.teamsDir, { withFileTypes: true });
      const teamDirs = entries.filter(e => e.isDirectory() && e.name !== 'orchestrator');

      const teams: Team[] = [];
      for (const dir of teamDirs) {
        try {
          const configPath = path.join(this.teamsDir, dir.name, 'config.json');
          if (!existsSync(configPath)) {
            continue; // Skip directories without config.json
          }
          const content = await fs.readFile(configPath, 'utf-8');
          const team = JSON.parse(content);
          const processedTeam = TeamModel.fromJSON(team).toJSON();
          this.noteMembersAsRead(processedTeam);
          teams.push(processedTeam);
        } catch (fileError) {
          complete = false;
          this.logger.warn('Error reading team config, skipping', {
            teamDir: dir.name,
            error: fileError instanceof Error ? fileError.message : String(fileError),
          });
        }
      }

      this.logger.debug('Retrieved teams from storage', { count: teams.length });
      // Keep the paused-team index in step with what is on disk
      // (specs/2026-10-04-team-pause.md).
      syncPausedTeams(teams);
      return { teams, complete };
    } catch (error) {
      this.logger.error('Error reading teams', {
        error: error instanceof Error ? error.message : String(error),
      });
      return { teams: [], complete: false };
    }
  }

  /**
   * Save a team to its directory structure.
   * Each team is stored as teams/{teamId}/config.json for isolation and resilience.
   * Member prompts are saved to teams/{teamId}/prompts/{memberId}.md
   *
   * @param team - The team to save
   */
  async saveTeam(team: Team): Promise<void> {
    // Use operation lock on the team directory
    return withOperationLock(this.getTeamDir(team.id), () => this.writeTeamLocked(team, true));
  }

  /**
   * Change one team on a copy read under the team's lock, and save it.
   *
   * This is the safe way to change a team: `getTeams()` → change → `saveTeam()`
   * writes back whatever the caller read, which may be older than what is on
   * disk by then. Here the mutator always sees the stored team, and no other
   * write to that team can land between the read and the save.
   *
   * The mutator is synchronous on purpose. The team's lock is held while it
   * runs and the lock is not re-entrant: a mutator that awaited `saveTeam` or
   * `updateTeam` for the same team would wait for itself forever. Read what
   * the change needs before the call, and do other writes after it.
   *
   * @param teamId - Team id
   * @param mutate - Changes the team in place, synchronously. Return `false` to save nothing
   * @returns The team as stored afterwards, or null when there is no such team
   * @throws When the stored config cannot be read, the write fails, or the mutator returns a promise
   *
   * @example
   * ```typescript
   * await storage.updateTeam(teamId, (team) => {
   *   const member = team.members.find((m) => m.sessionName === session);
   *   if (!member) return false;
   *   member.agentStatus = 'inactive';
   * });
   * ```
   */
  async updateTeam(teamId: string, mutate: (team: Team) => void | boolean): Promise<Team | null> {
    const teamDir = this.getTeamDir(teamId);
    const teamFile = path.join(teamDir, 'config.json');
    return withOperationLock(teamDir, async () => {
      if (!existsSync(teamFile)) return null;
      const team = TeamModel.fromJSON(JSON.parse(await fs.readFile(teamFile, 'utf-8'))).toJSON() as Team;
      this.noteMembersAsRead(team);
      const result: unknown = mutate(team);
      if (typeof (result as { then?: unknown } | null | undefined)?.then === 'function') {
        // Nothing is written: the mutator may still be changing the team.
        (result as Promise<unknown>).catch(() => undefined);
        throw new Error('updateTeam: the mutator must be synchronous (it runs under the team lock)');
      }
      if (result === false) return team;
      await this.writeTeamLocked(team, false);
      return team;
    });
  }

  /**
   * Remember which members a team had when it was handed out, so a later
   * `saveTeam` of that object can tell the members its caller added or removed
   * from the ones that changed on disk meanwhile.
   *
   * @param team - A team just read from disk, or just written
   */
  private noteMembersAsRead(team: Team): void {
    this.membersAsRead.set(team, new Set((team.members ?? []).map((m) => m.id)));
  }

  /**
   * Keep a save from undoing a membership change it did not make.
   *
   * A caller that read the team, changed a status and saves it writes its
   * whole member list. If a member was moved in or out between its read and
   * this save, that list is out of date: written as is, a moved-out member
   * would be back (and in two teams), or a moved-in one would be gone (and in
   * none). So the save is a three-way merge on member ids: what the caller
   * added or removed since its read is applied to what is on disk now.
   *
   * Only for a team object that came from this service (`getTeams`); any other
   * object (a new team, a copy) is written as given.
   *
   * @param team - The team about to be written (its member list is corrected in place)
   * @param teamFile - The stored config
   */
  private async keepMembershipChangesOfOthers(team: Team, teamFile: string): Promise<void> {
    const asRead = this.membersAsRead.get(team);
    if (!asRead || !existsSync(teamFile)) return;
    let stored: Team;
    try {
      stored = JSON.parse(await fs.readFile(teamFile, 'utf-8')) as Team;
    } catch {
      return; // unreadable: nothing to merge with
    }
    const storedMembers = stored.members ?? [];
    const storedIds = new Set(storedMembers.map((m) => m.id));
    const mine = team.members ?? [];
    const mineIds = new Set(mine.map((m) => m.id));
    // Put there by someone else since this caller read the team.
    const gained = storedMembers.filter((m) => !asRead.has(m.id) && !mineIds.has(m.id));
    // Taken out by someone else since this caller read the team.
    const lost = mine.filter((m) => asRead.has(m.id) && !storedIds.has(m.id));
    if (gained.length === 0 && lost.length === 0) return;

    const lostIds = new Set(lost.map((m) => m.id));
    const members = [...mine.filter((m) => !lostIds.has(m.id)), ...gained];
    const ids = new Set(members.map((m) => m.id));
    for (const m of members) {
      if (m.parentMemberId && !ids.has(m.parentMemberId)) delete m.parentMemberId;
      if (m.subordinateIds) m.subordinateIds = m.subordinateIds.filter((id) => ids.has(id));
    }
    for (const m of gained) {
      const parent = m.parentMemberId ? members.find((x) => x.id === m.parentMemberId) : undefined;
      if (parent && !(parent.subordinateIds ?? []).includes(m.id)) parent.subordinateIds = [...(parent.subordinateIds ?? []), m.id];
    }
    // Leads: a moved-in lead keeps the lead it was given; a moved-out one leaves it.
    const storedLeads = (stored.leaderIds ?? []).filter((id) => gained.some((m) => m.id === id));
    if (team.leaderIds || storedLeads.length > 0) {
      const leads = [...new Set([...(team.leaderIds ?? []), ...storedLeads])].filter((id) => ids.has(id));
      if (leads.length > 0) team.leaderIds = leads;
      else delete team.leaderIds;
    }
    if (team.leaderId && !ids.has(team.leaderId)) {
      if (team.leaderIds?.[0]) team.leaderId = team.leaderIds[0];
      else delete team.leaderId;
    }
    team.members = members;
    this.logger.warn('A team save carried an out-of-date member list; kept the membership on disk', {
      teamId: team.id,
      keptOnDisk: gained.map((m) => m.id),
      notPutBack: lost.map((m) => m.id),
    });
  }

  /**
   * Write a team's config and prompts. The caller holds the team's lock.
   *
   * @param team - The team
   * @param mergeMembership - Guard against an out-of-date member list (`saveTeam`); off when the team was read under this same lock
   */
  private async writeTeamLocked(team: Team, mergeMembership: boolean): Promise<void> {
    const teamDir = this.getTeamDir(team.id);
    const teamFile = path.join(teamDir, 'config.json');
    const promptsDir = this.getTeamPromptsDir(team.id);
    {
      try {
        if (mergeMembership) await this.keepMembershipChangesOfOthers(team, teamFile);

        // Ensure team directory structure exists
        if (!existsSync(teamDir)) {
          mkdirSync(teamDir, { recursive: true });
        }
        if (!existsSync(promptsDir)) {
          mkdirSync(promptsDir, { recursive: true });
        }

        // Every member gets its permanent agent id the first time it is saved
        // (see TeamMember.agentId): a rename after this never moves it.
        for (const member of team.members || []) {
          if (!member.agentId) member.agentId = memberAgentId(team.name, member);
        }

        // Store the team-lead rule's answer (idempotent; see utils/team.utils).
        normalizeTeamLeaderIds(team);

        // Check if this is an update or create
        const isUpdate = existsSync(teamFile);

        // Write team config to file
        await atomicWriteFile(teamFile, JSON.stringify(team, null, 2));
        this.noteMembersAsRead(team);

        // Save member prompts to individual files
        for (const member of team.members || []) {
          if (member.systemPrompt) {
            const promptPath = this.getMemberPromptPath(team.id, member.id);
            await atomicWriteFile(promptPath, member.systemPrompt);
          }
        }

        this.logger.info('Team saved successfully', {
          teamId: team.id,
          teamName: team.name,
          action: isUpdate ? 'updated' : 'created',
          memberCount: team.members?.length || 0,
          filePath: teamFile,
        });

        // Update teams backup (fire-and-forget, non-blocking)
        this.updateTeamsBackup();

        notePausedTeam(team);

        // Notify listeners (e.g. TeamTriggerReconciler). Fire-and-forget so
        // slow subscribers never block the save path.
        this.emit({ kind: 'team-saved', team, created: !isUpdate });
      } catch (error) {
        this.logger.error('Error saving team', {
          teamId: team.id,
          teamName: team.name,
          error: error instanceof Error ? error.message : String(error),
          filePath: teamFile,
        });
        throw error;
      }
    }
  }

  /**
   * Save a member's prompt file.
   *
   * @param teamId - The team ID
   * @param memberId - The member ID
   * @param prompt - The prompt content
   */
  async saveMemberPrompt(teamId: string, memberId: string, prompt: string): Promise<void> {
    const promptsDir = this.getTeamPromptsDir(teamId);
    const promptPath = this.getMemberPromptPath(teamId, memberId);

    if (!existsSync(promptsDir)) {
      mkdirSync(promptsDir, { recursive: true });
    }

    await atomicWriteFile(promptPath, prompt);
    this.logger.debug('Saved member prompt', { teamId, memberId, promptPath });
  }

  /**
   * Get a member's prompt from file.
   *
   * @param teamId - The team ID
   * @param memberId - The member ID
   * @returns The prompt content or null if not found
   */
  async getMemberPrompt(teamId: string, memberId: string): Promise<string | null> {
    const promptPath = this.getMemberPromptPath(teamId, memberId);

    if (!existsSync(promptPath)) {
      return null;
    }

    try {
      return await fs.readFile(promptPath, 'utf-8');
    } catch (error) {
      this.logger.warn('Error reading member prompt', {
        teamId,
        memberId,
        error: error instanceof Error ? error.message : String(error),
      });
      return null;
    }
  }

  /**
   * Delete a member's prompt file (the member left the team). A missing file
   * is not an error.
   *
   * @param teamId - The team ID
   * @param memberId - The member ID
   */
  async removeMemberPrompt(teamId: string, memberId: string): Promise<void> {
    await fs.rm(this.getMemberPromptPath(teamId, memberId), { force: true });
  }

  /**
   * Find a team member by their ID across all teams.
   *
   * @param memberId - Member UUID
   * @returns Member object or null if not found
   */
  async getMemberById(memberId: string): Promise<TeamMember | null> {
    const teams = await this.getTeams();
    for (const team of teams) {
      const member = team.members.find((m) => m.id === memberId);
      if (member) return member;
    }
    return null;
  }

  /**
   * Find a team member by their session name.
   *
   * A stopped member has an empty stored `sessionName` (the team controller
   * clears it on stop), so the name it *would* run under is derived with
   * the controller's formula as a second pass — otherwise activate-on-send
   * (Slack DM / @-mention of an idle agent) cannot find the member to start.
   *
   * @param sessionName - The session name to search for
   * @returns Object with team and member, or null if not found
   */
  async findMemberBySessionName(sessionName: string): Promise<{
    team: Team;
    member: TeamMember;
  } | null> {
    try {
      const teams = await this.getTeams();

      for (const team of teams) {
        for (const member of team.members || []) {
          if (member.sessionName === sessionName) {
            return { team, member };
          }
        }
      }
      for (const team of teams) {
        for (const member of team.members || []) {
          if (!member.sessionName && member.agentId === sessionName) {
            return { team, member };
          }
        }
      }
      for (const team of teams) {
        for (const member of team.members || []) {
          if (!member.sessionName && !member.agentId && deriveMemberSessionName(team.name, member.name, member.id) === sessionName) {
            return { team, member };
          }
        }
      }

      return null;
    } catch (error) {
      this.logger.error('Error finding member by session name', {
        sessionName,
        error: error instanceof Error ? error.message : String(error),
      });
      return null;
    }
  }

  /**
   * Save the orchestrator's prompt file.
   *
   * @param prompt - The prompt content
   */
  async saveOrchestratorPrompt(prompt: string): Promise<void> {
    const orchestratorDir = path.join(this.teamsDir, 'orchestrator');
    if (!existsSync(orchestratorDir)) {
      mkdirSync(orchestratorDir, { recursive: true });
    }

    const promptPath = this.getOrchestratorPromptPath();
    await atomicWriteFile(promptPath, prompt);
    this.logger.debug('Saved orchestrator prompt', { promptPath });
  }

  /**
   * Get the orchestrator's prompt from file.
   *
   * @returns The prompt content or null if not found
   */
  async getOrchestratorPrompt(): Promise<string | null> {
    const promptPath = this.getOrchestratorPromptPath();

    if (!existsSync(promptPath)) {
      return null;
    }

    try {
      return await fs.readFile(promptPath, 'utf-8');
    } catch (error) {
      this.logger.warn('Error reading orchestrator prompt', {
        error: error instanceof Error ? error.message : String(error),
      });
      return null;
    }
  }


  /**
   * Delete a team by removing its directory.
   *
   * @param id - The team ID to delete
   */
  async deleteTeam(id: string): Promise<void> {
    const teamDir = this.getTeamDir(id);

    try {
      if (existsSync(teamDir)) {
        // Remove team directory recursively
        await fs.rm(teamDir, { recursive: true, force: true });
        this.logger.info('Team deleted successfully', { teamId: id, teamDir });

        // Update teams backup (fire-and-forget, non-blocking)
        this.updateTeamsBackup();
      } else {
        this.logger.warn('Team directory not found for deletion', { teamId: id, teamDir });
      }
      noteTeamDeleted(id);
      // Always fire the event so listeners can clean up even if the directory
      // had already been removed out-of-band.
      this.emit({ kind: 'team-deleted', teamId: id });
    } catch (error) {
      this.logger.error('Error deleting team', {
        teamId: id,
        error: error instanceof Error ? error.message : String(error),
      });
      throw error;
    }
  }

  /**
   * Remove a team from this machine because it moved to another one
   * (crewly#1189). Unlike {@link deleteTeam} this announces `team-moved-away`,
   * not `team-deleted`: the Slack channel is kept and the team's agent apps are
   * not removed from Cloud (they now belong to the target machine).
   *
   * @param id - The team ID
   */
  async detachTeamForMove(id: string): Promise<void> {
    const teamDir = this.getTeamDir(id);
    await fs.rm(teamDir, { recursive: true, force: true });
    this.logger.info('Team detached after a move', { teamId: id, teamDir });
    this.updateTeamsBackup();
    noteTeamDeleted(id);
    this.emit({ kind: 'team-moved-away', teamId: id });
  }

  // ---------------------------------------------------------------------------
  // Storage event subscriptions
  // ---------------------------------------------------------------------------

  /**
   * Register a listener for storage lifecycle events. Returns an unsubscribe
   * function. Listeners are invoked fire-and-forget; errors are logged and
   * never propagated to the save/delete caller.
   *
   * @param listener - Callback invoked for every saved/deleted team
   * @returns Unsubscribe function
   */
  onStorageEvent(listener: StorageListener): () => void {
    this.listeners.push(listener);
    return () => {
      this.listeners = this.listeners.filter((l) => l !== listener);
    };
  }

  /**
   * Fire all registered listeners without awaiting their completion. Any
   * error inside a listener is isolated to that listener.
   */
  private emit(event: StorageEvent): void {
    for (const listener of this.listeners) {
      try {
        const result = listener(event);
        if (result && typeof (result as Promise<void>).catch === 'function') {
          (result as Promise<void>).catch((err) => {
            this.logger.warn('Storage listener failed (async)', {
              event: event.kind,
              error: err instanceof Error ? err.message : String(err),
            });
          });
        }
      } catch (err) {
        this.logger.warn('Storage listener failed (sync)', {
          event: event.kind,
          error: err instanceof Error ? err.message : String(err),
        });
      }
    }
  }

  // Project management
  async getProjects(): Promise<Project[]> {
    try {
      await this.ensureFile(this.projectsFile);
      const content = await fs.readFile(this.projectsFile, 'utf-8');
      const projects = JSON.parse(content) as Project[];
      this.logger.debug('Retrieved projects from storage', { count: projects.length });
      return projects.map(project => ProjectModel.fromJSON(project).toJSON());
    } catch (error) {
      this.logger.error('Error reading projects', {
        error: error instanceof Error ? error.message : String(error),
      });
      return [];
    }
  }

  async addProject(projectPath: string): Promise<Project> {
    try {
      // Resolve to absolute path to ensure .crewly is created in the correct location
      // If path is relative, resolve it relative to the parent directory of the current working directory
      let resolvedProjectPath: string;
      if (path.isAbsolute(projectPath)) {
        resolvedProjectPath = projectPath;
      } else {
        // Resolve relative to parent directory (where sibling projects should be)
        const parentDir = path.dirname(process.cwd());
        resolvedProjectPath = path.resolve(parentDir, projectPath);
      }
      const projectName = path.basename(resolvedProjectPath);
      const projectId = uuidv4();
      
      const project = new ProjectModel({
        id: projectId,
        name: projectName,
        path: resolvedProjectPath,
        teams: {},
        status: 'stopped',
      });

      // Ensure project directory and .crewly structure exists with template files
      mkdirSync(resolvedProjectPath, { recursive: true });
      
      const crewlyDir = path.join(resolvedProjectPath, '.crewly');
      if (!existsSync(crewlyDir)) {
        mkdirSync(crewlyDir, { recursive: true });
        mkdirSync(path.join(crewlyDir, PROJECT_TICKET_CONSTANTS.DIR_NAME), { recursive: true });
        mkdirSync(path.join(crewlyDir, 'specs'), { recursive: true });
        mkdirSync(path.join(crewlyDir, 'memory'), { recursive: true });
        mkdirSync(path.join(crewlyDir, 'prompts'), { recursive: true });
        
        // Create template files
        await this.createProjectTemplateFiles(crewlyDir, projectName);
      }

      await this.saveProject(project.toJSON());

      // Pre-trust the project path (and its parent directory) for Gemini CLI
      // so that agent sessions launched in this project do not hit the
      // interactive trust prompt. This is fire-and-forget (non-fatal).
      // Not while the folder carries unapproved auto-run commands: trust is
      // given at launch instead, after the owner's approval.
      // Loaded on demand: storage is imported almost everywhere, and the gate
      // would otherwise pull its whole dependency chain into each of those.
      const { getAutorunGate } = await import('../autorun/autorun.wiring.js');
      if (getAutorunGate().isClear(resolvedProjectPath)) {
        await addGeminiTrustedFolders(getProjectTrustPaths(resolvedProjectPath), this.logger);
      }

      return project.toJSON();
    } catch (error) {
      this.logger.error('Error adding project', { error: error instanceof Error ? error.message : String(error) });
      throw error;
    }
  }

  /**
   * Save one project record.
   *
   * Writes are serialised and re-read the file inside the lock, and the
   * stored `ticketAutopilot` settings survive any caller that does not own
   * them: a record loaded earlier (before an await, or at boot) must not
   * write an old budget back over the owner's newer one (crewly#1099). Only
   * the autopilot passes `ticketAutopilot: 'replace'`. Every change to the
   * autopilot's daily budget is logged with its caller and old → new value.
   *
   * @param project - The record to write
   * @param opts - `ticketAutopilot: 'replace'` lets this write change the autopilot settings; `caller` names who writes (for the log)
   */
  async saveProject(project: Project, opts: SaveProjectOptions = {}): Promise<void> {
    // Captured here, before the lock: inside it the stack no longer shows who called.
    const callerFromCall = opts.caller ?? callerFromStack(new Error().stack);
    return withOperationLock(this.projectsFile, async () => {
      try {
        const projects = await this.getProjects();
        const existingIndex = projects.findIndex(p => p.id === project.id);
        const isUpdate = existingIndex >= 0;
        const caller = callerFromCall;
        let toWrite: Project = project;

        if (isUpdate) {
          const stored = projects[existingIndex].ticketAutopilot;
          if (opts.ticketAutopilot !== 'replace') {
            const { ticketAutopilot: incoming, ...rest } = project;
            toWrite = stored ? { ...rest, ticketAutopilot: stored } : rest;
            if (incoming?.dailyBudgetTokens !== stored?.dailyBudgetTokens) {
              this.logger.warn('Ignored a stale ticketAutopilot budget on project save (kept the stored value)', {
                projectId: project.id,
                caller,
                storedBudgetTokens: stored?.dailyBudgetTokens ?? null,
                staleBudgetTokens: incoming?.dailyBudgetTokens ?? null,
              });
            }
          }
          const before = stored?.dailyBudgetTokens ?? null;
          const after = toWrite.ticketAutopilot?.dailyBudgetTokens ?? null;
          if (before !== after) {
            this.logger.info('Ticket autopilot daily budget changed', { projectId: project.id, caller, from: before, to: after });
          }
          projects[existingIndex] = toWrite;
        } else {
          if (project.ticketAutopilot?.dailyBudgetTokens !== undefined) {
            this.logger.info('Ticket autopilot daily budget changed', { projectId: project.id, caller, from: null, to: project.ticketAutopilot.dailyBudgetTokens });
          }
          projects.push(project);
        }

        // A1: integrity-guarded write — refuses to wipe out all projects
        // unless the caller explicitly opts in (delete path uses
        // allowExplicitDelete).
        await atomicWriteJsonWithGuard(this.projectsFile, projects, {
          countOf: (arr) => (Array.isArray(arr) ? arr.length : 0),
        });

        this.logger.info('Project saved successfully', {
          projectId: project.id,
          projectName: project.name,
          action: isUpdate ? 'updated' : 'created',
          totalProjects: projects.length,
          filePath: this.projectsFile,
        });
      } catch (error) {
        this.logger.error('Error saving project', {
          projectId: project.id,
          projectName: project.name,
          error: error instanceof Error ? error.message : String(error),
          filePath: this.projectsFile,
        });
        throw error;
      }
    });
  }

  async deleteProject(id: string): Promise<void> {
    return withOperationLock(this.projectsFile, async () => {
      try {
        const projects = await this.getProjects();
        const filteredProjects = projects.filter(p => p.id !== id);
        await atomicWriteFile(this.projectsFile, JSON.stringify(filteredProjects, null, 2));
      } catch (error) {
        this.logger.error('Error deleting project', { error: error instanceof Error ? error.message : String(error) });
        throw error;
      }
    });
  }

  // File watching
  watchProject(projectPath: string): FSWatcher {
    const resolvedProjectPath = path.resolve(projectPath);
    const crewlyDir = path.join(resolvedProjectPath, '.crewly');

    return watch(crewlyDir, { recursive: true }, (eventType, filename) => {
      if (filename) {
        this.logger.info('File change detected', { eventType, filename: filename || 'unknown', projectPath: resolvedProjectPath });
        // Emit events that can be handled by WebSocket gateway
      }
    });
  }

  // Runtime state management
  async getRuntimeState(): Promise<any> {
    try {
      await this.ensureFile(this.runtimeFile, {});
      const content = await fs.readFile(this.runtimeFile, 'utf-8');
      return JSON.parse(content);
    } catch (error) {
      this.logger.error('Error reading runtime state', { error: error instanceof Error ? error.message : String(error) });
      return {};
    }
  }

  async saveRuntimeState(state: any): Promise<void> {
    try {
      await atomicWriteFile(this.runtimeFile, JSON.stringify(state, null, 2));
    } catch (error) {
      this.logger.error('Error saving runtime state', { error: error instanceof Error ? error.message : String(error) });
      throw error;
    }
  }

  /**
   * Create template files for a new project
   */
  private async createProjectTemplateFiles(crewlyDir: string, projectName: string): Promise<void> {
    try {
      // Project specification template
      const projectSpecPath = path.join(crewlyDir, 'specs', 'project.md');
      const projectSpecTemplate = `# ${projectName} - Project Specification

## Overview
Brief description of ${projectName} and its goals.

## Requirements
- List key functional requirements
- Non-functional requirements
- Technical constraints

## Architecture
High-level system architecture and technology stack.

## Implementation Plan
### Phase 1: Foundation
- Core functionality setup
- Basic project structure
- Initial testing framework

### Phase 2: Features
- Main feature implementation
- Integration and testing
- Performance optimization

### Phase 3: Polish
- UI/UX improvements
- Documentation completion
- Deployment preparation

## Acceptance Criteria
- [ ] All requirements implemented
- [ ] Tests passing (>90% coverage)
- [ ] Documentation complete
- [ ] Performance targets met
- [ ] Security review completed
`;

      await fs.writeFile(projectSpecPath, projectSpecTemplate, 'utf8');

      // README for the .crewly directory
      const readmePath = path.join(crewlyDir, 'README.md');
      const readmeTemplate = `# Crewly Project Directory

This directory contains Crewly-specific files for **${projectName}** project orchestration.

## Structure

- **specs/**: Project specifications and requirements
- **tickets/**: The project backlog, one markdown file per ticket (kept out of git unless the remote is confirmed private or there is no remote; never force-add an ignored ticket)
- **memory/**: Agent memory and context files
- **prompts/**: Custom system prompts for team members

## Usage

Crewly agents automatically read from these directories to understand:
- Project requirements and specifications
- Current tasks and their status
- Historical context and decisions
- Role-specific instructions

All files in this directory are monitored by Crewly for real-time updates.

## Getting Started

1. Update \`specs/project.md\` with your project requirements
2. Add tickets from the dashboard (project, Tasks tab) or ask the orchestrator to put work in the backlog
3. Customize team member prompts in \`prompts/\` as needed
4. Let Crewly orchestrate your development workflow!
`;

      await fs.writeFile(readmePath, readmeTemplate, 'utf8');

      this.logger.info('Created Crewly template files for project', { projectName });
    } catch (error) {
      this.logger.error('Error creating project template files', { error: error instanceof Error ? error.message : String(error) });
      // Don't throw - project can still work without template files
    }
  }

  // Scheduled Messages management
  async getScheduledMessages(): Promise<ScheduledMessage[]> {
    try {
      await this.ensureFile(this.scheduledMessagesFile, []);
      const content = await fs.readFile(this.scheduledMessagesFile, 'utf-8');
      
      // Handle empty content or malformed JSON
      if (!content.trim()) {
        await atomicWriteFile(this.scheduledMessagesFile, JSON.stringify([], null, 2));
        return [];
      }
      
      try {
        return JSON.parse(content) as ScheduledMessage[];
      } catch (parseError) {
        this.logger.error('Error parsing scheduled messages JSON, resetting file', { error: parseError instanceof Error ? parseError.message : String(parseError) });
        // Reset the file with empty array if JSON is corrupted
        await atomicWriteFile(this.scheduledMessagesFile, JSON.stringify([], null, 2));
        return [];
      }
    } catch (error) {
      this.logger.error('Error reading scheduled messages', { error: error instanceof Error ? error.message : String(error) });
      return [];
    }
  }

  async saveScheduledMessage(scheduledMessage: ScheduledMessage): Promise<void> {
    try {
      const messages = await this.getScheduledMessages();
      const existingIndex = messages.findIndex(m => m.id === scheduledMessage.id);
      
      if (existingIndex >= 0) {
        messages[existingIndex] = scheduledMessage;
      } else {
        messages.push(scheduledMessage);
      }

      // A1: integrity-guarded write — refuses collapse-to-empty
      await atomicWriteJsonWithGuard(this.scheduledMessagesFile, messages, {
        countOf: (arr) => (Array.isArray(arr) ? arr.length : 0),
      });
    } catch (error) {
      this.logger.error('Error saving scheduled message', { error: error instanceof Error ? error.message : String(error) });
      throw error;
    }
  }

  async getScheduledMessage(id: string): Promise<ScheduledMessage | undefined> {
    try {
      const messages = await this.getScheduledMessages();
      return messages.find(m => m.id === id);
    } catch (error) {
      this.logger.error('Error getting scheduled message', { error: error instanceof Error ? error.message : String(error) });
      return undefined;
    }
  }

  async deleteScheduledMessage(id: string): Promise<boolean> {
    try {
      const messages = await this.getScheduledMessages();
      const filteredMessages = messages.filter(m => m.id !== id);
      
      if (filteredMessages.length === messages.length) {
        return false; // Message not found
      }

      await atomicWriteFile(this.scheduledMessagesFile, JSON.stringify(filteredMessages, null, 2));
      return true;
    } catch (error) {
      this.logger.error('Error deleting scheduled message', { error: error instanceof Error ? error.message : String(error) });
      throw error;
    }
  }

  // Recurring Checks persistence
  /**
   * Get all persisted recurring checks.
   *
   * @returns Array of persisted ScheduledCheck entries
   */
  async getRecurringChecks(): Promise<ScheduledCheck[]> {
    try {
      await this.ensureFile(this.recurringChecksFile, []);
      const content = await fs.readFile(this.recurringChecksFile, 'utf-8');

      if (!content.trim()) {
        await atomicWriteFile(this.recurringChecksFile, JSON.stringify([], null, 2));
        return [];
      }

      try {
        return JSON.parse(content) as ScheduledCheck[];
      } catch (parseError) {
        this.logger.error('Error parsing recurring checks JSON, resetting file', {
          error: parseError instanceof Error ? parseError.message : String(parseError),
        });
        await atomicWriteFile(this.recurringChecksFile, JSON.stringify([], null, 2));
        return [];
      }
    } catch (error) {
      this.logger.error('Error reading recurring checks', {
        error: error instanceof Error ? error.message : String(error),
      });
      return [];
    }
  }

  /**
   * Save or update a recurring check entry on disk.
   *
   * @param check - The ScheduledCheck to persist
   */
  async saveRecurringCheck(check: ScheduledCheck): Promise<void> {
    try {
      const checks = await this.getRecurringChecks();
      const existingIndex = checks.findIndex(c => c.id === check.id);

      if (existingIndex >= 0) {
        checks[existingIndex] = check;
      } else {
        checks.push(check);
      }

      // A1: integrity-guarded write — refuses collapse-to-empty
      await atomicWriteJsonWithGuard(this.recurringChecksFile, checks, {
        countOf: (arr) => (Array.isArray(arr) ? arr.length : 0),
      });
    } catch (error) {
      this.logger.error('Error saving recurring check', {
        error: error instanceof Error ? error.message : String(error),
      });
      throw error;
    }
  }

  /**
   * Delete a persisted recurring check by ID.
   *
   * @param id - The check ID to delete
   * @returns true if the check was found and deleted
   */
  async deleteRecurringCheck(id: string): Promise<boolean> {
    try {
      const checks = await this.getRecurringChecks();
      const filtered = checks.filter(c => c.id !== id);

      if (filtered.length === checks.length) {
        return false;
      }

      await atomicWriteFile(this.recurringChecksFile, JSON.stringify(filtered, null, 2));
      return true;
    } catch (error) {
      this.logger.error('Error deleting recurring check', {
        error: error instanceof Error ? error.message : String(error),
      });
      throw error;
    }
  }

  /**
   * Clear all persisted recurring checks.
   */
  async clearRecurringChecks(): Promise<void> {
    try {
      await atomicWriteFile(this.recurringChecksFile, JSON.stringify([], null, 2));
    } catch (error) {
      this.logger.error('Error clearing recurring checks', {
        error: error instanceof Error ? error.message : String(error),
      });
      throw error;
    }
  }

  // One-Time Checks persistence
  /**
   * Get all persisted one-time checks.
   *
   * @returns Array of persisted ScheduledCheck entries
   */
  async getOneTimeChecks(): Promise<ScheduledCheck[]> {
    try {
      await this.ensureFile(this.oneTimeChecksFile, []);
      const content = await fs.readFile(this.oneTimeChecksFile, 'utf-8');

      if (!content.trim()) {
        await atomicWriteFile(this.oneTimeChecksFile, JSON.stringify([], null, 2));
        return [];
      }

      try {
        return JSON.parse(content) as ScheduledCheck[];
      } catch (parseError) {
        this.logger.error('Error parsing one-time checks JSON, resetting file', {
          error: parseError instanceof Error ? parseError.message : String(parseError),
        });
        await atomicWriteFile(this.oneTimeChecksFile, JSON.stringify([], null, 2));
        return [];
      }
    } catch (error) {
      this.logger.error('Error reading one-time checks', {
        error: error instanceof Error ? error.message : String(error),
      });
      return [];
    }
  }

  /**
   * Save or update a one-time check entry on disk.
   *
   * @param check - The ScheduledCheck to persist
   */
  async saveOneTimeCheck(check: ScheduledCheck): Promise<void> {
    try {
      const checks = await this.getOneTimeChecks();
      const existingIndex = checks.findIndex(c => c.id === check.id);

      if (existingIndex >= 0) {
        checks[existingIndex] = check;
      } else {
        checks.push(check);
      }

      // A1: integrity-guarded write — refuses collapse-to-empty
      await atomicWriteJsonWithGuard(this.oneTimeChecksFile, checks, {
        countOf: (arr) => (Array.isArray(arr) ? arr.length : 0),
      });
    } catch (error) {
      this.logger.error('Error saving one-time check', {
        error: error instanceof Error ? error.message : String(error),
      });
      throw error;
    }
  }

  /**
   * Delete a persisted one-time check by ID.
   *
   * @param id - The check ID to delete
   * @returns true if the check was found and deleted
   */
  async deleteOneTimeCheck(id: string): Promise<boolean> {
    try {
      const checks = await this.getOneTimeChecks();
      const filtered = checks.filter(c => c.id !== id);

      if (filtered.length === checks.length) {
        return false;
      }

      await atomicWriteFile(this.oneTimeChecksFile, JSON.stringify(filtered, null, 2));
      return true;
    } catch (error) {
      this.logger.error('Error deleting one-time check', {
        error: error instanceof Error ? error.message : String(error),
      });
      throw error;
    }
  }

  /**
   * Clear all persisted one-time checks.
   */
  async clearOneTimeChecks(): Promise<void> {
    try {
      await atomicWriteFile(this.oneTimeChecksFile, JSON.stringify([], null, 2));
    } catch (error) {
      this.logger.error('Error clearing one-time checks', {
        error: error instanceof Error ? error.message : String(error),
      });
      throw error;
    }
  }

  // Message Delivery Logs management
  async getDeliveryLogs(): Promise<MessageDeliveryLog[]> {
    try {
      await this.ensureFile(this.deliveryLogsFile);
      const content = await fs.readFile(this.deliveryLogsFile, 'utf-8');
      const logs = JSON.parse(content) as MessageDeliveryLog[];
      // Sort by sentAt (newest first)
      return logs.sort((a, b) => new Date(b.sentAt).getTime() - new Date(a.sentAt).getTime());
    } catch (error) {
      this.logger.error('Error reading delivery logs', { error: error instanceof Error ? error.message : String(error) });
      return [];
    }
  }

  async saveDeliveryLog(log: MessageDeliveryLog): Promise<void> {
    try {
      const logs = await this.getDeliveryLogs();
      logs.unshift(log); // Add to beginning for newest first order
      
      // Keep only last 1000 logs to prevent file from getting too large
      const trimmedLogs = logs.slice(0, 1000);
      
      await atomicWriteFile(this.deliveryLogsFile, JSON.stringify(trimmedLogs, null, 2));
    } catch (error) {
      this.logger.error('Error saving delivery log', { error: error instanceof Error ? error.message : String(error) });
      throw error;
    }
  }

  async clearDeliveryLogs(): Promise<void> {
    try {
      await atomicWriteFile(this.deliveryLogsFile, JSON.stringify([], null, 2));
    } catch (error) {
      this.logger.error('Error clearing delivery logs', { error: error instanceof Error ? error.message : String(error) });
      throw error;
    }
  }

  // Orchestrator management
  /**
   * Get orchestrator status from dedicated orchestrator.json file.
   *
   * @returns Orchestrator status object or null if not found
   */
  async getOrchestratorStatus(): Promise<{ sessionName: string; agentStatus: AgentStatus; workingStatus: WorkingStatus; runtimeType: RuntimeType; modelId?: string; reasoningEffort?: string; readyAt?: string; createdAt: string; updatedAt: string } | null> {
    try {
      // Migrate from legacy format if needed
      await this.migrateFromLegacyTeamsFile();

      // Check if orchestrator file exists
      if (!existsSync(this.orchestratorFile)) {
        // Create default orchestrator
        const orchestrator = this.createDefaultOrchestrator();
        await atomicWriteFile(this.orchestratorFile, JSON.stringify(orchestrator, null, 2));
        return orchestrator;
      }

      const content = await fs.readFile(this.orchestratorFile, 'utf-8');
      const orchestrator = JSON.parse(content);
      return orchestrator;
    } catch (error) {
      this.logger.error('Error reading orchestrator status', {
        error: error instanceof Error ? error.message : String(error),
      });
      return null;
    }
  }

  /**
   * Update agent status for orchestrator or any team member.
   * Orchestrator status is stored in teams/orchestrator.json.
   * Team member status is stored in the respective team's file.
   *
   * @param sessionName - Session name of the agent (CREWLY_CONSTANTS.SESSIONS.ORCHESTRATOR_NAME for orchestrator)
   * @param status - New agent status (CREWLY_CONSTANTS.AGENT_STATUSES.INACTIVE | CREWLY_CONSTANTS.AGENT_STATUSES.ACTIVATING | CREWLY_CONSTANTS.AGENT_STATUSES.ACTIVE)
   */
  async updateAgentStatus(sessionName: string, status: AgentStatus, dropoutReason?: TeamMember['dropoutReason']): Promise<void> {
    // Handle orchestrator separately
    if (sessionName === CREWLY_CONSTANTS.SESSIONS.ORCHESTRATOR_NAME) {
      return withOperationLock(this.orchestratorFile, async () => {
        try {
          let orchestrator;
          if (existsSync(this.orchestratorFile)) {
            const content = await fs.readFile(this.orchestratorFile, 'utf-8');
            orchestrator = JSON.parse(content);
          } else {
            orchestrator = this.createDefaultOrchestrator();
          }

          orchestrator.agentStatus = status;
          orchestrator.updatedAt = new Date().toISOString();

          await atomicWriteFile(this.orchestratorFile, JSON.stringify(orchestrator, null, 2));
          this.logger.debug('Updated orchestrator status', { status });
        } catch (error) {
          this.logger.error('Error updating orchestrator status', {
            error: error instanceof Error ? error.message : String(error),
          });
          throw error;
        }
      });
    }

    // Handle regular team members - find the team containing this member
    try {
      const teams = await this.getTeams();
      let memberFound = false;

      for (const candidate of teams) {
        if (!(candidate.members || []).some((m) => m.sessionName === sessionName)) continue;
        // Only this member's fields, on the team as stored right now: the
        // copy read above may already be out of date (a member moved).
        await this.updateTeam(candidate.id, (team) => {
          const member = (team.members || []).find((m) => m.sessionName === sessionName);
          if (!member) return false;
          member.agentStatus = status;
          if (dropoutReason) {
            member.dropoutReason = dropoutReason;
          }
          member.updatedAt = new Date().toISOString();
          memberFound = true;
          return true;
        });
        if (memberFound) {
          this.logger.debug('Updated team member status', {
            sessionName,
            status,
            teamId: candidate.id,
          });
          break;
        }
      }

      if (!memberFound) {
        // DEBUG: This is expected for orphaned sessions from deleted/reconfigured teams.
        // Monitors (RuntimeExitMonitor, ActivityMonitor) may still track stale tmux sessions.
        this.logger.debug('Agent session not found in any team (likely orphaned)', { sessionName });
      }
    } catch (error) {
      this.logger.error('Error updating agent status', {
        sessionName,
        error: error instanceof Error ? error.message : String(error),
      });
      throw error;
    }
  }

  /**
   * Update team member runtime type
   */
  async updateTeamMemberRuntimeType(teamId: string, memberId: string, runtimeType: RuntimeType): Promise<void> {
    try {
      const teams = await this.getTeams();
      const team = teams.find(t => t.id === teamId);
      
      if (!team) {
        throw new Error(`Team not found: ${teamId}`);
      }
      
      const member = team.members.find(m => m.id === memberId);
      if (!member) {
        throw new Error(`Team member not found: ${memberId} in team ${teamId}`);
      }
      
      member.runtimeType = runtimeType;
      member.updatedAt = new Date().toISOString();
      
      await this.saveTeam(team);
    } catch (error) {
      this.logger.error('Error updating team member runtime type', { teamId, memberId, error: error instanceof Error ? error.message : String(error) });
      throw error;
    }
  }

  /**
   * Update orchestrator runtime type in teams/orchestrator.json.
   *
   * @param runtimeType - The runtime type to set
   */
  async updateOrchestratorRuntimeType(runtimeType: RuntimeType): Promise<void> {
    return withOperationLock(this.orchestratorFile, async () => {
      try {
        let orchestrator;
        if (existsSync(this.orchestratorFile)) {
          const content = await fs.readFile(this.orchestratorFile, 'utf-8');
          orchestrator = JSON.parse(content);
        } else {
          orchestrator = this.createDefaultOrchestrator();
        }

        orchestrator.runtimeType = runtimeType;
        orchestrator.updatedAt = new Date().toISOString();

        await atomicWriteFile(this.orchestratorFile, JSON.stringify(orchestrator, null, 2));
        this.logger.debug('Updated orchestrator runtime type', { runtimeType });
      } catch (error) {
        this.logger.error('Error updating orchestrator runtime type', {
          error: error instanceof Error ? error.message : String(error),
        });
        throw error;
      }
    });
  }

  /**
   * Update orchestrator model ID in teams/orchestrator.json.
   *
   * The orchestrator's `modelId` controls which AI model the in-process
   * Crewly Agent runtime uses (e.g. `deepseek/deepseek-chat`,
   * `google/gemini-3-flash-preview`). Pass `undefined` to clear the field
   * and fall back to {@link CREWLY_AGENT_DEFAULTS}.DEFAULT_MODEL.
   *
   * Other orchestrator fields (runtimeType, agentStatus, workingStatus) are
   * preserved by reading the existing config first and merging.
   *
   * @param modelId - Format: "provider/modelId" for crewly-agent (e.g. "google/gemini-3-flash-preview"),
   *   the harness's own model name for PTY runtimes (e.g. "opus", "gpt-5.6-sol"), or undefined to clear
   * @param reasoningEffort - Optional effort level (Claude Code / Codex); `''` clears it, omitted leaves it untouched
   */
  async updateOrchestratorModelId(modelId: string | undefined, reasoningEffort?: string): Promise<void> {
    return withOperationLock(this.orchestratorFile, async () => {
      try {
        let orchestrator;
        if (existsSync(this.orchestratorFile)) {
          const content = await fs.readFile(this.orchestratorFile, 'utf-8');
          orchestrator = JSON.parse(content);
        } else {
          orchestrator = this.createDefaultOrchestrator();
        }

        if (modelId === undefined) {
          delete orchestrator.modelId;
        } else {
          orchestrator.modelId = modelId;
        }
        if (reasoningEffort === '') {
          delete orchestrator.reasoningEffort;
        } else if (reasoningEffort !== undefined) {
          orchestrator.reasoningEffort = reasoningEffort;
        }
        orchestrator.updatedAt = new Date().toISOString();

        await atomicWriteFile(this.orchestratorFile, JSON.stringify(orchestrator, null, 2));
        this.logger.debug('Updated orchestrator model ID', { modelId: modelId ?? '<cleared>' });
      } catch (error) {
        this.logger.error('Error updating orchestrator model ID', {
          error: error instanceof Error ? error.message : String(error),
        });
        throw error;
      }
    });
  }


  /**
   * Update the teams backup file asynchronously with debouncing.
   *
   * When many teams are saved in rapid succession (e.g. ActivityMonitor
   * marking 14 stale agents), each saveTeam() call used to trigger a
   * full getTeams() + backup, flooding the libuv thread pool with I/O
   * and starving other requests. Debouncing collapses the burst into a
   * single backup operation.
   */
  private updateTeamsBackup(): void {
    if (this.backupDebounceTimer) {
      clearTimeout(this.backupDebounceTimer);
    }
    this.backupDebounceTimer = setTimeout(() => {
      this.backupDebounceTimer = null;
      this.getTeams()
        .then((teams) => TeamsBackupService.getInstance(this.crewlyHome).updateBackup(teams))
        .catch((error) => {
          this.logger.warn('Failed to update teams backup', {
            error: error instanceof Error ? error.message : String(error),
          });
        });
    }, this.BACKUP_DEBOUNCE_MS);
  }

  /**
   * @deprecated Use updateAgentStatus instead
   */
  async updateOrchestratorStatus(status: string): Promise<void> {
    return this.updateAgentStatus(CREWLY_CONSTANTS.SESSIONS.ORCHESTRATOR_NAME, status as AgentStatus);
  }

  /**
   * Record a successful orchestrator registration: flips `agentStatus` to
   * `active` AND stamps `readyAt`, exactly as regular team members get on
   * `POST /api/teams/members/register`. Before this, the orchestrator's
   * `readyAt` stayed `null` forever and misled anything using it as a
   * readiness signal (server-install finding 6).
   *
   * @param readyAt - ISO timestamp to record (defaults to now)
   */
  async markOrchestratorRegistered(readyAt?: string): Promise<void> {
    return withOperationLock(this.orchestratorFile, async () => {
      try {
        let orchestrator;
        if (existsSync(this.orchestratorFile)) {
          const content = await fs.readFile(this.orchestratorFile, 'utf-8');
          orchestrator = JSON.parse(content);
        } else {
          orchestrator = this.createDefaultOrchestrator();
        }

        orchestrator.agentStatus = CREWLY_CONSTANTS.AGENT_STATUSES.ACTIVE;
        orchestrator.readyAt = readyAt || new Date().toISOString();
        orchestrator.updatedAt = new Date().toISOString();

        await atomicWriteFile(this.orchestratorFile, JSON.stringify(orchestrator, null, 2));
        this.logger.debug('Orchestrator registered', { readyAt: orchestrator.readyAt });
      } catch (error) {
        this.logger.error('Error recording orchestrator registration', {
          error: error instanceof Error ? error.message : String(error),
        });
        throw error;
      }
    });
  }
}