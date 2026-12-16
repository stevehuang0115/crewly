/**
 * Installs the one auto-run gate every launch path asks.
 *
 * specs/2026-12-16-autorun-precheck.md
 *
 * @module services/autorun/autorun.wiring
 */

import { getCrewlyHomePath } from '../core/crewly-home.utils.js';
import { LoggerService } from '../core/logger.service.js';
import { DecisionService } from '../decisions/decision.service.js';
import { AutorunApprovalStore } from './autorun-approval.store.js';
import { AutorunGateService, type AutorunDecisionApi, type AutorunGateDeps } from './autorun-gate.service.js';

/** Composition-root hooks. */
export interface AutorunWiringInput {
	crewlyHome: string;
	decisions: AutorunDecisionApi;
	resume: NonNullable<AutorunGateDeps['resume']>;
}

let gate: AutorunGateService | null = null;

/**
 * Build the gate, install it and subscribe it to decision cards.
 *
 * @param input - Composition-root hooks
 * @returns The gate
 */
export function startAutorunGate(input: AutorunWiringInput): AutorunGateService {
	gate = new AutorunGateService({ store: AutorunApprovalStore.inHome(input.crewlyHome), decisions: () => input.decisions, resume: input.resume });
	DecisionService.registerKindHandler('autorun_command', gate);
	// Agents held before this ran have no card yet.
	void gate.postWaiting().catch(() => undefined);
	return gate;
}

/**
 * The installed gate. Before the server installs one (or in a process that
 * never does) this is a gate that holds what is not allowed and cannot ask:
 * a launch is never let through for lack of wiring.
 *
 * @returns The gate
 */
export function getAutorunGate(): AutorunGateService {
	return gate ?? new AutorunGateService({ store: AutorunApprovalStore.inHome(getCrewlyHomePath()), decisions: () => null });
}

/** Forget the installed gate (tests). */
export function resetAutorunGate(): void {
	gate = null;
}

/**
 * The folders a running agent may be given besides its own project. A runtime
 * can load a folder's auto-run config once it joins the workspace, so a folder
 * with commands the owner has not approved is left out. Its own agents post the
 * card when they start; once approved it is added at the next launch.
 *
 * @param dirs - Folders about to be added to a runtime's workspace
 * @returns The ones with nothing waiting for the owner
 */
export function clearedDirs(dirs: string[]): string[] {
	const autorun = getAutorunGate();
	return dirs.filter((dir) => {
		if (autorun.isClear(dir)) return true;
		LoggerService.getInstance()
			.createComponentLogger('AutorunGate')
			.warn('Folder not added to the agent workspace: unapproved auto-run commands', { dir });
		return false;
	});
}
