/**
 * An agent asks the owner to take the browser.
 *
 * The agent is stuck on something only the owner can do in the page: a
 * login, a code sent to their phone, a captcha. It says so once, with
 * `remote-browser -a ask-owner`, and Crewly posts the ask where the agent's
 * work is being discussed, with a link that opens that browser in the portal
 * and takes control on arrival. Before this the agent had to remember to
 * paste a link, and the owner had to find the button after opening it.
 *
 * The link is not a credential: the portal still needs the owner signed in
 * and paired with this machine.
 *
 * @module services/browser/browser-owner-ask
 */

import { BROWSER_OWNER_ASK_CONSTANTS } from '../../constants.js';

/** Han characters: the owner reads Chinese. */
const HAN = /[\u3400-\u9fff]/;

/**
 * Tidy what the agent said it needs: one line, bounded.
 *
 * @param raw - The reason as sent
 * @returns The reason, or null when there is none
 */
export function cleanOwnerAskReason(raw: unknown): string | null {
	if (typeof raw !== 'string') return null;
	const one = raw.replace(/\s+/g, ' ').trim();
	if (!one) return null;
	return one.length > BROWSER_OWNER_ASK_CONSTANTS.REASON_MAX ? `${one.slice(0, BROWSER_OWNER_ASK_CONSTANTS.REASON_MAX - 1)}…` : one;
}

/**
 * The link that opens an agent's browser in the portal and takes control.
 *
 * @param agentSession - The agent's session (the browser session's id)
 * @param machine - This computer's relay queue, when it has one: the portal opens the browser on this computer, whichever one the owner used last
 * @returns The URL
 */
export function ownerAskLink(agentSession: string, machine?: string | null): string {
	const on = machine && /^[A-Za-z0-9_-]{1,128}$/.test(machine) ? `&machine=${machine}` : '';
	return `${BROWSER_OWNER_ASK_CONSTANTS.PORTAL_URL}?session=${encodeURIComponent(agentSession)}${on}&take=1`;
}

/**
 * The message posted for the owner: the agent's reason, then the link.
 * The link's words follow the language of the reason.
 *
 * @param reason - What the agent needs the owner for (already cleaned)
 * @param agentSession - The agent's session
 * @param machine - This computer's relay queue, when it has one
 * @returns Markdown text
 */
export function ownerAskMessage(reason: string, agentSession: string, machine?: string | null): string {
	const label = HAN.test(reason) ? '打开浏览器并接管' : 'Open the browser and take over';
	return `${reason}\n\n[${label}](${ownerAskLink(agentSession, machine)})`;
}
