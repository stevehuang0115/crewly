import { describe, it, expect, vi } from 'vitest';
import { render, screen, fireEvent } from '@testing-library/react';
import { InstallPluginDialog, UpdatePluginDialog, UninstallPluginDialog } from './PluginDialogs';
import { detailFixture } from './plugin-fixtures';

const teams = { teams: [{ id: 't1', name: 'Product' }], defaultTeam: 't1' };

describe('PluginDialogs', () => {
  it('preselects the team that made the plugin, and falls back to the default when it is gone', () => {
    const two = { teams: [{ id: 't1', name: 'Marketing' }, { id: 't2', name: 'Flopost' }], defaultTeam: 't1' };
    for (const [offeredByTeam, expected] of [['t2', 't2'], ['gone', 't1']]) {
      const onConfirm = vi.fn();
      const { unmount } = render(<InstallPluginDialog detail={{ ...detailFixture, offeredByTeam }} teams={two} busy={false} onCancel={vi.fn()} onConfirm={onConfirm} />);
      fireEvent.click(screen.getByTestId('plugin-install-confirm'));
      expect(onConfirm).toHaveBeenCalledWith(expected);
      unmount();
    }
  });

  it('install: shows the money permission and confirms with the preselected team', () => {
    const onConfirm = vi.fn();
    render(<InstallPluginDialog detail={detailFixture} teams={teams} busy={false} onCancel={vi.fn()} onConfirm={onConfirm} />);
    expect(screen.getByTestId('plugin-install-dialog')).toBeInTheDocument();
    expect(screen.getByText(/spend/i)).toBeInTheDocument();
    fireEvent.click(screen.getByTestId('plugin-install-confirm'));
    expect(onConfirm).toHaveBeenCalledWith('t1');
  });

  it('install: shows browser access, what it needs and the handler sentence', () => {
    const t = { teams: [{ id: 't1', name: 'Product', leaderName: 'Sam' }], defaultTeam: 't1' };
    render(<InstallPluginDialog detail={detailFixture} teams={t} busy={false} onCancel={vi.fn()} onConfirm={vi.fn()} />);
    expect(screen.getByTestId('plugin-install-dialog')).toHaveTextContent('Open flow.google.com in your browser');
    expect(screen.getByTestId('plugin-owner-sentence')).toHaveTextContent('Sam, team leader of Product');
    expect(screen.queryByText('MIT')).toBeNull();
  });

  it('install: a team without a leader is not repeated under the choices', () => {
    const t = { teams: [{ id: 'o', name: 'Orchestrator Team' }], defaultTeam: 'o' };
    render(<InstallPluginDialog detail={detailFixture} teams={t} busy={false} onCancel={vi.fn()} onConfirm={vi.fn()} />);
    expect(screen.queryByTestId('plugin-owner-sentence')).toBeNull();
    expect(screen.getByTestId('plugin-install-dialog').textContent).not.toMatch(/team team/i);
    expect(screen.getAllByText('Orchestrator Team')).toHaveLength(1);
  });

  it('uninstall: solid red button', () => {
    render(<UninstallPluginDialog detail={detailFixture} busy={false} onCancel={vi.fn()} onConfirm={vi.fn()} />);
    expect(screen.getByTestId('plugin-uninstall-confirm').className).toMatch(/bg-danger/);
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

  it('update: when permissions could not be compared, says so and does not offer the plain button', () => {
    render(<UpdatePluginDialog detail={{ ...detailFixture, permissionsAdded: null }} busy={false} onCancel={vi.fn()} onConfirm={vi.fn()} />);
    expect(screen.getByTestId('plugin-update-unchecked')).toHaveTextContent(/could not compare/i);
    expect(screen.getByTestId('plugin-update-confirm')).toBeDisabled();
  });

  it('update: lists what the new version adds', () => {
    render(<UpdatePluginDialog detail={{ ...detailFixture, permissionsAdded: ['network'] }} busy={false} onCancel={vi.fn()} onConfirm={vi.fn()} />);
    expect(screen.getByTestId('plugin-update-added')).toHaveTextContent('connect to more websites');
    expect(screen.queryByTestId('plugin-update-unchecked')).toBeNull();
  });

  it('install: unknown permissions are shown as unknown, not as none', () => {
    render(<InstallPluginDialog detail={{ ...detailFixture, permissions: undefined, permissionsUnknown: true }} teams={teams} busy={false} onCancel={vi.fn()} onConfirm={vi.fn()} />);
    expect(screen.getByTestId('plugin-permissions-unknown')).toBeInTheDocument();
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

  it('does not close on Esc while the action runs, and does when idle', () => {
    const onCancel = vi.fn();
    const { rerender } = render(<InstallPluginDialog detail={detailFixture} teams={teams} busy onCancel={onCancel} onConfirm={vi.fn()} />);
    fireEvent.keyDown(document, { key: 'Escape' });
    expect(onCancel).not.toHaveBeenCalled();
    rerender(<InstallPluginDialog detail={detailFixture} teams={teams} busy={false} onCancel={onCancel} onConfirm={vi.fn()} />);
    fireEvent.keyDown(document, { key: 'Escape' });
    expect(onCancel).toHaveBeenCalled();
  });
});
