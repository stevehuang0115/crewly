import { describe, it, expect, vi, beforeEach } from 'vitest';
import { render, screen, waitFor, fireEvent } from '@testing-library/react';
import { PluginSettingsPanel } from './PluginSettingsPanel';
import * as svc from '../../services/crewly-plugin.service';

vi.mock('../../services/crewly-plugin.service');

describe('PluginSettingsPanel', () => {
  beforeEach(() => {
    vi.resetAllMocks();
    vi.mocked(svc.fetchPluginSettings).mockResolvedValue({
      values: { quality: 'high' },
      defaults: { quality: 'high' },
      schema: { properties: { quality: { type: 'string', enum: ['high', 'low'] } } },
    } as never);
    vi.mocked(svc.fetchPluginPrompts).mockResolvedValue([
      { name: 'intro', source: 'default', overridden: false, defaultChangedSinceEdit: false, defaultText: 'Hello' },
    ] as never);
  });

  it('shows the settings form and saves a change', async () => {
    vi.mocked(svc.savePluginSettings).mockResolvedValue({ quality: 'low' } as never);
    const onNotice = vi.fn();
    render(<PluginSettingsPanel pluginId="video-studio" onNotice={onNotice} />);
    const select = await screen.findByRole('combobox');
    fireEvent.change(select, { target: { value: 'low' } });
    fireEvent.click(screen.getByText('Save settings'));
    await waitFor(() => expect(svc.savePluginSettings).toHaveBeenCalledWith('video-studio', { quality: 'low' }));
  });

  it('lists the prompts with their state', async () => {
    render(<PluginSettingsPanel pluginId="video-studio" onNotice={vi.fn()} />);
    expect(await screen.findByText('intro')).toBeInTheDocument();
    expect(screen.getByText('Default')).toBeInTheDocument();
  });
});
