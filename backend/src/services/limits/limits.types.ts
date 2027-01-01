/**
 * Types of the Limits view: what each login has left.
 *
 * @module services/limits/limits.types
 */

/** One limit window with the vendor's own figure. */
export interface LimitMeter {
	id: 'five_hour' | 'seven_day';
	/** The group of models the window counts, when the vendor counts groups apart (Antigravity) */
	label?: string;
	/** 0-100, as the vendor reports it */
	usedPercent: number;
	/** ISO time the window resets */
	resetsAt: string;
}

/** The vendor's figures for one login, and when they were read. */
export interface LimitReading {
	/** ISO time of the reading */
	at: string;
	/** Windows still running; empty when every window has reset since */
	meters: LimitMeter[];
}

/** What Crewly counted its agents spending on a pay-per-use login this month. */
export interface LimitSpend {
	/** Estimated USD since the month started (local time) */
	monthUsd: number;
	/** The owner's monthly limit, when they typed one */
	limitUsd?: number;
	/** ISO time the month ends */
	resetsAt: string;
}

/** Whether a login can be used right now. */
export type LimitState = 'working' | 'out' | 'signed_out' | 'not_set_up';

/** One login (a subscription or an API key) of a runtime. */
export interface LimitLogin {
	/** Runtime target (`claude-code`, `claude-code@work`, `antigravity-cli@api`) */
	target: string;
	/** Account name; '' for the runtime's default login */
	name: string;
	/** `local`: a model on this computer (Ollama): no account, no bill */
	kind: 'subscription' | 'api_key' | 'local';
	/** Plan as the vendor names it, when known */
	plan?: string;
	/** Place in the order agents of this runtime use (1 = first) */
	position: number;
	state: LimitState;
	/** `out`: ISO time it comes back, when the vendor said */
	until?: string;
	/** `out` because it reached the owner's own monthly limit, not the vendor's */
	byLimit?: boolean;
	/** `not_set_up`: why, in words */
	reason?: string;
	/** Running agents on this login now */
	agents: number;
	/** The vendor's figures; absent when the vendor gives none or nothing was read yet */
	reading?: LimitReading;
	/** Another login of this runtime, earlier in the order, that is signed in to the same account: the two share one allowance */
	sameAs?: string;
	/** Pay-per-use logins: what Crewly counted */
	spend?: LimitSpend;
}

/** The logins of one runtime, in the order its agents use them. */
export interface LimitGroup {
	runtime: string;
	label: string;
	logins: LimitLogin[];
}

/** The whole view. */
export interface LimitsView {
	/** ISO time the view was built */
	checkedAt: string;
	groups: LimitGroup[];
}
