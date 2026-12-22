/**
 * Installs the one install check every third-party installer asks.
 *
 * @module services/install-precheck/install-precheck.wiring
 */

import * as path from 'path';
import { getCrewlyHomePath } from '../core/crewly-home.utils.js';
import { DecisionService } from '../decisions/decision.service.js';
import { getMessageQueueInstance } from '../messaging/index.js';
import { InstallPrecheckService, PRECHECK_HOLD_DIR, type PrecheckDecisionApi } from './install-precheck.service.js';
import { PrecheckStore } from './precheck.store.js';

let service: InstallPrecheckService | null = null;
let decisionApi: PrecheckDecisionApi | null = null;

/**
 * Where content waits for the owner.
 *
 * @param crewlyHome - Crewly home (default: this process's)
 * @returns Absolute path of the holding root
 */
export function precheckHoldRoot(crewlyHome: string = getCrewlyHomePath()): string {
	return path.join(crewlyHome, PRECHECK_HOLD_DIR);
}

/**
 * The install check. Before the server gives it the decision cards (or in a
 * process that never does) it still checks and holds; it just cannot ask, so
 * nothing third-party is installed for lack of wiring.
 *
 * @returns The service
 */
export function getInstallPrecheck(): InstallPrecheckService {
	if (!service) {
		service = new InstallPrecheckService({
			store: PrecheckStore.inHome(getCrewlyHomePath()),
			decisions: () => decisionApi,
			enqueue: () => {
				const queue = getMessageQueueInstance();
				return queue ? (input) => void queue.enqueue(input) : null;
			},
		});
	}
	return service;
}

/**
 * Give the check the decision cards and subscribe it to their answers.
 *
 * @param decisions - Decision service
 * @returns The service
 */
export function startInstallPrecheck(decisions: PrecheckDecisionApi): InstallPrecheckService {
	decisionApi = decisions;
	const svc = getInstallPrecheck();
	DecisionService.registerKindHandler('skill_install', svc);
	// Content downloaded but never carded (a crash in between) is dropped.
	void svc.sweep(precheckHoldRoot()).catch(() => undefined);
	return svc;
}

/** Forget the installed service (tests). */
export function resetInstallPrecheck(): void {
	service = null;
	decisionApi = null;
}
