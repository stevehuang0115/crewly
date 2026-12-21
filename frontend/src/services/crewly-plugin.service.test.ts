import { describe, it, expect, vi, beforeEach } from 'vitest';
import axios from 'axios';
import {
  fetchPlugins,
  fetchPluginDetail,
  installPlugin,
  updatePlugin,
  uninstallPlugin,
  setPluginOwner,
  savePluginSettings,
  savePluginPrompt,
  resetPluginPrompt,
  fetchPluginTeams,
} from './crewly-plugin.service';

vi.mock('axios');
const mocked = vi.mocked(axios, true);

describe('crewly-plugin.service', () => {
  beforeEach(() => vi.resetAllMocks());

  const wire = (over: Record<string, unknown> = {}) => ({
    id: 'video-studio', name: 'Video Studio', description: 'd', author: 'Crewly', category: 'media',
    latestVersion: '1.2.0', installedVersion: null, updateAvailable: false, updateBlockedReason: null,
    permissions: null, permissionsAdded: null, requirements: null,
    skills: [
      { id: 'a', required: true, version: '1', state: 'yours_already' },
      { id: 'b', required: false, version: '1', state: 'edited_by_you' },
      { id: 'c', required: false, version: '1', state: 'not_installed' },
    ],
    sidecar: { appId: 'app1', title: 'Studio', publishPending: false, publishError: null, ownerTeam: null, ownerNotice: null, nobodyHandlesChanges: true },
    inRegistry: true, ...over,
  });
  const job = (state: string, extra: Record<string, unknown> = {}) => ({ data: { data: { jobId: 'j1', pluginId: 'p', kind: 'install', state, result: null, error: null, ...extra } } });

  it('maps the list and reports a registry error', async () => {
    mocked.get.mockResolvedValue({ data: { data: { plugins: [wire()], signedIn: false, registryError: 'offline' } } });
    const list = await fetchPlugins();
    expect(mocked.get).toHaveBeenCalledWith('/api/crewly-plugins');
    expect(list.registryReachable).toBe(false);
    expect(list.registryError).toBe('offline');
    expect(list.items[0]).toMatchObject({ id: 'video-studio', version: '1.2.0', installed: false, adoptableSkills: ['a'], hasUi: true });
  });

  it('maps skill states and the owner line in the detail', async () => {
    mocked.get.mockResolvedValue({ data: { data: { plugin: wire(), signedIn: true, registryError: null } } });
    const d = await fetchPluginDetail('a b');
    expect(mocked.get).toHaveBeenCalledWith('/api/crewly-plugins/a%20b');
    expect(d.skills.map((s) => s.state)).toEqual(['adoptable', 'edited', 'not-installed']);
    expect(d.skills[1].modified).toBe(true);
    expect(d.owner.nobodyHandlesChanges).toBe(true);
    expect(d.openUrl).toBe('https://apps.crewlyai.com/app1');
    expect(d.signedIn).toBe(true);
  });

  it('carries null permissions, requirements and permissionsAdded as unknown, and the board flag', async () => {
    mocked.get.mockResolvedValue({ data: { data: { plugin: wire(), signedIn: true, registryError: null } } });
    const d = await fetchPluginDetail('x');
    expect(d.permissionsUnknown).toBe(true);
    expect(d.requirementsUnknown).toBe(true);
    expect(d.permissionsAdded).toBeNull();
    expect(d.owner.boardReady).toBe(true);
    mocked.get.mockResolvedValue({ data: { data: { plugin: wire({ sidecar: null, permissions: {}, requirements: [], permissionsAdded: [] }), signedIn: true, registryError: null } } });
    const e = await fetchPluginDetail('x');
    expect(e.permissionsUnknown).toBe(false);
    expect(e.requirementsUnknown).toBe(false);
    expect(e.owner.boardReady).toBe(false);
  });

  it('keeps the real message over the error code in a failure', async () => {
    mocked.post.mockRejectedValue({ response: { status: 409, data: { error: 'no_board', message: 'Sign in first.' } } });
    expect(await installPlugin('p', '1')).toEqual({ success: false, message: 'Sign in first.' });
  });

  it('reads teams from /api/teams', async () => {
    mocked.get.mockResolvedValue({ data: { data: [{ id: 't1', name: 'Marketing' }] } });
    expect(await fetchPluginTeams()).toEqual({ teams: [{ id: 't1', name: 'Marketing' }], defaultTeam: 't1' });
    expect(mocked.get).toHaveBeenCalledWith('/api/teams');
  });

  it('throws the server message when a read fails', async () => {
    mocked.get.mockRejectedValue({ response: { data: { error: 'Plugin not found' } } });
    await expect(fetchPluginDetail('x')).rejects.toThrow('Plugin not found');
  });

  it('sends version and ownerTeam on install and polls the job to done', async () => {
    vi.useFakeTimers();
    mocked.post.mockResolvedValue(job('running'));
    mocked.get
      .mockResolvedValueOnce(job('running'))
      .mockResolvedValueOnce(job('done', { result: { success: true, message: 'Installed' } }));
    const p = installPlugin('video-studio', '1.2.0', 'Marketing');
    await vi.advanceTimersByTimeAsync(3000);
    expect(await p).toEqual({ success: true, message: 'Installed' });
    expect(mocked.post).toHaveBeenCalledWith('/api/crewly-plugins/video-studio/install', { version: '1.2.0', ownerTeam: 'Marketing' });
    expect(mocked.get).toHaveBeenLastCalledWith('/api/crewly-plugins/jobs/j1');
    vi.useRealTimers();
  });

  it('does not send ownerTeam when none is chosen', async () => {
    mocked.post.mockResolvedValue(job('done', { result: { success: true, message: 'ok' } }));
    await installPlugin('video-studio', '1.2.0');
    expect(mocked.post).toHaveBeenCalledWith('/api/crewly-plugins/video-studio/install', { version: '1.2.0' });
  });

  it('shows a skipped update and a failed job as not successful', async () => {
    mocked.post.mockResolvedValue(job('done', { result: { success: true, skipped: true, message: 'Skipped' } }));
    expect((await updatePlugin('p', '2')).success).toBe(false);
    mocked.post.mockResolvedValue(job('failed', { error: 'disk full' }));
    expect(await uninstallPlugin('p')).toEqual({ success: false, message: 'disk full' });
  });

  it('turns a 409 version_moved into a failed result, not a throw', async () => {
    mocked.post.mockRejectedValue({ response: { status: 409, data: { error: 'version_moved', message: 'A newer version is out' } } });
    expect(await installPlugin('p', '1')).toEqual({ success: false, message: 'A newer version is out' });
  });

  it('throws on a 500 from update', async () => {
    mocked.post.mockRejectedValue({ response: { status: 500, data: { error: 'boom' } } });
    await expect(updatePlugin('video-studio', '1')).rejects.toThrow('boom');
  });

  it('sends deleteData only as asked', async () => {
    mocked.post.mockResolvedValue(job('done', { result: { success: true, message: 'Removed' } }));
    await uninstallPlugin('video-studio');
    expect(mocked.post).toHaveBeenLastCalledWith('/api/crewly-plugins/video-studio/uninstall', { deleteData: false });
    await uninstallPlugin('video-studio', true);
    expect(mocked.post).toHaveBeenLastCalledWith('/api/crewly-plugins/video-studio/uninstall', { deleteData: true });
  });

  it('changes owner, settings and prompts', async () => {
    mocked.put.mockResolvedValue({ data: { data: wire() } });
    await setPluginOwner('p', 'Sam');
    expect(mocked.put).toHaveBeenLastCalledWith('/api/crewly-plugins/p/owner', { ownerTeam: 'Sam' });
    mocked.put.mockResolvedValue({ data: { data: { values: { a: 1 } } } });
    expect(await savePluginSettings('p', { a: 1 })).toEqual({ a: 1 });
    mocked.put.mockResolvedValue({ data: { data: { name: 'clip', overridden: true } } });
    await savePluginPrompt('p', 'clip', 'text');
    expect(mocked.put).toHaveBeenLastCalledWith('/api/crewly-plugins/p/prompts/clip', { text: 'text' });
    mocked.delete.mockResolvedValue({ data: { data: { name: 'clip', overridden: false } } });
    await resetPluginPrompt('p', 'clip');
    expect(mocked.delete).toHaveBeenCalledWith('/api/crewly-plugins/p/prompts/clip');
  });
});
