/**
 * TryNewCrewlyLink — one small link from this dashboard to the new Crewly
 * screens, shown only when this computer has them (`GET /api/ide/status`).
 * A failure is silent: without the answer there is simply no link.
 *
 * @module components/Layout/TryNewCrewlyLink
 */
import React, { useEffect, useState } from 'react';
import clsx from 'clsx';

/** Where the backend says whether the new screens are installed. */
export const IDE_STATUS_URL = '/api/ide/status';

/**
 * Where the new screens open, when the answer names a page on this computer.
 *
 * @param body - The parsed answer of `GET /api/ide/status`
 * @returns The path, or null when there is nothing to link to
 */
export function ideUrlFromStatus(body: unknown): string | null {
	if (!body || typeof body !== 'object') return null;
	const { available, url } = body as { available?: unknown; url?: unknown };
	if (available !== true || typeof url !== 'string') return null;
	// A path on this origin only: never another site.
	return url.startsWith('/') && !url.startsWith('//') && !url.includes('\\') ? url : null;
}

/** Props. */
export interface TryNewCrewlyLinkProps {
	className?: string;
}

/**
 * The link.
 *
 * @param props - Props
 * @returns The link, or null while there is nothing to link to
 */
export const TryNewCrewlyLink: React.FC<TryNewCrewlyLinkProps> = ({ className }) => {
	const [url, setUrl] = useState<string | null>(null);

	useEffect(() => {
		let cancelled = false;
		Promise.resolve()
			.then(() => fetch(IDE_STATUS_URL))
			.then((r) => (r && r.ok ? r.json() : null))
			.then((body) => {
				if (!cancelled) setUrl(ideUrlFromStatus(body));
			})
			.catch(() => undefined);
		return () => {
			cancelled = true;
		};
	}, []);

	if (!url) return null;
	return (
		<a href={url} data-testid="try-new-crewly-link" className={clsx('block text-[11px] font-semibold text-primary-text hover:underline', className)}>
			Try the new Crewly
		</a>
	);
};
