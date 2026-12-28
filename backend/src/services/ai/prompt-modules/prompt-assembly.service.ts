import { LoggerService, ComponentLogger } from '../../core/logger.service.js';
import {
	PromptModule,
	ModuleConfig,
	ModuleBuildResult,
	AssemblyReport,
	TruncatedModuleInfo,
	PromptProfile,
	DEFAULT_PROMPT_PROFILE,
	estimateTokens,
} from './prompt-module.interface.js';
import { IdentityModule } from './identity.module.js';
import { SoulModule } from './soul.module.js';
import { TeamSoulModule } from './team-soul.module.js';
import { ExpertProfileModule } from './expert-profile.module.js';
import { SkillsReferenceModule } from './skills-reference.module.js';
import { MemoryReferenceModule } from './memory-reference.module.js';
import { TeamReferenceModule } from './team-reference.module.js';
import { ProjectReferenceModule } from './project-reference.module.js';
import { UserProfileReferenceModule } from './user-profile-reference.module.js';
import { LearningReferenceModule } from './learning-reference.module.js';
import { MissionContextModule } from './mission-context.module.js';
import { SOPNormDistinctionModule } from './sop-norm-distinction.module.js';
import { CommunicationModule } from './communication.module.js';
import { RecoveryModule } from './recovery.module.js';
import { LifecycleModule } from './lifecycle.module.js';
import { RoleBoundaryModule } from './role-boundary.module.js';
import { DecisionRightsModule } from './decision-rights.module.js';
import { RequestContractModule } from './request-contract.module.js';
import { DefaultExecutionLoopModule } from './default-execution-loop.module.js';
import { LazyAntiPatternsModule } from './lazy-anti-patterns.module.js';
import { CapabilityOverlayModule } from './capability-overlay.module.js';
import { DomainSOPModule } from './domain-sop.module.js';
import { RiskPolicyModule } from './risk-policy.module.js';
import { TeamNormsModule } from './team-norms.module.js';
import { ModelTiersModule } from './model-tiers.module.js';
import { WorkingMemoryModule } from './working-memory.module.js';
import { ActiveWorkModule } from './active-work.module.js';
import { SessionBriefingModule } from './session-briefing.module.js';
import { StandingAnswersModule } from './standing-answers.module.js';
import { TeamRosterModule } from './team-roster.module.js';

/**
 * Default total token budget for all prompt modules combined.
 * Increased from 25000 to 28000 for Architecture Upgrade modules.
 * Role Boundary (~800 tokens, non-compactable) is the only guaranteed addition.
 * SOP/Risk/Capability are conditional and compactable.
 */
const DEFAULT_TOKEN_BUDGET = 28000;

/**
 * Separator between prompt modules in assembled output.
 */
const MODULE_SEPARATOR = '\n\n---\n\n';

/**
 * When trimming a module to fit budget, reduce to this fraction of maxTokens first.
 */
const TRIM_FRACTION = 0.5;

/**
 * Module names that are included in eval mode.
 * All other modules are skipped to reduce prompt size and cost during eval runs.
 */
const EVAL_MODE_CORE_MODULES: ReadonlySet<string> = new Set([
	'identity',
	'soul',
	'role-boundary',
	'recovery',
	'decision-rights',
	'lazy-anti-patterns',
]);

/**
 * Modules omitted under the `lite` prompt profile. Each of these only earns
 * its tokens during planning or onboarding — expert thinking frameworks,
 * domain procedures, how-to-record-learnings guidance, SOP-vs-norm doc
 * classification, and the anti-pattern self-check list — none of which a
 * routine wake-up (event fired, follow-up due) needs to re-read. Operational
 * modules (identity, communication, lifecycle, recovery, project/memory
 * references, skills, team, decision rights, request contract, working
 * memory) are never listed here.
 */
export const LITE_PROFILE_DROPPED_MODULES: ReadonlySet<string> = new Set([
	'expert-profile',
	'domain-sop',
	'learning_references',
	'sop_norm_distinction',
	'lazy-anti-patterns',
]);

/**
 * Modules collapsed to their heading plus first content line under the
 * `lite` profile. The mission card is useful as a one-line reminder of the
 * current objective; its full OKR / sub-OKR / status breakdown is planning
 * context.
 */
export const LITE_PROFILE_SUMMARISED_MODULES: ReadonlySet<string> = new Set(['mission_context']);

/**
 * Modules that must survive every profile. Used by tests and by the
 * registration-time comparison log to assert the lite tier never drops an
 * operational module.
 */
export const PROFILE_REQUIRED_MODULES: ReadonlyArray<string> = [
	'identity',
	'active-work',
	'communication',
	'lifecycle',
	'recovery',
	'project_references',
	'memory_references',
];

/**
 * Internal build result with module reference for truncation.
 */
interface InternalBuildResult extends ModuleBuildResult {
	compactable: boolean;
	priority: number;
}

/**
 * Service that orchestrates the assembly of prompt modules into a complete agent prompt.
 *
 * Responsibilities:
 * - Registers and manages prompt modules
 * - Assembles modules in priority order
 * - Enforces per-module and total token budgets with 2-stage truncation:
 *   1. First pass: build all Trusted Zone (non-compactable) + Flexible Zone modules
 *   2. If over budget: trim lowest-priority compactable modules to 50% of maxTokens
 *   3. If still over budget: remove lowest-priority compactable modules entirely
 * - Returns AssemblyReport with token breakdown and truncation details
 *
 * @example
 * ```typescript
 * const assembler = new PromptAssemblyService();
 * const { prompt, report } = await assembler.assemble({
 *   sessionName: 'crewly-dev-001',
 *   memberId: 'uuid-123',
 *   role: 'developer',
 *   projectPath: '/path/to/project',
 *   agentSkillsPath: '/path/to/skills/agent',
 *   tlSkillsPath: '/path/to/skills/team-leader',
 *   projectRoot: '/path/to/project',
 * });
 * ```
 */
export class PromptAssemblyService {
	private logger: ComponentLogger;
	private modules: PromptModule[] = [];
	private totalTokenBudget: number;

	constructor(tokenBudget: number = DEFAULT_TOKEN_BUDGET) {
		this.logger = LoggerService.getInstance().createComponentLogger('PromptAssemblyService');
		this.totalTokenBudget = tokenBudget;
		this.registerDefaultModules();
	}

	/**
	 * Register the default set of prompt modules.
	 * Called automatically in constructor. Additional modules
	 * can be added via addModule().
	 */
	private registerDefaultModules(): void {
		this.modules = [
			new IdentityModule(),
			// Startup state (#395, #816): Active Work (1.5) then the
			// session-memory briefing (1.6), both BEFORE recovery (2), whose
			// text refers to "the ## Your Active Work section above".
			new ActiveWorkModule(),
			new SessionBriefingModule(),
			// Standing answers (#816 part B, 1.7): settled project knowledge
			// and the agent's own page, read as files, capped, stale-labelled.
			new StandingAnswersModule(),
			// Team roster (specs/2026-10-10-team-roster.md, 1.8, orchestrator
			// only): who owns what, so owner requests route without asking.
			new TeamRosterModule(),
			new SoulModule(),
			// Team soul (specs/2026-12-28-team-soul.md, 2.2): what the agent's
			// team is for, so the same message is read the way this team would.
			new TeamSoulModule(),
			new ExpertProfileModule(),
			new RecoveryModule(),
			new RoleBoundaryModule(),
			// Decision Rights + Escalation Chain (P0-4) sits at priority 3.5,
			// inside the authority cluster: identity → soul → recovery →
			// role-boundary → decision-rights. Authority text is non-compactable.
			new DecisionRightsModule(),
			// Request Contract (P0-3) sits at priority 3.6, immediately after
			// DecisionRights and before MemoryReference. Authority cluster
			// continues: identity → soul → recovery → role-boundary →
			// decision-rights → request-contract → memory-reference.
			// Role-shaped: orchestrator gets the seven-field table, TLs get
			// Brief Reception Protocol, workers get the G+O+E reminder.
			new RequestContractModule(),
			// Lazy Behavior Anti-Patterns (P1 Fix 8) sits at priority 3.7 —
			// the trailing edge of the authority cluster. Seven verbatim
			// failure-mode bullets the agent must self-check against. Static
			// universal text, byte-identical across roles, non-compactable.
			new LazyAntiPatternsModule(),
			// Default Execution Loop (P1 Fix 6) sits at priority 3.8, the
			// final authority-cluster entry before data context begins.
			// Authority cluster reads: identity → soul → recovery → role-
			// boundary → decision-rights → request-contract → lazy-anti-
			// patterns → default-execution-loop → memory-reference. Order is
			// intentional: contract (what we owe) → anti-patterns (what to
			// avoid) → execution loop (how to actively operate). The 8-step
			// loop replaces the passive "Ready for tasks — wait for me to
			// send you work" closer that was duplicated across 17 role
			// prompts. Behavioral mandate is non-compactable.
			new DefaultExecutionLoopModule(),
			new MemoryReferenceModule(),
			new SkillsReferenceModule(),
			new TeamReferenceModule(),
			// Mission/OKR card — sits right after team references so the
			// agent first sees who they work with, then the mission they
			// are serving. Live wire-in for fix #415; replaces the dead
			// PromptGeneratorService hook.
			new MissionContextModule(),
			new CapabilityOverlayModule(),
			// Mission Card (priority 7) is registered by Leo's M1 dead-code-path
			// rewire — it lands here once that PR merges. Wake card (priority 8)
			// must follow the mission card so the agent reads short-term
			// "why-now" runtime context after the long-term mission frame.
			new WorkingMemoryModule(),
			new ProjectReferenceModule(),
			new CommunicationModule(),
			new DomainSOPModule(),
			new TeamNormsModule(),
			new ModelTiersModule(),
			new UserProfileReferenceModule(),
			new RiskPolicyModule(),
			new LearningReferenceModule(),
			new SOPNormDistinctionModule(),
			new LifecycleModule(),
		];
	}

	/**
	 * Add a custom prompt module to the assembly pipeline.
	 *
	 * @param module - Module to add
	 */
	addModule(module: PromptModule): void {
		this.modules.push(module);
	}

	/**
	 * Remove a module by name.
	 *
	 * @param name - Name of the module to remove
	 */
	removeModule(name: string): void {
		this.modules = this.modules.filter((m) => m.name !== name);
	}

	/**
	 * Get all registered modules (for inspection/testing).
	 *
	 * @returns Array of registered prompt modules
	 */
	getModules(): PromptModule[] {
		return [...this.modules];
	}

	/**
	 * Get or set the total token budget.
	 *
	 * @param budget - Optional new budget to set
	 * @returns Current token budget
	 */
	tokenBudget(budget?: number): number {
		if (budget !== undefined) {
			this.totalTokenBudget = budget;
		}
		return this.totalTokenBudget;
	}

	/**
	 * Assemble all applicable prompt modules into a single prompt string.
	 *
	 * Uses 2-stage truncation for compactable modules when over budget:
	 * 1. Trim lowest-priority compactable modules to 50% of their content
	 * 2. Remove lowest-priority compactable modules entirely
	 *
	 * Trusted Zone (non-compactable) modules are never truncated or removed.
	 *
	 * @param config - Configuration with all context needed by modules
	 * @returns Object with assembled prompt string and budget report
	 */
	async assemble(config: ModuleConfig): Promise<{ prompt: string; report: AssemblyReport }> {
		const built: InternalBuildResult[] = [];
		const truncated: TruncatedModuleInfo[] = [];
		const profile: PromptProfile = config.promptProfile ?? DEFAULT_PROMPT_PROFILE;

		// Sort modules by priority (ascending — lower number = higher priority)
		const sorted = [...this.modules].sort((a, b) => a.priority - b.priority);

		// Phase 1: Build all applicable modules
		for (const module of sorted) {
			// In eval mode, skip non-core modules to reduce prompt size and cost
			if (config.evalMode && !EVAL_MODE_CORE_MODULES.has(module.name)) {
				this.logger.debug(`Module '${module.name}' skipped (evalMode)`, {
					sessionName: config.sessionName,
				});
				continue;
			}

			// Lite profile: skip planning/onboarding-only modules outright.
			if (profile === 'lite' && LITE_PROFILE_DROPPED_MODULES.has(module.name)) {
				this.logger.debug(`Module '${module.name}' skipped (profile=lite)`, {
					sessionName: config.sessionName,
				});
				continue;
			}

			if (!module.shouldInclude(config)) {
				this.logger.debug(`Module '${module.name}' skipped (shouldInclude=false)`, {
					sessionName: config.sessionName,
				});
				continue;
			}

			try {
				let content = await module.build(config);
				if (profile === 'lite' && content && LITE_PROFILE_SUMMARISED_MODULES.has(module.name)) {
					content = this.summariseToOneLine(content);
				}
				if (content && content.trim()) {
					const tokens = estimateTokens(content);
					built.push({
						name: module.name,
						content: content.trim(),
						estimatedTokens: tokens,
						compactable: module.compactable,
						priority: module.priority,
					});
				}
			} catch (error) {
				this.logger.error(`Module '${module.name}' failed to build`, {
					sessionName: config.sessionName,
					error: error instanceof Error ? error.message : String(error),
				});
				if (!module.compactable) {
					throw error;
				}
			}
		}

		// Phase 2: Enforce token budget via 2-stage truncation
		let totalTokens = built.reduce((sum, r) => sum + r.estimatedTokens, 0);

		if (totalTokens > this.totalTokenBudget) {
			// Get compactable modules sorted by priority descending (lowest priority first to trim)
			const compactableIndices = built
				.map((r, i) => ({ ...r, index: i }))
				.filter((r) => r.compactable)
				.sort((a, b) => b.priority - a.priority);

			// Stage 1: Trim to 50% of content (lowest priority first)
			for (const item of compactableIndices) {
				if (totalTokens <= this.totalTokenBudget) break;

				const original = built[item.index];
				const trimmedContent = this.trimContent(original.content, TRIM_FRACTION);
				const trimmedTokens = estimateTokens(trimmedContent);
				const savings = original.estimatedTokens - trimmedTokens;

				if (savings > 0) {
					totalTokens -= savings;
					built[item.index] = {
						...original,
						content: trimmedContent,
						estimatedTokens: trimmedTokens,
					};
					truncated.push({
						name: original.name,
						originalTokens: original.estimatedTokens,
						finalTokens: trimmedTokens,
						action: 'trimmed',
					});

					this.logger.info(`Module '${original.name}' trimmed to 50%`, {
						sessionName: config.sessionName,
						originalTokens: original.estimatedTokens,
						trimmedTokens,
						totalTokens,
					});
				}
			}

			// Stage 2: Remove entirely (lowest priority first)
			if (totalTokens > this.totalTokenBudget) {
				// Re-get compactable indices (some may have been trimmed)
				const removable = built
					.map((r, i) => ({ ...r, index: i }))
					.filter((r) => r.compactable)
					.sort((a, b) => b.priority - a.priority);

				for (const item of removable) {
					if (totalTokens <= this.totalTokenBudget) break;

					const original = built[item.index];
					totalTokens -= original.estimatedTokens;

					// Check if already in truncated list (was trimmed in stage 1)
					const existingTruncIdx = truncated.findIndex((t) => t.name === original.name);
					if (existingTruncIdx >= 0) {
						truncated[existingTruncIdx].finalTokens = 0;
						truncated[existingTruncIdx].action = 'removed';
					} else {
						truncated.push({
							name: original.name,
							originalTokens: original.estimatedTokens,
							finalTokens: 0,
							action: 'removed',
						});
					}

					// Mark for removal by zeroing content
					built[item.index] = { ...original, content: '', estimatedTokens: 0 };

					this.logger.info(`Module '${original.name}' removed (budget)`, {
						sessionName: config.sessionName,
						freedTokens: original.estimatedTokens,
						totalTokens,
					});
				}
			}
		}

		// Filter out removed modules and build final output
		const finalResults = built.filter((r) => r.content.length > 0);
		const finalTotalTokens = finalResults.reduce((sum, r) => sum + r.estimatedTokens, 0);

		const report: AssemblyReport = {
			profile,
			totalTokens: finalTotalTokens,
			moduleBreakdown: finalResults.map((r) => ({
				name: r.name,
				content: r.content,
				estimatedTokens: r.estimatedTokens,
			})),
			truncated,
		};

		this.logger.info('Prompt assembly complete', {
			sessionName: config.sessionName,
			profile,
			moduleCount: finalResults.length,
			totalTokens: finalTotalTokens,
			budget: this.totalTokenBudget,
			truncatedCount: truncated.length,
			modules: finalResults.map((r) => r.name),
		});

		return {
			prompt: finalResults.map((r) => r.content).join(MODULE_SEPARATOR),
			report,
		};
	}

	/**
	 * Assemble modules and return detailed results with per-module metadata.
	 * Convenience wrapper that returns just the report (same as assemble().report).
	 *
	 * @param config - Configuration with all context needed by modules
	 * @returns Assembly details with prompt, modules, and total tokens
	 */
	async assembleWithDetails(config: ModuleConfig): Promise<{
		prompt: string;
		modules: ModuleBuildResult[];
		totalTokens: number;
		truncated: TruncatedModuleInfo[];
	}> {
		const { prompt, report } = await this.assemble(config);
		return {
			prompt,
			modules: report.moduleBreakdown,
			totalTokens: report.totalTokens,
			truncated: report.truncated,
		};
	}

	/**
	 * Collapse a module's markdown to its heading plus the first content
	 * line (used by the `lite` profile for modules that are worth a one-line
	 * reminder but not their full body). Section labels ending in ':' are
	 * skipped so the surviving line is an actual data line.
	 *
	 * @param content - Full module markdown
	 * @returns Heading + first content line, or the trimmed input when it is
	 *   already that short
	 */
	private summariseToOneLine(content: string): string {
		const lines = content
			.split('\n')
			.map((l) => l.trim())
			.filter((l) => l.length > 0);
		if (lines.length <= 2) return lines.join('\n');

		const heading = lines[0].startsWith('#') ? lines[0] : undefined;
		const body = lines.find(
			(l, i) => (heading === undefined || i > 0) && !l.startsWith('#') && !l.endsWith(':')
		);
		return [heading, body].filter((l): l is string => Boolean(l)).join('\n');
	}

	/**
	 * Trim content to a target fraction of its original length.
	 * Trims at line boundaries to avoid cutting mid-sentence.
	 *
	 * @param content - Original content string
	 * @param fraction - Target fraction (e.g., 0.5 for 50%)
	 * @returns Trimmed content
	 */
	private trimContent(content: string, fraction: number): string {
		const targetLength = Math.floor(content.length * fraction);
		if (targetLength >= content.length) return content;

		const lines = content.split('\n');
		let accumulated = 0;
		const kept: string[] = [];

		for (const line of lines) {
			if (accumulated + line.length + 1 > targetLength && kept.length > 0) {
				break;
			}
			kept.push(line);
			accumulated += line.length + 1; // +1 for newline
		}

		return kept.join('\n');
	}
}
