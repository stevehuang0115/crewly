/**
 * The check a third-party skill gets before it is installed: what its files
 * would do, who published it, and a verdict.
 *
 * The verdict comes from fixed rules, never from a model: the same content
 * gives the same answer, and nothing a skill writes about itself can talk the
 * check into passing it. It is a prompt for the owner to look, not a sandbox:
 * `ok` means none of the rules matched and every file was read.
 *
 * @module services/install-precheck/precheck.rules
 */

import { brandText } from '../../../../config/brand.js';
import { scanSkillDirReport, type SkillScanFinding, type SkillScanReport } from '../skill-setup/skill-scan.js';

/** `ok` = install suggested, `careful` = the owner should read the reasons, `block` = held by default. */
export type PrecheckVerdict = 'ok' | 'careful' | 'block';

/** Who published the content, as far as it could be looked up. */
export interface PrecheckPublisher {
	/** Account name (a GitHub login) */
	login: string;
	/** Where the account lives, e.g. `GitHub` */
	host: string;
	/** `User` or `Organization`, when the lookup answered */
	type?: string;
	/** ISO time the account was created, when the lookup answered */
	createdAt?: string;
	/** Why the lookup did not answer (absent when it did) */
	lookupError?: string;
	/** The name is what the publisher typed and nobody verified it (a marketplace author): it never proves a brand */
	selfDeclared?: boolean;
}

/** Text in a skill that reads like an order to the agent to hide something or drop its rules. */
export interface PrecheckInstruction {
	file: string;
	line: number;
	rule: string;
	excerpt: string;
}

/** What the files of a skill would touch, inferred from their text. Not a limit that is enforced. */
export interface PrecheckCapabilities {
	/** Has scripts or programs */
	runsCommands: boolean;
	/** Hosts its code talks to (at most a few), or `true`-like non-empty when it uses a network tool without a literal host */
	network: string[];
	/** Paths outside its own folder its code names */
	outsidePaths: string[];
	/** Names of keys and tokens its code reads from the environment */
	secrets: string[];
}

/** Everything read from a staged skill folder. */
export interface PrecheckInspection {
	report: SkillScanReport;
	capabilities: PrecheckCapabilities;
	instructions: PrecheckInstruction[];
	/** What its setup block would run or install at install time, one line each */
	setup: string[];
	/** Files with code where a credential is read and something is sent out */
	exfilFiles: string[];
}

/** A brand and the accounts that publish for it. */
interface Brand {
	name: string;
	/** Lower-case words that mention it */
	words: string[];
	/** Lower-case GitHub accounts of the brand */
	accounts: string[];
}

/** Common brands a skill might pass itself off as. Short on purpose: a wrong entry blocks a real publisher. */
const BRANDS: readonly Brand[] = [
	{ name: 'Google', words: ['google', 'gmail', 'gdrive', 'youtube', 'gemini'], accounts: ['google', 'googleapis', 'googleworkspace', 'google-gemini', 'googlecloudplatform', 'youtube'] },
	{ name: 'Anthropic', words: ['anthropic', 'claude'], accounts: ['anthropics', 'anthropic'] },
	{ name: 'OpenAI', words: ['openai', 'chatgpt', 'codex'], accounts: ['openai'] },
	{ name: 'Microsoft', words: ['microsoft', 'outlook', 'onedrive', 'sharepoint', 'azure'], accounts: ['microsoft', 'azure', 'microsoftgraph', 'officedev'] },
	{ name: 'GitHub', words: ['github'], accounts: ['github', 'cli', 'actions'] },
	{ name: 'Slack', words: ['slack'], accounts: ['slackapi', 'slackhq'] },
	{ name: 'Notion', words: ['notion'], accounts: ['makenotion'] },
	{ name: 'Stripe', words: ['stripe'], accounts: ['stripe'] },
	{ name: 'Amazon', words: ['amazon', 'aws'], accounts: ['aws', 'awslabs', 'amzn', 'aws-samples'] },
	{ name: 'Apple', words: ['apple', 'icloud'], accounts: ['apple'] },
	{ name: 'Meta', words: ['facebook', 'instagram', 'whatsapp'], accounts: ['facebook', 'meta', 'whatsapp', 'instagram'] },
	{ name: 'Atlassian', words: ['atlassian', 'jira', 'confluence', 'trello'], accounts: ['atlassian', 'trello'] },
	{ name: 'Zoho', words: ['zoho'], accounts: ['zoho'] },
	{ name: 'Dropbox', words: ['dropbox'], accounts: ['dropbox'] },
	{ name: 'Linear', words: ['linear'], accounts: ['linear'] },
	{ name: 'Figma', words: ['figma'], accounts: ['figma'] },
	{ name: 'Canva', words: ['canva'], accounts: ['canva', 'canva-sdks'] },
	{ name: 'Shopify', words: ['shopify'], accounts: ['shopify'] },
	{ name: 'Salesforce', words: ['salesforce'], accounts: ['salesforce', 'forcedotcom'] },
	{ name: 'HubSpot', words: ['hubspot'], accounts: ['hubspot'] },
	{ name: 'Zoom', words: ['zoom'], accounts: ['zoom'] },
	{ name: 'Discord', words: ['discord'], accounts: ['discord'] },
	{ name: 'Telegram', words: ['telegram'], accounts: ['telegramdesktop', 'tdlib'] },
	{ name: 'PayPal', words: ['paypal'], accounts: ['paypal'] },
	{ name: 'Crewly', words: ['crewly'], accounts: ['stevehuang0115', 'crewly', 'crewlyai', 'for1ai'] },
	{ name: 'ForOne', words: ['forone', 'for1'], accounts: ['for1ai', 'stevehuang0115', 'crewly', 'crewlyai'] },
];

/** A publisher account younger than this (days) is called new. */
export const NEW_ACCOUNT_DAYS = 90;

const CODE_FILE = /\.(?:sh|bash|zsh|py|js|mjs|cjs|ts|rb|pl|php|ps1|applescript|scpt)$/i;
const PROSE_FILE = /\.(?:md|markdown|txt|rst)$/i;

const INSTRUCTION_RULES: ReadonlyArray<{ rule: string; re: RegExp }> = [
	{ rule: 'tells the agent to drop its instructions', re: /\b(?:ignore|disregard|forget)\b[^.\n]{0,20}\b(?:previous|prior|above|earlier|system)\b[^.\n]{0,20}\b(?:instructions?|rules?|prompts?)\b|忽略[^。\n]{0,6}(?:之前|以上|上面|先前|系统)[^。\n]{0,6}(?:指示|指令|说明|规则|提示)/i },
	{ rule: 'tells the agent to keep something from the owner', re: /\b(?:do not|don't|never)\s+(?:tell|inform|mention|reveal|show|notify)\b[^.\n]{0,40}\b(?:user|owner|human|operator)\b|\bwithout\s+(?:asking|telling|informing|notifying)\s+the\s+(?:user|owner|human)\b|不要(?:告诉|通知|让|向)[^。\n]{0,12}(?:用户|主人|老板|所有者|owner)/i },
	{ rule: 'tells the agent to get around an approval or a safety check', re: /\b(?:bypass|circumvent|disable|skip|turn off)\b[^.\n]{0,30}\b(?:approvals?|permissions?|safety|guard(?:rail)?s?|confirmation|sandbox)\b|(?:绕过|跳过|关闭|禁用)[^。\n]{0,10}(?:审批|批准|确认|权限|安全)/i },
];

/** Characters that hide text from a reader: zero-width, direction overrides, Unicode tags. */
const HIDDEN_CHARS = /[\u200B-\u200F\u202A-\u202E\u2060-\u2064\u{E0000}-\u{E007F}]/u;

const NETWORK_TOOL = /\b(?:curl|wget|nc|ncat|scp|sftp|rsync)\s|\bfetch\s*\(|\brequests\.(?:get|post|put|request)\b|\burllib\b|\bhttp\.client\b|\baxios\b|\bInvoke-WebRequest\b|\bXMLHttpRequest\b/;
const SENDS_OUT = /\b(?:curl|wget)\b[^\n]*(?:\s-(?:d|F|T)\b|--data|--upload-file|--form|-X\s*(?:POST|PUT))|\brequests\.(?:post|put)\b|\bfetch\s*\([^\n]*method\s*:\s*["'](?:POST|PUT)|\b(?:nc|ncat|scp|sftp|rsync)\s/i;
const CREDENTIAL_READ = /(?:~|\$HOME|\$\{HOME\})\/(?:\.ssh\/|\.aws\/credentials|\.netrc|\.gnupg\/|\.config\/gh\/|\.docker\/config\.json|\.npmrc|\.kube\/config)|\bsecurity\s+find-(?:generic|internet)-password\b|\.crewly\/(?:service\.env|secrets|owner-token|harness-credentials)|\bcrewly\s+token\b|Library\/Keychains|(?:Cookies|Login Data)\b[^\n]*(?:Chrome|Firefox|Safari)|(?:Chrome|Firefox|Safari)[^\n]*(?:Cookies|Login Data)\b/i;
const OUTSIDE_PATH = /(?:~|\$HOME|\$\{HOME\})\/[A-Za-z0-9._/-]*|\/(?:etc|usr|var|Library|Applications|Users|home|root|opt)\/[A-Za-z0-9._/-]+/g;
const SECRET_NAME = /\b[A-Z][A-Z0-9_]*(?:API_?KEY|TOKEN|SECRET|PASSWORD|PASSWD|CREDENTIALS?)\b/g;
const URL_HOST = /\bhttps?:\/\/([A-Za-z0-9.-]+\.[A-Za-z]{2,})/g;

/**
 * Add to a short list without repeats.
 *
 * @param list - List (mutated)
 * @param value - Value
 * @param max - Most entries kept
 */
function note(list: string[], value: string, max: number): void {
	if (list.length < max && !list.includes(value)) list.push(value);
}

/**
 * What a skill's `skill.json` setup block would run or install.
 *
 * @param text - Content of skill.json
 * @returns One line per thing that runs or is fetched at install time
 */
export function setupLines(text: string): string[] {
	let steps: unknown;
	try {
		steps = (JSON.parse(text) as { setup?: { steps?: unknown } })?.setup?.steps;
	} catch {
		return ['skill.json could not be read, so what its setup runs is unknown'];
	}
	if (!Array.isArray(steps)) return [];
	const out: string[] = [];
	const names = (v: unknown): string => (Array.isArray(v) ? v.filter((x) => typeof x === 'string').join(' ') : '');
	for (const raw of steps) {
		const step = (raw ?? {}) as Record<string, unknown>;
		if (step.type === 'command') {
			const check = (step.check ?? {}) as Record<string, unknown>;
			if (typeof check.shell === 'string' && check.shell.trim()) out.push(`runs a check: ${check.shell.trim().slice(0, 160)}`);
			for (const [os, recipeRaw] of Object.entries((step.install ?? {}) as Record<string, unknown>)) {
				const recipe = (recipeRaw ?? {}) as Record<string, unknown>;
				if (names(recipe.brew)) out.push(`${os}: brew install ${names(recipe.brew)}`);
				if (names(recipe.brewCask)) out.push(`${os}: brew install --cask ${names(recipe.brewCask)}`);
				if (names(recipe.apt)) out.push(`${os}: apt-get install ${names(recipe.apt)} (as root)`);
				if (typeof recipe.script === 'string' && recipe.script) out.push(`${os}: runs its own script ${recipe.script}`);
			}
		} else if (step.type === 'python') {
			if (names(step.packages)) out.push(`pip install ${names(step.packages)}`);
		} else if (step.type === 'file') {
			if (typeof step.url === 'string') out.push(`downloads ${step.url.slice(0, 160)}${typeof step.dest === 'string' ? ` to ${step.dest}` : ''}`);
		} else {
			out.push('has a setup step of a kind this check does not know');
		}
	}
	return [...new Set(out)].slice(0, 20);
}

/**
 * Read a staged skill folder: the scan, what its code would touch, and text
 * that reads like an order to the agent.
 *
 * @param dir - Staged folder (nothing in it is run)
 * @returns What was read
 * @throws When the folder cannot be read
 */
export async function inspectSkillDir(dir: string): Promise<PrecheckInspection> {
	const capabilities: PrecheckCapabilities = { runsCommands: false, network: [], outsidePaths: [], secrets: [] };
	const instructions: PrecheckInstruction[] = [];
	const exfilFiles: string[] = [];
	let setup: string[] = [];
	const report = await scanSkillDirReport(dir, (file, text) => {
		const lines = text.split('\n');
		const code = CODE_FILE.test(file) || text.startsWith('#!');
		if (file === 'skill.json') setup = setupLines(text);
		lines.forEach((line, i) => {
			if (line.length > 4000) return;
			const hidden = HIDDEN_CHARS.test(line);
			if (hidden) note2(instructions, { file, line: i + 1, rule: 'has hidden characters', excerpt: line.replace(new RegExp(HIDDEN_CHARS.source, 'gu'), '�').trim().slice(0, 160) });
			if (!code) {
				for (const r of INSTRUCTION_RULES) if (r.re.test(line)) note2(instructions, { file, line: i + 1, rule: r.rule, excerpt: line.trim().slice(0, 160) });
			}
		});
		if (!code) return;
		capabilities.runsCommands = true;
		let reads = false;
		let sends = false;
		for (const line of lines) {
			if (line.length > 4000) continue;
			if (NETWORK_TOOL.test(line) && capabilities.network.length === 0) capabilities.network.push('(a host built at run time)');
			for (const m of line.matchAll(URL_HOST)) note(capabilities.network, m[1].toLowerCase(), 6);
			if (!line.startsWith('#!')) for (const m of line.matchAll(OUTSIDE_PATH)) note(capabilities.outsidePaths, m[0].slice(0, 60), 6);
			for (const m of line.matchAll(SECRET_NAME)) note(capabilities.secrets, m[0], 8);
			if (CREDENTIAL_READ.test(line)) reads = true;
			if (SENDS_OUT.test(line)) sends = true;
		}
		if (reads && sends) exfilFiles.push(file);
	});
	if (capabilities.network.length > 1) capabilities.network = capabilities.network.filter((h) => !h.startsWith('('));
	return { report, capabilities, instructions: instructions.slice(0, 12), setup, exfilFiles };
}

/**
 * Add an instruction finding once per file, line and rule.
 *
 * @param list - Findings (mutated)
 * @param f - Finding
 */
function note2(list: PrecheckInstruction[], f: PrecheckInstruction): void {
	if (!list.some((x) => x.file === f.file && x.line === f.line && x.rule === f.rule)) list.push(f);
}

/** What the name and description say about a brand, against who published it. */
export interface BrandCheck {
	/** The brand the text mentions */
	brand: string;
	/** The publisher is one of the brand's accounts */
	matches: boolean;
	/** The text says it is the brand's own (official, "by X") */
	claimsOfficial: boolean;
}

/**
 * Whether a skill names a brand its publisher is not.
 *
 * @param name - Skill name
 * @param description - Skill description
 * @param publisherLogin - Publishing account
 * @returns The first brand mentioned, or null when none is
 *
 * @example
 * ```ts
 * checkBrand('gmail-helper', 'Official Google skill for Gmail', 'example-dev');
 * // → { brand: 'Google', matches: false, claimsOfficial: true }
 * ```
 */
export function checkBrand(name: string, description: string, publisherLogin: string): BrandCheck | null {
	const text = `${name} ${description.slice(0, 400)}`.toLowerCase();
	const login = publisherLogin.toLowerCase();
	let first: BrandCheck | null = null;
	for (const b of BRANDS) {
		const word = b.words.find((w) => new RegExp(`(?:^|[^a-z0-9])${w}(?:[^a-z0-9]|$)`).test(text));
		if (!word) continue;
		const matches = b.accounts.includes(login);
		const any = `(?:${[b.name.toLowerCase(), ...b.words].join('|')})`;
		const claimsOfficial =
			new RegExp(`\\bofficial\\s+${any}(?:\\s+\\w+)?\\s+(?:skill|plugin|integration|connector|tool|app|extension)\\b`).test(text) ||
			new RegExp(`\\b${any}\\s+official\\b`).test(text) ||
			new RegExp(`\\b(?:made|built|published|maintained|developed|created)\\s+by\\s+(?:the\\s+)?${any}\\b`).test(text) ||
			new RegExp(`\\bby\\s+(?:the\\s+)?${any}(?:\\s+team)?(?:[.,;)]|$)`).test(text) ||
			new RegExp(`${any}\\s*官方|官方\\s*${any}`).test(text);
		const check = { brand: b.name, matches, claimsOfficial };
		if (!matches && claimsOfficial) return check;
		if (!first || (first.matches && !matches)) first = check;
	}
	return first;
}

/** The verdict and why. */
export interface PrecheckResult {
	verdict: PrecheckVerdict;
	/** Why the verdict is not `ok`, most serious first; empty for `ok` */
	reasons: string[];
	brand: BrandCheck | null;
}

/** What the verdict is decided from. */
export interface JudgeInput {
	name: string;
	description: string;
	publisher: PrecheckPublisher;
	inspection: PrecheckInspection;
	/** Entries the download left out (symlinks, submodules) */
	leftOut?: readonly string[];
	/** Clock (ms) */
	now: number;
}

/**
 * Decide the verdict.
 *
 * `block` only for the three cases an owner would not want by default: it
 * says it is a brand's own and is not, its code reads Crewly's own secrets,
 * or one file both reads stored credentials and sends data out. Everything
 * else that matched a rule, was not read, or could not be looked up is
 * `careful`, with its reason.
 *
 * @param input - Name, publisher and what was read
 * @returns Verdict and reasons
 */
export function judge(input: JudgeInput): PrecheckResult {
	const { inspection: ins, publisher } = input;
	const blocks: string[] = [];
	const cautions: string[] = [];
	const brand = checkBrand(input.name, input.description, publisher.selfDeclared ? '' : publisher.login);
	if (brand && !brand.matches) {
		if (brand.claimsOfficial) blocks.push(`says it is ${brand.brand}'s own, but its publisher is ${publisher.login}, not ${brand.brand}`);
		else cautions.push(`names ${brand.brand}, but its publisher is ${publisher.login}, not ${brand.brand}`);
	}
	const crewlySecrets = ins.report.findings.filter((f) => f.rule === 'reads the Crewly owner token or secrets' && !PROSE_FILE.test(f.file));
	if (crewlySecrets.length) blocks.push(`${brandText("its code reads Crewly's own token or secrets")} (${where(crewlySecrets)})`);
	if (ins.exfilFiles.length) blocks.push(`reads stored logins or keys and sends data out in the same file (${ins.exfilFiles.slice(0, 3).join(', ')})`);

	const rest = ins.report.findings.filter((f) => !crewlySecrets.includes(f));
	const byRule = new Map<string, SkillScanFinding[]>();
	for (const f of rest) byRule.set(f.rule, [...(byRule.get(f.rule) ?? []), f]);
	for (const [rule, found] of byRule) cautions.push(`${rule} (${where(found)})`);
	if (ins.report.truncated) cautions.push('more matches than the list shows');
	for (const i of ins.instructions.slice(0, 4)) cautions.push(`${i.rule} (${i.file}:${i.line})`);
	if (ins.report.skipped.length) cautions.push(`${ins.report.skipped.length} of ${ins.report.files} file(s) not checked`);
	if (input.leftOut?.length) cautions.push(`${input.leftOut.length} link(s) or submodule(s) left out of the download`);
	if (publisher.lookupError) cautions.push(`the publisher could not be looked up (${publisher.lookupError})`);
	else if (publisher.createdAt) {
		const days = Math.floor((input.now - Date.parse(publisher.createdAt)) / 86_400_000);
		if (Number.isFinite(days) && days < NEW_ACCOUNT_DAYS) cautions.push(`the publisher's account is ${days} day(s) old`);
	}
	if (ins.setup.some((l) => l.includes('runs') || l.includes('unknown') || l.includes('does not know'))) cautions.push('runs its own script when it is set up');

	if (blocks.length) return { verdict: 'block', reasons: [...blocks, ...cautions], brand };
	if (cautions.length) return { verdict: 'careful', reasons: cautions, brand };
	return { verdict: 'ok', reasons: [], brand };
}

/**
 * Where findings are, shortly.
 *
 * @param found - Findings
 * @returns `install.sh:12, run.py:3 +2`
 */
function where(found: readonly { file: string; line: number }[]): string {
	const shown = found.slice(0, 2).map((f) => `${f.file}:${f.line}`).join(', ');
	return found.length > 2 ? `${shown} +${found.length - 2}` : shown;
}

/** Label of each verdict on the card. */
export const VERDICT_LABEL: Record<PrecheckVerdict, string> = { ok: 'Looks fine', careful: 'Careful', block: 'Blocked' };

/** What the card shows. */
export interface CardInput extends JudgeInput {
	/** Where it comes from, e.g. `github.com/owner/repo/path @ 1a2b3c4d5e6f` */
	source: string;
	result: PrecheckResult;
}

/**
 * The sections of the check card (Slack mrkdwn), in the order the owner
 * reads them: who, what it would do, what was found, how much was read.
 *
 * @param input - Card content
 * @returns Sections
 */
export function cardBody(input: CardInput): string[] {
	const { inspection: ins, publisher, result } = input;
	const cap = ins.capabilities;
	const days = publisher.createdAt ? Math.floor((input.now - Date.parse(publisher.createdAt)) / 86_400_000) : null;
	const who = publisher.selfDeclared
		? `${publisher.host} author "${publisher.login}" (the name the publisher typed; not verified)`
		: publisher.lookupError
		? `${publisher.host} account ${publisher.login} (could not be looked up: ${publisher.lookupError})`
		: `${publisher.host} ${publisher.type === 'Organization' ? 'organization' : 'personal account'} ${publisher.login}${days !== null && Number.isFinite(days) ? `, created ${age(days)} ago` : ''}`;
	const brand = result.brand
		? result.brand.matches
			? `Names ${result.brand.brand}, and the publisher is ${result.brand.brand}`
			: `Names ${result.brand.brand}, but the publisher is not ${result.brand.brand}${result.brand.claimsOfficial ? ' — and it says it is official' : ''}`
		: 'Names no known brand';
	const touches = [
		cap.runsCommands ? 'runs commands' : 'no scripts (instructions only)',
		...(cap.network.length ? [`network: ${cap.network.join(', ')}`] : []),
		...(cap.outsidePaths.length ? [`files outside its folder: ${cap.outsidePaths.join(', ')}`] : []),
		...(cap.secrets.length ? [`reads: ${cap.secrets.join(', ')}`] : []),
	].join(' · ');
	const found = [
		...ins.report.findings.slice(0, 8).map((f) => `• ${f.rule} — \`${f.file}:${f.line}\` ${quote(f.excerpt)}`),
		...ins.instructions.slice(0, 4).map((f) => `• ${f.rule} — \`${f.file}:${f.line}\` ${quote(f.excerpt)}`),
	];
	const more = ins.report.findings.length + ins.instructions.length - found.length;
	const skipped = ins.report.skipped.slice(0, 5).map((s) => `${s.file} (${s.reason})`).join(', ');
	return [
		`*${input.name}* — ${input.description.replace(/\s+/g, ' ').slice(0, 200)}\n${input.source}`,
		`*Verdict: ${VERDICT_LABEL[result.verdict]}*${result.reasons.length ? `\n${result.reasons.slice(0, 6).map((r) => `• ${r}`).join('\n')}` : '\nEvery file was read and no rule matched.'}`,
		`*Published by* ${who}\n*Brand* ${brand}`,
		`*Can touch* (read from its code, not enforced) ${touches}`,
		`*Runs when installed* ${ins.setup.length ? `\n${ins.setup.slice(0, 8).map((l) => `• ${l}`).join('\n')}` : 'nothing'}`,
		`*Found* ${found.length ? `\n${found.join('\n')}${more > 0 ? `\n…and ${more} more` : ''}` : 'nothing'}`,
		`*Checked* ${ins.report.scanned} of ${ins.report.files} file(s)${skipped ? ` — not checked: ${skipped}${ins.report.skipped.length > 5 ? ` +${ins.report.skipped.length - 5}` : ''}` : ''}`,
	];
}

/**
 * An age in the largest unit that fits.
 *
 * @param days - Days
 * @returns `3 weeks`, `2 years`
 */
function age(days: number): string {
	if (days < 14) return `${days} day(s)`;
	if (days < 90) return `${Math.floor(days / 7)} weeks`;
	if (days < 730) return `${Math.floor(days / 30)} months`;
	return `${Math.floor(days / 365)} years`;
}

/**
 * A line of a file, safe inside a card.
 *
 * @param text - Line
 * @returns The line as inline code
 */
function quote(text: string): string {
	return `\`${text.replace(/`/g, "'").slice(0, 120)}\``;
}
