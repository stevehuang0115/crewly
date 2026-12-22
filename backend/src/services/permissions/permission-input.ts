/**
 * The part of a tool call the permission-ask service is allowed to see.
 *
 * A tool input can hold file contents, edit text and secrets. Everything
 * here keeps only what a card needs: the command, the file path, or the
 * agent's question and its option labels.
 *
 * @module services/permissions/permission-input
 */

import { createHash } from 'crypto';
import { DECISION_CONSTANTS, PERMISSION_ASK_CONSTANTS } from '../../constants.js';
import { FILE_TOOLS } from './permission-wording.js';

/** A multiple-choice question the agent asked, reduced. */
export interface ReducedQuestion {
	question: string;
	header?: string;
	options: Array<{ label: string; description?: string }>;
	multiSelect?: boolean;
}

/** The one question a card can carry. */
export interface SingleQuestion {
	question: string;
	options: Array<{ label: string; description?: string }>;
}

/**
 * Whether a value is a plain JSON object.
 *
 * @param value - Anything
 * @returns True for `{…}`, false for arrays, null and primitives
 */
export function isPlainObject(value: unknown): value is Record<string, unknown> {
	return typeof value === 'object' && value !== null && !Array.isArray(value);
}

/**
 * Cut a string to a length.
 *
 * @param value - Anything
 * @param max - Longest result
 * @returns The string cut, or undefined for a non-string
 */
function cut(value: unknown, max: number): string | undefined {
	return typeof value === 'string' ? value.slice(0, max) : undefined;
}

/**
 * Reduce the questions of an AskUserQuestion call to their text.
 *
 * @param raw - `tool_input.questions`
 * @returns The questions, text cut; malformed entries are dropped
 */
function reduceQuestions(raw: unknown): ReducedQuestion[] {
	if (!Array.isArray(raw)) return [];
	const max = PERMISSION_ASK_CONSTANTS.MAX_QUESTION_CHARS;
	const out: ReducedQuestion[] = [];
	for (const entry of raw) {
		if (!isPlainObject(entry)) continue;
		const question = cut(entry.question, max);
		if (!question) continue;
		const options: ReducedQuestion['options'] = [];
		for (const option of Array.isArray(entry.options) ? entry.options : []) {
			if (!isPlainObject(option)) continue;
			const label = cut(option.label, max);
			if (!label) continue;
			const description = cut(option.description, max);
			options.push({ label, ...(description ? { description } : {}) });
		}
		const header = cut(entry.header, max);
		out.push({ question, ...(header ? { header } : {}), options, ...(entry.multiSelect === true ? { multiSelect: true } : {}) });
	}
	return out;
}

/**
 * Keep only what a card needs of a tool input.
 *
 * - `Bash` → `{ command }`, cut to {@link PERMISSION_ASK_CONSTANTS.MAX_COMMAND_CHARS}
 * - file tools → `{ file_path }` (a notebook's `notebook_path` is read as the path)
 * - `AskUserQuestion` → `{ questions }`, question and option text cut
 * - anything else → `{}`
 *
 * @param toolName - The tool
 * @param toolInput - Its input as the hook sent it
 * @returns The reduced input
 */
export function reduceToolInput(toolName: string, toolInput: Record<string, unknown>): Record<string, unknown> {
	const C = PERMISSION_ASK_CONSTANTS;
	if (toolName === 'Bash') {
		const command = cut(toolInput.command, C.MAX_COMMAND_CHARS);
		return command === undefined ? {} : { command };
	}
	if (FILE_TOOLS.includes(toolName)) {
		const filePath = cut(toolInput.file_path ?? toolInput.notebook_path, C.MAX_COMMAND_CHARS);
		return filePath === undefined ? {} : { file_path: filePath };
	}
	if (toolName === C.QUESTION_TOOL) return { questions: reduceQuestions(toolInput.questions) };
	return {};
}

/**
 * Serialise a value with its object keys in order, so equal inputs give
 * equal text.
 *
 * @param value - JSON value
 * @returns Canonical JSON
 */
function stableJson(value: unknown): string {
	if (Array.isArray(value)) return `[${value.map(stableJson).join(',')}]`;
	if (isPlainObject(value)) {
		return `{${Object.keys(value)
			.sort()
			.map((k) => `${JSON.stringify(k)}:${stableJson(value[k])}`)
			.join(',')}}`;
	}
	return JSON.stringify(value) ?? 'null';
}

/**
 * What makes two asks the same tool call.
 *
 * @param toolName - The tool
 * @param toolInput - Its reduced input
 * @returns sha256 hex of the tool name and the normalised input
 */
export function fingerprintToolCall(toolName: string, toolInput: Record<string, unknown>): string {
	return createHash('sha256').update(toolName).update('\u0000').update(stableJson(toolInput)).digest('hex');
}

/**
 * The question of an AskUserQuestion call, when a card can carry it: exactly
 * one single-select question with as many options as a card may have.
 *
 * @param toolInput - Reduced input (`{ questions }`)
 * @returns The question, or null when the terminal menu must handle it
 */
export function singleQuestionOf(toolInput: Record<string, unknown>): SingleQuestion | null {
	const questions = reduceQuestions(toolInput.questions);
	const raw = Array.isArray(toolInput.questions) ? toolInput.questions.length : 0;
	if (questions.length !== 1 || raw !== 1) return null;
	const [only] = questions;
	if (only.multiSelect) return null;
	if (only.options.length < DECISION_CONSTANTS.MIN_OPTIONS || only.options.length > DECISION_CONSTANTS.MAX_OPTIONS) return null;
	if (new Set(only.options.map((o) => o.label)).size !== only.options.length) return null;
	return { question: only.question, options: only.options };
}
