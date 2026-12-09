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

/**
 * Scan every text file of a skill folder.
 *
 * @param dir - Skill folder
 * @returns Findings (secrets first), capped
 */
export async function scanSkillDir(dir: string): Promise<SkillScanFinding[]> {
	const out: SkillScanFinding[] = [];
	const walk = async (sub: string, depth: number): Promise<void> => {
		const entries = await fs.readdir(path.join(dir, sub), { withFileTypes: true }).catch(() => []);
		for (const e of entries) {
			const rel = sub ? `${sub}/${e.name}` : e.name;
			if (e.isDirectory()) {
				if (depth < 6 && e.name !== 'node_modules' && e.name !== '.git') await walk(rel, depth + 1);
				continue;
			}
			if (!e.isFile()) continue;
			const full = path.join(dir, rel);
			const st = await fs.stat(full).catch(() => null);
			if (!st || st.size > MAX_SCAN_BYTES) continue;
			const buf = await fs.readFile(full).catch(() => null);
			if (!buf || buf.subarray(0, 4096).includes(0)) continue; // binary
			out.push(...scanSkillText(rel, buf.toString('utf-8')));
		}
	};
	await walk('', 0);
	return out.sort((a, b) => (a.kind === b.kind ? 0 : a.kind === 'secret' ? -1 : 1)).slice(0, MAX_FINDINGS);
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
