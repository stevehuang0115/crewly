/**
 * The product's name in the desktop shell.
 *
 * The shell is built under one product name (electron-builder's `productName`)
 * and shows that name. What is on disk does not follow it: the runtime folder,
 * the window settings and the "already open" lock stay under the first name,
 * so a copy installed under the new name finds and reuses what the old one
 * set up instead of installing everything a second time.
 *
 * @module desktop/main/brand
 */

/** A name the product can go by. */
export type BrandId = 'crewly' | 'forone';

/**
 * The app's name under each brand. The desktop app is "ForOne"; "ForOne OS" is the
 * open-source software it runs.
 */
export const BRAND_NAMES: Readonly<Record<BrandId, string>> = { crewly: 'Crewly', forone: 'ForOne' };

/** The folder name for settings and the lock, whatever the app is called. */
export const SETTINGS_DIR = 'Crewly';

/**
 * The brand an app name stands for.
 *
 * @param appName - `app.getName()`: the build's product name
 * @returns That brand, else the first one
 */
export function brandOfAppName(appName: string | null | undefined): BrandId {
	return (appName ?? '').trim().toLowerCase().startsWith('forone') ? 'forone' : 'crewly';
}

/**
 * One text under a brand.
 *
 * @param text - The text as written, with the first name
 * @param brand - The brand to show
 * @returns The text with the product's name replaced
 */
export function brandText(text: string, brand: BrandId): string {
	return brand === 'crewly' ? text : text.replace(/\bCrewly\b/g, BRAND_NAMES[brand]);
}
