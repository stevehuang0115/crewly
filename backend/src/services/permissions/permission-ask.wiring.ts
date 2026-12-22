/**
 * Starts the permission-ask service with the running backend's pieces.
 *
 * @module services/permissions/permission-ask.wiring
 */

import { DecisionService } from '../decisions/decision.service.js';
import { createSessionCommandHelper, getSessionBackendSync } from '../session/index.js';
import { PermissionGrantStore } from './permission-grants.js';
import { PermissionAskService } from './permission-ask.service.js';

/** What the backend hands over at startup. */
export interface PermissionAskWiring {
	/** CREWLY_HOME */
	crewlyHome: string;
	/** Display name of an agent ("Vera") */
	agentNameOf: (agentSession: string) => Promise<string | undefined>;
}

/**
 * Create the permission-ask service, make it the running one and register
 * it as the handler of `tool_permission` decisions.
 *
 * @param wiring - The backend's pieces
 * @returns The service
 */
export function startPermissionAsks(wiring: PermissionAskWiring): PermissionAskService {
	const service = new PermissionAskService({
		decisions: () => DecisionService.getInstance(),
		grants: PermissionGrantStore.inHome(wiring.crewlyHome),
		captureScreen: (agentSession) => {
			const backend = getSessionBackendSync();
			if (!backend?.sessionExists(agentSession)) return null;
			return createSessionCommandHelper(backend).capturePane(agentSession);
		},
		sendKey: async (agentSession, key) => {
			const backend = getSessionBackendSync();
			if (!backend) throw new Error('no session backend');
			const helper = createSessionCommandHelper(backend);
			if (key === 'enter') await helper.sendEnter(agentSession);
			else await helper.sendEscape(agentSession);
		},
		agentNameOf: wiring.agentNameOf,
	});
	PermissionAskService.setInstance(service);
	DecisionService.registerKindHandler('tool_permission', service);
	return service;
}
