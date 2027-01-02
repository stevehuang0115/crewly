/**
 * The product's name, in one place.
 *
 * Every string the product writes is written with the first name, "Crewly".
 * When the product changes its name, {@link DEFAULT_BRAND} is the one value
 * that changes: text the product itself writes is passed through
 * {@link brandText} where it leaves (a Slack line, a help screen), so nothing
 * has to be edited string by string.
 *
 * Only what the product writes is passed through. What a person or an agent
 * wrote is theirs and is never rewritten.
 *
 * Only names people read change. Commands (`crewly start`), folders
 * (`~/.crewly`) and addresses (crewlyai.com) are written in lower case and are
 * left as they are: those keep working under the old spelling.
 *
 * The web app holds the same rules in its `src/lib/brand.ts`.
 *
 * @module config/brand
 */

/** A name the product can go by. */
export type BrandId = 'crewly' | 'forone';

/** What a brand is called. */
export interface Brand {
	/** The product's name */
	name: string;
	/** The command people type */
	command: string;
	/** Names of its parts, by the name they have under the first brand */
	parts: Readonly<Record<string, string>>;
}

/** The names the strings are written with. */
const FIRST: Brand = { name: 'Crewly', command: 'crewly', parts: {} };

/** Every brand. */
export const BRANDS: Readonly<Record<BrandId, Brand>> = {
	crewly: FIRST,
	forone: {
		name: 'ForOne OS',
		command: 'for1',
		parts: {
			'Crewly Cloud': 'ForOne Cloud',
			'Crewly Pro': 'ForOne Pro',
			'Crewly Agent': 'ForOne Agent',
			'Crewly Community': 'ForOne Community',
			'CrewlyAI Cloud': 'ForOne Cloud',
			CrewlyAI: 'ForOne',
		},
	},
};

/** The name in use when nothing says otherwise. Changing this one value is the switch. */
export const DEFAULT_BRAND: BrandId = 'crewly';

/** Environment variable that shows another brand on one machine, to look at it before the switch. */
export const BRAND_ENV = 'CREWLY_BRAND';

/**
 * The brand in use on this machine.
 *
 * @param env - The environment to read (default: this process's)
 * @returns The brand named by {@link BRAND_ENV} when it is one, else the default
 */
export function activeBrand(env: Record<string, string | undefined> = process.env): BrandId {
	const asked = (env[BRAND_ENV] ?? '').trim().toLowerCase();
	return Object.prototype.hasOwnProperty.call(BRANDS, asked) ? (asked as BrandId) : DEFAULT_BRAND;
}

/**
 * One string the product wrote, under a brand.
 *
 * @param text - The string as written
 * @param brand - The brand to show (default: the one in use)
 * @returns The string with the product's names replaced
 */
export function brandText(text: string, brand: BrandId = activeBrand()): string {
	if (brand === 'crewly' || !text.includes(FIRST.name)) return text;
	const to = BRANDS[brand];
	let out = text;
	// Parts first: "Crewly Cloud" must not become "<new name> Cloud".
	for (const [from, name] of Object.entries(to.parts)) out = out.split(from).join(name);
	// A name inside an identifier (the `X-Crewly-Token` header, the `@Crewly` Slack handle) is not text: it stays.
	return out.replace(/(?<![\w@-])Crewly(?!-[A-Z])\b/g, to.name);
}

/**
 * A template the product wrote, under the brand in use.
 *
 * Only the written parts are renamed; whatever is put in with `${…}` (a team's
 * name, a person's words, a path) passes through as it is.
 *
 * @example
 * ```ts
 * brand`Crewly could not reach ${teamName}`;
 * ```
 *
 * @param written - The template's written parts
 * @param values - The values put in between them
 * @returns The text, with the product's names replaced in the written parts only
 */
export function brand(written: TemplateStringsArray, ...values: unknown[]): string {
	const to = activeBrand();
	let out = '';
	written.forEach((part, i) => {
		out += brandText(part, to);
		if (i < values.length) out += String(values[i]);
	});
	return out;
}

/**
 * The product's name under a brand.
 *
 * @param brand - The brand to show (default: the one in use)
 * @returns Its name
 */
export function productName(brand: BrandId = activeBrand()): string {
	return BRANDS[brand].name;
}

/**
 * Help text with its example commands spelled the way the person ran the program.
 *
 * Only a command at the start of a quoted example (`` `crewly cloud login` ``)
 * changes; folders and addresses never match.
 *
 * @param text - The text as written, with `crewly` examples
 * @param command - The command name that was typed
 * @returns The text with its examples under that command
 */
export function commandText(text: string, command: string): string {
	if (command === FIRST.command) return text;
	return text.replace(/`crewly(?=[ `])/g, `\`${command}`);
}

/**
 * What an agent must know when the product's name is not its first one.
 *
 * The skills an agent reads, the home folder, the commands and the environment
 * variables keep the first name; an agent told only the new name would take them
 * for another product.
 *
 * @param brand - The brand in use
 * @returns A short section for the agent's starting instructions; empty under the first name
 */
export function formerNameNote(brand: BrandId = activeBrand()): string {
	if (brand === DEFAULT_BRAND) return '';
	const now = BRANDS[brand].name, was = BRANDS[DEFAULT_BRAND].name;
	return `## The product's name\n\n${now} was named ${was} until 2027. They are the same product. Skill documents, the \`~/.crewly\` folder, the \`crewly\` command and \`CREWLY_\` variables still carry the old name and work as written: do not rename them. When you write to a person, call the product ${now}.`;
}

/**
 * Adds {@link formerNameNote} to an agent's starting instructions.
 *
 * @param prompt - The agent's starting instructions
 * @returns The instructions, with the note at the end under a later name
 */
export function withFormerName(prompt: string): string {
	const note = formerNameNote();
	return note ? `${prompt}\n\n${note}` : prompt;
}

/** Where a brand's site, Cloud API and apps are. */
export interface BrandAddresses {
	/** The site and the app */
	site: string;
	/** The Cloud API */
	api: string;
	/** Where published apps are served */
	apps: string;
}

/**
 * Each brand's addresses. Both sets lead to the same services and the same
 * accounts, so a copy that changes name keeps its pairing and its data; the
 * first set stays for copies that have not been updated.
 */
export const BRAND_ADDRESSES: Readonly<Record<BrandId, BrandAddresses>> = {
	crewly: { site: 'https://crewlyai.com', api: 'https://api.crewlyai.com', apps: 'https://apps.crewlyai.com' },
	forone: { site: 'https://os.for1.ai', api: 'https://api.for1.ai', apps: 'https://apps.for1.ai' },
};

/**
 * An address of the product, under a brand.
 *
 * @param url - The address as written, at the first brand's site, API or apps
 * @param brand - The brand to show (default: the one in use)
 * @returns The same path at that brand's address; any other address unchanged
 *
 * @example
 * brandUrl('https://crewlyai.com/pricing', 'forone') // → 'https://os.for1.ai/pricing'
 * brandUrl('https://api.crewlyai.com/v1', 'forone') // → 'https://api.for1.ai/v1'
 */
export function brandUrl(url: string, brand: BrandId = activeBrand()): string {
	if (brand === DEFAULT_BRAND) return url;
	const first = BRAND_ADDRESSES[DEFAULT_BRAND];
	for (const key of ['api', 'apps', 'site'] as const) {
		const from = first[key];
		if (url === from || url.startsWith(`${from}/`) || url.startsWith(`${from}?`)) return `${BRAND_ADDRESSES[brand][key]}${url.slice(from.length)}`;
	}
	return url;
}
