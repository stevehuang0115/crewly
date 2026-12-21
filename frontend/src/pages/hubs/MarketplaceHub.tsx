/**
 * Marketplace (specs/2026-10-02-ui-redesign.md §Marketplace): two libraries
 * (Crewly official, Team & community), Workflows, Installed (former
 * Settings › Skills) and Submissions, in `?tab=`. The old `?tab=browse` opens Crewly official.
 *
 * Item details live at `/marketplace/:id` (MarketplaceDetail), which a
 * Browse row opens.
 *
 * @module pages/hubs/MarketplaceHub
 */
import React, { useEffect, useState } from 'react';
import { PageHeader, UnderlineTabs } from '@crewly/ui';
import Marketplace from '../Marketplace';
import { PluginList } from '../../components/Marketplace/PluginList';
import { InstalledSkills } from '../../components/Marketplace/InstalledSkills';
import { WorkflowList } from '../../components/Marketplace/WorkflowList';
import { useTabParam } from '../../hooks/useTabParam';
import { fetchSubmissions } from '../../services/marketplace.service';
import { MARKETPLACE_TABS, MARKETPLACE_TAB_ALIASES, type MarketplaceTab } from '../../constants/routes.constants';

const LABELS: Record<MarketplaceTab, string> = { official: 'Crewly official', community: 'Team & community', workflows: 'Workflows', plugins: 'Crewly Plugins', installed: 'Installed', submissions: 'Submissions' };

/** Tabs under Skills; Crewly Plugins is its own top-level tab (plugin board NOTE row 1). */
const SKILL_TABS = MARKETPLACE_TABS.filter((id) => id !== 'plugins');

/** Marketplace page with its tabs. */
export const MarketplaceHub: React.FC = () => {
	const [tab, setTab] = useTabParam(MARKETPLACE_TABS, MARKETPLACE_TAB_ALIASES);
	const [installedCount, setInstalledCount] = useState<number | undefined>(undefined);
	const [pendingCount, setPendingCount] = useState<number | undefined>(undefined);

	// The pending-review pill must show before the Submissions tab is opened.
	useEffect(() => {
		let cancelled = false;
		fetchSubmissions('pending')
			.then((subs) => {
				if (!cancelled) setPendingCount(subs.filter((s) => s.status === 'pending').length);
			})
			.catch(() => {
				// The count is a hint; the tab still works without it.
			});
		return () => {
			cancelled = true;
		};
	}, []);

	const count = (id: MarketplaceTab): { count?: number; attention?: boolean } => {
		if (id === 'installed' && installedCount !== undefined) return { count: installedCount };
		if (id === 'submissions' && pendingCount) return { count: pendingCount, attention: true };
		return {};
	};

	const panelPrefix = tab === 'plugins' ? 'marketplace-lib' : 'marketplace';
	return (
		<div className="max-w-5xl">
			<PageHeader
				title="Marketplace"
				subtitle="Browse and install skills, roles, tools, models and workflows, and manage the ones you have"
				tabs={
					<div className="flex flex-col gap-2">
						<UnderlineTabs
							aria-label="Marketplace libraries"
							idPrefix="marketplace-lib"
							value={tab === 'plugins' ? 'plugins' : 'skills'}
							onChange={(v) => setTab(v === 'plugins' ? 'plugins' : 'official')}
							tabs={[
								{ value: 'skills', label: 'Skills' },
								{ value: 'plugins', label: 'Crewly Plugins' },
							]}
						/>
						{tab !== 'plugins' && (
							<UnderlineTabs
								aria-label="Marketplace views"
								idPrefix="marketplace"
								value={tab}
								onChange={(v) => setTab(v as MarketplaceTab)}
								tabs={SKILL_TABS.map((id) => ({ value: id, label: LABELS[id], ...count(id) }))}
							/>
						)}
					</div>
				}
			/>
			<div role="tabpanel" id={`${panelPrefix}-panel-${tab}`} aria-labelledby={`${panelPrefix}-tab-${tab}`} data-testid={`marketplace-panel-${tab}`}>
				{tab === 'official' && <Marketplace view="browse" library="official" />}
				{tab === 'community' && <Marketplace view="browse" library="community" />}
				{tab === 'workflows' && <WorkflowList />}
				{tab === 'plugins' && <PluginList />}
				{tab === 'installed' && <InstalledSkills onCountChange={setInstalledCount} />}
				{tab === 'submissions' && <Marketplace view="submissions" onPendingCount={setPendingCount} />}
			</div>
		</div>
	);
};

export default MarketplaceHub;
