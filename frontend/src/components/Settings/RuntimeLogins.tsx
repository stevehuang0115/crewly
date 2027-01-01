/**
 * Settings › Runtimes › Logins, per-runtime orders and the switch preview.
 *
 * Every runtime can have several logins: subscriptions (an account the owner
 * signs in to) and API keys. The Logins section shows one card per runtime
 * with its logins, their kind and status, and "+ Add login". "When a login
 * runs out" then has three levels: an agent's own order (Advanced), its
 * runtime's order (here), and the default order. A login that is out of
 * usage or signed out stays in every list, dimmed, and is skipped when an
 * agent switches.
 *
 * The resolution mirrors the backend's `resolveChainWithSources`
 * (backend/src/services/runtime-fallback/runtime-fallback.types.ts).
 *
 * @module components/Settings/RuntimeLogins
 */

import React, { useMemo, useState } from 'react';
import { ArrowDown, ArrowUp, LogIn, Plus, Trash2 } from 'lucide-react';
import { Button } from '@crewly/ui';
import type { RuntimeAvailability, RuntimeFallbackSettings, RuntimeFallbackState } from '../../services/runtime-fallback.service';
import { MAIN_LOGIN_NAME, MAIN_SIGN_IN_RUNTIMES } from '../../services/runtime-fallback.service';
import type { UseRuntimeFallbackResult } from '../../hooks/useRuntimeFallback';
import { RuntimeSignIn } from './RuntimeSignIn';

/** Where an entry of an agent's order comes from. */
export type ChainSource = 'agent' | 'runtime' | 'default';

/** Kind of a login. */
export type LoginKind = 'subscription' | 'api_key';

/**
 * Runtime id of a target (`claude-code@work` → `claude-code`).
 *
 * @param target - Runtime target
 * @returns Runtime id
 */
export function baseRuntime(target: string): string {
  const at = target.indexOf('@');
  return at < 0 ? target : target.slice(0, at);
}

/**
 * The order an agent of `runtime` tries that runtime's logins in: its own
 * order, or (with `sameRuntimeFirst`) that runtime's entries of the default
 * order; then the runtime's logins in `known` the order leaves out.
 *
 * @param settings - Fallback settings
 * @param runtime - Runtime id
 * @param known - Login targets Crewly knows
 * @returns Targets of that runtime
 */
export function runtimeOrderFor(settings: RuntimeFallbackSettings, runtime: string, known: readonly string[] = []): string[] {
  const own = settings.runtimeChains?.[runtime];
  let order: string[];
  if (own && own.length > 0) order = [...own];
  else if (settings.sameRuntimeFirst !== false) order = settings.chain.filter((r) => baseRuntime(r) === runtime);
  else return [];
  for (const r of known) if (baseRuntime(r) === runtime && !order.includes(r)) order.push(r);
  return order;
}

/**
 * An agent's order with the source of each entry: its own order, else its
 * runtime's order and then (with `continueWithDefault`, or when the runtime
 * has no order) the default order.
 *
 * @param settings - Fallback settings
 * @param agent - Member id and configured runtime target
 * @param known - Login targets Crewly knows
 * @returns Entries in order, each once
 */
export function resolveChainWithSources(
  settings: RuntimeFallbackSettings,
  agent: { memberId?: string; primary: string },
  known: readonly string[] = [],
): Array<{ runtime: string; source: ChainSource }> {
  const own = agent.memberId ? settings.memberChains[agent.memberId] : undefined;
  if (own && own.length > 0) return own.map((runtime) => ({ runtime, source: 'agent' as const }));
  const out: Array<{ runtime: string; source: ChainSource }> = [];
  const add = (runtime: string, source: ChainSource): void => {
    if (!out.some((e) => e.runtime === runtime)) out.push({ runtime, source });
  };
  runtimeOrderFor(settings, baseRuntime(agent.primary), known).forEach((r) => add(r, 'runtime'));
  if (settings.continueWithDefault !== false || out.length === 0) settings.chain.forEach((r) => add(r, 'default'));
  return out;
}

/**
 * Format an ISO time for the owner.
 *
 * @param iso - ISO time
 * @returns e.g. "3:00 PM" or "Oct 6, 9:00 AM"
 */
function formatTime(iso: string): string {
  const d = new Date(iso);
  const sameDay = d.toDateString() === new Date().toDateString();
  return d.toLocaleString('en-US', { ...(sameDay ? {} : { month: 'short', day: 'numeric' }), hour: 'numeric', minute: '2-digit' });
}

/** What a runtime card offers. */
interface LoginRuntimeDef {
  runtime: string;
  name: string;
  subscription: { hint: string } | { disabled: string };
  apiKey: { hint: string } | { disabled: string };
}

/** Runtimes with a Logins card, in order. Gemini CLI is retired and has none. */
export const LOGIN_RUNTIMES: readonly LoginRuntimeDef[] = [
  { runtime: 'claude-code', name: 'Claude Code', subscription: { hint: 'Sign in with a Claude account' }, apiKey: { hint: 'Anthropic API key' } },
  { runtime: 'antigravity-cli', name: 'Antigravity', subscription: { hint: 'Sign in with Google' }, apiKey: { hint: 'Gemini API key' } },
  { runtime: 'codex-cli', name: 'Codex', subscription: { hint: 'Sign in with ChatGPT' }, apiKey: { hint: 'OpenAI API key' } },
  {
    runtime: 'crewly-agent',
    name: 'Crewly Agent',
    subscription: { disabled: 'Crewly Agent runs on API keys only' },
    apiKey: { hint: 'A provider model and its API key' },
  },
  {
    runtime: 'opencode-cli',
    name: 'OpenCode',
    subscription: { disabled: 'More OpenCode logins are not supported yet' },
    apiKey: { disabled: 'More OpenCode logins are not supported yet' },
  },
];

/** One login as the cards and order lists show it. */
export interface LoginView {
  target: string;
  runtime: string;
  /** Name inside its runtime's card ("work", "Gemini API key", "Main sign-in") */
  name: string;
  /** Name anywhere else ("Claude Code · work") */
  fullName: string;
  kind: LoginKind;
  status: string;
  tone: 'ok' | 'warn' | 'muted';
  /** Skipped when an agent switches, and why ("Skipped until ~4:10 PM"); null when usable */
  skip: string | null;
  /** An account that can be signed in again */
  canSignIn: boolean;
  /** The runtime's main (default) sign-in */
  isMain: boolean;
  /** Why this login cannot be signed in from the page (the button shows, disabled), or null */
  signInDisabled: string | null;
  /** How to remove it, when it can be removed */
  remove: { kind: 'claude' | 'runtime' | 'antigravity-key'; name: string } | null;
}

/**
 * The login behind a target, as the owner reads it.
 *
 * @param target - Runtime target
 * @param state - Fallback state
 * @returns View
 */
export function loginView(target: string, state: RuntimeFallbackState): LoginView {
  const runtime = baseRuntime(target);
  const def = LOGIN_RUNTIMES.find((d) => d.runtime === runtime);
  const avail: RuntimeAvailability | undefined = state.runtimes.find((r) => r.runtime === target);
  const exhausted = state.exhausted.find((e) => e.runtime === target);
  const claude = state.claudeAccounts?.find((a) => a.target === target);
  const account = state.runtimeAccounts?.find((a) => a.target === target);
  const accountName = target.includes('@') ? target.slice(target.indexOf('@') + 1) : '';
  let name: string;
  let kind: LoginKind;
  let remove: LoginView['remove'] = null;
  let canSignIn = false;
  let isMain = false;
  let signInDisabled: string | null = null;
  let signedIn = true;
  if (target === 'antigravity-cli@api') {
    name = 'Gemini API key';
    kind = 'api_key';
    remove = { kind: 'antigravity-key', name: 'api' };
  } else if (claude) {
    name = claude.name;
    kind = claude.kind === 'api_key' ? 'api_key' : 'subscription';
    remove = { kind: 'claude', name: claude.name };
    canSignIn = kind === 'subscription';
    signedIn = claude.signedIn;
  } else if (account) {
    name = account.model ? `${account.name} · ${account.model}` : account.name;
    kind = account.kind === 'subscription' ? 'subscription' : 'api_key';
    remove = { kind: 'runtime', name: account.name };
    canSignIn = kind === 'subscription';
    signedIn = account.signedIn;
  } else if (accountName) {
    name = accountName;
    kind = 'subscription';
  } else if (runtime === 'crewly-agent') {
    name = `${avail?.label ?? 'Crewly Agent'} (default model)`;
    kind = 'api_key';
  } else {
    name = 'Main sign-in';
    kind = 'subscription';
    isMain = true;
    canSignIn = MAIN_SIGN_IN_RUNTIMES.includes(runtime);
    if (!canSignIn) signInDisabled = `${def?.name ?? avail?.label ?? runtime} signs in on this computer, not from this page yet`;
  }
  let status: string;
  let tone: LoginView['tone'];
  let skip: string | null = null;
  if (exhausted) {
    tone = 'warn';
    if (exhausted.kind === 'login') {
      status = 'Signed out';
      skip = 'Skipped: signed out';
    } else if (exhausted.kind === 'billing') {
      status = 'Out of credit';
      skip = 'Skipped: out of credit';
    } else {
      status = exhausted.until ? `Out of usage · back ~${formatTime(exhausted.until)}` : 'Out of usage';
      skip = exhausted.until ? `Skipped until ~${formatTime(exhausted.until)}` : 'Skipped: out of usage';
    }
  } else if (!signedIn) {
    status = 'Not signed in';
    tone = 'warn';
    skip = 'Skipped: not signed in';
  } else if (avail?.selectable) {
    status = 'Available';
    tone = 'ok';
  } else {
    status = avail?.reason ?? 'Not available';
    tone = avail?.termsBlocked ? 'warn' : 'muted';
    skip = `Skipped: ${status.charAt(0).toLowerCase()}${status.slice(1)}`;
  }
  return { target, runtime, name, fullName: `${def?.name ?? avail?.label ?? runtime} · ${name}`, kind, status, tone, skip, canSignIn, isMain, signInDisabled, remove };
}

/**
 * The logins of each card: every availability entry of that runtime that is
 * an account, a key, usable, out of usage, or in an order, and every account
 * or key the owner added.
 *
 * @param state - Fallback state
 * @param settings - Draft settings
 * @returns Targets per runtime id
 */
export function loginsByRuntime(state: RuntimeFallbackState, settings: RuntimeFallbackSettings): Record<string, string[]> {
  const inOrders = new Set([...settings.chain, ...Object.values(settings.runtimeChains ?? {}).flat(), ...Object.values(settings.memberChains).flat()]);
  const out: Record<string, string[]> = {};
  const add = (target: string): void => {
    const list = (out[baseRuntime(target)] ??= []);
    if (!list.includes(target)) list.push(target);
  };
  for (const r of state.runtimes) {
    const isExtra = r.runtime.includes('@');
    const exhausted = state.exhausted.some((e) => e.runtime === r.runtime);
    if (!isExtra && !r.selectable && !exhausted && !inOrders.has(r.runtime)) continue;
    add(r.runtime);
  }
  // Accounts and keys the owner added are listed even before availability knows them.
  (state.claudeAccounts ?? []).forEach((a) => add(a.target));
  (state.runtimeAccounts ?? []).forEach((a) => add(a.target));
  if (state.antigravityApiKey) add('antigravity-cli@api');
  return out;
}

const KIND_CHIP: Record<LoginKind, { label: string; className: string }> = {
  subscription: { label: 'Subscription', className: 'bg-primary-soft text-primary-text' },
  api_key: { label: 'API key', className: 'bg-attention-soft text-attention' },
};

const TONE: Record<LoginView['tone'], string> = { ok: 'text-text-2', warn: 'text-attention', muted: 'text-text-3' };

const INPUT = 'h-9 w-full rounded-lg border border-border bg-bg px-3 text-sm text-text focus:border-primary focus:outline-none';

/** Account names the backend takes. */
const ACCOUNT_NAME = /^[a-z0-9][a-z0-9_-]{0,31}$/;
/** Names no Antigravity / Codex / Crewly Agent account may take. */
const RESERVED_ACCOUNT_NAMES = ['api', 'code', 'cli', 'account', 'accounts', 'default'];

/**
 * A kind chip.
 *
 * @param props - Kind
 * @returns Chip
 */
export const KindChip: React.FC<{ kind: LoginKind }> = ({ kind }) => (
  <span className={`whitespace-nowrap rounded-full px-2 py-0.5 text-[11px] font-semibold ${KIND_CHIP[kind].className}`}>{KIND_CHIP[kind].label}</span>
);

/** Props of {@link AddLoginForm}. */
interface AddLoginFormProps {
  fb: UseRuntimeFallbackResult;
  def: LoginRuntimeDef;
  kind: LoginKind;
  /** Called with the notice, and the account whose sign-in started (shown on the page) */
  onDone: (notice: string | null, signingIn?: string) => void;
}

/** Runtimes whose accounts sign in on this page. */
const SIGN_IN_RUNTIMES = ['claude-code', 'codex-cli', 'antigravity-cli'];

/**
 * The form for one new login of a runtime.
 *
 * @param props - Runtime, kind, done handler
 * @returns Form
 */
const AddLoginForm: React.FC<AddLoginFormProps> = ({ fb, def, kind, onDone }) => {
  const [name, setName] = useState('');
  const [apiKey, setApiKey] = useState('');
  const [model, setModel] = useState('');
  const [busy, setBusy] = useState(false);
  const state = fb.state;
  const { runtime } = def;
  const isGeminiKey = runtime === 'antigravity-cli' && kind === 'api_key';
  const isProfile = runtime === 'crewly-agent';
  const needsName = !isGeminiKey;
  const needsKey = kind === 'api_key';
  const normalised = name.trim().toLowerCase();
  const taken =
    runtime === 'claude-code'
      ? (state?.claudeAccounts ?? []).some((a) => a.name === normalised)
      : (state?.runtimeAccounts ?? []).some((a) => a.runtime === runtime && a.name === normalised);
  const nameOk = !needsName || (ACCOUNT_NAME.test(normalised) && !taken && (runtime === 'claude-code' || !RESERVED_ACCOUNT_NAMES.includes(normalised)));
  const modelOk = !isProfile || /^[a-z0-9-]+\/[A-Za-z0-9._:/-]+$/.test(model.trim());
  const valid = nameOk && modelOk && (!needsKey || apiKey.trim().length > 0);
  const submit = async (): Promise<void> => {
    if (!valid) return;
    setBusy(true);
    try {
      let notice: string | null;
      if (runtime === 'claude-code') notice = kind === 'api_key' ? await fb.addClaudeApiKeyAccount(normalised, apiKey.trim()) : await fb.addClaudeAccount(normalised);
      else if (isGeminiKey) notice = await fb.saveAntigravityApiKey(apiKey.trim());
      else
        notice = await fb.addRuntimeAccount({
          runtime,
          name: normalised,
          ...(needsKey ? { apiKey: apiKey.trim() } : {}),
          ...(isProfile ? { model: model.trim() } : {}),
        });
      onDone(notice, notice !== null && kind === 'subscription' && SIGN_IN_RUNTIMES.includes(runtime) ? normalised : undefined);
    } finally {
      setBusy(false);
    }
  };
  const keyPlaceholder: Record<string, string> = {
    'claude-code': 'Anthropic API key (sk-ant-…)',
    'antigravity-cli': 'Gemini API key (AIza…)',
    'codex-cli': 'OpenAI API key (sk-…)',
    'crewly-agent': 'API key for that provider',
  };
  return (
    <form
      className="flex flex-col gap-2"
      data-testid={`add-login-form-${runtime}-${kind}`}
      onSubmit={(e) => {
        e.preventDefault();
        void submit();
      }}
    >
      {needsName && (
        <input
          className={INPUT}
          value={name}
          maxLength={32}
          placeholder="Name, e.g. work"
          aria-label={`Name of the new ${def.name} login`}
          onChange={(e) => setName(e.target.value)}
          data-testid={`add-login-name-${runtime}`}
        />
      )}
      {isProfile && (
        <input
          className={INPUT}
          value={model}
          placeholder="provider/model, e.g. deepseek/deepseek-chat"
          aria-label="Model"
          onChange={(e) => setModel(e.target.value)}
          data-testid={`add-login-model-${runtime}`}
        />
      )}
      {needsKey && (
        <input
          className={INPUT}
          type="password"
          autoComplete="off"
          value={apiKey}
          placeholder={keyPlaceholder[runtime] ?? 'API key'}
          aria-label={`${def.name} API key`}
          onChange={(e) => setApiKey(e.target.value)}
          data-testid={`add-login-key-${runtime}`}
        />
      )}
      <p className="text-[12px] text-text-3">
        {kind === 'subscription' ? 'The sign-in link goes to your Slack DM. Add only accounts that you own.' : 'Billed per use from that account. Crewly never shows the key again.'}
      </p>
      <Button type="submit" size="sm" variant="secondary" icon={Plus} disabled={!valid || busy} data-testid={`add-login-submit-${runtime}`}>
        {isGeminiKey && state?.antigravityApiKey ? 'Replace key' : kind === 'subscription' ? 'Add and sign in' : 'Add with API key'}
      </Button>
    </form>
  );
};

/** Props of {@link RuntimeLoginCard}. */
interface RuntimeLoginCardProps {
  fb: UseRuntimeFallbackResult;
  def: LoginRuntimeDef;
  targets: string[];
}

/**
 * One runtime's card: its logins and "+ Add login".
 *
 * @param props - Runtime and its logins
 * @returns Card
 */
const RuntimeLoginCard: React.FC<RuntimeLoginCardProps> = ({ fb, def, targets }) => {
  const [adding, setAdding] = useState<null | 'choose' | LoginKind>(null);
  const [busy, setBusy] = useState(false);
  const [notice, setNotice] = useState<string | null>(null);
  /** The account whose sign-in this card shows */
  const [signingIn, setSigningIn] = useState<string | null>(null);
  /** Bumped to restart the panel when the same account signs in again */
  const [signInRun, setSignInRun] = useState(0);
  const state = fb.state;
  if (!state) return null;
  const showSignIn = (account: string): void => {
    setSigningIn(account);
    setSignInRun((n) => n + 1);
    setNotice(null);
  };
  const logins = targets.map((t) => loginView(t, state));
  const run = async (action: () => Promise<string | null | void>): Promise<void> => {
    setBusy(true);
    try {
      const next = await action();
      setNotice(typeof next === 'string' ? next : null);
    } finally {
      setBusy(false);
    }
  };
  const removeLogin = (l: LoginView): Promise<void> => {
    if (!l.remove) return Promise.resolve();
    if (l.remove.kind === 'claude') return fb.removeClaudeAccount(l.remove.name);
    if (l.remove.kind === 'antigravity-key') return fb.removeAntigravityApiKey();
    return fb.removeRuntimeAccount(def.runtime, l.remove.name);
  };
  const choices: Array<{ kind: LoginKind; label: string; offer: LoginRuntimeDef['subscription'] }> = [
    { kind: 'subscription', label: 'Subscription', offer: def.subscription },
    { kind: 'api_key', label: 'API key', offer: def.apiKey },
  ];
  return (
    <div className="flex flex-col gap-2.5 rounded-lg border border-border bg-surface p-3.5" data-testid={`login-card-${def.runtime}`}>
      <div className="flex items-center gap-2">
        <h3 className="min-w-0 flex-1 truncate text-[15px] font-semibold text-text">{def.name}</h3>
        {logins.length > 0 && <span className="text-[12px] text-text-3">{logins.length === 1 ? '1 login' : `${logins.length} logins`}</span>}
      </div>
      {logins.length === 0 && <p className="text-[13px] text-text-3">Not set up. Agents can&apos;t use this runtime yet.</p>}
      {logins.length > 0 && (
        <ul className="flex flex-col gap-1.5" aria-label={`${def.name} logins`}>
          {logins.map((l) => (
            <li key={l.target} className="flex items-center gap-2.5 rounded-lg border border-border-soft bg-bg px-2.5 py-2" data-testid={`login-${l.target}`}>
              <div className="flex min-w-0 flex-1 flex-col">
                <span className="truncate text-sm font-medium text-text">{l.name}</span>
                <span className={`truncate text-[12px] ${TONE[l.tone]}`}>{l.status}</span>
              </div>
              <KindChip kind={l.kind} />
              {(l.canSignIn || l.signInDisabled) && (
                <button
                  type="button"
                  className="rounded p-1.5 text-text-2 hover:bg-surface-2 hover:text-text disabled:opacity-30"
                  aria-label={`Sign in ${l.fullName} again`}
                  title={l.signInDisabled ?? undefined}
                  disabled={busy || !l.canSignIn}
                  data-testid={`sign-in-button-${l.target}`}
                  onClick={() => {
                    if (l.isMain) {
                      void run(async () => {
                        const failed = await fb.signInMain(def.runtime);
                        if (failed) return failed;
                        showSignIn(MAIN_LOGIN_NAME);
                        return null;
                      });
                      return;
                    }
                    const account = l.remove?.name ?? '';
                    void run(async () => {
                      const next = await (def.runtime === 'claude-code' ? fb.signInClaudeAccount(account) : fb.signInRuntimeAccount(def.runtime, account));
                      if (next === null) return null;
                      showSignIn(account);
                      return null;
                    });
                  }}
                >
                  <LogIn className="h-4 w-4" />
                </button>
              )}
              {l.remove && (
                <button
                  type="button"
                  className="rounded p-1.5 text-text-2 hover:bg-surface-2 hover:text-danger disabled:opacity-30"
                  aria-label={`Remove ${l.fullName}`}
                  disabled={busy}
                  onClick={() => void run(() => removeLogin(l))}
                >
                  <Trash2 className="h-4 w-4" />
                </button>
              )}
            </li>
          ))}
        </ul>
      )}
      {adding === 'choose' && (
        <div className="grid grid-cols-2 gap-2" role="group" aria-label={`Kind of the new ${def.name} login`}>
          {choices.map((c) => (
            <button
              key={c.kind}
              type="button"
              className="flex flex-col gap-0.5 rounded-lg border border-border bg-surface-2 p-2.5 text-left text-text hover:border-primary disabled:cursor-not-allowed disabled:opacity-50"
              disabled={'disabled' in c.offer}
              onClick={() => setAdding(c.kind)}
              data-testid={`add-login-${def.runtime}-${c.kind}`}
            >
              <span className="text-sm font-semibold">{c.label}</span>
              <span className="text-[12px] text-text-2">{'disabled' in c.offer ? c.offer.disabled : c.offer.hint}</span>
            </button>
          ))}
        </div>
      )}
      {(adding === 'subscription' || adding === 'api_key') && (
        <AddLoginForm
          fb={fb}
          def={def}
          kind={adding}
          onDone={(next, account) => {
            setNotice(next);
            if (next) setAdding(null);
            if (account) showSignIn(account);
          }}
        />
      )}
      {signingIn && SIGN_IN_RUNTIMES.includes(def.runtime) && (
        <RuntimeSignIn
          key={`${signingIn}:${signInRun}`}
          runtime={def.runtime}
          account={signingIn}
          label={`${def.name} · ${signingIn === MAIN_LOGIN_NAME ? 'Main sign-in' : signingIn}`}
          onSignedIn={() => void fb.load()}
          onClose={() => setSigningIn(null)}
        />
      )}
      <button
        type="button"
        className="self-start rounded-md border border-dashed border-border px-2.5 py-1.5 text-[13px] text-text-2 hover:text-text"
        aria-expanded={adding !== null}
        onClick={() => setAdding(adding ? null : 'choose')}
        data-testid={`add-login-${def.runtime}`}
      >
        {adding ? 'Cancel' : '+ Add login'}
      </button>
      {notice && (
        <p className="text-[13px] text-text-2" role="status" data-testid={`login-notice-${def.runtime}`}>
          {notice}
        </p>
      )}
    </div>
  );
};

/**
 * Section "Logins": one card per runtime.
 *
 * @param props - Hook result
 * @returns Section
 */
export const RuntimeLoginsSection: React.FC<{ fb: UseRuntimeFallbackResult }> = ({ fb }) => {
  const { state, draft } = fb;
  if (!state || !draft) return null;
  const byRuntime = loginsByRuntime(state, draft);
  return (
    <section aria-labelledby="logins-heading" className="flex flex-col gap-3" data-testid="runtime-logins">
      <div>
        <h2 id="logins-heading" className="text-[15px] font-semibold text-text">
          Logins
        </h2>
        <p className="text-[13px] text-text-2">Each runtime can have several: subscriptions, API keys, or both.</p>
      </div>
      <div className="grid grid-cols-1 gap-3 sm:grid-cols-2">
        {LOGIN_RUNTIMES.map((def) => (
          <RuntimeLoginCard key={def.runtime} fb={fb} def={def} targets={byRuntime[def.runtime] ?? []} />
        ))}
      </div>
    </section>
  );
};

/**
 * A reorderable list of one runtime's logins.
 *
 * @param props - Logins, change handler
 * @returns List
 */
const LoginOrderList: React.FC<{ logins: LoginView[]; onChange: (targets: string[]) => void; label: string; testId: string }> = ({ logins, onChange, label, testId }) => {
  const move = (i: number, d: -1 | 1): void => {
    const next = logins.map((l) => l.target);
    const j = i + d;
    if (j < 0 || j >= next.length) return;
    [next[i], next[j]] = [next[j], next[i]];
    onChange(next);
  };
  return (
    <ol aria-label={label} className="flex flex-col" data-testid={testId}>
      {logins.map((l, i) => (
        <li key={l.target} className="flex items-center gap-3 border-b border-border-soft py-2 last:border-b-0" data-testid={`${testId}-item-${l.target}`}>
          <span className="w-5 text-[13px] tabular-nums text-text-3">{i + 1}</span>
          <span className={`min-w-0 flex-1 truncate text-sm font-medium text-text ${l.skip ? 'opacity-50' : ''}`}>{l.name}</span>
          {l.skip && <span className="truncate text-[12px] text-attention">{l.skip}</span>}
          <KindChip kind={l.kind} />
          <button type="button" className="rounded p-1.5 text-text-2 hover:bg-surface-2 hover:text-text disabled:opacity-30" aria-label={`Move ${l.fullName} up`} disabled={i === 0} onClick={() => move(i, -1)}>
            <ArrowUp className="h-4 w-4" />
          </button>
          <button
            type="button"
            className="rounded p-1.5 text-text-2 hover:bg-surface-2 hover:text-text disabled:opacity-30"
            aria-label={`Move ${l.fullName} down`}
            disabled={i === logins.length - 1}
            onClick={() => move(i, 1)}
          >
            <ArrowDown className="h-4 w-4" />
          </button>
        </li>
      ))}
    </ol>
  );
};

/**
 * Logins Crewly knows of, as the backend sees them (for resolution).
 *
 * @param state - Fallback state
 * @returns Targets
 */
function knownTargets(state: RuntimeFallbackState): string[] {
  return state.runtimes.map((r) => r.runtime);
}

/**
 * Per-runtime orders: one list per runtime with two or more logins, and
 * whether to go on with the default order afterwards.
 *
 * @param props - Hook result
 * @returns Section body
 */
export const RuntimeOrderSection: React.FC<{ fb: UseRuntimeFallbackResult }> = ({ fb }) => {
  const { state, draft, setDraft } = fb;
  if (!state || !draft) return null;
  const byRuntime = loginsByRuntime(state, draft);
  const lists = LOGIN_RUNTIMES.map((def) => {
    const shown = byRuntime[def.runtime] ?? [];
    const order = runtimeOrderFor(draft, def.runtime, shown);
    return { def, order, own: Boolean(draft.runtimeChains?.[def.runtime]?.length) };
  }).filter((l) => l.order.length >= 2);
  const setOrder = (runtime: string, order: string[] | null): void => {
    const next = { ...(draft.runtimeChains ?? {}) };
    if (order) next[runtime] = order;
    else delete next[runtime];
    setDraft({ ...draft, runtimeChains: next });
  };
  return (
    <div className="flex flex-col gap-3" data-testid="runtime-orders">
      <div>
        <p className="text-[15px] font-semibold text-text">Per-runtime order</p>
        <p className="text-[13px] text-text-2">Tried first, for agents of that runtime. Example: Antigravity&apos;s Gemini API key, then its Google sign-in.</p>
      </div>
      {draft.sameRuntimeFirst === false && (
        <div className="flex flex-col gap-2 text-[13px] text-text-2 sm:flex-row sm:items-center sm:justify-between" data-testid="runtime-orders-off">
          <span>Runtimes without an order of their own use the default order only.</span>
          <Button type="button" size="xs" variant="ghost" onClick={() => setDraft({ ...draft, sameRuntimeFirst: true })}>
            Give each runtime an order
          </Button>
        </div>
      )}
      {lists.length === 0 && <p className="text-[13px] text-text-3">No runtime has two logins yet. Add one above to give it an order.</p>}
      {lists.map(({ def, order, own }) => (
        <div key={def.runtime} className="flex flex-col gap-1">
          <div className="flex items-center justify-between gap-2">
            <span className="text-sm font-semibold text-text">{def.name}</span>
            {own && (
              <button type="button" className="text-[12px] text-text-2 hover:text-text" onClick={() => setOrder(def.runtime, null)}>
                Follow the default order&apos;s
              </button>
            )}
          </div>
          <LoginOrderList
            logins={order.map((t) => loginView(t, state))}
            onChange={(next) => setOrder(def.runtime, next)}
            label={`${def.name} order`}
            testId={`runtime-order-${def.runtime}`}
          />
        </div>
      ))}
      <label className="flex items-center gap-2 border-t border-border-soft pt-3 text-[13px] text-text-2">
        <input
          type="checkbox"
          checked={draft.continueWithDefault !== false}
          onChange={(e) => setDraft({ ...draft, continueWithDefault: e.target.checked })}
          data-testid="runtime-orders-continue"
        />
        Then continue with the default order
      </label>
    </div>
  );
};

const SOURCE_LABEL: Record<ChainSource, string> = { agent: 'own order', runtime: 'runtime order', default: 'default order' };

/**
 * Pick an agent; see where it goes when its login runs out.
 *
 * @param props - Hook result
 * @returns Section body
 */
export const FallbackPreview: React.FC<{ fb: UseRuntimeFallbackResult }> = ({ fb }) => {
  const { state, draft, members } = fb;
  const withRuntime = useMemo(() => members.filter((m) => m.runtime), [members]);
  const [picked, setPicked] = useState('');
  if (!state || !draft) return null;
  const member = withRuntime.find((m) => m.id === picked) ?? withRuntime[0];
  if (!member?.runtime) {
    return (
      <div className="flex flex-col gap-1" data-testid="fallback-preview">
        <p className="text-[15px] font-semibold text-text">Preview</p>
        <p className="text-[13px] text-text-3">Add an agent to a team to see where it would switch.</p>
      </div>
    );
  }
  const primary = member.runtime;
  const steps = resolveChainWithSources(draft, { memberId: member.id, primary }, knownTargets(state)).filter((e) => e.runtime !== primary);
  const current = loginView(primary, state);
  return (
    <div className="flex flex-col gap-2" data-testid="fallback-preview">
      <p className="text-[15px] font-semibold text-text">Preview</p>
      <select className={`${INPUT} sm:w-auto`} value={member.id} aria-label="Agent to preview" onChange={(e) => setPicked(e.target.value)} data-testid="fallback-preview-agent">
        {withRuntime.map((m) => (
          <option key={m.id} value={m.id}>
            {m.label}
          </option>
        ))}
      </select>
      <p className="text-[13px] text-text-2">
        If its login ({current.fullName}) runs out, Crewly tries {steps.length === 0 ? 'nothing else: no other login is in its orders.' : 'these in order:'}
      </p>
      {steps.length > 0 && (
        <ol className="flex flex-col gap-1" aria-label="Switch order" data-testid="fallback-preview-steps">
          {steps.map((s, i) => {
            const l = loginView(s.runtime, state);
            return (
              <li key={s.runtime} className="flex items-center gap-2 text-[13px]" data-testid={`fallback-preview-step-${s.runtime}`}>
                <span className="w-5 tabular-nums text-text-3">{i + 1}</span>
                <span className={`min-w-0 truncate text-text ${l.skip ? 'line-through opacity-50' : ''}`}>{l.fullName}</span>
                <span className={l.skip ? 'text-attention' : 'text-text-3'}>· {l.skip ? `${l.skip.replace(/^Skipped/, 'skipped now')}` : SOURCE_LABEL[s.source]}</span>
              </li>
            );
          })}
        </ol>
      )}
    </div>
  );
};
