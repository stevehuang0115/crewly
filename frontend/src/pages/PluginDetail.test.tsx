import { describe, it, expect, vi, beforeEach } from 'vitest';
import { render, screen, waitFor, fireEvent } from '@testing-library/react';
import { Link, MemoryRouter, Route, Routes } from 'react-router-dom';
import PluginDetail from './PluginDetail';
import { detailFixture } from '../components/Marketplace/plugin-fixtures';
import * as svc from '../services/crewly-plugin.service';

vi.mock('../services/crewly-plugin.service');
vi.mock('../components/Marketplace/PluginSettingsPanel', () => ({ PluginSettingsPanel: () => <div data-testid="settings-stub" /> }));

const renderPage = () =>
  render(
    <MemoryRouter initialEntries={['/marketplace/plugins/video-studio']}>
      <Routes><Route path="/marketplace/plugins/:id" element={<PluginDetail />} /></Routes>
    </MemoryRouter>,
  );

describe('PluginDetail', () => {
  beforeEach(() => {
    vi.resetAllMocks();
    vi.mocked(svc.fetchPluginTeams).mockResolvedValue({ teams: [{ id: 't1', name: 'Product' }], defaultTeam: 't1' });
  });

  it('installs through the dialog', async () => {
    vi.mocked(svc.fetchPluginDetail).mockResolvedValue(detailFixture);
    vi.mocked(svc.installPlugin).mockResolvedValue({ success: true, message: 'ok' });
    renderPage();
    fireEvent.click(await screen.findByTestId('plugin-install'));
    fireEvent.click(await screen.findByTestId('plugin-install-confirm'));
    await waitFor(() => expect(svc.installPlugin).toHaveBeenCalledWith('video-studio', '1.0.0', 't1'));
  });

  it('shows Open and Uninstall when installed and opens in a new window', async () => {
    vi.mocked(svc.fetchPluginDetail).mockResolvedValue({ ...detailFixture, installed: true, openUrl: 'https://apps.example/x' });
    const open = vi.spyOn(window, 'open').mockReturnValue(null);
    renderPage();
    fireEvent.click(await screen.findByTestId('plugin-open'));
    expect(open).toHaveBeenCalledWith('https://apps.example/x', '_blank', 'noopener');
    expect(screen.getByTestId('plugin-uninstall')).toBeInTheDocument();
  });

  it('puts the icon tile by the title, the buttons under the description and the owner line in its card', async () => {
    vi.mocked(svc.fetchPluginDetail).mockResolvedValue({ ...detailFixture, installed: true, openUrl: 'https://apps.example/x' });
    renderPage();
    const tile = await screen.findByTestId('plugin-icon-tile');
    expect(tile).toHaveTextContent('');
    expect(tile.parentElement).toHaveTextContent(detailFixture.name);
    const actions = screen.getByTestId('plugin-actions');
    expect(actions).toContainElement(screen.getByTestId('plugin-open'));
    expect(actions).toContainElement(screen.getByTestId('plugin-uninstall'));
    expect(screen.getByTestId('plugin-owner')).toContainElement(screen.getByTestId('plugin-owner-line'));
  });

  it('shows the edited-copy banner and pills for a skill the person changed', async () => {
    vi.mocked(svc.fetchPluginDetail).mockResolvedValue({
      ...detailFixture, installed: true,
      skills: [
        { id: 'a', name: 'Make a clip', required: true, state: 'brought', modified: false },
        { id: 'b', name: 'Check a clip', required: true, state: 'edited', modified: true },
      ],
    });
    renderPage();
    const banner = await screen.findByTestId('plugin-edited-skill-banner');
    expect(banner).toHaveTextContent('Your copy of "Check a clip" is different');
    expect(screen.getByTestId('plugin-skill-b')).toHaveTextContent('Your edited copy');
    expect(screen.getByTestId('plugin-skill-a')).toHaveTextContent('Installed');
    expect(screen.getByTestId('plugin-skill-a')).not.toHaveTextContent('Your edited copy');
  });

  it('shows the money notice with a title and no warning alert', async () => {
    vi.mocked(svc.fetchPluginDetail).mockResolvedValue({ ...detailFixture, installed: false, spendsMoney: true });
    renderPage();
    const note = await screen.findByTestId('plugin-spends-money');
    expect(note).toHaveTextContent('This plugin spends money');
    expect(note.querySelector('[role="alert"]')).toBeNull();
  });

  it('says nobody is handling changes when no team is set (never "undefined")', async () => {
    vi.mocked(svc.fetchPluginDetail).mockResolvedValue({
      ...detailFixture,
      installed: true,
      owner: { nobodyHandlesChanges: false, ownerPending: false, boardReady: true },
    });
    renderPage();
    expect(await screen.findByTestId('plugin-owner')).toHaveTextContent('Nobody is handling changes');
    expect(screen.getByTestId('plugin-owner')).not.toHaveTextContent('undefined');
  });

  it('hides Change (who handles changes) until the board exists', async () => {
    vi.mocked(svc.fetchPluginDetail).mockResolvedValue({
      ...detailFixture,
      installed: true,
      owner: { nobodyHandlesChanges: false, ownerPending: false, boardReady: false },
    });
    renderPage();
    expect(await screen.findByTestId('plugin-owner')).toBeInTheDocument();
    expect(screen.queryByTestId('plugin-owner-change')).toBeNull();
  });

  it('shows unknown permissions and requirements as unknown', async () => {
    vi.mocked(svc.fetchPluginDetail).mockResolvedValue({ ...detailFixture, permissions: undefined, permissionsUnknown: true, requirementsUnknown: true });
    renderPage();
    expect(await screen.findByTestId('plugin-can-do-unknown')).toBeInTheDocument();
    expect(screen.getByTestId('plugin-requirements-unknown')).toBeInTheDocument();
  });

  it('shows the sign-in banner when signed out', async () => {
    vi.mocked(svc.fetchPluginDetail).mockResolvedValue({ ...detailFixture, installed: true, signedIn: false, publishPending: true });
    renderPage();
    expect(await screen.findByTestId('plugin-signin-banner')).toBeInTheDocument();
  });

  it('shows a refusal as an error and not as success', async () => {
    vi.mocked(svc.fetchPluginDetail).mockResolvedValue(detailFixture);
    vi.mocked(svc.installPlugin).mockResolvedValue({ success: false, message: 'Needs Crewly 1.50' });
    renderPage();
    fireEvent.click(await screen.findByTestId('plugin-install'));
    fireEvent.click(await screen.findByTestId('plugin-install-confirm'));
    expect(await screen.findByText('Needs Crewly 1.50')).toBeInTheDocument();
  });

  it('shows an error state when the plugin cannot load', async () => {
    vi.mocked(svc.fetchPluginDetail).mockRejectedValue(new Error('nope'));
    renderPage();
    expect(await screen.findByTestId('plugin-detail-error')).toBeInTheDocument();
  });

  it('still shows the page when the teams call fails', async () => {
    vi.mocked(svc.fetchPluginDetail).mockResolvedValue(detailFixture);
    vi.mocked(svc.fetchPluginTeams).mockRejectedValue(new Error('teams down'));
    renderPage();
    expect(await screen.findByTestId('plugin-install')).toBeInTheDocument();
    expect(screen.queryByTestId('plugin-detail-error')).not.toBeInTheDocument();
  });

  it('keeps the page and the result when a reload fails after uninstall, and offers Try again', async () => {
    vi.mocked(svc.fetchPluginDetail)
      .mockResolvedValueOnce({ ...detailFixture, installed: true })
      .mockRejectedValue(new Error('404'));
    vi.mocked(svc.uninstallPlugin).mockResolvedValue({ success: true, message: 'ok' });
    renderPage();
    fireEvent.click(await screen.findByTestId('plugin-uninstall'));
    fireEvent.click(await screen.findByTestId('plugin-uninstall-confirm'));
    expect(await screen.findByTestId('plugin-detail-retry')).toBeInTheDocument();
    expect(screen.getByTestId('plugin-uninstall')).toBeInTheDocument();
  });

  it('drops a late answer for the plugin that was open before', async () => {
    let resolveOld: (v: typeof detailFixture) => void = () => undefined;
    vi.mocked(svc.fetchPluginDetail).mockImplementation((pid: string) =>
      pid === 'old'
        ? new Promise((r) => { resolveOld = r; })
        : Promise.resolve({ ...detailFixture, id: 'new', name: 'New One' }),
    );
    render(
      <MemoryRouter initialEntries={['/marketplace/plugins/old']}>
        <Link to="/marketplace/plugins/new" data-testid="go-new">go</Link>
        <Routes><Route path="/marketplace/plugins/:id" element={<PluginDetail />} /></Routes>
      </MemoryRouter>,
    );
    fireEvent.click(screen.getByTestId('go-new'));
    await waitFor(() => expect(svc.fetchPluginDetail).toHaveBeenCalled());
    resolveOld({ ...detailFixture, id: 'old', name: 'Old One' });
    await new Promise((r) => setTimeout(r, 20));
    expect(await screen.findByText('New One')).toBeInTheDocument();
    expect(screen.queryByText('Old One')).not.toBeInTheDocument();
  });
});
