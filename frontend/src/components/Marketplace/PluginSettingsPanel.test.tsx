import { describe, it, expect, vi, beforeEach } from 'vitest';
import { render, screen, waitFor, fireEvent } from '@testing-library/react';
import { PluginSettingsPanel, settingLabel } from './PluginSettingsPanel';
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

  it('shows a load failure with Try again instead of spinning forever', async () => {
    vi.mocked(svc.fetchPluginSettings).mockRejectedValueOnce(new Error('boom'));
    render(<PluginSettingsPanel pluginId="video-studio" onNotice={vi.fn()} />);
    expect(await screen.findByTestId('plugin-settings-error')).toHaveTextContent('boom');
    fireEvent.click(screen.getByTestId('plugin-settings-retry'));
    expect(await screen.findByTestId('plugin-settings')).toBeInTheDocument();
  });

  it('keeps the values and shows an error when a reload fails', async () => {
    const { rerender } = render(<PluginSettingsPanel pluginId="video-studio" reloadKey="1" onNotice={vi.fn()} />);
    await screen.findByRole('combobox');
    vi.mocked(svc.fetchPluginSettings).mockRejectedValueOnce(new Error('offline'));
    rerender(<PluginSettingsPanel pluginId="video-studio" reloadKey="2" onNotice={vi.fn()} />);
    expect(await screen.findByTestId('plugin-settings-reload-error')).toHaveTextContent('offline');
    expect(screen.getByRole('combobox')).toBeInTheDocument();
  });

  it('does not save an emptied number as 0', async () => {
    vi.mocked(svc.fetchPluginSettings).mockResolvedValue({
      values: { maxRedrawsPerClip: 2 },
      defaults: { maxRedrawsPerClip: 2 },
      schema: { properties: { maxRedrawsPerClip: { type: 'number', minimum: 0, maximum: 5 } } },
    } as never);
    render(<PluginSettingsPanel pluginId="video-studio" onNotice={vi.fn()} />);
    const input = await screen.findByTestId('plugin-setting-maxRedrawsPerClip');
    fireEvent.change(input, { target: { value: '' } });
    expect(screen.getByTestId('plugin-settings-save')).toBeDisabled();
    expect(screen.getByTestId('plugin-setting-bad-maxRedrawsPerClip')).toBeInTheDocument();
    expect(svc.savePluginSettings).not.toHaveBeenCalled();
    expect(screen.getByText('Max redraws per clip')).toBeInTheDocument();
  });

  it('asks before resetting settings to defaults', async () => {
    vi.mocked(svc.savePluginSettings).mockResolvedValue({ quality: 'high' } as never);
    render(<PluginSettingsPanel pluginId="video-studio" onNotice={vi.fn()} />);
    fireEvent.click(await screen.findByTestId('plugin-settings-reset'));
    expect(svc.savePluginSettings).not.toHaveBeenCalled();
    const buttons = await screen.findAllByRole('button', { name: 'Reset to defaults' });
    fireEvent.click(buttons[buttons.length - 1]);
    await waitFor(() => expect(svc.savePluginSettings).toHaveBeenCalledWith('video-studio', { quality: 'high' }));
  });

  it('reads settings again when the plugin version changes', async () => {
    const { rerender } = render(<PluginSettingsPanel pluginId="video-studio" reloadKey="1.0.0" onNotice={vi.fn()} />);
    await screen.findByTestId('plugin-settings');
    rerender(<PluginSettingsPanel pluginId="video-studio" reloadKey="1.1.0" onNotice={vi.fn()} />);
    await waitFor(() => expect(svc.fetchPluginSettings).toHaveBeenCalledTimes(2));
  });

  it('settingLabel prefers the title and splits camel case', () => {
    expect(settingLabel('flowAccountIndex')).toBe('Flow account index');
    expect(settingLabel('x', 'Google Flow account')).toBe('Google Flow account');
  });
});
