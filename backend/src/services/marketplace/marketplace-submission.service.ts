/**
 * Marketplace Submission Service
 *
 * Handles skill submissions to the marketplace, including validation,
 * archive storage, and review workflow management.
 *
 * Submissions are stored locally in ~/.crewly/marketplace/submissions/
 * with a manifest.json tracking all submissions and their status.
 *
 * @module services/marketplace/marketplace-submission.service
 */

import path from 'path';
import { homedir } from 'os';
import { mkdir, readFile, writeFile, copyFile, rm } from 'fs/promises';
import { existsSync } from 'fs';
import { createHash, randomUUID } from 'crypto';
import * as tar from 'tar';
import { parseSkillMd } from '../../utils/skill-md-parser.js';
import type {
  MarketplaceSubmission,
  SubmissionsManifest,
  SubmissionStatus,
  MarketplaceItem,
  MarketplaceOperationResult,
} from '../../types/marketplace.types.js';
import { MARKETPLACE_CONSTANTS } from '../../constants.js';

const MARKETPLACE_DIR = path.join(homedir(), '.crewly', MARKETPLACE_CONSTANTS.DIR_NAME);
const SUBMISSIONS_DIR = path.join(MARKETPLACE_DIR, MARKETPLACE_CONSTANTS.SUBMISSIONS_DIR);
const SUBMISSIONS_MANIFEST_PATH = path.join(SUBMISSIONS_DIR, 'manifest.json');

/** Kebab-case pattern for skill IDs */
const KEBAB_CASE_RE = /^[a-z][a-z0-9]*(-[a-z0-9]+)*$/;

/** Semver pattern (major.minor.patch) */
const SEMVER_RE = /^\d+\.\d+\.\d+$/;

/**
 * Loads the submissions manifest from disk.
 *
 * Returns an empty manifest if the file does not exist or is unparsable.
 *
 * @returns The submissions manifest
 */
export async function loadSubmissionsManifest(): Promise<SubmissionsManifest> {
  try {
    const data = await readFile(SUBMISSIONS_MANIFEST_PATH, 'utf-8');
    return JSON.parse(data) as SubmissionsManifest;
  } catch {
    return { schemaVersion: 1, submissions: [] };
  }
}

/**
 * Saves the submissions manifest to disk.
 *
 * Creates the submissions directory if it does not exist.
 *
 * @param manifest - The manifest to persist
 */
export async function saveSubmissionsManifest(manifest: SubmissionsManifest): Promise<void> {
  await mkdir(SUBMISSIONS_DIR, { recursive: true });
  await writeFile(SUBMISSIONS_MANIFEST_PATH, JSON.stringify(manifest, null, 2) + '\n');
}

/**
 * Validates a skill.json manifest from a submitted archive.
 *
 * @param manifest - Parsed skill.json content
 * @returns Array of validation error messages (empty if valid)
 */
function validateSkillManifest(manifest: Record<string, unknown>): string[] {
  const errors: string[] = [];

  if (!manifest.id || typeof manifest.id !== 'string') {
    errors.push('skill manifest (SKILL.md frontmatter or skill.json) missing required field: id');
  } else if (!KEBAB_CASE_RE.test(manifest.id as string)) {
    errors.push(`skill.json id must be kebab-case: "${manifest.id}"`);
  }

  if (!manifest.name || typeof manifest.name !== 'string') {
    errors.push('skill manifest (SKILL.md frontmatter or skill.json) missing required field: name');
  }

  if (!manifest.description || typeof manifest.description !== 'string') {
    errors.push('skill manifest (SKILL.md frontmatter or skill.json) missing required field: description');
  }

  if (!manifest.version || typeof manifest.version !== 'string') {
    errors.push('skill manifest (SKILL.md frontmatter or skill.json) missing required field: version');
  } else if (!SEMVER_RE.test(manifest.version as string)) {
    errors.push(`skill.json version must be semver (x.y.z): "${manifest.version}"`);
  }

  if (!manifest.category || typeof manifest.category !== 'string') {
    errors.push('skill manifest (SKILL.md frontmatter or skill.json) missing required field: category');
  }

  if (!Array.isArray(manifest.assignableRoles) || (manifest.assignableRoles as unknown[]).length === 0) {
    errors.push('skill.json must have a non-empty assignableRoles array');
  }

  if (!Array.isArray(manifest.tags) || (manifest.tags as unknown[]).length === 0) {
    errors.push('skill.json must have a non-empty tags array');
  }

  return errors;
}

/**
 * Submits a skill package (tar.gz archive) to the marketplace for review.
 *
 * Performs the following steps:
 * 1. Verifies the archive exists and is a tar.gz
 * 2. Extracts and validates skill.json from the archive
 * 3. Checks for duplicate submissions
 * 4. Stores the archive in the submissions directory
 * 5. Creates a submission record in the manifest
 *
 * @param archivePath - Path to the tar.gz archive to submit
 * @returns Operation result with the submission record
 */
export async function submitSkill(archivePath: string): Promise<MarketplaceOperationResult & { submission?: MarketplaceSubmission }> {
  try {
    if (!existsSync(archivePath)) {
      return { success: false, message: `Archive not found: ${archivePath}` };
    }

    if (!archivePath.endsWith('.tar.gz')) {
      return { success: false, message: 'Archive must be a .tar.gz file' };
    }

    // Extract skill.json first, then read archive for checksum (avoids reading file twice)
    let skillManifest: Record<string, unknown>;
    try {
      skillManifest = await extractSkillJson(archivePath);
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err);
      return { success: false, message: `Invalid skill archive: ${msg}` };
    }

    // Plugins are official-only in the first release (spec 4.2): never queue one for review
    if (skillManifest.type === 'plugin') {
      return { success: false, message: 'Submitting a plugin is not supported; only skills can be submitted' };
    }

    // Compute checksum
    const archiveData = await readFile(archivePath);
    const hash = createHash('sha256').update(archiveData).digest('hex');
    const checksum = `sha256:${hash}`;

    // Validate skill.json
    const validationErrors = validateSkillManifest(skillManifest);
    if (validationErrors.length > 0) {
      return { success: false, message: `Validation failed: ${validationErrors.join('; ')}` };
    }

    const skillId = skillManifest.id as string;

    // Check for duplicate submissions
    const manifest = await loadSubmissionsManifest();
    const existing = manifest.submissions.find(
      (s) => s.skillId === skillId && s.status === 'pending'
    );
    if (existing) {
      return { success: false, message: `Skill "${skillId}" already has a pending submission` };
    }

    // Store the archive
    await mkdir(SUBMISSIONS_DIR, { recursive: true });
    const storedArchiveName = `${skillId}-${skillManifest.version as string}.tar.gz`;
    const storedArchivePath = path.join(SUBMISSIONS_DIR, storedArchiveName);
    await copyFile(archivePath, storedArchivePath);

    // Create submission record
    const submission: MarketplaceSubmission = {
      id: randomUUID(),
      skillId,
      name: skillManifest.name as string,
      description: skillManifest.description as string,
      author: (skillManifest.author as string) || 'Community',
      version: skillManifest.version as string,
      category: skillManifest.category as MarketplaceSubmission['category'],
      tags: skillManifest.tags as string[],
      license: (skillManifest.license as string) || 'MIT',
      status: 'pending',
      archivePath: storedArchivePath,
      checksum,
      sizeBytes: archiveData.length,
      metadata: {
        assignableRoles: skillManifest.assignableRoles,
        triggers: skillManifest.triggers || [],
      },
      submittedAt: new Date().toISOString(),
    };

    manifest.submissions.push(submission);
    await saveSubmissionsManifest(manifest);

    return {
      success: true,
      message: `Skill "${submission.name}" submitted for review`,
      submission,
    };
  } catch (error) {
    const msg = error instanceof Error ? error.message : String(error);
    return { success: false, message: `Submission failed: ${msg}` };
  }
}

/**
 * Lists all submissions, optionally filtered by status.
 *
 * @param status - Optional status filter
 * @returns Array of submissions
 */
export async function listSubmissions(status?: SubmissionStatus): Promise<MarketplaceSubmission[]> {
  const manifest = await loadSubmissionsManifest();
  if (status) {
    return manifest.submissions.filter((s) => s.status === status);
  }
  return manifest.submissions;
}

/**
 * Gets a single submission by ID.
 *
 * @param id - Submission ID
 * @returns The submission, or null if not found
 */
export async function getSubmission(id: string): Promise<MarketplaceSubmission | null> {
  const manifest = await loadSubmissionsManifest();
  return manifest.submissions.find((s) => s.id === id) || null;
}

/**
 * Reviews a submission — approving or rejecting it.
 *
 * When approved, the skill is added to the local registry and becomes
 * available for installation. When rejected, the archive is removed.
 *
 * @param id - Submission ID
 * @param action - 'approve' or 'reject'
 * @param notes - Optional review notes
 * @returns Operation result
 */
export async function reviewSubmission(
  id: string,
  action: 'approve' | 'reject',
  notes?: string
): Promise<MarketplaceOperationResult> {
  const manifest = await loadSubmissionsManifest();
  const submission = manifest.submissions.find((s) => s.id === id);

  if (!submission) {
    return { success: false, message: `Submission not found: ${id}` };
  }

  if (submission.status !== 'pending') {
    return { success: false, message: `Submission already ${submission.status}` };
  }

  const newStatus: SubmissionStatus = action === 'approve' ? 'approved' : 'rejected';
  submission.status = newStatus;
  submission.reviewedAt = new Date().toISOString();
  submission.reviewNotes = notes;

  if (action === 'approve') {
    // Add to local registry by creating the item in the assets directory
    const assetsDir = path.join(MARKETPLACE_DIR, 'assets', 'skills', submission.skillId);
    await mkdir(assetsDir, { recursive: true });
    const assetArchiveName = `${submission.skillId}-${submission.version}.tar.gz`;
    const assetPath = path.join(assetsDir, assetArchiveName);

    if (existsSync(submission.archivePath)) {
      await copyFile(submission.archivePath, assetPath);
    }

    // Add to local registry file
    await addToLocalRegistry(submission, assetArchiveName);
  } else {
    // Remove archive for rejected submissions
    if (existsSync(submission.archivePath)) {
      await rm(submission.archivePath, { force: true });
    }
  }

  await saveSubmissionsManifest(manifest);

  return {
    success: true,
    message: action === 'approve'
      ? `Approved "${submission.name}" — now available in marketplace`
      : `Rejected "${submission.name}"`,
  };
}

/**
 * Adds an approved submission to the local registry file.
 *
 * The local registry augments the remote registry so that locally
 * published skills appear in the marketplace alongside remote ones.
 *
 * @param submission - The approved submission
 * @param archiveFilename - Name of the archive file in assets/
 */
async function addToLocalRegistry(
  submission: MarketplaceSubmission,
  archiveFilename: string
): Promise<void> {
  const localRegistryPath = path.join(MARKETPLACE_DIR, MARKETPLACE_CONSTANTS.LOCAL_REGISTRY_FILE);

  let registry: { items: MarketplaceItem[] };
  try {
    const data = await readFile(localRegistryPath, 'utf-8');
    registry = JSON.parse(data) as { items: MarketplaceItem[] };
  } catch {
    registry = { items: [] };
  }

  // Remove any existing entry for this skill
  registry.items = registry.items.filter((i) => i.id !== submission.skillId);

  // Add the new entry
  const item: MarketplaceItem = {
    id: submission.skillId,
    type: 'skill',
    name: submission.name,
    description: submission.description,
    author: submission.author,
    version: submission.version,
    category: submission.category as MarketplaceItem['category'],
    tags: submission.tags,
    license: submission.license,
    downloads: 0,
    rating: 0,
    createdAt: submission.submittedAt,
    updatedAt: submission.reviewedAt || submission.submittedAt,
    assets: {
      archive: `skills/${submission.skillId}/${archiveFilename}`,
      checksum: submission.checksum,
      sizeBytes: submission.sizeBytes,
    },
    metadata: submission.metadata,
  };

  registry.items.push(item);
  await writeFile(localRegistryPath, JSON.stringify(registry, null, 2) + '\n');
}

/**
 * Read the shallowest entry with a given file name from a tar.gz archive.
 *
 * @param archivePath - Path to the tar.gz archive
 * @param fileName - Base name to look for (`skill.json`, `SKILL.md`)
 * @returns The entry's path and text, or null when the archive has none
 */
async function readArchiveFile(archivePath: string, fileName: string): Promise<{ entryPath: string; content: string } | null> {
  const found: Array<{ entryPath: string; chunks: Buffer[] }> = [];
  await tar.t({
    file: archivePath,
    onReadEntry: (entry) => {
      const entryPath = entry.path.replace(/^\.\//, '');
      if (path.posix.basename(entryPath) !== fileName || entryPath.split('/').length > 2) return;
      const rec = { entryPath, chunks: [] as Buffer[] };
      found.push(rec);
      entry.on('data', (chunk: Buffer) => rec.chunks.push(chunk));
    },
  });
  if (found.length === 0) return null;
  found.sort((a, b) => a.entryPath.split('/').length - b.entryPath.split('/').length);
  return { entryPath: found[0].entryPath, content: Buffer.concat(found[0].chunks).toString('utf-8') };
}

/**
 * The manifest of a skill archive, from either layout.
 *
 * - Legacy: `skill.json` (validated as before).
 * - Current: `SKILL.md` frontmatter. The id defaults to the archive's top
 *   folder, the category to `utility`, `assignableRoles` to every role and
 *   `tags` to the category, since a SKILL.md needs none of them to work.
 *
 * @param archivePath - Path to the tar.gz archive
 * @returns Parsed manifest
 * @throws Error when the archive has neither file, or it does not parse
 */
async function extractSkillJson(archivePath: string): Promise<Record<string, unknown>> {
  const json = await readArchiveFile(archivePath, 'skill.json');
  if (json) {
    try {
      return JSON.parse(json.content) as Record<string, unknown>;
    } catch (err) {
      throw new Error(`Invalid JSON in skill.json: ${err instanceof Error ? err.message : String(err)}`);
    }
  }
  const md = await readArchiveFile(archivePath, 'SKILL.md');
  if (!md) throw new Error('neither SKILL.md nor skill.json found in archive');
  let fm: Record<string, unknown>;
  try {
    fm = parseSkillMd(md.content).frontmatter as Record<string, unknown>;
  } catch (err) {
    throw new Error(`SKILL.md frontmatter does not parse: ${err instanceof Error ? err.message : String(err)}`);
  }
  const folder = md.entryPath.includes('/') ? md.entryPath.split('/')[0] : '';
  const category = typeof fm.category === 'string' && fm.category ? fm.category : 'utility';
  return {
    ...fm,
    id: typeof fm.id === 'string' && fm.id ? fm.id : folder,
    category,
    assignableRoles: Array.isArray(fm.assignableRoles) && fm.assignableRoles.length > 0 ? fm.assignableRoles : ['*'],
    tags: Array.isArray(fm.tags) && fm.tags.length > 0 ? fm.tags : [category],
  };
}
