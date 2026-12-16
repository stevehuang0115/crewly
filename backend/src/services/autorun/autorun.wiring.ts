/**
 * Installs the one auto-run gate every launch path asks.
 *
 * specs/2026-12-16-autorun-precheck.md
 *
 * @module services/autorun/autorun.wiring
 */

import { getCrewlyHomePath } from '../core/crewly-home.utils.js';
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
