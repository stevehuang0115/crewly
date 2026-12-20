import { describe, it, expect, vi } from 'vitest';
import { render, screen, fireEvent } from '@testing-library/react';
import { InstallPluginDialog, UpdatePluginDialog, UninstallPluginDialog } from './PluginDialogs';
import { detailFixture } from './plugin-fixtures';

const teams = { teams: [{ id: 't1', name: 'Product' }], defaultTeam: 't1' };

describe('PluginDialogs', () => {
  it('install: shows the money permission and confirms with the preselected team', () => {
    const onConfirm = vi.fn();
    render(<InstallPluginDialog detail={detailFixture} teams={teams} busy={false} onCancel={vi.fn()} onConfirm={onConfirm} />);
    expect(screen.getByTestId('plugin-install-dialog')).toBeInTheDocument();
    expect(screen.getByText(/spend/i)).toBeInTheDocument();
    fireEvent.click(screen.getByTestId('plugin-install-confirm'));
    expect(onConfirm).toHaveBeenCalledWith('t1');
  });

  it('install: Cancel does not confirm', () => {
    const onConfirm = vi.fn();
    const onCancel = vi.fn();
    render(<InstallPluginDialog detail={detailFixture} teams={teams} busy={false} onCancel={onCancel} onConfirm={onConfirm} />);
    fireEvent.click(screen.getByText('Cancel'));
    expect(onCancel).toHaveBeenCalled();
    expect(onConfirm).not.toHaveBeenCalled();
  });

  it('update: says settings are kept and confirms', () => {
    const onConfirm = vi.fn();
    render(<UpdatePluginDialog detail={detailFixture} busy={false} onCancel={vi.fn()} onConfirm={onConfirm} />);
    expect(screen.getByText(/are kept/i)).toBeInTheDocument();
    fireEvent.click(screen.getByTestId('plugin-update-confirm'));
    expect(onConfirm).toHaveBeenCalled();
  });

  it('uninstall: deleting settings is off by default and can be ticked', () => {
    const onConfirm = vi.fn();
    render(<UninstallPluginDialog detail={detailFixture} busy={false} onCancel={vi.fn()} onConfirm={onConfirm} />);
    const box = screen.getByTestId('plugin-uninstall-delete-data') as HTMLInputElement;
    expect(box.checked).toBe(false);
    fireEvent.click(screen.getByTestId('plugin-uninstall-confirm'));
    expect(onConfirm).toHaveBeenLastCalledWith(false);
    fireEvent.click(box);
    fireEvent.click(screen.getByTestId('plugin-uninstall-confirm'));
    expect(onConfirm).toHaveBeenLastCalledWith(true);
  });
});
