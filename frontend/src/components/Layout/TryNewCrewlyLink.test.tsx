import React from 'react';
import { render, screen, waitFor } from '@testing-library/react';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { IDE_STATUS_URL, TryNewCrewlyLink, ideUrlFromStatus } from './TryNewCrewlyLink';

const answer = (body: unknown, ok = true): void => {
	vi.stubGlobal('fetch', vi.fn().mockResolvedValue({ ok, json: async () => body }));
};

describe('ideUrlFromStatus', () => {
	it('gives the page only when the new screens are installed', () => {
		expect(ideUrlFromStatus({ available: true, version: '1.0.413', url: '/portal/next/home' })).toBe('/portal/next/home');
		expect(ideUrlFromStatus({ available: false, version: null, url: null })).toBeNull();
		expect(ideUrlFromStatus({ available: false, url: '/portal/next/home' })).toBeNull();
		expect(ideUrlFromStatus(null)).toBeNull();
		expect(ideUrlFromStatus('yes')).toBeNull();
	});

	it('never links to another site', () => {
		expect(ideUrlFromStatus({ available: true, url: 'https://example.com/' })).toBeNull();
		expect(ideUrlFromStatus({ available: true, url: '//example.com/' })).toBeNull();
		expect(ideUrlFromStatus({ available: true, url: '/\\example.com' })).toBeNull();
		expect(ideUrlFromStatus({ available: true, url: 'javascript:alert(1)' })).toBeNull();
	});
});

describe('TryNewCrewlyLink', () => {
	afterEach(() => vi.unstubAllGlobals());

	it('links to the new screens when this computer has them', async () => {
		answer({ available: true, version: '1.0.413', url: '/portal/next/home' });
		render(<TryNewCrewlyLink />);
		const link = await screen.findByTestId('try-new-crewly-link');
		expect(link).toHaveTextContent('Try the new Crewly');
		expect(link).toHaveAttribute('href', '/portal/next/home');
		expect(fetch).toHaveBeenCalledWith(IDE_STATUS_URL);
	});

	it('shows nothing when there are none', async () => {
		answer({ available: false, version: null, url: null });
		render(<TryNewCrewlyLink />);
		await waitFor(() => expect(fetch).toHaveBeenCalled());
		expect(screen.queryByTestId('try-new-crewly-link')).toBeNull();
	});

	it('shows nothing when the question fails', async () => {
		answer({}, false);
		const { unmount } = render(<TryNewCrewlyLink />);
		await waitFor(() => expect(fetch).toHaveBeenCalled());
		expect(screen.queryByTestId('try-new-crewly-link')).toBeNull();
		unmount();
		vi.stubGlobal('fetch', vi.fn().mockRejectedValue(new Error('offline')));
		render(<TryNewCrewlyLink />);
		await waitFor(() => expect(fetch).toHaveBeenCalled());
		expect(screen.queryByTestId('try-new-crewly-link')).toBeNull();
	});
});
