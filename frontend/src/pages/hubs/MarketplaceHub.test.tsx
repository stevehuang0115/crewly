/**
 * Marketplace hub: Crewly official / Team & community / Installed / Submissions in ?tab=, with the
 * Installed count and pending submissions as tab pills.
 */
import React, { useEffect } from 'react';
import { fireEvent, render, screen, waitFor } from '@testing-library/react';
import { MemoryRouter, useLocation } from 'react-router-dom';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { MarketplaceHub } from './MarketplaceHub';

vi.mock('../Marketplace', () => ({
	default: ({ view, library }: { view: string; library?: string }) => (
		<div>{view === 'submissions' ? 'Submissions panel' : `Browse panel (${library})`}</div>
	),
}));
const mockFetchSubmissions = vi.fn();
vi.mock('../../services/marketplace.service', () => ({
	fetchSubmissions: (...args: unknown[]) => mockFetchSubmissions(...args),
}));
vi.mock('../../components/Marketplace/InstalledSkills', () => ({
	InstalledSkills: ({ onCountChange }: { onCountChange?: (n: number) => void }) => {
		useEffect(() => onCountChange?.(123), [onCountChange]);
		return <div>Installed panel</div>;
	},
}));

const Search: React.FC = () => <div data-testid="search">{useLocation().search}</div>;

function renderAt(url: string) {
	return render(
		<MemoryRouter initialEntries={[url]}>
			<MarketplaceHub />
			<Search />
		</MemoryRouter>,
	);
}

describe('MarketplaceHub', () => {
	beforeEach(() => {
		mockFetchSubmissions.mockReset();
		mockFetchSubmissions.mockResolvedValue([{ id: 'a', status: 'pending' }, { id: 'b', status: 'pending' }]);
	});

	it('shows Installed (former Settings › Skills) from ?tab=installed, with its count', () => {
		renderAt('/marketplace?tab=installed');
		expect(screen.getByText('Installed panel')).toBeInTheDocument();
		expect(screen.getByTestId('tab-count-installed')).toHaveTextContent('123');
		fireEvent.click(screen.getByRole('tab', { name: 'Crewly official' }));
		expect(screen.getByText('Browse panel (official)')).toBeInTheDocument();
		expect(screen.getByTestId('search')).toHaveTextContent(/^$/);
	});

	it('keeps the Crewly Plugins panel ids in step with its tab', () => {
		renderAt('/marketplace?tab=plugins');
		const tab = screen.getByRole('tab', { name: 'Crewly Plugins' });
		const panel = screen.getByTestId('marketplace-panel-plugins');
		expect(panel.getAttribute('aria-labelledby')).toBe(tab.id);
		expect(tab.getAttribute('aria-controls')).toBe(panel.id);
	});

	it('shows the pending-review count before Submissions is opened, then opens it', async () => {
		renderAt('/marketplace');
		expect(await screen.findByTestId('tab-count-submissions')).toHaveTextContent('2');
		expect(mockFetchSubmissions).toHaveBeenCalledTimes(1);
		fireEvent.click(screen.getByRole('tab', { name: /Submissions/ }));
		expect(screen.getByText('Submissions panel')).toBeInTheDocument();
		expect(screen.getByTestId('search')).toHaveTextContent('?tab=submissions');
	});

	it('shows no pill when nothing is pending or the count cannot be read', async () => {
		mockFetchSubmissions.mockRejectedValue(new Error('offline'));
		renderAt('/marketplace');
		await waitFor(() => expect(mockFetchSubmissions).toHaveBeenCalled());
		expect(screen.queryByTestId('tab-count-submissions')).not.toBeInTheDocument();
	});

	it('opens Team & community from ?tab=community and keeps the old ?tab=browse link on Crewly official', () => {
		renderAt('/marketplace?tab=community');
		expect(screen.getByText('Browse panel (community)')).toBeInTheDocument();
		expect(screen.getByRole('tab', { name: 'Team & community' })).toHaveAttribute('aria-selected', 'true');
	});

	it('opens the Crewly Plugins tab from ?tab=plugins', () => {
		renderAt('/marketplace?tab=plugins');
		expect(screen.getByRole('tab', { name: 'Crewly Plugins' })).toHaveAttribute('aria-selected', 'true');
	});

	it('has Skills and Crewly Plugins on top and the skill tabs only under Skills', () => {
		renderAt('/marketplace?tab=plugins');
		expect(screen.getByRole('tab', { name: 'Skills' })).toHaveAttribute('aria-selected', 'false');
		expect(screen.queryByRole('tab', { name: 'Installed' })).not.toBeInTheDocument();
		fireEvent.click(screen.getByRole('tab', { name: 'Skills' }));
		expect(screen.getByRole('tab', { name: 'Crewly official' })).toHaveAttribute('aria-selected', 'true');
	});

	it('maps the saved tab=browse parameter to Crewly official', () => {
		renderAt('/marketplace?tab=browse');
		expect(screen.getByText('Browse panel (official)')).toBeInTheDocument();
		expect(screen.getByRole('tab', { name: 'Crewly official' })).toHaveAttribute('aria-selected', 'true');
	});

	it('falls back to Crewly official for an unknown tab', () => {
		renderAt('/marketplace?tab=nope');
		expect(screen.getByText('Browse panel (official)')).toBeInTheDocument();
	});
});
