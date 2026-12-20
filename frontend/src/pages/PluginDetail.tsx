/**
 * PluginDetail: one Crewly Plugin's page (spec 2.2, 2.3, 4.4).
 *
 * Shows the skills it brings, what it needs and what it can do, who handles
 * changes made in its page, settings and prompts, and the actions: Install,
 * Update, Uninstall and Open (in its own window, never framed here).
 *
 * @module pages/PluginDetail
 */

import React, { useCallback, useEffect, useRef, useState } from 'react';
import { Link, useParams } from 'react-router-dom';
import { ArrowLeft } from 'lucide-react';
import { Alert, Button, LoadingSpinner, PageHeader, StatusLabel } from '@crewly/ui';
import {
  fetchPluginDetail,
  fetchPluginTeams,
  installPlugin,
  setPluginOwner,
  uninstallPlugin,
  updatePlugin,
  type PluginDetail as PluginDetailData,
  type PluginOperationResult,
  type PluginTeamList,
} from '../services/crewly-plugin.service';
import { describePermissions, describeRequirements, humanizeId, licenseLabel } from '../components/Marketplace/plugin-format';
import { InstallPluginDialog, UninstallPluginDialog, UpdatePluginDialog } from '../components/Marketplace/PluginDialogs';
import { PluginSettingsPanel } from '../components/Marketplace/PluginSettingsPanel';
import { ROUTES } from '../constants/routes.constants';
import { useToast } from '../hooks/useToast';
import ToastContainer from '../components/Toast';

/** How often, and how many times, the page re-checks a board that is still turning on. */
const BOARD_POLL_MS = 4000;
const BOARD_POLL_MAX = 15;

type Dialog = 'install' | 'update' | 'uninstall' | null;

/**
 * The plugin page.
 *
 * @returns The page
 */
export default function PluginDetail() {
  const { id } = useParams<{ id: string }>();
  const [detail, setDetail] = useState<PluginDetailData | null>(null);
  const [teams, setTeams] = useState<PluginTeamList>({ teams: [], defaultTeam: null });
  const [error, setError] = useState<string | null>(null);
  const [teamsError, setTeamsError] = useState(false);
  const [dialog, setDialog] = useState<Dialog>(null);
  const [busy, setBusy] = useState(false);
  const [picking, setPicking] = useState(false);
  const { toasts, addToast, dismissToast } = useToast();

  // The id the page currently shows; an answer for an older id is dropped.
  const currentId = useRef(id);
  currentId.current = id;

  const load = useCallback(async () => {
    if (!id) return;
    const stale = () => currentId.current !== id;
    try {
      const next = await fetchPluginDetail(id);
      if (stale()) return;
      setError(null);
      setDetail(next);
    } catch (err) {
      if (stale()) return;
      setError(err instanceof Error ? err.message : 'Could not load this plugin');
    }
    // Teams only feed the owner pickers; their failure must not hide the page.
    try {
      const nextTeams = await fetchPluginTeams();
      if (stale()) return;
      setTeams(nextTeams);
      setTeamsError(false);
    } catch {
      if (!stale()) setTeamsError(true);
    }
  }, [id]);

  // When the page is installed and signed in but not on yet, check again a few times.
  const waitingForBoard = Boolean(detail?.installed && detail.hasUi && detail.signedIn && detail.publishPending);
  useEffect(() => {
    if (!waitingForBoard) return undefined;
    let tries = 0;
    const timer = window.setInterval(() => {
      tries += 1;
      if (tries > BOARD_POLL_MAX) window.clearInterval(timer);
      else void load();
    }, BOARD_POLL_MS);
    return () => window.clearInterval(timer);
  }, [waitingForBoard, load]);

  useEffect(() => {
    // A different plugin: drop the old page so it is never shown under the new id.
    setDetail((d) => (d && d.id !== id ? null : d));
    setError(null);
    void load();
  }, [load, id]);

  const notice = useCallback((m: string, kind: 'success' | 'error') => addToast(m, kind), [addToast]);

  /** Runs one operation, shows its outcome (a refusal stays visible), reloads. */
  const run = async (op: () => Promise<PluginOperationResult>, done: string) => {
    setBusy(true);
    try {
      const out = await op();
      addToast(out.success ? done : out.message || 'That did not work', out.success ? 'success' : 'error');
      if (out.success) setDialog(null);
      await load();
    } catch (err) {
      addToast(err instanceof Error ? err.message : 'That did not work', 'error');
    } finally {
      setBusy(false);
    }
  };

  const changeOwner = async (team: string) => {
    if (!id) return;
    try {
      await setPluginOwner(id, team);
      setPicking(false);
      addToast('Updated who handles changes', 'success');
      await load();
    } catch (err) {
      addToast(err instanceof Error ? err.message : 'Could not change it', 'error');
      setPicking(false);
      await load();
    }
  };

  if (!detail) {
    if (error) {
      return (
        <Alert variant="error" title="Could not load this plugin" data-testid="plugin-detail-error">
          {error} <Button variant="link" onClick={() => void load()} data-testid="plugin-detail-retry">Try again</Button>
        </Alert>
      );
    }
    return <LoadingSpinner />;
  }

  const boardTitle = detail.manifest?.ui?.title ?? 'the page';
  const permissions = describePermissions(detail.permissions);
  const requirements = describeRequirements(detail);
  const boardOn = detail.hasUi && detail.signedIn && !detail.publishPending && Boolean(detail.openUrl);
  const teamName = (value: string): string => teams.teams.find((t) => t.id === value)?.name ?? value;
  const ownerLine = detail.owner.nobodyHandlesChanges || !detail.owner.ownerTeam
    ? 'Nobody is handling changes'
    : `Changes made in ${boardTitle} are handled by ${teamName(detail.owner.ownerTeam)}`;

  return (
    <div className="mx-auto max-w-3xl" data-testid="plugin-detail">
      <PageHeader
        eyebrow={
          <Link to={`${ROUTES.marketplace}?tab=plugins`} className="inline-flex items-center gap-1 text-text-2" data-testid="back-to-plugins">
            <ArrowLeft className="h-3.5 w-3.5" aria-hidden="true" /> Marketplace / Crewly Plugins
          </Link>
        }
        title={detail.name}
        subtitle={`Crewly Plugin · by ${detail.author} · Version ${detail.installedVersion ?? detail.version} · ${licenseLabel(detail)}`}
        actions={
          <div className="flex gap-2">
            {!detail.installed && (
              <Button variant="primary" onClick={() => setDialog('install')} disabled={detail.permissionsUnknown} data-testid="plugin-install">Install</Button>
            )}
            {detail.installed && detail.hasUi && (
              <Button
                variant="primary"
                disabled={!boardOn}
                onClick={() => detail.openUrl && window.open(detail.openUrl, '_blank', 'noopener')}
                data-testid="plugin-open"
              >
                Open {boardTitle}
              </Button>
            )}
            {detail.installed && <Button variant="outline" onClick={() => setDialog('uninstall')} data-testid="plugin-uninstall">Uninstall…</Button>}
          </div>
        }
      />
      <p className="mb-4 text-[14px] text-text-2">{detail.description}</p>

      {error && (
        <Alert variant="error" title="Could not refresh this page" data-testid="plugin-detail-error">
          {error} <Button variant="link" onClick={() => void load()} data-testid="plugin-detail-retry">Try again</Button>
        </Alert>
      )}
      {!detail.installed && detail.permissionsUnknown && (
        <Alert className="mb-4" variant="warning" title="Install is turned off" data-testid="plugin-install-blocked">
          Crewly could not read what this plugin can do, so it cannot ask you to allow it. Try again in a moment.
        </Alert>
      )}

      {detail.manifestError && (
        <Alert className="mb-4" variant="error" title="This plugin's description is damaged" data-testid="plugin-manifest-error">{detail.manifestError}</Alert>
      )}
      {!detail.installed && detail.spendsMoney && (
        <Alert className="mb-4" variant="warning" title="This plugin spends money" data-testid="plugin-spends-money">
          It can use paid services while it works. You are asked before you install it.
        </Alert>
      )}
      {detail.updateAvailable && (
        <Alert className="mb-4" variant="warning" title={`Version ${detail.version} is available`} data-testid="plugin-update-banner">
          {detail.updateBlockedReason ?? `Version ${detail.installedVersion} keeps running until you update.`}{' '}
          {!detail.updateBlockedReason && (
            <Button variant="warning" onClick={() => setDialog('update')} data-testid="plugin-update">Review and update</Button>
          )}
        </Alert>
      )}
      {detail.installed && detail.hasUi && !boardOn && (
        <Alert className="mb-4" variant="info" title={detail.signedIn ? `${boardTitle} is not turned on yet` : `Sign in to turn on ${boardTitle}`} data-testid="plugin-signin-banner">
          {detail.signedIn
            ? detail.publishError ?? 'It turns on in a moment.'
            : 'It lives on Crewly Cloud. Your skills, settings and prompts work now. It turns on after you sign in.'}
        </Alert>
      )}

      {detail.installed && detail.hasUi && (
        <div className="mb-4 flex flex-wrap items-center gap-2 text-[13px] text-text-2" data-testid="plugin-owner">
          <span>{ownerLine}</span>
          {detail.owner.ownerNotice && <span className="text-attention">{detail.owner.ownerNotice}</span>}
          {detail.owner.boardReady && (
            <Button variant="link" onClick={() => setPicking((v) => !v)} data-testid="plugin-owner-change">Change</Button>
          )}
          {picking && detail.owner.boardReady && (
            teamsError ? (
              <span className="text-attention" data-testid="plugin-teams-error">Could not load your teams. Reload the page to try again.</span>
            ) : (
            <select
              aria-label="Who handles changes"
              defaultValue={detail.owner.ownerTeam ?? ''}
              onChange={(e) => void changeOwner(e.target.value)}
              className="rounded-md border border-border bg-surface px-2 py-1"
              data-testid="plugin-owner-picker"
            >
              <option value="" disabled>Pick a team</option>
              {teams.teams.map((t) => <option key={t.id} value={t.id}>{t.name}</option>)}
            </select>
            )
          )}
        </div>
      )}

      {detail.installed && id && <PluginSettingsPanel pluginId={id} reloadKey={detail.installedVersion} onNotice={notice} />}

      <section className="mb-4 rounded-lg border border-border-soft p-4" data-testid="plugin-skills">
        <h2 className="mb-2 text-[15px] font-semibold text-text">Skills it brings</h2>
        <ul className="divide-y divide-border-soft">
          {detail.skills.map((s) => (
            <li key={s.id} className="flex items-center gap-2 py-1.5 text-[13px]" data-testid={`plugin-skill-${s.id}`}>
              <span className="flex-1 text-text">{humanizeId(s.id)}</span>
              {s.state === 'edited' && <StatusLabel tone="attention" size="sm">Edited by you</StatusLabel>}
              {s.state === 'brought' && <StatusLabel tone="success" size="sm">Installed</StatusLabel>}
              {s.state === 'adoptable' && <StatusLabel tone="primary" size="sm">You have it</StatusLabel>}
            </li>
          ))}
        </ul>
      </section>

      {detail.requirementsUnknown && (
        <section className="mb-4 rounded-lg border border-border-soft p-4" data-testid="plugin-requirements-unknown">
          <h2 className="mb-2 text-[15px] font-semibold text-text">What it needs</h2>
          <p className="text-[13px] text-text-2">Unknown. Crewly could not check what this plugin needs.</p>
        </section>
      )}
      {detail.permissionsUnknown && (
        <section className="mb-4 rounded-lg border border-border-soft p-4" data-testid="plugin-can-do-unknown">
          <h2 className="mb-2 text-[15px] font-semibold text-text">What it can do</h2>
          <p className="text-[13px] text-text-2">Unknown. Crewly could not read this plugin's permissions.</p>
        </section>
      )}
      {requirements.length > 0 && (
        <section className="mb-4 rounded-lg border border-border-soft p-4" data-testid="plugin-requirements">
          <h2 className="mb-2 text-[15px] font-semibold text-text">What it needs</h2>
          {requirements.map((r) => <p key={r} className="text-[13px] text-text-2">{r}</p>)}
        </section>
      )}
      {permissions.length > 0 && (
        <section className="mb-4 rounded-lg border border-border-soft p-4" data-testid="plugin-can-do">
          <h2 className="mb-2 text-[15px] font-semibold text-text">What it can do</h2>
          <ul className="space-y-1">
            {permissions.map((p) => (
              <li key={p.key} className="text-[13px] text-text-2">
                {p.text}{p.note && <span className="block text-[12px] text-text-3">{p.note}</span>}
              </li>
            ))}
          </ul>
        </section>
      )}

      {dialog === 'install' && (
        <InstallPluginDialog
          detail={detail}
          teams={teams}
          busy={busy}
          onCancel={() => setDialog(null)}
          onConfirm={(team) => void run(() => installPlugin(detail.id, detail.version, team || undefined), `${detail.name} installed`)}
        />
      )}
      {dialog === 'update' && (
        <UpdatePluginDialog detail={detail} busy={busy} onCancel={() => setDialog(null)} onConfirm={() => void run(() => updatePlugin(detail.id, detail.version), `${detail.name} updated`)} />
      )}
      {dialog === 'uninstall' && (
        <UninstallPluginDialog
          detail={detail}
          busy={busy}
          onCancel={() => setDialog(null)}
          onConfirm={(del) => void run(() => uninstallPlugin(detail.id, del), `${detail.name} uninstalled`)}
        />
      )}
      <ToastContainer toasts={toasts} onDismiss={dismissToast} />
    </div>
  );
}
