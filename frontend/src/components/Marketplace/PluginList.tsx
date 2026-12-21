/**
 * PluginList: the "Crewly Plugins" tab of the Marketplace.
 *
 * One row per plugin with a search box. States: loading, registry
 * unreachable (an error, never "no plugins"), empty, and the list.
 *
 * @module components/Marketplace/PluginList
 */

import React, { useCallback, useEffect, useMemo, useState } from 'react';
import { Link, useNavigate } from 'react-router-dom';
import { Puzzle, Search } from 'lucide-react';
import { Alert, Button, EmptyState, LoadingSpinner, StatusLabel } from '@crewly/ui';
import { fetchPlugins, type PluginLibraryList } from '../../services/crewly-plugin.service';
import { LINKS } from '../../constants/routes.constants';
import { humanizeId, joinNames } from './plugin-format';

/**
 * Lists the plugins of the registry.
 *
 * @returns The tab panel
 */
export const PluginList: React.FC = () => {
  const navigate = useNavigate();
  const [list, setList] = useState<PluginLibraryList | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [query, setQuery] = useState('');

  const load = useCallback(async () => {
    setError(null);
    try {
      setList(await fetchPlugins());
    } catch (err) {
      setError(err instanceof Error ? err.message : 'Could not load plugins');
    }
  }, []);

  useEffect(() => {
    void load();
  }, [load]);

  const shown = useMemo(() => {
    const q = query.trim().toLowerCase();
    return (list?.items ?? []).filter(
      (p) => !q || p.name.toLowerCase().includes(q) || p.description.toLowerCase().includes(q),
    );
  }, [list, query]);

  if (error) {
    return (
      <Alert variant="error" title="Could not load plugins" data-testid="plugin-list-error">
        {error} <Button variant="link" onClick={() => void load()}>Try again</Button>
      </Alert>
    );
  }
  if (!list) return <LoadingSpinner />;
  const offline = !list.registryReachable;
  if (offline && list.items.length === 0) {
    return (
      <Alert variant="warning" title="Plugins are not reachable right now" data-testid="plugin-list-offline">
        The plugin list could not be read. Check your connection and try again.{' '}
        <Button variant="link" onClick={() => void load()}>Try again</Button>
      </Alert>
    );
  }

  return (
    <div data-testid="plugin-list">
      {offline && (
        <Alert variant="warning" title="Plugins are not reachable right now" data-testid="plugin-list-offline">
          Showing the plugins already installed here. Check your connection and try again.{' '}
          <Button variant="link" onClick={() => void load()}>Try again</Button>
        </Alert>
      )}
      <label className="relative mb-3 block">
        <Search className="absolute left-2.5 top-2.5 h-4 w-4 text-text-3" aria-hidden="true" />
        <input
          type="search"
          placeholder="Search plugins"
          aria-label="Search plugins"
          value={query}
          onChange={(e) => setQuery(e.target.value)}
          className="w-full rounded-md border border-border bg-surface py-2 pl-8 pr-3 text-[14px]"
          data-testid="plugin-search"
        />
      </label>
      {shown.length === 0 ? (
        <EmptyState
          title={list.items.length === 0 ? 'No plugins yet' : 'No plugin matches your search'}
          description={list.items.length === 0 ? 'More plugins are on the way.' : 'Try a different word.'}
        />
      ) : (
        <ul className="space-y-3" data-testid="plugin-rows">
          {shown.map((p) => (
            <li key={p.id} className="flex flex-wrap items-center gap-3 rounded-lg border border-border-soft bg-surface p-4 sm:flex-nowrap" data-testid={`plugin-row-${p.id}`}>
              <span className="flex h-10 w-10 shrink-0 items-center justify-center rounded-lg bg-primary/10 text-primary" aria-hidden="true">
                <Puzzle size={20} />
              </span>
              <div className="min-w-0 flex-1 basis-[calc(100%-4rem)] sm:basis-0">
                <div className="flex flex-wrap items-center gap-2">
                  <Link to={LINKS.plugin(p.id)} className="text-[15px] font-semibold text-text hover:underline">
                    {p.name}
                  </Link>
                  {p.official && <StatusLabel tone="primary" size="sm">Crewly official</StatusLabel>}
                  {p.installed && <StatusLabel tone="success" size="sm">Installed</StatusLabel>}
                  {p.updateAvailable && <StatusLabel tone="attention" size="sm">Update available</StatusLabel>}
                </div>
                <p className="text-[13px] text-text-2">Plugin · by {p.author} · {p.description}</p>
                {!p.installed && p.adoptableSkills.length > 0 && (
                  <p className="text-[12px] text-attention" data-testid={`plugin-adopt-note-${p.id}`}>
                    You already have {p.adoptableSkills.length} of its skills ({joinNames(p.adoptableSkills.map(humanizeId))}). Installing keeps them.
                  </p>
                )}
              </div>
              <Button
                className="w-full sm:w-auto"
                variant={p.installed ? 'outline' : 'primary'}
                data-testid={`plugin-open-${p.id}`}
                onClick={() => navigate(LINKS.plugin(p.id))}
              >
                {p.installed ? 'Open' : 'Install'}
              </Button>
            </li>
          ))}
        </ul>
      )}
      <p className="mt-4 text-[12px] text-text-3">More plugins are on the way. Plugins are free.</p>
    </div>
  );
};

export default PluginList;
