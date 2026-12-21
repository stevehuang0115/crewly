import { describe, it, expect, vi, beforeEach } from 'vitest';
import { render, screen, waitFor, fireEvent } from '@testing-library/react';
import { MemoryRouter } from 'react-router-dom';
import PluginList from './PluginList';
import { entryFixture } from './plugin-fixtures';
import * as svc from '../../services/crewly-plugin.service';

vi.mock('../../services/crewly-plugin.service');

const renderList = () => render(<MemoryRouter><PluginList /></MemoryRouter>);

describe('PluginList', () => {
  beforeEach(() => vi.resetAllMocks());

  it('shows a row per plugin', async () => {
    vi.mocked(svc.fetchPlugins).mockResolvedValue({ items: [entryFixture], registryReachable: true } as never);
    renderList();
    await waitFor(() => expect(screen.getByTestId('plugin-row-video-studio')).toBeInTheDocument());
  });

  it('says it when you already have some of the skills', async () => {
    vi.mocked(svc.fetchPlugins).mockResolvedValue({
      items: [{ ...entryFixture, adoptableSkills: ['clip-edit'] }],
      registryReachable: true,
    } as never);
    renderList();
    await waitFor(() => expect(screen.getByTestId('plugin-adopt-note-video-studio')).toHaveTextContent('Installing keeps them'));
  });

  it('shows the offline state when the registry is unreachable', async () => {
    vi.mocked(svc.fetchPlugins).mockResolvedValue({ items: [], registryReachable: false } as never);
    renderList();
    await waitFor(() => expect(screen.getByTestId('plugin-list-offline')).toBeInTheDocument());
  });

  it('shows an error state when the call fails', async () => {
    vi.mocked(svc.fetchPlugins).mockRejectedValue(new Error('boom'));
    renderList();
    await waitFor(() => expect(screen.getByTestId('plugin-list-error')).toBeInTheDocument());
  });

  it('search filters rows', async () => {
    vi.mocked(svc.fetchPlugins).mockResolvedValue({ items: [entryFixture], registryReachable: true } as never);
    renderList();
    await waitFor(() => screen.getByTestId('plugin-row-video-studio'));
    fireEvent.change(screen.getByTestId('plugin-search'), { target: { value: 'zzzz' } });
    expect(screen.queryByTestId('plugin-row-video-studio')).toBeNull();
  });
});
