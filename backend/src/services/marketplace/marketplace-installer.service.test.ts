/**
 * Tests for the Marketplace Installer Service.
 *
 * Validates tar.gz extraction, checksum verification, _common/lib.sh
 * provisioning, manifest updates, and uninstall/update flows.
 */

import path from 'path';
import { mkdtemp, rm, readdir, readFile, mkdir, writeFile, stat } from 'fs/promises';
import os, { tmpdir, homedir } from 'os';
import { existsSync } from 'fs';
import { createHash } from 'crypto';
import * as tar from 'tar';
import type { MarketplaceItem } from '../../types/marketplace.types.js';

// ---------------------------------------------------------------------------
// Mock setup — must come before importing the module under test
// ---------------------------------------------------------------------------

// Redirect install paths to a temp directory during tests
let tempDir: string;

jest.mock('./marketplace.service.js', () => {
  const manifestItems: Array<Record<string, unknown>> = [];
  return {
    getInstallPath: (type: string, id: string) => {
      const typeDir = type === 'skill' ? 'skills' : type === 'model' ? 'models' : 'roles';
      // tempDir is set in beforeEach
      return path.join(tempDir, 'marketplace', typeDir, id);
    },
    loadManifest: jest.fn(async () => ({ schemaVersion: 1, items: [...manifestItems] })),
    saveManifest: jest.fn(async (manifest: { items: Array<Record<string, unknown>> }) => {
      manifestItems.length = 0;
      manifestItems.push(...manifest.items);
    }),
  };
});

// Mock findPackageRoot so ensureCommonLibs copies from our temp fixtures
const findPackageRootSpy = jest.fn((_dir: string) => tempDir);
jest.mock('../../utils/package-root.js', () => ({
  findPackageRoot: (dir: string) => findPackageRootSpy(dir),
}));

// Mock skill service and catalog service used by refreshSkillRegistrations
jest.mock('../skill/skill.service.js', () => ({
  getSkillService: () => ({ refresh: jest.fn().mockResolvedValue(undefined) }),
}));

jest.mock('../skill/skill-catalog.service.js', () => ({
  SkillCatalogService: {
    getInstance: () => ({ generateAgentCatalog: jest.fn().mockResolvedValue(undefined) }),
  },
}));

// We import after mocks are set up
import { installItem, uninstallItem, updateItem, ensureCommonLibs, resolveInstallFile, downloadItemTo, installItemFromDir } from './marketplace-installer.service.js';

// ---------------------------------------------------------------------------
// Helpers
// ---------------------------------------------------------------------------

/**
 * Create a tar.gz buffer from a map of relative filenames to file contents.
 */
async function createTarGz(files: Record<string, string>, baseDir?: string): Promise<Buffer> {
  const dir = baseDir || await mkdtemp(path.join(tmpdir(), 'tar-src-'));
  // Write files into a subdirectory so strip:1 works correctly
  const innerDir = path.join(dir, 'skill');
  await mkdir(innerDir, { recursive: true });

  for (const [name, content] of Object.entries(files)) {
    const filePath = path.join(innerDir, name);
    await mkdir(path.dirname(filePath), { recursive: true });
    await writeFile(filePath, content);
  }

  const archivePath = path.join(dir, 'archive.tar.gz');
  await tar.c({ gzip: true, file: archivePath, cwd: dir }, ['skill']);

  return readFile(archivePath);
}

/**
 * Convert string to ArrayBuffer for fetch mock (proper Node Buffer to ArrayBuffer conversion).
 */
function toArrayBuffer(str: string): ArrayBuffer {
  const buf = Buffer.from(str);
  return buf.buffer.slice(buf.byteOffset, buf.byteOffset + buf.byteLength);
}

function makeFakeItem(overrides: Partial<MarketplaceItem> = {}): MarketplaceItem {
  return {
    id: 'test-skill',
    type: 'skill',
    name: 'Test Skill',
    description: 'A test skill',
    author: 'test',
    version: '1.0.0',
    category: 'development',
    tags: ['test'],
    license: 'MIT',
    downloads: 0,
    rating: 5,
    createdAt: '2025-01-01',
    updatedAt: '2025-01-01',
    assets: {
      archive: 'skills/test-skill/test-skill-1.0.0.tar.gz',
    },
    ...overrides,
  };
}

// ---------------------------------------------------------------------------
// Tests
// ---------------------------------------------------------------------------

describe('marketplace-installer.service', () => {
  beforeEach(async () => {
    tempDir = await mkdtemp(path.join(tmpdir(), 'mp-test-'));
    // Reset manifest
    const { loadManifest, saveManifest } = jest.requireMock('./marketplace.service.js');
    loadManifest.mockClear();
    saveManifest.mockClear();
    await saveManifest({ schemaVersion: 1, items: [] });
    findPackageRootSpy.mockClear();
  });

  afterEach(async () => {
    await rm(tempDir, { recursive: true, force: true });
  });

  describe('installItem — tar.gz extraction', () => {
    it('extracts tar.gz archives into the install directory', async () => {
      const archiveBuffer = await createTarGz({
        'execute.sh': '#!/bin/bash\necho hello',
        'skill.json': '{"id":"test-skill"}',
        'instructions.md': '# Test',
      });

      const checksum = 'sha256:' + createHash('sha256').update(archiveBuffer).digest('hex');
      const item = makeFakeItem({
        assets: { archive: 'skills/test-skill/test-skill-1.0.0.tar.gz', checksum },
      });

      // Mock fetch to return our archive
      global.fetch = jest.fn().mockResolvedValue({
        ok: true,
        arrayBuffer: () => Promise.resolve(archiveBuffer.buffer.slice(
          archiveBuffer.byteOffset,
          archiveBuffer.byteOffset + archiveBuffer.byteLength
        )),
      });

      const result = await installItem(item);
      expect(result.success).toBe(true);
      expect(result.message).toContain('Installed Test Skill v1.0.0');

      // Verify files were extracted (not a raw .tar.gz sitting on disk)
      const installDir = path.join(tempDir, 'marketplace', 'skills', 'test-skill');
      const files = await readdir(installDir);
      expect(files).toContain('execute.sh');
      expect(files).toContain('skill.json');
      expect(files).toContain('instructions.md');

      // Verify content
      const content = await readFile(path.join(installDir, 'execute.sh'), 'utf-8');
      expect(content).toBe('#!/bin/bash\necho hello');
    });

    it('rejects archives with checksum mismatch', async () => {
      const archiveBuffer = await createTarGz({ 'execute.sh': 'echo hi' });

      const item = makeFakeItem({
        assets: {
          archive: 'skills/test-skill/test-skill-1.0.0.tar.gz',
          checksum: 'sha256:0000000000000000000000000000000000000000000000000000000000000000',
        },
      });

      global.fetch = jest.fn().mockResolvedValue({
        ok: true,
        arrayBuffer: () => Promise.resolve(archiveBuffer.buffer.slice(
          archiveBuffer.byteOffset,
          archiveBuffer.byteOffset + archiveBuffer.byteLength
        )),
      });

      const result = await installItem(item);
      expect(result.success).toBe(false);
      expect(result.message).toContain('Checksum mismatch');
    });

    it('returns error when no downloadable asset', async () => {
      const item = makeFakeItem({ assets: {} });
      const result = await installItem(item);
      expect(result.success).toBe(false);
      expect(result.message).toContain('No downloadable asset');
    });

    it('returns error on download failure', async () => {
      const item = makeFakeItem();
      global.fetch = jest.fn().mockResolvedValue({
        ok: false,
        status: 404,
        statusText: 'Not Found',
      });

      const result = await installItem(item);
      expect(result.success).toBe(false);
      expect(result.message).toContain('Download failed: 404');
    });
  });

  describe('installItem — manifest updates', () => {
    it('adds the installed item to the manifest', async () => {
      const archiveBuffer = await createTarGz({ 'execute.sh': 'echo ok' });
      const item = makeFakeItem();

      global.fetch = jest.fn().mockResolvedValue({
        ok: true,
        arrayBuffer: () => Promise.resolve(archiveBuffer.buffer.slice(
          archiveBuffer.byteOffset,
          archiveBuffer.byteOffset + archiveBuffer.byteLength
        )),
      });

      const result = await installItem(item);
      expect(result.success).toBe(true);
      expect(result.item).toBeDefined();
      expect(result.item?.id).toBe('test-skill');
      expect(result.item?.version).toBe('1.0.0');

      const { saveManifest } = jest.requireMock('./marketplace.service.js');
      expect(saveManifest).toHaveBeenCalled();
      const savedManifest = saveManifest.mock.calls[saveManifest.mock.calls.length - 1][0];
      expect(savedManifest.items.length).toBe(1);
      expect(savedManifest.items[0].id).toBe('test-skill');
    });

    it('records the content hash of the installed folder on install and again on update', async () => {
      const { treeHash } = await import('../../../../config/plugins/tree-hash.js');
      const serveArchive = async (body: string): Promise<void> => {
        const buf = await createTarGz({ 'execute.sh': body });
        global.fetch = jest.fn().mockResolvedValue({
          ok: true,
          arrayBuffer: () => Promise.resolve(buf.buffer.slice(buf.byteOffset, buf.byteOffset + buf.byteLength)),
        });
      };
      const { saveManifest } = jest.requireMock('./marketplace.service.js');
      const lastRecord = () => saveManifest.mock.calls[saveManifest.mock.calls.length - 1][0].items[0];
      const installDir = path.join(tempDir, 'marketplace', 'skills', 'test-skill');

      await serveArchive('echo v1');
      expect((await installItem(makeFakeItem())).success).toBe(true);
      expect(lastRecord().contentHash).toBe(treeHash(installDir).checksum);

      const first = lastRecord().contentHash;
      await serveArchive('echo v2');
      expect((await updateItem(makeFakeItem({ version: '2.0.0' }))).success).toBe(true);
      expect(lastRecord().contentHash).toBe(treeHash(installDir).checksum);
      expect(lastRecord().contentHash).not.toBe(first);
    });
  });

  describe('uninstallItem', () => {
    it('removes directory and manifest entry', async () => {
      // First install an item
      const archiveBuffer = await createTarGz({ 'execute.sh': 'echo ok' });
      const item = makeFakeItem();

      global.fetch = jest.fn().mockResolvedValue({
        ok: true,
        arrayBuffer: () => Promise.resolve(archiveBuffer.buffer.slice(
          archiveBuffer.byteOffset,
          archiveBuffer.byteOffset + archiveBuffer.byteLength
        )),
      });

      await installItem(item);

      const installDir = path.join(tempDir, 'marketplace', 'skills', 'test-skill');
      expect(existsSync(installDir)).toBe(true);

      // Now uninstall
      const result = await uninstallItem('test-skill');
      expect(result.success).toBe(true);
      expect(existsSync(installDir)).toBe(false);
    });

    it('returns error for non-installed items', async () => {
      const result = await uninstallItem('nonexistent');
      expect(result.success).toBe(false);
      expect(result.message).toContain('not installed');
    });
  });

  describe('updateItem', () => {
    it('uninstalls then reinstalls with new version', async () => {
      const archiveBuffer = await createTarGz({ 'execute.sh': 'echo v1' });
      const item = makeFakeItem();

      global.fetch = jest.fn().mockResolvedValue({
        ok: true,
        arrayBuffer: () => Promise.resolve(archiveBuffer.buffer.slice(
          archiveBuffer.byteOffset,
          archiveBuffer.byteOffset + archiveBuffer.byteLength
        )),
      });

      await installItem(item);

      // Update with v2
      const archiveV2 = await createTarGz({ 'execute.sh': 'echo v2' });
      const itemV2 = makeFakeItem({ version: '2.0.0' });

      global.fetch = jest.fn().mockResolvedValue({
        ok: true,
        arrayBuffer: () => Promise.resolve(archiveV2.buffer.slice(
          archiveV2.byteOffset,
          archiveV2.byteOffset + archiveV2.byteLength
        )),
      });

      const result = await updateItem(itemV2);
      expect(result.success).toBe(true);
      expect(result.message).toContain('v2.0.0');
    });

    it('downloads into a folder without installing, then installs from that folder (the install check)', async () => {
      const item = makeFakeItem({ id: 'held-skill', name: 'Held Skill', version: '1.0.0', assets: { archive: 'config/skills/agent/marketplace/held-skill' }, metadata: { files: ['SKILL.md', 'execute.sh'] } });
      const fetchMock = jest.fn(async (url: string) => ({ ok: true, arrayBuffer: () => Promise.resolve(toArrayBuffer(`${path.basename(url)} body`)) }));
      global.fetch = fetchMock as unknown as typeof fetch;
      const hold = path.join(tempDir, 'hold', 'abc');
      const finalPath = path.join(tempDir, 'marketplace', 'skills', 'held-skill');

      const down = await downloadItemTo(item, hold);
      expect(down.success).toBe(true);
      expect(await readFile(path.join(hold, 'SKILL.md'), 'utf-8')).toBe('SKILL.md body');
      // Nothing is installed or recorded yet.
      expect(existsSync(finalPath)).toBe(false);
      const { loadManifest } = jest.requireMock('./marketplace.service.js') as { loadManifest: () => Promise<{ items: Array<{ id: string }> }> };
      expect((await loadManifest()).items.find((i) => i.id === 'held-skill')).toBeUndefined();

      const calls = fetchMock.mock.calls.length;
      const done = await installItemFromDir(item, hold);
      expect(done.success).toBe(true);
      expect(done.item?.installPath).toBe(finalPath);
      expect(await readFile(path.join(finalPath, 'execute.sh'), 'utf-8')).toBe('execute.sh body');
      expect(existsSync(hold)).toBe(false);
      // Installed from the folder: nothing was downloaded a second time.
      expect(fetchMock.mock.calls.length).toBe(calls);
      expect((await loadManifest()).items.find((i) => i.id === 'held-skill')).toBeDefined();
    });

    it('removes the folder when a download into it fails', async () => {
      const item = makeFakeItem({ id: 'held-skill', assets: { archive: 'config/skills/agent/marketplace/held-skill' }, metadata: { files: ['SKILL.md'] } });
      global.fetch = jest.fn().mockResolvedValue({ ok: false, status: 404, statusText: 'Not Found' });
      const hold = path.join(tempDir, 'hold', 'gone');
      const down = await downloadItemTo(item, hold);
      expect(down).toEqual({ success: false, message: 'Failed to download SKILL.md: 404 Not Found' });
      expect(existsSync(hold)).toBe(false);
    });

    it('keeps the final directory and manifest path after a GitHub-source update (no -update-tmp wipe)', async () => {
      // Regression: the temp install used to finalize into the manifest, so the
      // following uninstall removed the temp directory instead of the old one and
      // rename() failed with ENOENT — leaving the skill uninstalled.
      const files = ['SKILL.md', 'execute.sh', 'skill.json'];
      const sourcePath = 'config/skills/agent/marketplace/gh-skill';
      const makeGitHubItem = (version: string) => makeFakeItem({
        id: 'gh-skill',
        name: 'GitHub Skill',
        version,
        assets: { archive: sourcePath },
        metadata: { files },
      });
      const fetchFor = (version: string) => jest.fn(async (url: string) => ({
        ok: true,
        arrayBuffer: () => Promise.resolve(toArrayBuffer(`${path.basename(url)} ${version}`)),
      }));

      global.fetch = fetchFor('1.0.0') as unknown as typeof fetch;
      const first = await installItem(makeGitHubItem('1.0.0'));
      expect(first.success).toBe(true);

      global.fetch = fetchFor('2.0.0') as unknown as typeof fetch;
      const result = await updateItem(makeGitHubItem('2.0.0'));
      expect(result.success).toBe(true);

      const finalPath = path.join(tempDir, 'marketplace', 'skills', 'gh-skill');
      expect(existsSync(finalPath)).toBe(true);
      expect(existsSync(`${finalPath}-update-tmp`)).toBe(false);
      expect(await readFile(path.join(finalPath, 'SKILL.md'), 'utf-8')).toBe('SKILL.md 2.0.0');
      expect(result.item?.installPath).toBe(finalPath);
      expect(result.item?.version).toBe('2.0.0');
    });

    it('keeps the final directory after a tar.gz update', async () => {
      const item = makeFakeItem({ id: 'tgz-skill', assets: { archive: 'skills/tgz-skill/tgz-skill-1.0.0.tar.gz' } });
      const v1 = await createTarGz({ 'execute.sh': 'echo v1' });
      global.fetch = jest.fn().mockResolvedValue({ ok: true, arrayBuffer: () => Promise.resolve(v1.buffer.slice(v1.byteOffset, v1.byteOffset + v1.byteLength)) });
      expect((await installItem(item)).success).toBe(true);

      const v2 = await createTarGz({ 'execute.sh': 'echo v2' });
      global.fetch = jest.fn().mockResolvedValue({ ok: true, arrayBuffer: () => Promise.resolve(v2.buffer.slice(v2.byteOffset, v2.byteOffset + v2.byteLength)) });
      const result = await updateItem(makeFakeItem({ id: 'tgz-skill', version: '2.0.0', assets: { archive: 'skills/tgz-skill/tgz-skill-2.0.0.tar.gz' } }));
      expect(result.success).toBe(true);

      const finalPath = path.join(tempDir, 'marketplace', 'skills', 'tgz-skill');
      expect(existsSync(finalPath)).toBe(true);
      expect(existsSync(`${finalPath}-update-tmp`)).toBe(false);
      expect(await readFile(path.join(finalPath, 'execute.sh'), 'utf-8')).toBe('echo v2');
      expect(result.item?.installPath).toBe(finalPath);
    });
  });

  describe('installItem — local asset loading', () => {
    const localAssetsBase = path.join(homedir(), '.crewly', 'marketplace', 'assets');
    const localAssetDir = path.join(localAssetsBase, 'skills', 'local-skill');
    const localAssetFile = path.join(localAssetDir, 'local-skill-1.0.0.tar.gz');

    afterEach(async () => {
      await rm(localAssetDir, { recursive: true, force: true });
    });

    it('installs from local assets when file exists on disk', async () => {
      // Create a tar.gz archive and place it in the local assets directory
      const archiveBuffer = await createTarGz({
        'execute.sh': '#!/bin/bash\necho local',
        'skill.json': '{"id":"local-skill"}',
      });

      await mkdir(localAssetDir, { recursive: true });
      await writeFile(localAssetFile, archiveBuffer);

      const item = makeFakeItem({
        id: 'local-skill',
        name: 'Local Skill',
        assets: { archive: 'skills/local-skill/local-skill-1.0.0.tar.gz' },
      });

      // Set up fetch to fail — should NOT be called
      global.fetch = jest.fn().mockResolvedValue({
        ok: false,
        status: 404,
        statusText: 'Not Found',
      });

      const result = await installItem(item);
      expect(result.success).toBe(true);
      expect(result.message).toContain('Installed Local Skill');

      // Verify fetch was NOT called (asset loaded from local disk)
      expect(global.fetch).not.toHaveBeenCalled();

      // Verify files were extracted
      const installDir = path.join(tempDir, 'marketplace', 'skills', 'local-skill');
      const files = await readdir(installDir);
      expect(files).toContain('execute.sh');
    });

    it('falls back to remote download when local asset does not exist', async () => {
      const archiveBuffer = await createTarGz({ 'execute.sh': 'echo remote' });
      const item = makeFakeItem({
        assets: { archive: 'skills/test-skill/test-skill-1.0.0.tar.gz' },
      });

      global.fetch = jest.fn().mockResolvedValue({
        ok: true,
        arrayBuffer: () => Promise.resolve(archiveBuffer.buffer.slice(
          archiveBuffer.byteOffset,
          archiveBuffer.byteOffset + archiveBuffer.byteLength
        )),
      });

      const result = await installItem(item);
      expect(result.success).toBe(true);

      // Verify fetch WAS called (no local asset)
      expect(global.fetch).toHaveBeenCalled();
    });
  });

  describe('ensureCommonLibs', () => {
    it('copies agent and root _common/lib.sh to marketplace directory', async () => {
      // Set up source files in temp dir (our mocked package root)
      const agentCommonDir = path.join(tempDir, 'config', 'skills', 'agent', '_common');
      const rootCommonDir = path.join(tempDir, 'config', 'skills', '_common');
      await mkdir(agentCommonDir, { recursive: true });
      await mkdir(rootCommonDir, { recursive: true });
      await writeFile(path.join(agentCommonDir, 'lib.sh'), '#!/bin/bash\n# agent common');
      await writeFile(path.join(rootCommonDir, 'lib.sh'), '#!/bin/bash\n# root common');

      await ensureCommonLibs();

      // Verify findPackageRoot was called to resolve the package root
      expect(findPackageRootSpy).toHaveBeenCalled();
    });

    it('also copies the plugin settings/prompt helpers, executable, next to lib.sh', async () => {
      const rootCommonDir = path.join(tempDir, 'config', 'skills', '_common');
      await mkdir(rootCommonDir, { recursive: true });
      await writeFile(path.join(rootCommonDir, 'lib.sh'), '#!/bin/bash\n# root common');
      for (const f of ['plugin-data.sh', 'plugin-setting', 'plugin-prompt']) {
        await writeFile(path.join(rootCommonDir, f), `#!/bin/bash\n# ${f}`);
      }
      const fakeHome = path.join(tempDir, 'home');
      await mkdir(fakeHome, { recursive: true });
      const homeSpy = jest.spyOn(os, 'homedir').mockReturnValue(fakeHome);
      try {
        await ensureCommonLibs();
      } finally {
        homeSpy.mockRestore();
      }
      const dest = path.join(fakeHome, '.crewly', 'marketplace', '_common');
      for (const f of ['lib.sh', 'plugin-data.sh', 'plugin-setting', 'plugin-prompt']) {
        expect(await readFile(path.join(dest, f), 'utf8')).toContain('#!/bin/bash');
      }
      expect((await stat(path.join(dest, 'plugin-setting'))).mode & 0o111).toBeTruthy();
    });
  });

  describe('installItem — GitHub-sourced skills', () => {
    it('successfully installs by downloading SKILL.md and execute.sh individually', async () => {
      const item = makeFakeItem({
        id: 'github-skill',
        name: 'GitHub Skill',
        assets: { archive: 'config/skills/agent/github-skill' },
      });

      // Mock fetch to return individual files
      global.fetch = jest.fn().mockImplementation((url: string) => {
        if (url.includes('SKILL.md')) {
          return Promise.resolve({
            ok: true,
            arrayBuffer: () => Promise.resolve(toArrayBuffer('---\nname: GitHub Skill\n---\n# GitHub Skill')),
          });
        }
        if (url.includes('execute.sh')) {
          return Promise.resolve({
            ok: true,
            arrayBuffer: () => Promise.resolve(toArrayBuffer('#!/bin/bash\necho github')),
          });
        }
        return Promise.resolve({ ok: false, status: 404, statusText: 'Not Found' });
      });

      const result = await installItem(item);
      expect(result.success).toBe(true);
      expect(result.message).toContain('Installed GitHub Skill v1.0.0');

      // Verify files were downloaded
      const installDir = path.join(tempDir, 'marketplace', 'skills', 'github-skill');
      const files = await readdir(installDir);
      expect(files).toContain('SKILL.md');
      expect(files).toContain('execute.sh');

      // Verify content
      const executeContent = await readFile(path.join(installDir, 'execute.sh'), 'utf-8');
      expect(executeContent).toBe('#!/bin/bash\necho github');
    });

    it('installs with only SKILL.md when execute.sh is missing but not required', async () => {
      const item = makeFakeItem({
        id: 'minimal-skill',
        name: 'Minimal Skill',
        assets: { archive: 'config/skills/agent/minimal-skill' },
        metadata: { skillType: 'mcp', files: ['SKILL.md'] },
      });

      // Mock fetch to return only SKILL.md
      global.fetch = jest.fn().mockImplementation((url: string) => {
        if (url.includes('SKILL.md')) {
          return Promise.resolve({
            ok: true,
            arrayBuffer: () => Promise.resolve(toArrayBuffer('---\nname: Minimal\n---')),
          });
        }
        return Promise.resolve({ ok: false, status: 404, statusText: 'Not Found' });
      });

      const result = await installItem(item);
      expect(result.success).toBe(true);
      expect(result.message).toContain('Installed Minimal Skill v1.0.0');

      // Verify only SKILL.md exists
      const installDir = path.join(tempDir, 'marketplace', 'skills', 'minimal-skill');
      const files = await readdir(installDir);
      expect(files).toContain('SKILL.md');
    });

    it('fails if SKILL.md returns 404', async () => {
      const item = makeFakeItem({
        id: 'broken-skill',
        name: 'Broken Skill',
        assets: { archive: 'config/skills/agent/broken-skill' },
      });

      // Mock fetch to fail on SKILL.md
      global.fetch = jest.fn().mockImplementation((url: string) => {
        if (url.includes('SKILL.md')) {
          return Promise.resolve({ ok: false, status: 404, statusText: 'Not Found' });
        }
        return Promise.resolve({
          ok: true,
          arrayBuffer: () => Promise.resolve(toArrayBuffer('content')),
        });
      });

      const result = await installItem(item);
      expect(result.success).toBe(false);
      expect(result.message).toContain('Failed to download SKILL.md');
    });

    it('fails if execute.sh returns 404', async () => {
      const item = makeFakeItem({
        id: 'no-exec-skill',
        name: 'No Exec Skill',
        assets: { archive: 'config/skills/agent/no-exec-skill' },
      });

      // Mock fetch to fail on execute.sh
      global.fetch = jest.fn().mockImplementation((url: string) => {
        if (url.includes('execute.sh')) {
          return Promise.resolve({ ok: false, status: 404, statusText: 'Not Found' });
        }
        return Promise.resolve({
          ok: true,
          arrayBuffer: () => Promise.resolve(toArrayBuffer('content')),
        });
      });

      const result = await installItem(item);
      expect(result.success).toBe(false);
      expect(result.message).toContain('Failed to download execute.sh');
    });

    it('installs nested files listed in metadata.files into subdirectories (#800)', async () => {
      const item = makeFakeItem({
        id: 'nested-skill',
        name: 'Nested Skill',
        assets: { archive: 'config/skills/agent/nested-skill' },
        metadata: { files: ['SKILL.md', 'templates/LaunchVideo.tsx', 'templates/deep/A.tsx'] },
      });
      global.fetch = jest.fn().mockImplementation((url: string) => Promise.resolve({
        ok: true,
        arrayBuffer: () => Promise.resolve(toArrayBuffer(`from ${url.split('/nested-skill/')[1]}`)),
      }));

      const result = await installItem(item);
      expect(result.success).toBe(true);
      const installDir = path.join(tempDir, 'marketplace', 'skills', 'nested-skill');
      expect(await readFile(path.join(installDir, 'templates', 'LaunchVideo.tsx'), 'utf-8')).toBe('from templates/LaunchVideo.tsx');
      expect(await readFile(path.join(installDir, 'templates', 'deep', 'A.tsx'), 'utf-8')).toBe('from templates/deep/A.tsx');
    });

    it('never writes an optional file whose path escapes the install directory', async () => {
      const item = makeFakeItem({
        id: 'escape-skill',
        name: 'Escape Skill',
        assets: { archive: 'config/skills/agent/escape-skill' },
        metadata: { files: ['SKILL.md', '../escaped.txt'] },
      });
      global.fetch = jest.fn().mockImplementation(() => Promise.resolve({
        ok: true,
        arrayBuffer: () => Promise.resolve(toArrayBuffer('x')),
      }));

      const result = await installItem(item);
      expect(result.success).toBe(true);
      expect(existsSync(path.join(tempDir, 'marketplace', 'skills', 'escaped.txt'))).toBe(false);
    });
  });

  describe('resolveInstallFile', () => {
    const root = path.join(path.sep, 'tmp', 'skills', 'x');

    it('resolves flat and nested entries inside the install directory', () => {
      expect(resolveInstallFile(root, 'SKILL.md')).toBe(path.join(root, 'SKILL.md'));
      expect(resolveInstallFile(root, 'templates/A.tsx')).toBe(path.join(root, 'templates', 'A.tsx'));
      expect(resolveInstallFile(root, 'a/../b.sh')).toBe(path.join(root, 'b.sh'));
    });

    it('rejects absolute paths, escapes and the directory itself', () => {
      expect(resolveInstallFile(root, '../y/SKILL.md')).toBeNull();
      expect(resolveInstallFile(root, 'a/../../y')).toBeNull();
      expect(resolveInstallFile(root, path.join(path.sep, 'etc', 'passwd'))).toBeNull();
      expect(resolveInstallFile(root, '.')).toBeNull();
      expect(resolveInstallFile(root, '')).toBeNull();
    });

    it('accepts a file whose name merely starts with two dots', () => {
      expect(resolveInstallFile(root, '..notes.md')).toBe(path.join(root, '..notes.md'));
    });
  });

  describe('installItem — checksum validation edge cases', () => {
    it('returns error for invalid checksum format (no colon separator)', async () => {
      const archiveBuffer = await createTarGz({ 'execute.sh': 'echo hi' });

      const item = makeFakeItem({
        assets: {
          archive: 'skills/test-skill/test-skill-1.0.0.tar.gz',
          checksum: 'invalidformatwithnocolon',
        },
      });

      global.fetch = jest.fn().mockResolvedValue({
        ok: true,
        arrayBuffer: () => Promise.resolve(archiveBuffer.buffer.slice(
          archiveBuffer.byteOffset,
          archiveBuffer.byteOffset + archiveBuffer.byteLength
        )),
      });

      const result = await installItem(item);
      expect(result.success).toBe(false);
      expect(result.message).toContain('Invalid checksum format');
      expect(result.message).toContain('expected "algo:hash"');
    });

    it('returns error for unsupported checksum algorithm (e.g., "md5:abc123")', async () => {
      const archiveBuffer = await createTarGz({ 'execute.sh': 'echo hi' });

      const item = makeFakeItem({
        assets: {
          archive: 'skills/test-skill/test-skill-1.0.0.tar.gz',
          checksum: 'md5:5d41402abc4b2a76b9719d911017c592',
        },
      });

      global.fetch = jest.fn().mockResolvedValue({
        ok: true,
        arrayBuffer: () => Promise.resolve(archiveBuffer.buffer.slice(
          archiveBuffer.byteOffset,
          archiveBuffer.byteOffset + archiveBuffer.byteLength
        )),
      });

      const result = await installItem(item);
      expect(result.success).toBe(false);
      expect(result.message).toContain('Unsupported checksum algorithm "md5"');
      expect(result.message).toContain('Only sha256 is supported');
    });
  });

  describe('installItem — non-archive assets (model files)', () => {
    it('writes raw file instead of extracting when item type is model with no .tar.gz in assetPath', async () => {
      const modelData = Buffer.from('MOCK_MODEL_BINARY_DATA');

      const item = makeFakeItem({
        id: 'test-model',
        name: 'Test Model',
        type: 'model',
        assets: {
          model: 'models/test-model/model.bin',
        },
      });

      global.fetch = jest.fn().mockResolvedValue({
        ok: true,
        arrayBuffer: () => Promise.resolve(modelData.buffer.slice(
          modelData.byteOffset,
          modelData.byteOffset + modelData.byteLength
        )),
      });

      const result = await installItem(item);
      expect(result.success).toBe(true);
      expect(result.message).toContain('Installed Test Model v1.0.0');

      // Verify raw file was written (not extracted as archive)
      const installDir = path.join(tempDir, 'marketplace', 'models', 'test-model');
      const files = await readdir(installDir);
      expect(files).toContain('model.bin');

      // Verify content is exactly what we sent
      const content = await readFile(path.join(installDir, 'model.bin'));
      expect(content.toString()).toBe('MOCK_MODEL_BINARY_DATA');
    });

    it('writes raw file for skill asset with non-.tar.gz extension', async () => {
      const rawData = Buffer.from('#!/bin/bash\necho raw install');

      const item = makeFakeItem({
        id: 'raw-skill',
        name: 'Raw Skill',
        assets: {
          archive: 'skills/raw-skill/install.sh',
        },
      });

      global.fetch = jest.fn().mockResolvedValue({
        ok: true,
        arrayBuffer: () => Promise.resolve(rawData.buffer.slice(
          rawData.byteOffset,
          rawData.byteOffset + rawData.byteLength
        )),
      });

      const result = await installItem(item);
      expect(result.success).toBe(true);

      // Verify raw file exists
      const installDir = path.join(tempDir, 'marketplace', 'skills', 'raw-skill');
      const files = await readdir(installDir);
      expect(files).toContain('install.sh');

      const content = await readFile(path.join(installDir, 'install.sh'), 'utf-8');
      expect(content).toBe('#!/bin/bash\necho raw install');
    });
  });
});
