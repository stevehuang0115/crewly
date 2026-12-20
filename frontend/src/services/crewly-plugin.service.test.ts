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

  it('unwraps the list envelope', async () => {
    mocked.get.mockResolvedValue({ data: { success: true, data: { items: [], registryReachable: false } } });
    expect(await fetchPlugins()).toEqual({ items: [], registryReachable: false });
    expect(mocked.get).toHaveBeenCalledWith('/api/crewly-plugins');
  });

  it('asks for teams and detail with an encoded id', async () => {
    mocked.get.mockResolvedValue({ data: { data: { teams: [], defaultTeam: null } } });
    await fetchPluginTeams();
    expect(mocked.get).toHaveBeenCalledWith('/api/crewly-plugins/teams');
    mocked.get.mockResolvedValue({ data: { data: { id: 'a b' } } });
    await fetchPluginDetail('a b');
    expect(mocked.get).toHaveBeenCalledWith('/api/crewly-plugins/a%20b');
  });

  it('throws the server message when a read fails', async () => {
    mocked.get.mockRejectedValue({ response: { data: { error: 'Plugin not found' } } });
    await expect(fetchPluginDetail('x')).rejects.toThrow('Plugin not found');
  });

  it('sends the owner team on install and returns the result', async () => {
    mocked.post.mockResolvedValue({ data: { success: true, message: 'Installed' } });
    expect(await installPlugin('video-studio', 'Marketing')).toEqual({ success: true, message: 'Installed' });
    expect(mocked.post).toHaveBeenCalledWith('/api/crewly-plugins/video-studio/install', { ownerTeam: 'Marketing' });
  });

  it('treats a 400 from install as a failed result, not a throw', async () => {
    mocked.post.mockRejectedValue({ response: { status: 400, data: { success: false, message: 'Needs Crewly 1.49' } } });
    expect(await installPlugin('video-studio')).toEqual({ success: false, message: 'Needs Crewly 1.49' });
  });

  it('throws on a 500 from update', async () => {
    mocked.post.mockRejectedValue({ response: { status: 500, data: { error: 'boom' } } });
    await expect(updatePlugin('video-studio')).rejects.toThrow('boom');
  });

  it('sends deleteData only as asked', async () => {
    mocked.post.mockResolvedValue({ data: { success: true, message: 'Removed' } });
    await uninstallPlugin('video-studio');
    expect(mocked.post).toHaveBeenLastCalledWith('/api/crewly-plugins/video-studio/uninstall', { deleteData: false });
    await uninstallPlugin('video-studio', true);
    expect(mocked.post).toHaveBeenLastCalledWith('/api/crewly-plugins/video-studio/uninstall', { deleteData: true });
  });

  it('changes owner, settings and prompts', async () => {
    mocked.put.mockResolvedValue({ data: { data: { nobodyHandlesChanges: false, ownerPending: false } } });
    await setPluginOwner('p', 'Sam');
    expect(mocked.put).toHaveBeenLastCalledWith('/api/crewly-plugins/p/owner', { team: 'Sam' });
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
