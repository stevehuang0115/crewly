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
import { type LucideIcon, ArrowLeft, Check, Cloud, Info, Coins, ExternalLink, Film, Globe, KeyRound, Puzzle, ShieldCheck, User, Video, Wallet, Wrench } from 'lucide-react';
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
import { describePermissions, describeRequirements, licenseLabel } from '../components/Marketplace/plugin-format';
import { InstallPluginDialog, UninstallPluginDialog, UpdatePluginDialog } from '../components/Marketplace/PluginDialogs';
import { findHandler, HandlerPicker, handlerSentence, teamLabel } from '../components/Marketplace/HandlerPicker';
import { PluginSettingsPanel } from '../components/Marketplace/PluginSettingsPanel';
import { ROUTES } from '../constants/routes.constants';
import { useToast } from '../hooks/useToast';
import ToastContainer from '../components/Toast';

/** How often, and how many times, the page re-checks a board that is still turning on. */
const BOARD_POLL_MS = 4000;
const BOARD_POLL_MAX = 15;

/** Icons a manifest may name; anything else shows the generic plugin icon. */
const PLUGIN_ICONS: Record<string, LucideIcon> = {
  video: Video,
  film: Film,
  globe: Globe,
  wrench: Wrench,
  puzzle: Puzzle,
};

/**
 * The icon for a plugin's manifest `ui.icon`.
 *
 * @param name - Icon name from the manifest
 * @returns The icon component
 */
function pluginIcon(name: string | null | undefined): LucideIcon {
  return (name && PLUGIN_ICONS[name.toLowerCase()]) || Puzzle;
}

/** Where a person signs in to Crewly Cloud. */
const CLOUD_SIGN_IN_URL = 'https://crewlyai.com/login';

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
  const [savingOwner, setSavingOwner] = useState(false);
  const [boardGaveUp, setBoardGaveUp] = useState(false);
  const [pollRound, setPollRound] = useState(0);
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
    if (!waitingForBoard) {
      setBoardGaveUp(false);
      return undefined;
    }
    setBoardGaveUp(false);
    let tries = 0;
    const timer = window.setInterval(() => {
      tries += 1;
      if (tries > BOARD_POLL_MAX) {
        window.clearInterval(timer);
        setBoardGaveUp(true);
      } else void load();
    }, BOARD_POLL_MS);
    return () => window.clearInterval(timer);
  }, [waitingForBoard, load, pollRound]);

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
    setSavingOwner(true);
    try {
      await setPluginOwner(id, team);
      setPicking(false);
      addToast('Updated who handles changes', 'success');
      await load();
    } catch (err) {
      addToast(err instanceof Error ? err.message : 'Could not change it', 'error');
      setPicking(false);
      await load();
    } finally {
      setSavingOwner(false);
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
  const Icon = pluginIcon(detail.manifest?.ui?.icon ?? detail.icon);
  const handler = findHandler(teams.teams, detail.owner.ownerTeam);
  const handlerName = handler ? (handler.leaderName ? `${handler.leaderName} (team leader)` : `the ${teamLabel(handler.name)}`) : detail.owner.ownerTeam;
  const ownerLine = detail.owner.nobodyHandlesChanges || !detail.owner.ownerTeam
    ? `Nobody is handling changes in ${boardTitle}`
    : `Changes made in ${boardTitle} are handled by ${handlerName}`;

  return (
    <div className="mx-auto max-w-3xl" data-testid="plugin-detail">
      <PageHeader
        eyebrow={
          <Link to={`${ROUTES.marketplace}?tab=plugins`} className="inline-flex items-center gap-1 text-text-2" data-testid="back-to-plugins">
            <ArrowLeft className="h-3.5 w-3.5" aria-hidden="true" /> Marketplace / Crewly Plugins
          </Link>
        }
        title={
          <span className="inline-flex items-center gap-3">
            <span className="inline-flex h-12 w-12 shrink-0 items-center justify-center rounded-xl bg-violet-600/80 text-white" data-testid="plugin-icon-tile">
              <Icon className="h-6 w-6" aria-hidden data-testid="plugin-icon" />
            </span>
            {detail.name}
          </span>
        }
        subtitle={`Crewly Plugin · by ${detail.author} · Version ${detail.installedVersion ?? detail.version} · ${licenseLabel(detail)}`}
      />
      <p className="mb-4 text-[14px] text-text-2">{detail.description}</p>
      <div className="mb-4 flex flex-wrap gap-2" data-testid="plugin-actions">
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
            <span className="inline-flex items-center gap-1.5"><ExternalLink className="h-3.5 w-3.5" aria-hidden="true" />Open {boardTitle}</span>
          </Button>
        )}
        {detail.installed && <Button variant="outline" onClick={() => setDialog('uninstall')} data-testid="plugin-uninstall">Uninstall…</Button>}
      </div>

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
        <section className="mb-4 rounded-lg border border-border p-4" data-testid="plugin-spends-money">
          <h2 className="flex items-center gap-2 text-[14px] font-bold text-text"><Coins className="h-4 w-4 text-attention" aria-hidden="true" />This plugin spends money</h2>
          <p className="mt-1 text-[13px] text-text-2">It can use paid services while it works. You are asked before you install it.</p>
        </section>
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
            ? boardGaveUp
              ? (
                <span data-testid="plugin-board-slow">
                  {detail.publishError ?? 'It is taking longer than usual.'}{' '}
                  <Button variant="link" onClick={() => { setBoardGaveUp(false); setPollRound((n) => n + 1); void load(); }} data-testid="plugin-board-retry">Try again</Button>
                </span>
              )
              : detail.publishError ?? 'It turns on in a moment.'
            : (
              <span>
                It lives on Crewly Cloud. Your skills, settings and prompts work now. It turns on after you sign in.{' '}
                <Button variant="outline" size="sm" onClick={() => window.open(CLOUD_SIGN_IN_URL, '_blank', 'noopener')} data-testid="plugin-signin-button">Sign in to Crewly Cloud</Button>
              </span>
            )}
        </Alert>
      )}

      {detail.installed && detail.hasUi && (
        <section className="mb-4 space-y-3 rounded-lg border border-border-soft p-4" data-testid="plugin-owner">
          <div className="flex flex-wrap items-center gap-2 text-[13px] text-text-2">
            <User className="h-3.5 w-3.5 shrink-0 text-text-3" aria-hidden="true" />
            <span data-testid="plugin-owner-line">{ownerLine}</span>
            {detail.owner.ownerNotice && <span className="text-attention">{detail.owner.ownerNotice}</span>}
            {detail.owner.boardReady && (
              <>
                <span aria-hidden="true">·</span>
                <Button variant="link" onClick={() => setPicking(true)} data-testid="plugin-owner-change">Change</Button>
              </>
            )}
          </div>
          <p className="flex items-center gap-2 text-[13px] text-text-2" data-testid="plugin-board-state">
            <Cloud className="h-3.5 w-3.5 shrink-0 text-text-3" aria-hidden="true" />
            {boardOn ? `${boardTitle} opens in its own window.` : `Board: ${detail.signedIn ? 'Turning on' : 'Not turned on'}`}
          </p>
        </section>
      )}
      {picking && detail.owner.boardReady && (
        teamsError ? (
          <Alert className="mb-4" variant="warning" title="Could not load your teams" data-testid="plugin-teams-error">
            Reload the page to try again. <Button variant="link" onClick={() => setPicking(false)}>Close</Button>
          </Alert>
        ) : (
          <HandlerPicker
            teams={teams}
            current={findHandler(teams.teams, detail.owner.ownerTeam)?.id ?? ''}
            busy={savingOwner}
            onCancel={() => setPicking(false)}
            onSave={(team) => void changeOwner(team)}
          />
        )
      )}

      {detail.skills.filter((s) => s.state === 'edited').map((s) => (
        <section key={s.id} className="mb-4 rounded-lg border border-border bg-surface-2 p-4" data-testid="plugin-edited-skill-banner">
          <h2 className="mb-1 flex items-center gap-2 text-[15px] font-bold text-text"><Info className="h-4 w-4 shrink-0" aria-hidden="true" />Your copy of "{s.name}" is different</h2>
          <p className="text-[13px] text-text-2">It differs from the one that comes with the plugin, so Crewly will leave it alone. Updates will not touch it.</p>
        </section>
      ))}

      <section className="mb-4 rounded-lg border border-border-soft p-4" data-testid="plugin-skills">
        <h2 className="mb-2 text-[15px] font-semibold text-text">Skills it brings</h2>
        <ul className="divide-y divide-border-soft">
          {detail.skills.map((s) => (
            <li key={s.id} className="py-2 text-[13px]" data-testid={`plugin-skill-${s.id}`}>
              <span className="flex flex-wrap items-center gap-2">
                <span className="font-semibold text-text">{s.name}</span>
                {s.state === 'edited' && <StatusLabel tone="attention" size="sm">Your edited copy</StatusLabel>}
                {s.state === 'brought' && <StatusLabel tone="success" size="sm"><Check className="mr-1 inline h-3 w-3" aria-hidden="true" />Installed</StatusLabel>}
                {s.state === 'adoptable' && <StatusLabel tone="primary" size="sm">You already have your own copy</StatusLabel>}
              </span>
              {s.description && <span className="block text-[12px] text-text-3">{s.description}</span>}
            </li>
          ))}
        </ul>
      </section>

      {detail.installed && id && <PluginSettingsPanel pluginId={id} reloadKey={detail.installedVersion} onNotice={notice} />}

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
          {requirements.map((r) => (
            <p key={r} className="flex items-center gap-2 text-[13px] text-text-2"><Wrench className="h-3.5 w-3.5 shrink-0 text-text-3" aria-hidden="true" />{r}</p>
          ))}
        </section>
      )}
      {permissions.length > 0 && (
        <section className="mb-4 rounded-lg border border-border-soft p-4" data-testid="plugin-can-do">
          <h2 className="mb-2 text-[15px] font-semibold text-text">What it can do</h2>
          <ul className="space-y-1">
            {permissions.map((p) => (
              <li key={p.key} className={`flex items-start gap-2 text-[13px] ${p.spendsMoney ? 'text-attention' : 'text-text-2'}`} data-testid={p.spendsMoney ? 'plugin-money-row' : undefined}>
                {p.spendsMoney ? <Wallet className="mt-0.5 h-3.5 w-3.5 shrink-0" aria-hidden="true" /> : p.key.startsWith('browser') ? <Globe className="mt-0.5 h-3.5 w-3.5 shrink-0 text-text-3" aria-hidden="true" /> : p.key.startsWith('secrets') ? <KeyRound className="mt-0.5 h-3.5 w-3.5 shrink-0 text-text-3" aria-hidden="true" /> : <ShieldCheck className="mt-0.5 h-3.5 w-3.5 shrink-0 text-text-3" aria-hidden="true" />}
                <span>{p.text}{p.note && <span className="block text-[12px] text-text-3">{p.note}</span>}</span>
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
