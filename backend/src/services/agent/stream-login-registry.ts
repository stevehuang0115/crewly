/**
 * Which login each stream-json agent process was started on.
 *
 * A stream-json agent (`agy`, `claude -p`) is one long-lived child process,
 * started with one login: Antigravity's Google login, another Antigravity
 * account, the fallback Gemini API key, or a Claude Code API-key account. The
 * runtime fallback moves an agent to another login by starting it again. A
 * start that found the old process still up used to reuse it, so the agent kept
 * running on the login that had run out, and its next "quota reached" was
 * recorded against the login it was supposed to be on (2026-12-21: the Gemini
 * API key was marked out of usage by an error from the Google login).
 *
 * So a running process is reused only when it was started on the login the
 * agent should be on now.
 *
 * @module services/agent/stream-login-registry
 */

import { RUNTIME_TYPES } from '../../constants.js';
import { effectiveAntigravityApiKey, effectiveRuntimeAccount } from '../runtime-fallback/effective-runtime.js';

/** Login key of an Antigravity process on the fallback Gemini API key. */
export const ANTIGRAVITY_API_KEY_LOGIN = '@api';

/**
 * The login an Antigravity agent should run on now.
 *
 * @param sessionName - Agent session
 * @returns `@api` (the fallback Gemini API key), an account name, or '' (the Google login)
 */
export function antigravityStreamLogin(sessionName: string): string {
	if (effectiveAntigravityApiKey(sessionName)) return ANTIGRAVITY_API_KEY_LOGIN;
	return effectiveRuntimeAccount(sessionName, RUNTIME_TYPES.ANTIGRAVITY_CLI) ?? '';
}

/**
 * Remembers the login of each running stream-json process.
 */
export class StreamLoginRegistry {
	private readonly logins = new Map<string, string>();

	/**
	 * A process was started.
	 *
	 * @param sessionName - Agent session
	 * @param login - The login it was started on ('' = the runtime's default)
	 */
	started(sessionName: string, login: string): void {
		this.logins.set(sessionName, login);
	}

	/**
	 * The process is gone.
	 *
	 * @param sessionName - Agent session
	 */
	stopped(sessionName: string): void {
		this.logins.delete(sessionName);
	}

	/**
	 * Whether the running process may serve the agent as it should run now.
	 *
	 * @param sessionName - Agent session
	 * @param wanted - The login the agent should be on
	 * @returns False when it was started on another login (start it again)
	 */
	canReuse(sessionName: string, wanted: string): boolean {
		return (this.logins.get(sessionName) ?? '') === wanted;
	}
}
