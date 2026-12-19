/**
 * Adds to a frozen instruction file the sections a live agent also gets from
 * memory, goals and team norms, so the eval measures instructions of the same
 * shape and size as live start-up prompts.
 *
 * All text here is neutral placeholder text. Only the headings, the order, the
 * repeats and the byte sizes follow live prompts; no real memory, norm, name
 * or id is copied.
 *
 * @module eval/bench/live-padding
 */

/** Roles with a frozen instruction file. */
export type PaddedRole = 'developer' | 'team-leader';

/** One placeholder block: its first lines and its target size in bytes. */
interface Block {
  head: string;
  bytes: number;
}

/** A team norm as it appears in the two copies of the norms section. */
interface Norm {
  title: string;
  rule: string;
}

/** The team norms; live prompts carry them twice. */
export const NORMS: readonly Norm[] = [
  { title: 'Colleague messages are collected', rule: 'Collect what you have for a colleague and send it as one message per hand-off.' },
  { title: 'Keep context small', rule: 'Keep long command output and long documents out of the conversation.' },
  { title: 'A check reports what it examined', rule: 'A check states how many items it looked at, and zero items is not a pass.' },
  { title: 'Verify a test against the base branch', rule: 'When proving that a test guards a fix, remove the fix using the base branch.' },
  { title: 'Video work goes to the video team', rule: 'Finished videos are produced by the video team from a written brief.' },
  { title: 'Downloading media from social notes', rule: 'Try to download media yourself before asking the team that can.' },
];

/** Byte sizes per norm for the first and second copy (0 = not in that copy). */
const NORM_BYTES: Record<PaddedRole, { first: number[]; second: number[] }> = {
  developer: { first: [1410, 1024, 4980, 6612, 1202, 1125], second: [1253, 895, 4806, 6452, 1077, 0] },
  'team-leader': { first: [1410, 1024, 4980, 6612, 1202, 1125], second: [1253, 895, 4806, 250, 0, 0] },
};

/** Sizes of the agent-specific sections, measured on live prompts. */
const SIZES: Record<PaddedRole, Record<'previous' | 'role' | 'project' | 'goals' | 'yours' | 'standing' | 'self', number>> = {
  developer: { previous: 306, role: 2042, project: 2065, goals: 2367, yours: 9875, standing: 5129, self: 297 },
  'team-leader': { previous: 308, role: 2050, project: 2065, goals: 2367, yours: 1820, standing: 3476, self: 283 },
};

const SUBJECTS = ['The weekly summary layout', 'The sample billing page', 'The example import job', 'The settings screen draft', 'The help article index', 'The demo export format', 'The placeholder sync step', 'The mock notification list'];
const EVENTS = ['was reviewed', 'was discussed', 'was compared with the earlier version', 'was checked by a second reader', 'was noted in the log', 'was left unchanged', 'was tidied up', 'was described in a short note'];
const OUTCOMES = ['and no follow-up was needed', 'and the result matched the notes', 'and the wording stayed as before', 'and nothing else depended on it', 'and the entry was closed', 'and it is kept here for reference', 'and the file list did not change', 'and the team moved on to other items'];

/**
 * Deterministic neutral bullet lines filling exactly the requested bytes.
 *
 * @param bytes - Number of bytes to produce
 * @param seed - Shifts the sentence sequence so blocks do not read alike
 * @returns ASCII text of that length, ending in a newline
 */
export function filler(bytes: number, seed: number): string {
  let out = '';
  for (let i = seed; out.length < bytes; i++) {
    out += `- Note ${i + 1}: ${SUBJECTS[i % SUBJECTS.length]} ${EVENTS[(i * 3 + Math.floor(i / 8)) % EVENTS.length]} ${OUTCOMES[(i * 5 + Math.floor(i / 64)) % OUTCOMES.length]}.\n`;
  }
  return bytes > 0 ? `${out.slice(0, bytes - 1)}\n` : '';
}

/** Render a block: its head, then filler up to the target size. */
function render(block: Block, seed: number): string {
  const head = `${block.head}\n\n`;
  return `${head}${filler(Math.max(0, block.bytes - head.length - 1), seed)}\n`;
}

/** One copy of the norms section; the first copy also carries each norm's title line. */
function norms(heading: string, sizes: number[], titled: boolean): string {
  const blocks = NORMS.map((n, i) => {
    if (!sizes[i]) return '';
    const title = titled ? `---\ntitle: ${n.title}\n---\n` : '';
    return render({ head: `${title}# Norm: ${n.title}\n\n${n.rule}`, bytes: sizes[i] }, 100 * (i + 1));
  });
  return `${heading}\n\n${blocks.join('')}`;
}

/** Insert `addition` before the single line that starts with `anchor`. */
function insertBefore(text: string, anchor: string, addition: string): string {
  const parts = text.split(`\n${anchor}`);
  if (parts.length !== 2) throw new Error(`anchor "${anchor}" found ${parts.length - 1} times, expected 1`);
  return `${parts[0]}\n${addition}${anchor}${parts[1]}`;
}

/**
 * Add the live-only sections to an assembled prompt, in live order.
 *
 * @param prompt - Prompt assembled from `config/`
 * @param role - Which role's sizes to use
 * @returns The prompt with placeholder sections inserted
 * @throws if an anchor heading is missing or repeated
 */
export function padToLive(prompt: string, role: PaddedRole): string {
  const size = SIZES[role];
  const knowledge = [
    { head: '## Your Previous Knowledge\n\n### Last Session', bytes: size.previous },
    { head: '## Your Role Knowledge', bytes: size.role },
    { head: '## Project Knowledge Base', bytes: size.project },
    { head: '# Project Goals', bytes: size.goals },
    { head: '## Your Project Knowledge', bytes: size.yours },
    { head: '## Standing Answers', bytes: size.standing },
  ].map((b, i) => render(b, 1000 * (i + 1))).join('');

  let text = insertBefore(prompt, '## Your Soul', knowledge);
  text = insertBefore(text, '## Available Skills', render({ head: '## Your Self-Model', bytes: size.self }, 7000));
  text = insertBefore(text, '## Project References', `${norms('## Team Norms', NORM_BYTES[role].first, true)}## Current Mission Context\n\nActive project goals are listed below.\n\n# Project Goals\n\n`);
  if (role === 'developer') {
    text = insertBefore(text, '## Communication\n\n### Reporting Progress', render({ head: '## Why You Are Awake', bytes: 772 }, 8000));
  }
  return insertBefore(text, '## Learning from Experience', norms('## Team Norms & SOPs', NORM_BYTES[role].second, false));
}
