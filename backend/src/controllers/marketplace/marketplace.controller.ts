/**
 * Marketplace REST Controller
 *
 * Exposes marketplace operations via REST API for browsing, installing,
 * updating, and uninstalling marketplace items (skills, roles, 3D models).
 * Wraps the marketplace service to provide HTTP endpoints for registry
 * management and local item lifecycle.
 *
 * @module controllers/marketplace/marketplace.controller
 */

import { brandUrl } from '../../../../config/brand.js';
import type { Request, Response } from 'express';
import path from 'path';
import { homedir } from 'os';
import {
  listItems,
  getItem,
  getInstalledItems,
  getUpdatableItems,
  fetchRegistry,
  installItem,
  uninstallItem,
  updateItem,
  getItemReadme,
  submitSkill,
  listSubmissions,
  getSubmission,
  reviewSubmission,
} from '../../services/marketplace/index.js';
import { isOwnerCaller, rejectNonOwner } from '../../middleware/caller-identity.middleware.js';
import { registryOfficial } from '../../services/skill-setup/skill-discovery.service.js';
import type { MarketplaceItemType, MarketplaceCategory, SortOption, SubmissionStatus, MarketplaceItem } from '../../types/marketplace.types.js';
import { asyncHandler } from '../../utils/async-handler.js';
import { CloudClientService } from '../../services/cloud/cloud-client.service.js';
import { SkillTierService } from '../../services/skill/skill-tier.service.js';
import { CLOUD_CONSTANTS, type CloudTier } from '../../constants.js';

const VALID_TYPES: MarketplaceItemType[] = ['skill', 'model', 'role', 'mcp_tool'];
const VALID_SORTS: SortOption[] = ['popular', 'rating', 'newest'];
const VALID_SUBMISSION_STATUSES: SubmissionStatus[] = ['pending', 'approved', 'rejected'];

/**
 * Whether this machine's plan may install premium items (Pro or higher).
 *
 * @returns true when the current cloud tier is at least Pro
 */
function canAccessPremiumItems(): boolean {
  const currentTier = CloudClientService.getInstance().getTier();
  return SkillTierService.getInstance()
    .isTierSufficient(currentTier, CLOUD_CONSTANTS.TIERS.PRO as CloudTier);
}

/**
 * Checks if a premium marketplace item is accessible at the current tier.
 * Returns true if the item is not premium or the user has sufficient tier.
 * Sends a 403 response and returns false if blocked.
 *
 * @param item - The marketplace item to check
 * @param res - Express response to write 403 to
 * @returns true if accessible, false if 403 was sent
 */
function checkPremiumAccess(item: MarketplaceItem, res: Response): boolean {
  if (item.metadata?.premium !== true) return true;
  const currentTier = CloudClientService.getInstance().getTier();
  const tierService = SkillTierService.getInstance();
  if (tierService.isTierSufficient(currentTier, CLOUD_CONSTANTS.TIERS.PRO as CloudTier)) return true;
  res.status(403).json({
    success: false,
    error: `"${item.name}" is a premium item and requires a Pro or Enterprise subscription. Upgrade at ${brandUrl('https://crewlyai.com/pricing')}`,
  });
  return false;
}

/**
 * GET /api/marketplace - List marketplace items with optional filters.
 *
 * Accepts optional query parameters to filter and sort the registry:
 * - type: Filter by item type (skill, model, role)
 * - search: Full-text search across name, description, and tags
 * - sort: Sort order (popular, rating, newest)
 *
 * @param req - Express request with optional query params: type, search, sort
 * @param res - Express response returning { success, data: MarketplaceItemWithStatus[] }
 *
 * @example
 * ```
 * GET /api/marketplace?type=skill&search=deploy&sort=popular
 * ```
 */
export const handleListItems = asyncHandler(async (req: Request, res: Response): Promise<void> => {
  const typeParam = req.query.type as string | undefined;
  if (typeParam && !VALID_TYPES.includes(typeParam as MarketplaceItemType)) {
    res.status(400).json({ success: false, error: `Invalid type "${typeParam}". Must be one of: ${VALID_TYPES.join(', ')}` });
    return;
  }

  const sortParam = req.query.sort as string | undefined;
  if (sortParam && !VALID_SORTS.includes(sortParam as SortOption)) {
    res.status(400).json({ success: false, error: `Invalid sort "${sortParam}". Must be one of: ${VALID_SORTS.join(', ')}` });
    return;
  }

  const items = await listItems({
    type: typeParam as MarketplaceItemType | undefined,
    category: req.query.category as MarketplaceCategory | undefined,
    search: req.query.search as string | undefined,
    sortBy: sortParam as SortOption | undefined,
  });

  // Annotate items with tier accessibility — compute tier check once
  const canAccessPremium = canAccessPremiumItems();
  const annotated = items.map((item) => ({
    ...item,
    accessible: item.metadata?.premium !== true || canAccessPremium,
    // The official rule lives in registryOfficial(); the UI must not re-derive it from the author text.
    official: registryOfficial(item).official,
  }));

  res.json({ success: true, data: annotated });
});

/**
 * GET /api/marketplace/installed - List locally installed marketplace items.
 *
 * Returns all items that have been installed to the local system,
 * regardless of whether updates are available.
 *
 * @param _req - Express request (unused)
 * @param res - Express response returning { success, data: InstalledItemRecord[] }
 *
 * @example
 * ```
 * GET /api/marketplace/installed
 * ```
 */
export const handleListInstalled = asyncHandler(async (_req: Request, res: Response): Promise<void> => {
  const items = await getInstalledItems();
  res.json({ success: true, data: items });
});

/**
 * GET /api/marketplace/updates - List items with available updates.
 *
 * Compares locally installed item versions against the registry to
 * identify items that have newer versions available.
 *
 * @param _req - Express request (unused)
 * @param res - Express response returning { success, data: MarketplaceItemWithStatus[] }
 *
 * @example
 * ```
 * GET /api/marketplace/updates
 * ```
 */
export const handleListUpdates = asyncHandler(async (_req: Request, res: Response): Promise<void> => {
  const items = await getUpdatableItems();
  res.json({ success: true, data: items });
});

/**
 * GET /api/marketplace/:id - Get a single marketplace item by ID.
 *
 * Returns full item detail including assets, metadata, and install status.
 * Returns 404 if the item does not exist in the registry.
 *
 * @param req - Express request with params.id
 * @param res - Express response returning { success, data: MarketplaceItemWithStatus } or 404
 *
 * @example
 * ```
 * GET /api/marketplace/skill-deploy-aws
 * ```
 */
export const handleGetItem = asyncHandler(async (req: Request, res: Response): Promise<void> => {
  const item = await getItem(req.params.id);
  if (!item) {
    res.status(404).json({ success: false, error: 'Item not found' });
    return;
  }
  res.json({
    success: true,
    data: {
      ...item,
      // Same flag as the list, so the detail page can show a locked item as locked.
      accessible: item.metadata?.premium !== true || canAccessPremiumItems(),
      official: registryOfficial(item).official,
    },
  });
});

/**
 * POST /api/marketplace/refresh - Force refresh the registry cache.
 *
 * Fetches the latest registry from the remote CDN, bypassing any
 * local cache. Returns the updated item count and timestamp.
 *
 * @param _req - Express request (unused)
 * @param res - Express response returning { success, data: { itemCount, lastUpdated } }
 *
 * @example
 * ```
 * POST /api/marketplace/refresh
 * ```
 */
export const handleRefresh = asyncHandler(async (_req: Request, res: Response): Promise<void> => {
  const registry = await fetchRegistry(true);
  res.json({
    success: true,
    data: { itemCount: registry.items.length, lastUpdated: registry.lastUpdated },
  });
});

/**
 * The trust rule of the skill installer, for the direct marketplace routes:
 * an official item installs for any caller; a third-party item only for the
 * owner. An agent is pointed at `install-skill`, which checks the item first
 * and asks the owner on a card. Without this an agent could install
 * any third-party item by calling this route.
 *
 * @param req - Request
 * @param res - Response (written when the caller is refused)
 * @param item - The item to install or update
 * @returns True when the request was refused
 */
function refuseThirdPartyForNonOwner(req: Request, res: Response, item: MarketplaceItem): boolean {
  if (isOwnerCaller(req)) return false;
  const { official, reason } = registryOfficial(item);
  if (official) return false;
  return rejectNonOwner(req, res, {
    success: false,
    code: 'owner_approval_required',
    error:
      `"${item.id}" is a third-party item (${reason}), so only the owner installs it here. ` +
      `Run: install-skill --id ${item.id} — it is checked first and the owner answers on a card.`,
  });
}


/**
 * POST /api/marketplace/:id/install - Install a marketplace item.
 *
 * Downloads and installs the item identified by :id from the registry.
 * Returns 404 if the item does not exist. The result includes the
 * installed record with path and version information.
 *
 * @param req - Express request with params.id
 * @param res - Express response returning MarketplaceOperationResult
 *
 * @example
 * ```
 * POST /api/marketplace/skill-deploy-aws/install
 * ```
 */
export const handleInstall = asyncHandler(async (req: Request, res: Response): Promise<void> => {
  const item = await getItem(req.params.id);
  if (!item) {
    res.status(404).json({ success: false, error: 'Item not found' });
    return;
  }

  if (refuseThirdPartyForNonOwner(req, res, item)) return;
  if (!checkPremiumAccess(item, res)) return;

  const result = await installItem(item);
  res.json(result);
});

/**
 * POST /api/marketplace/:id/uninstall - Uninstall a marketplace item.
 *
 * Removes the locally installed item identified by :id. Cleans up
 * the installation directory and removes the manifest entry.
 *
 * @param req - Express request with params.id
 * @param res - Express response returning MarketplaceOperationResult
 *
 * @example
 * ```
 * POST /api/marketplace/skill-deploy-aws/uninstall
 * ```
 */
export const handleUninstall = asyncHandler(async (req: Request, res: Response): Promise<void> => {
  if (rejectNonOwner(req, res, { success: false, error: 'Only the owner can uninstall a marketplace item.' })) return;
  const result = await uninstallItem(req.params.id);
  res.json(result);
});

/**
 * POST /api/marketplace/:id/update - Update a marketplace item.
 *
 * Downloads and installs the latest version of the item identified by :id.
 * Returns 404 if the item does not exist in the registry.
 *
 * @param req - Express request with params.id
 * @param res - Express response returning MarketplaceOperationResult
 *
 * @example
 * ```
 * POST /api/marketplace/skill-deploy-aws/update
 * ```
 */
export const handleUpdate = asyncHandler(async (req: Request, res: Response): Promise<void> => {
  const item = await getItem(req.params.id);
  if (!item) {
    res.status(404).json({ success: false, error: 'Item not found' });
    return;
  }

  if (!checkPremiumAccess(item, res)) return;

  if (refuseThirdPartyForNonOwner(req, res, item)) return;
  const result = await updateItem(item);
  res.json(result);
});

/**
 * POST /api/marketplace/submit - Submit a skill for marketplace review.
 *
 * Accepts a JSON body with `archivePath` pointing to a local tar.gz archive.
 * Validates the archive contents, stores a copy, and creates a pending
 * submission record.
 *
 * @param req - Express request with body: { archivePath: string }
 * @param res - Express response returning submission result
 *
 * @example
 * ```
 * POST /api/marketplace/submit
 * { "archivePath": "/path/to/my-skill-1.0.0.tar.gz" }
 * ```
 */
export const handleSubmit = asyncHandler(async (req: Request, res: Response): Promise<void> => {
  const { archivePath } = req.body as { archivePath?: string };
  if (!archivePath) {
    res.status(400).json({ success: false, error: 'archivePath is required' });
    return;
  }

  // Validate archivePath is within allowed directories to prevent path traversal
  const resolvedPath = path.resolve(archivePath);
  const allowedDirs = [
    path.resolve(homedir(), '.crewly'),
    path.resolve(process.cwd()),
    path.resolve('/tmp'),
  ];
  const isAllowed = allowedDirs.some((dir) => {
    const normalizedDir = dir.endsWith(path.sep) ? dir : dir + path.sep;
    return resolvedPath === dir || resolvedPath.startsWith(normalizedDir);
  });
  if (!isAllowed) {
    res.status(400).json({
      success: false,
      error: 'archivePath must be within the project directory, ~/.crewly, or /tmp',
    });
    return;
  }

  const result = await submitSkill(archivePath);
  res.json(result);
});

/**
 * GET /api/marketplace/submissions - List all submissions.
 *
 * Accepts an optional `status` query parameter to filter by submission status.
 *
 * @param req - Express request with optional query: status (pending|approved|rejected)
 * @param res - Express response returning { success, data: MarketplaceSubmission[] }
 *
 * @example
 * ```
 * GET /api/marketplace/submissions?status=pending
 * ```
 */
export const handleListSubmissions = asyncHandler(async (req: Request, res: Response): Promise<void> => {
  const statusParam = req.query.status as string | undefined;
  if (statusParam && !VALID_SUBMISSION_STATUSES.includes(statusParam as SubmissionStatus)) {
    res.status(400).json({
      success: false,
      error: `Invalid status "${statusParam}". Must be one of: ${VALID_SUBMISSION_STATUSES.join(', ')}`,
    });
    return;
  }
  const submissions = await listSubmissions(statusParam as SubmissionStatus | undefined);
  res.json({ success: true, data: submissions });
});

/**
 * GET /api/marketplace/submissions/:id - Get a single submission.
 *
 * @param req - Express request with params.id
 * @param res - Express response returning { success, data: MarketplaceSubmission } or 404
 *
 * @example
 * ```
 * GET /api/marketplace/submissions/abc-123
 * ```
 */
export const handleGetSubmission = asyncHandler(async (req: Request, res: Response): Promise<void> => {
  const submission = await getSubmission(req.params.id);
  if (!submission) {
    res.status(404).json({ success: false, error: 'Submission not found' });
    return;
  }
  res.json({ success: true, data: submission });
});

/**
 * POST /api/marketplace/submissions/:id/review - Approve or reject a submission.
 *
 * @param req - Express request with params.id and body: { action: 'approve'|'reject', notes?: string }
 * @param res - Express response returning operation result
 *
 * @example
 * ```
 * POST /api/marketplace/submissions/abc-123/review
 * { "action": "approve" }
 * ```
 */
export const handleReviewSubmission = asyncHandler(async (req: Request, res: Response): Promise<void> => {
  // A submitter must not approve its own submission: the review is the owner's.
  if (rejectNonOwner(req, res, { success: false, error: 'Only the owner can review a marketplace submission.' })) return;
  const { action, notes } = req.body as { action?: string; notes?: string };
  if (action !== 'approve' && action !== 'reject') {
    res.status(400).json({ success: false, error: 'action must be "approve" or "reject"' });
    return;
  }
  const result = await reviewSubmission(req.params.id, action, notes);
  if (!result.success && result.message.startsWith('Submission not found')) {
    res.status(404).json(result);
    return;
  }
  res.json(result);
});

/**
 * GET /api/marketplace/:id/readme - Get README content for a marketplace item.
 *
 * Reads the README.md (or SKILL.md) from the item's installed directory.
 * Returns 404 if the item has no README or is not installed.
 *
 * @param req - Express request with params.id
 * @param res - Express response returning { success, data: { content: string } } or 404
 *
 * @example
 * ```
 * GET /api/marketplace/skill-deploy-aws/readme
 * ```
 */
export const handleGetItemReadme = asyncHandler(async (req: Request, res: Response): Promise<void> => {
  try {
    const content = await getItemReadme(req.params.id);
    if (content === null) {
      res.status(404).json({
        success: false,
        error: 'README not found. The item may not be installed or has no README.',
      });
      return;
    }
    res.json({ success: true, data: { content } });
  } catch (err) {
    if (err instanceof Error && err.message.includes('Invalid marketplace item ID')) {
      res.status(400).json({ success: false, error: err.message });
      return;
    }
    throw err;
  }
});
