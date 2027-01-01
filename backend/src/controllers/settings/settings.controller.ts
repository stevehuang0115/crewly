/**
 * Settings Controller
 *
 * REST API endpoints for managing Crewly application settings.
 *
 * @module controllers/settings/settings.controller
 */

import { Router, Request, Response, NextFunction } from 'express';
import {
  getSettingsService,
  SettingsValidationError,
} from '../../services/settings/settings.service.js';
import {
  UpdateSettingsInput,
  CrewlySettings,
  GeneralSettings,
  maskApiKeysSettings,
  isValidApiKeyProvider,
  ApiKeyProvider,
  API_KEY_PROVIDERS,
  COMPATIBLE_BASE_URL_ENV_VARS,
  COMPATIBLE_DEFAULT_BASE_URLS,
} from '../../types/settings.types.js';
import {
  getCallerIdentity,
  ownerOnly,
  rejectUnverifiedCaller,
} from '../../middleware/caller-identity.middleware.js';
import { decideAgentApiKeyAccess, logApiKeyRead } from '../../services/settings/api-key-access.service.js';
import { actorFromRequest, recordActivity, summarizeChange } from '../../services/activity/activity-log.service.js';
import { OWNER_AUTH_CONSTANTS } from '../../constants.js';

const router = Router();

/**
 * Settings writes are the owner's (#1012): they replace provider API keys
 * and the runtime commands agents are launched with. Agents get 403, a
 * caller with no credential 401.
 */
const ownerGate = ownerOnly({
  success: false,
  error: OWNER_AUTH_CONSTANTS.ERRORS.OWNER_ONLY,
  message: 'Only the owner can change Crewly settings.',
});

/**
 * A copy of settings safe to return: provider API keys masked. Every
 * settings response but the owner's export goes through this.
 *
 * @param settings - Settings as stored
 * @returns Settings with `apiKeys` masked
 */
function maskedSettings(settings: CrewlySettings): CrewlySettings {
  return settings.apiKeys ? { ...settings, apiKeys: maskApiKeysSettings(settings.apiKeys) } : { ...settings };
}

/**
 * A plain object, or undefined for anything else.
 *
 * @param value - Any value
 * @returns The object, or undefined
 */
function asRecord(value: unknown): Record<string, unknown> | undefined {
  return value && typeof value === 'object' && !Array.isArray(value) ? (value as Record<string, unknown>) : undefined;
}

/**
 * Dotted paths of the leaves that differ between two nested plain objects.
 *
 * @param before - Object before
 * @param after - Object after
 * @param prefix - Path prefix for recursion
 * @returns Paths such as `global.openai`
 */
function changedLeafPaths(before: unknown, after: unknown, prefix = ''): string[] {
  const b = asRecord(before);
  const a = asRecord(after);
  if (!b && !a) return JSON.stringify(before) === JSON.stringify(after) ? [] : [prefix || '*'];
  const out: string[] = [];
  for (const k of new Set([...Object.keys(b ?? {}), ...Object.keys(a ?? {})])) {
    const path = prefix ? `${prefix}.${k}` : k;
    const bv = b?.[k];
    const av = a?.[k];
    if (JSON.stringify(bv) === JSON.stringify(av)) continue;
    if (asRecord(bv) && asRecord(av)) out.push(...changedLeafPaths(bv, av, path));
    else out.push(path);
  }
  return out;
}

/**
 * What a settings write changed, for the activity log (#881): per section,
 * the fields that differ. Provider API keys never appear in it: for the
 * `apiKeys` section only the changed providers are named, in `note`.
 *
 * @param before - Settings before the write
 * @param after - Settings after it
 * @returns before / after summaries and a note, each absent when empty
 */
function settingsChange(
  before: CrewlySettings,
  after: CrewlySettings,
): { before?: Record<string, unknown>; after?: Record<string, unknown>; note?: string } {
  const b: Record<string, unknown> = {};
  const a: Record<string, unknown> = {};
  const beforeRec = before as unknown as Record<string, unknown>;
  const afterRec = after as unknown as Record<string, unknown>;
  const sections = new Set<string>([...Object.keys(beforeRec), ...Object.keys(afterRec)]);
  sections.delete('apiKeys');
  for (const s of sections) {
    const d = summarizeChange(asRecord(beforeRec[s]), asRecord(afterRec[s]));
    if (d.before) b[s] = d.before;
    if (d.after) a[s] = d.after;
  }
  const keyPaths = changedLeafPaths(before.apiKeys ?? {}, after.apiKeys ?? {});
  return {
    ...(Object.keys(b).length ? { before: b } : {}),
    ...(Object.keys(a).length ? { after: a } : {}),
    ...(keyPaths.length ? { note: `API keys changed: ${keyPaths.join(', ')}` } : {}),
  };
}

/**
 * Write one settings change to the activity log. Never throws.
 *
 * @param req - The writing request
 * @param action - `settings.updated` / `settings.reset` / `settings.imported`
 * @param scope - `all`, or the section reset
 * @param before - Settings before
 * @param after - Settings after
 */
function logSettingsChange(req: Request, action: string, scope: string, before: CrewlySettings, after: CrewlySettings): void {
  try {
    recordActivity({ actor: actorFromRequest(req), action, target: { type: 'settings', id: scope }, ...settingsChange(before, after) });
  } catch {
    // the log never breaks a settings write
  }
}

/** Timeout in milliseconds for API key validation requests */
const API_KEY_TEST_TIMEOUT_MS = 10_000;

/** Timeout in milliseconds for local/LAN Ollama model discovery */
const OLLAMA_DISCOVERY_TIMEOUT_MS = 3_000;

/** Default Ollama host when neither Settings nor OLLAMA_BASE_URL is configured */
const DEFAULT_OLLAMA_ORIGIN = 'http://localhost:11434';

/**
 * Strip trailing `/`, `/v1`, or `/api` from an Ollama base URL to get its root origin.
 *
 * @param rawUrl - User-configured or env Ollama URL
 * @returns Normalized root URL (e.g. `http://10.0.0.167:11434`)
 */
function normalizeOllamaOrigin(rawUrl: string): string {
  const trimmed = rawUrl.trim().replace(/\/+$/, '');
  if (trimmed.endsWith('/v1')) return trimmed.slice(0, -3);
  if (trimmed.endsWith('/api')) return trimmed.slice(0, -4);
  return trimmed;
}

/** Discovered model entry from an Ollama or OpenAI-compatible local server. */
interface DiscoveredOllamaModel {
  id: string;
  name: string;
  size?: number;
  capabilities?: string[];
}

/** DeepSeek's OpenAI-compatible model-list endpoint, used to validate a key. */
const DEEPSEEK_MODELS_URL = 'https://api.deepseek.com/v1/models';

/**
 * Valid section names for reset endpoints
 */
const VALID_SECTIONS: (keyof CrewlySettings)[] = ['general', 'chat', 'skills', 'apiKeys'];

/**
 * GET /api/settings
 * Get current application settings
 */
router.get('/', async (req: Request, res: Response, next: NextFunction) => {
  try {
    const settingsService = getSettingsService();
    const settings = await settingsService.getSettings();

    // Mask API keys before returning to prevent leaking secrets
    res.json({
      success: true,
      data: maskedSettings(settings),
    });
  } catch (error) {
    next(error);
  }
});

/**
 * PUT /api/settings
 * Update application settings (partial update supported). Owner-only; the
 * response masks API keys, and a masked key sent back keeps the stored one.
 */
router.put('/', ownerGate, async (req: Request, res: Response, next: NextFunction) => {
  try {
    const input: UpdateSettingsInput = req.body;

    const settingsService = getSettingsService();
    const before = await settingsService.getSettings();
    const settings = await settingsService.updateSettings(input);
    logSettingsChange(req, 'settings.updated', 'all', before, settings);

    res.json({
      success: true,
      data: maskedSettings(settings),
    });
  } catch (error) {
    if (error instanceof SettingsValidationError) {
      return res.status(400).json({
        success: false,
        error: error.message,
        validationErrors: error.errors,
      });
    }
    next(error);
  }
});

/**
 * The few settings of this computer the owner changes from the portal. The
 * rest of `general` (runtime commands, timeouts) and every API key stay on
 * the machine: `PUT /api/settings` is not carried by the relay.
 */
export const COMPUTER_SETTING_KEYS = ['defaultRuntime', 'autoUpdate', 'maxConcurrentAgents', 'keepAwakeOnPower', 'agentPermissionLevel'] as const;

/**
 * Keeps only the computer settings of an object.
 *
 * @param from - Any object (the stored general settings, or a request body)
 * @returns Those of the five keys it has
 */
export function pickComputerSettings(from: unknown): Partial<GeneralSettings> {
  const out: Record<string, unknown> = {};
  if (from && typeof from === 'object') {
    for (const key of COMPUTER_SETTING_KEYS) {
      const value = (from as Record<string, unknown>)[key];
      if (value !== undefined) out[key] = value;
    }
  }
  return out as Partial<GeneralSettings>;
}

/**
 * GET /api/settings/computer
 * The five computer settings, and nothing else of the settings file.
 */
router.get('/computer', ownerGate, async (_req: Request, res: Response, next: NextFunction) => {
  try {
    const settings = await getSettingsService().getSettings();
    res.json({ success: true, data: pickComputerSettings(settings.general) });
  } catch (error) {
    next(error);
  }
});

/**
 * POST /api/settings/computer
 * Changes any of the five computer settings. Owner-only; other fields in the
 * body are dropped, and the usual validation applies.
 */
router.post('/computer', ownerGate, async (req: Request, res: Response, next: NextFunction) => {
  try {
    const change = pickComputerSettings(req.body);
    if (Object.keys(change).length === 0) {
      return res.status(400).json({ success: false, error: 'Nothing to change', code: 'nothing_to_change' });
    }
    const settingsService = getSettingsService();
    const before = await settingsService.getSettings();
    const settings = await settingsService.updateSettings({ general: change });
    logSettingsChange(req, 'settings.updated', 'computer', before, settings);
    res.json({ success: true, data: pickComputerSettings(settings.general) });
  } catch (error) {
    if (error instanceof SettingsValidationError) {
      return res.status(400).json({ success: false, error: error.message, validationErrors: error.errors });
    }
    next(error);
  }
});

/**
 * POST /api/settings/validate
 * Validate settings without saving
 */
router.post('/validate', async (req: Request, res: Response, next: NextFunction) => {
  try {
    const input: UpdateSettingsInput = req.body;

    const settingsService = getSettingsService();
    const result = await settingsService.validateSettingsInput(input);

    res.json({
      success: true,
      data: result,
    });
  } catch (error) {
    next(error);
  }
});

/**
 * POST /api/settings/reset
 * Reset all settings to defaults
 */
router.post('/reset', ownerGate, async (req: Request, res: Response, next: NextFunction) => {
  try {
    const settingsService = getSettingsService();
    const before = await settingsService.getSettings();
    const settings = await settingsService.resetSettings();
    logSettingsChange(req, 'settings.reset', 'all', before, settings);

    res.json({
      success: true,
      data: maskedSettings(settings),
      message: 'Settings reset to defaults',
    });
  } catch (error) {
    next(error);
  }
});

/**
 * POST /api/settings/reset/:section
 * Reset a specific settings section to defaults
 */
router.post('/reset/:section', ownerGate, async (req: Request, res: Response, next: NextFunction) => {
  try {
    const section = req.params.section as keyof CrewlySettings;

    if (!VALID_SECTIONS.includes(section)) {
      return res.status(400).json({
        success: false,
        error: `Invalid section. Must be one of: ${VALID_SECTIONS.join(', ')}`,
      });
    }

    const settingsService = getSettingsService();
    const before = await settingsService.getSettings();
    const settings = await settingsService.resetSection(section);
    logSettingsChange(req, 'settings.reset', section, before, settings);

    res.json({
      success: true,
      data: maskedSettings(settings),
      message: `${section} settings reset to defaults`,
    });
  } catch (error) {
    next(error);
  }
});

/**
 * POST /api/settings/export
 * Export settings to a downloadable file. Owner-only: this is the one
 * response that carries the API keys in full (it is the owner's backup).
 */
router.post('/export', ownerGate, async (req: Request, res: Response, next: NextFunction) => {
  try {
    const settingsService = getSettingsService();
    const settings = await settingsService.getSettings();

    res.setHeader('Content-Type', 'application/json');
    res.setHeader('Content-Disposition', 'attachment; filename=crewly-settings.json');
    res.json(settings);
  } catch (error) {
    next(error);
  }
});

/**
 * POST /api/settings/import
 * Import settings from uploaded JSON
 */
router.post('/import', ownerGate, async (req: Request, res: Response, next: NextFunction) => {
  try {
    const importedSettings = req.body;

    if (!importedSettings || typeof importedSettings !== 'object' || Array.isArray(importedSettings)) {
      return res.status(400).json({
        success: false,
        error: 'Invalid settings format',
      });
    }

    const settingsService = getSettingsService();

    // Validate first
    const validation = await settingsService.validateSettingsInput(importedSettings);
    if (!validation.valid) {
      return res.status(400).json({
        success: false,
        error: 'Invalid settings',
        validationErrors: validation.errors,
      });
    }

    const before = await settingsService.getSettings();
    const settings = await settingsService.updateSettings(importedSettings);
    logSettingsChange(req, 'settings.imported', 'all', before, settings);

    res.json({
      success: true,
      data: maskedSettings(settings),
      message: 'Settings imported successfully',
    });
  } catch (error) {
    if (error instanceof SettingsValidationError) {
      return res.status(400).json({
        success: false,
        error: error.message,
        validationErrors: error.errors,
      });
    }
    next(error);
  }
});

/**
 * GET /api/settings/api-key/:provider?skill=<id>&runtime=<runtime>
 *
 * The resolved key for one provider, for a skill that needs it at run time
 * (transcribe-audio, screenshot-compare). Resolution is the usual chain:
 * skill override, runtime override, global, environment (#1012).
 *
 * Who may read it:
 * - the owner (dashboard session, API token, relay): any provider;
 * - an agent identified by its badge, or proven an agent's process by the
 *   process tree — scoped to what it needs (#1024,
 *   services/settings/api-key-access.service.ts): its own runtime's
 *   provider, or a provider the `?skill=` it names declares. The runtime is
 *   the agent's own, never the query's; a different `?runtime=` is refused.
 *
 * An agent with only the legacy `X-Agent-Session` header is refused (403):
 * any local process can set that header. A caller with no credential gets
 * 401. A provider with nothing configured is 404. Every read and refusal is
 * logged (provider, caller, scope — never the key).
 */
router.get('/api-key/:provider', async (req: Request, res: Response, next: NextFunction) => {
  try {
    if (rejectUnverifiedCaller(req, res, 'Reading an API key')) {
      logApiKeyRead({ provider: String(req.params.provider), identity: getCallerIdentity(req), outcome: 'refused', code: 'unverified_caller' });
      return;
    }
    const identity = getCallerIdentity(req);

    const provider = req.params.provider;
    if (!isValidApiKeyProvider(provider)) {
      res.status(400).json({
        success: false,
        error: `Invalid provider. Must be one of: ${API_KEY_PROVIDERS.join(', ')}`,
      });
      return;
    }
    let skill = typeof req.query.skill === 'string' && req.query.skill ? req.query.skill : undefined;
    let runtime = typeof req.query.runtime === 'string' && req.query.runtime ? req.query.runtime : undefined;

    if (identity.kind === 'agent' && identity.session) {
      const decision = await decideAgentApiKeyAccess(identity.session, provider, { skill, runtime });
      if (!decision.allowed) {
        logApiKeyRead({ provider, identity, skill, runtime, outcome: 'refused', code: decision.code });
        res.status(403).json({ success: false, error: decision.code, code: decision.code, message: decision.message });
        return;
      }
      skill = decision.skill;
      runtime = decision.runtime;
    }

    const key = await getSettingsService().getApiKey(provider, { skill, runtime });
    if (!key) {
      logApiKeyRead({ provider, identity, skill, runtime, outcome: 'not-configured' });
      res.status(404).json({ success: false, error: `No ${provider} API key is configured` });
      return;
    }
    logApiKeyRead({ provider, identity, skill, runtime, outcome: 'served' });
    res.json({ success: true, data: { provider, key } });
  } catch (error) {
    next(error);
  }
});

/**
 * POST /api/settings/test-api-key
 * Test if an API key is valid by making a minimal API call
 */
router.post('/test-api-key', async (req: Request, res: Response, next: NextFunction) => {
  try {
    const { provider, key, baseUrl } = req.body as { provider?: string; key?: string; baseUrl?: string };

    if (!provider || !isValidApiKeyProvider(provider)) {
      return res.status(400).json({
        success: false,
        error: `Invalid provider. Must be one of: ${API_KEY_PROVIDERS.join(', ')}`,
      });
    }

    if (!key || typeof key !== 'string' || key.trim().length === 0) {
      return res.status(400).json({
        success: false,
        error: 'API key is required',
      });
    }

    // A hosted open-model provider is tested against the URL typed in Settings
    // (before saving) or, failing that, the saved one.
    let compatibleBaseUrl: string | undefined;
    if (provider in COMPATIBLE_BASE_URL_ENV_VARS) {
      const saved = (await getSettingsService().getSettings()).general?.compatibleBaseUrls?.[provider];
      compatibleBaseUrl = (typeof baseUrl === 'string' && baseUrl.trim()) || saved?.trim() || undefined;
    }

    const result = await testApiKey(provider as ApiKeyProvider, key.trim(), compatibleBaseUrl);

    res.json({
      success: true,
      data: result,
    });
  } catch (error) {
    next(error);
  }
});

/**
 * GET /api/settings/ollama-models
 * Discover available local/LAN Ollama models (with `/v1/models` fallback for
 * other OpenAI-compatible local servers). Accepts an optional `?baseUrl=...`
 * query override so Settings can test a URL before saving.
 */
router.get('/ollama-models', async (req: Request, res: Response, next: NextFunction) => {
  try {
    const queryBaseUrl = typeof req.query.baseUrl === 'string' ? req.query.baseUrl.trim() : '';
    const rawUrl = queryBaseUrl || (await ollamaUrlInUse());

    let origin: string;
    try {
      const parsed = new URL(rawUrl);
      if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') {
        return res.status(400).json({
          success: false,
          error: 'Ollama baseUrl must use http:// or https://',
        });
      }
      origin = normalizeOllamaOrigin(rawUrl);
    } catch {
      return res.status(400).json({
        success: false,
        error: 'Invalid Ollama baseUrl',
      });
    }

    const result = await discoverOllamaModels(origin);
    res.json({
      success: true,
      data: {
        baseUrl: origin,
        ...result,
      },
    });
  } catch (error) {
    next(error);
  }
});

/**
 * The Ollama this machine's agents use: the one in Settings, the
 * environment's, else the one on this computer.
 *
 * @returns Its URL as written
 */
async function ollamaUrlInUse(): Promise<string> {
  const settings = await getSettingsService().getSettings();
  return settings.general?.ollamaBaseUrl?.trim() || process.env.OLLAMA_BASE_URL?.trim() || DEFAULT_OLLAMA_ORIGIN;
}

/**
 * Why an agent cannot run on a local model, asked of the Ollama in use.
 *
 * @param model - `ollama/<name>`
 * @returns A sentence for the owner, or null when it can
 */
export async function localModelProblem(model: string): Promise<string | null> {
  const name = model.replace(/^ollama\//, '');
  let origin: string;
  try {
    origin = normalizeOllamaOrigin(await ollamaUrlInUse());
  } catch {
    return 'The Ollama address in Settings is not a valid URL.';
  }
  const { reachable, models } = await discoverOllamaModels(origin);
  if (!reachable) return `Ollama did not answer at ${origin}. Start it, then try again.`;
  const found = models.find((m) => m.name === name);
  if (!found) return `Ollama has no model "${name}". Download it first: ollama pull ${name}`;
  let capabilities = found.capabilities;
  if (!capabilities) {
    // Older Ollama versions tell this per model only; a server that is not Ollama does not tell it at all.
    const shown = await fetch(`${origin}/api/show`, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ model: name }), signal: AbortSignal.timeout(OLLAMA_DISCOVERY_TIMEOUT_MS) })
      .then(async (r) => (r.ok ? ((await r.json()) as { capabilities?: string[] }) : null))
      .catch(() => null);
    capabilities = shown?.capabilities;
  }
  if (Array.isArray(capabilities) && !capabilities.includes('tools')) return `"${name}" cannot use tools, which an agent needs. Pick another model.`;
  return null;
}

/**
 * Probe an Ollama (or OpenAI-compatible) server for installed models.
 * Tries `/api/tags` first (rich metadata: size, capabilities), then falls back
 * to `/v1/models` for generic OpenAI-compatible local engines.
 *
 * @param origin - Normalized server root URL without trailing `/api` or `/v1`
 * @returns Reachability flag, discovered `ollama/<name>` models, and optional error
 */
async function discoverOllamaModels(
  origin: string,
): Promise<{ reachable: boolean; models: DiscoveredOllamaModel[]; error?: string }> {
  try {
    const tagsResponse = await fetch(`${origin}/api/tags`, {
      method: 'GET',
      signal: AbortSignal.timeout(OLLAMA_DISCOVERY_TIMEOUT_MS),
    });
    if (tagsResponse.ok) {
      const body = (await tagsResponse.json().catch(() => ({}))) as {
        models?: Array<{ name?: string; model?: string; size?: number; capabilities?: string[] }>;
      };
      const models: DiscoveredOllamaModel[] = (body.models ?? [])
        .map((m) => {
          const name = (m.name || m.model || '').trim();
          if (!name) return null;
          return {
            id: `ollama/${name}`,
            name,
            ...(typeof m.size === 'number' ? { size: m.size } : {}),
            ...(Array.isArray(m.capabilities) ? { capabilities: m.capabilities } : {}),
          };
        })
        .filter((m): m is DiscoveredOllamaModel => m !== null);
      return { reachable: true, models };
    }

    // Fallback for non-Ollama OpenAI-compatible servers (LM Studio, vLLM, llama.cpp, MLX).
    const v1Response = await fetch(`${origin}/v1/models`, {
      method: 'GET',
      signal: AbortSignal.timeout(OLLAMA_DISCOVERY_TIMEOUT_MS),
    });
    if (v1Response.ok) {
      const body = (await v1Response.json().catch(() => ({}))) as {
        data?: Array<{ id?: string }>;
      };
      const models: DiscoveredOllamaModel[] = (body.data ?? [])
        .map((m) => {
          const name = (m.id || '').trim();
          if (!name) return null;
          return { id: `ollama/${name}`, name };
        })
        .filter((m): m is DiscoveredOllamaModel => m !== null);
      return { reachable: true, models };
    }

    return { reachable: false, models: [], error: `HTTP ${tagsResponse.status}` };
  } catch (err) {
    const message = err instanceof Error ? err.message : 'Connection failed';
    return { reachable: false, models: [], error: message };
  }
}

/**
 * Test a key for a hosted open-model provider with one authenticated GET.
 *
 * OpenRouter lists its models without a key, so it is tested with its key
 * endpoint (`/key`); the others use the OpenAI-style `/models` list. A 401 or
 * 403 means a bad key; a 404 means the base URL does not point at an
 * OpenAI-compatible API; a network error is reported with the URL tried.
 *
 * @param provider - The hosted open-model provider
 * @param key - The API key to test
 * @param baseUrl - Base URL typed in Settings; the preset default when omitted
 * @returns Test result with valid flag and optional error
 */
export async function testCompatibleKey(
  provider: ApiKeyProvider,
  key: string,
  baseUrl?: string
): Promise<{ valid: boolean; error?: string }> {
  const base = (baseUrl?.trim() || COMPATIBLE_DEFAULT_BASE_URLS[provider] || '').replace(/\/+$/, '');
  if (!base) {
    return { valid: false, error: `Enter the ${provider} base URL first (it has no default).` };
  }
  try {
    const parsed = new URL(base);
    if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') {
      return { valid: false, error: 'Base URL must use http:// or https://' };
    }
  } catch {
    return { valid: false, error: 'Base URL is not a valid URL' };
  }
  const url = `${base}${provider === 'openrouter' ? '/key' : '/models'}`;
  try {
    const response = await fetch(url, {
      method: 'GET',
      headers: { Authorization: `Bearer ${key}` },
      signal: AbortSignal.timeout(API_KEY_TEST_TIMEOUT_MS),
    });
    if (response.ok) return { valid: true };
    if (response.status === 401 || response.status === 403) return { valid: false, error: 'Invalid API key' };
    if (response.status === 404) {
      return { valid: false, error: `Nothing answered at ${url}. Check the base URL.` };
    }
    return { valid: false, error: `HTTP ${response.status} from ${url}` };
  } catch (err) {
    const message = err instanceof Error ? err.message : 'Unknown error';
    return { valid: false, error: `Could not reach ${url}: ${message}` };
  }
}

/**
 * Test an API key by making a minimal request to the provider
 *
 * @param provider - The API key provider
 * @param key - The API key to test
 * @returns Test result with valid flag and optional error
 */
export async function testApiKey(
  provider: ApiKeyProvider,
  key: string,
  baseUrl?: string
): Promise<{ valid: boolean; error?: string }> {
  try {
    switch (provider) {
      case 'gemini': {
        const response = await fetch(
          `https://generativelanguage.googleapis.com/v1beta/models?key=${encodeURIComponent(key)}`,
          { method: 'GET', signal: AbortSignal.timeout(API_KEY_TEST_TIMEOUT_MS) }
        );
        if (response.ok) return { valid: true };
        const body = await response.json().catch(() => ({})) as Record<string, unknown>;
        const geminiError = body?.error;
        const errorMsg = typeof geminiError === 'object' && geminiError !== null
          ? (geminiError as Record<string, unknown>).message as string || `HTTP ${response.status}`
          : typeof geminiError === 'string' ? geminiError : `HTTP ${response.status}`;
        return { valid: false, error: errorMsg };
      }
      case 'anthropic': {
        const response = await fetch('https://api.anthropic.com/v1/messages', {
          method: 'POST',
          headers: {
            'x-api-key': key,
            'anthropic-version': '2023-06-01',
            'content-type': 'application/json',
          },
          body: JSON.stringify({
            model: 'claude-haiku-4-5-20251001',
            max_tokens: 1,
            messages: [{ role: 'user', content: 'hi' }],
          }),
          signal: AbortSignal.timeout(API_KEY_TEST_TIMEOUT_MS),
        });
        // 200 or 429 (rate limited) both mean the key is valid
        if (response.ok || response.status === 429) return { valid: true };
        if (response.status === 401) return { valid: false, error: 'Invalid API key' };
        return { valid: false, error: `HTTP ${response.status}` };
      }
      case 'openai': {
        const response = await fetch('https://api.openai.com/v1/models', {
          method: 'GET',
          headers: { 'Authorization': `Bearer ${key}` },
          signal: AbortSignal.timeout(API_KEY_TEST_TIMEOUT_MS),
        });
        if (response.ok) return { valid: true };
        if (response.status === 401) return { valid: false, error: 'Invalid API key' };
        return { valid: false, error: `HTTP ${response.status}` };
      }
      case 'deepseek': {
        // DeepSeek serves an OpenAI-compatible API, so the same
        // bearer-auth model listing validates the key.
        const response = await fetch(DEEPSEEK_MODELS_URL, {
          method: 'GET',
          headers: { 'Authorization': `Bearer ${key}` },
          signal: AbortSignal.timeout(API_KEY_TEST_TIMEOUT_MS),
        });
        if (response.ok) return { valid: true };
        if (response.status === 401) return { valid: false, error: 'Invalid API key' };
        return { valid: false, error: `HTTP ${response.status}` };
      }
      case 'qwen':
      case 'kimi':
      case 'glm':
      case 'minimax':
      case 'openrouter':
        return testCompatibleKey(provider, key, baseUrl);
      default:
        return { valid: false, error: `Unknown provider: ${provider}` };
    }
  } catch (err) {
    const message = err instanceof Error ? err.message : 'Unknown error';
    return { valid: false, error: message };
  }
}

export default router;
