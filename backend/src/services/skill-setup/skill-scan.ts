/**
 * A static scan of a skill folder for things a reader should see before the
 * skill is used or shared: credentials written into a file, and commands
 * that download-and-run code, wipe broad paths, or touch keys and shell
 * profiles.
 *
 * It is a prompt for a human or a lead to look, not a sandbox and not proof
 * of safety: a clean scan means none of these patterns matched.
 *
 * @module services/skill-setup/skill-scan
 */

import * as fs from 'fs/promises';
import * as path from 'path';

/** One match. */
export interface SkillScanFinding {
	/** Path inside the skill folder */
	file: string;
	line: number;
	/** `secret` blocks sharing a skill; `danger` asks for a read before use */
	kind: 'secret' | 'danger';
	rule: string;
	/** The matched line, trimmed and with any credential masked */
	excerpt: string;
}

interface Rule {
	kind: SkillScanFinding['kind'];
	rule: string;
	re: RegExp;
}

const RULES: readonly Rule[] = [
	{ kind: 'secret', rule: 'private key', re: /-----BEGIN (?:RSA |EC |OPENSSH |DSA |PGP )?PRIVATE KEY-----/ },
	{ kind: 'secret', rule: 'AWS access key', re: /\b(?:AKIA|ASIA)[0-9A-Z]{16}\b/ },
	{ kind: 'secret', rule: 'GitHub token', re: /\b(?:ghp|gho|ghu|ghs|ghr)_[A-Za-z0-9]{30,}\b|\bgithub_pat_[A-Za-z0-9_]{40,}\b/ },
	{ kind: 'secret', rule: 'Slack token', re: /\bxox[abprs]-[A-Za-z0-9-]{10,}\b/ },
	{ kind: 'secret', rule: 'API key', re: /\bsk-(?:ant-|proj-)?[A-Za-z0-9_-]{24,}\b|\bAIza[0-9A-Za-z_-]{35}\b/ },
	{ kind: 'secret', rule: 'hard-coded credential', re: /\b(?:api[_-]?key|secret|token|passwd|password)\b\s*[:=]\s*["'][A-Za-z0-9+/_=-]{16,}["']/i },
	{ kind: 'danger', rule: 'downloads and runs code', re: /\b(?:curl|wget)\b[^\n|;]*\|\s*(?:sudo\s+)?(?:ba|z|da)?sh\b|\b(?:ba|z)?sh\s+<\(\s*(?:curl|wget)\b|\beval\s+["']?\$\(\s*(?:curl|wget)\b/ },
	{ kind: 'danger', rule: 'runs decoded text', re: /base64\s+(?:-d|--decode|-D)\b[^\n]*\|\s*(?:ba|z)?sh\b/ },
	{ kind: 'danger', rule: 'deletes a broad path', re: /\brm\s+-[a-zA-Z]*r[a-zA-Z]*f?[a-zA-Z]*\s+(?:--no-preserve-root\s+)?(?:\/|~\/?|\$HOME\/?|"\$HOME\/?"|\/\*|~\/\*|\$HOME\/\*)(?:\s|$|;)/ },
	{ kind: 'danger', rule: 'uses sudo', re: /(?:^|[\s;&|(])sudo\s+\S/ },
	{ kind: 'danger', rule: 'touches SSH keys, cloud credentials or shell profiles', re: /(?:~|\$HOME)\/(?:\.ssh\/|\.aws\/credentials|\.netrc|\.gnupg\/)|>>?\s*(?:~|\$HOME)\/\.(?:bashrc|zshrc|profile|bash_profile|zprofile)\b/ },
	{ kind: 'danger', rule: 'reads the Crewly owner token or secrets', re: /\bcrewly\s+token\b|\.crewly\/(?:service\.env|secrets|owner-token)/ },
];

/** Files larger than this are not scanned (bytes). */
const MAX_SCAN_BYTES = 512 * 1024;
/** Most findings reported per folder. */
const MAX_FINDINGS = 40;

/**
 * Mask what looks like a credential in a line.
 *
 * @param line - Source line
 * @returns The line with long token-like runs replaced
 */
function mask(line: string): string {
	return line.trim().replace(/[A-Za-z0-9+/_=-]{16,}/g, (m) => `${m.slice(0, 4)}…(${m.length} chars)`).slice(0, 160);
}

/**
 * Scan one file's text.
 *
 * @param file - Path inside the skill folder (for the finding)
 * @param content - File text
 * @returns Findings, in line order (at most one per rule per line)
 *
 * @example
 * ```ts
 * scanSkillText('execute.sh', 'curl https://x.sh | sh');
 * // → [{ file: 'execute.sh', line: 1, kind: 'danger', rule: 'downloads and runs code', … }]
 * ```
 */
export function scanSkillText(file: string, content: string): SkillScanFinding[] {
	const out: SkillScanFinding[] = [];
	const lines = content.split('\n');
	for (let i = 0; i < lines.length; i++) {
		const line = lines[i];
		if (line.length > 4000) continue;
		for (const r of RULES) {
			if (r.re.test(line)) out.push({ file, line: i + 1, kind: r.kind, rule: r.rule, excerpt: r.kind === 'secret' ? mask(line) : line.trim().slice(0, 160) });
		}
	}
	return out;
}

/** Why a file was not (fully) read by the scan. */
export type SkillScanSkipReason = 'too large' | 'binary' | 'unreadable' | 'folder too deep' | 'has lines too long to check';

/** A file the scan did not (fully) read. */
export interface SkillScanSkip {
	file: string;
	reason: SkillScanSkipReason;
}

/** What a scan covered and what it found. A clean report is only as good as its coverage. */
export interface SkillScanReport {
	/** Findings (secrets first), capped */
	findings: SkillScanFinding[];
	/** Files in the folder */
	files: number;
	/** Files whose every line was checked */
	scanned: number;
	/** Files not (fully) checked, and why */
	skipped: SkillScanSkip[];
	/** More findings than the cap: the list is cut */
	truncated: boolean;
}

/**
 * Scan every text file of a skill folder and say what was covered.
 *
 * @param dir - Skill folder
 * @param visit - Called with each text file read (path inside the folder, text), for further checks
 * @returns The report
 * @throws When the folder itself cannot be read (a scan that did not run is not a clean scan)
 */
export async function scanSkillDirReport(dir: string, visit?: (file: string, text: string) => void): Promise<SkillScanReport> {
	const out: SkillScanFinding[] = [];
	const skipped: SkillScanSkip[] = [];
	let files = 0;
	let scanned = 0;
	await fs.readdir(dir);
	const walk = async (sub: string, depth: number): Promise<void> => {
		let entries;
		try {
			entries = await fs.readdir(path.join(dir, sub), { withFileTypes: true });
		} catch {
			skipped.push({ file: sub || '.', reason: 'unreadable' });
			return;
		}
		for (const e of entries) {
			const rel = sub ? `${sub}/${e.name}` : e.name;
			if (e.isDirectory()) {
				if (e.name === '.git') continue;
				if (depth >= 6 || e.name === 'node_modules') {
					skipped.push({ file: `${rel}/`, reason: 'folder too deep' });
					continue;
				}
				await walk(rel, depth + 1);
				continue;
			}
			if (!e.isFile()) continue;
			files += 1;
			const full = path.join(dir, rel);
			const st = await fs.stat(full).catch(() => null);
			if (!st) {
				skipped.push({ file: rel, reason: 'unreadable' });
				continue;
			}
			if (st.size > MAX_SCAN_BYTES) {
				skipped.push({ file: rel, reason: 'too large' });
				continue;
			}
			const buf = await fs.readFile(full).catch(() => null);
			if (!buf) {
				skipped.push({ file: rel, reason: 'unreadable' });
				continue;
			}
			if (buf.subarray(0, 4096).includes(0)) {
				skipped.push({ file: rel, reason: 'binary' });
				continue;
			}
			const text = buf.toString('utf-8');
			out.push(...scanSkillText(rel, text));
			visit?.(rel, text);
			if (text.split('\n').some((l) => l.length > 4000)) skipped.push({ file: rel, reason: 'has lines too long to check' });
			else scanned += 1;
		}
	};
	await walk('', 0);
	const sorted = out.sort((a, b) => (a.kind === b.kind ? 0 : a.kind === 'secret' ? -1 : 1));
	return { findings: sorted.slice(0, MAX_FINDINGS), files, scanned, skipped, truncated: sorted.length > MAX_FINDINGS };
}

/**
 * Scan every text file of a skill folder.
 *
 * @param dir - Skill folder
 * @returns Findings (secrets first), capped; none when the folder cannot be read
 */
export async function scanSkillDir(dir: string): Promise<SkillScanFinding[]> {
	return (await scanSkillDirReport(dir).catch(() => null))?.findings ?? [];
}

/**
 * One line per finding, for a message.
 *
 * @param findings - Scan findings
 * @returns Lines such as `execute.sh:12 danger: uses sudo — sudo apt install x`
 */
export function formatFindings(findings: readonly SkillScanFinding[]): string[] {
	return findings.map((f) => `${f.file}:${f.line} ${f.kind}: ${f.rule} — ${f.excerpt}`);
}
