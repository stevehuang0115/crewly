/**
 * Crewly Upgrade Command
 *
 * Provides a convenient way to check for and install the latest version
 * of Crewly from npm. Supports a --check flag for dry-run inspection
 * and --pro flag for installing Pro addon from a local tarball.
 *
 * @module cli/commands/upgrade
 */

import { resolvePackageRoot } from '../utils/package-root.js';
import { removeLeftoversIfWhole, setAsideNpmLeftovers } from '../../../backend/src/services/system/staged-install.js';
import { brandText } from '../../../config/brand.js';
import { spawn, execSync } from 'child_process';
import { existsSync, mkdirSync, readFileSync } from 'fs';
import { join } from 'path';
import { homedir } from 'os';
import chalk from 'chalk';
import { checkForUpdate, printUpdateNotification } from '../utils/version-check.js';
import { selfInstallArgs, stageableInstall, stagedSelfInstall } from '../utils/self-install.js';
import { ADDON_CONSTANTS } from '../../../config/constants.js';
import { runningPackageName } from '../../../config/package-name.js';

/**
 * Options for the upgrade command
 */
interface UpgradeOptions {
	/** When true, only check for updates without installing */
	check?: boolean;
	/** When true, install the Pro addon instead of upgrading core */
	pro?: boolean;
	/** Cloud API token for downloading Pro addon */
	token?: string;
	/** Local path to a .tar.gz addon file */
	source?: string;
}

/**
 * Parsed manifest.json from a Pro addon package
 */
interface AddonManifest {
	/** Addon display name */
	name: string;
	/** Semantic version string */
	version: string;
}

/**
 * Resolves the path to the crewly home directory (~/.crewly)
 *
 * @returns Absolute path to ~/.crewly
 */
function getCrewlyHome(): string {
	return join(homedir(), '.crewly');
}

/**
 * Installs the Pro addon from a local tarball.
 *
 * Extracts the tarball into ~/.crewly/addons/crewly-pro/ and verifies
 * that a valid manifest.json exists in the extracted output.
 *
 * @param tarballPath - Absolute path to the .tar.gz file
 * @throws Error if tarball does not exist, extraction fails, or manifest is missing
 */
export async function installProAddon(tarballPath: string): Promise<void> {
	if (!existsSync(tarballPath)) {
		console.error(chalk.red(`Tarball not found: ${tarballPath}`));
		process.exit(1);
	}

	const crewlyHome = getCrewlyHome();
	const addonsDir = join(crewlyHome, ADDON_CONSTANTS.PATHS.ADDONS_DIR);
	const addonDir = join(addonsDir, ADDON_CONSTANTS.PRO_ADDON.NAME);

	// Create addons directory if it doesn't exist
	mkdirSync(addonDir, { recursive: true });

	console.log(chalk.blue(`Extracting Pro addon from ${tarballPath}...`));

	try {
		execSync(`tar xzf "${tarballPath}" -C "${addonDir}"`, { stdio: 'pipe' });
	} catch (error) {
		const message = error instanceof Error ? error.message : 'Unknown error';
		console.error(chalk.red(`Failed to extract tarball: ${message}`));
		process.exit(1);
	}

	// Verify manifest exists
	const manifestPath = join(addonDir, ADDON_CONSTANTS.MANIFEST_FILE);
	if (!existsSync(manifestPath)) {
		console.error(chalk.red(`Invalid addon: ${ADDON_CONSTANTS.MANIFEST_FILE} not found in extracted files.`));
		process.exit(1);
	}

	// Read and display manifest info
	const manifest: AddonManifest = JSON.parse(readFileSync(manifestPath, 'utf-8'));
	console.log(chalk.green(`Pro addon installed successfully: ${manifest.name} v${manifest.version}`));
}

/**
 * Runs the upgrade command.
 *
 * With --check: queries npm for the latest version and prints the result.
 * With --pro: installs the Pro addon from a local tarball or Cloud API.
 * Without flags: runs `npm install -g crewly@latest` to upgrade in place
 * (with `--prefix <crewlyHome>/npm-global` when Crewly is installed there).
 *
 * @param options - Command options
 */
export async function upgradeCommand(options: UpgradeOptions): Promise<void> {
	if (options.check) {
		console.log(chalk.blue('Checking for updates...'));

		// An explicit check asks npm now; the cached answer can predate a release.
		const result = await checkForUpdate({ fresh: true });

		if (result.updateAvailable && result.latestVersion) {
			printUpdateNotification(result.currentVersion, result.latestVersion);
		} else if (result.latestVersion) {
			console.log(chalk.green(`You are on the latest version (v${result.currentVersion}).`));
		} else {
			console.log(chalk.yellow('Unable to check for updates. Please try again later.'));
		}
		return;
	}

	if (options.pro) {
		await handleProUpgrade(options);
		return;
	}

	console.log(chalk.blue(brandText('Upgrading Crewly to the latest version...')));

	const install = stageableInstall();
	if (install) {
		const result = await stagedSelfInstall(`${runningPackageName()}@latest`, install);
		if (result.ok) {
			console.log(chalk.green(brandText('Crewly upgraded successfully!')));
			verifyAfterUpgrade();
		} else {
			console.error(chalk.red(`Upgrade failed, and the installed copy was not changed: ${result.outputTail}`));
			process.exit(result.code ?? 1);
		}
		return;
	}

	// Upgrade in the prefix the running copy lives in (the user prefix when the
	// installer could not write the global npm folder).
	const npmArgs = selfInstallArgs(`${runningPackageName()}@latest`);
	// Folders a killed install left behind make npm fail with ENOTEMPTY. One may be
	// the only whole copy: move them aside, and delete them only after success.
	const root = resolvePackageRoot();
	if (root) setAsideNpmLeftovers(root);
	// npm is npm.cmd on Windows, which needs a shell; the shell splits on spaces, so quote a
	// prefix path that holds one. Elsewhere no shell, so it stays one argument.
	const viaShell = process.platform === 'win32';
	const child = spawn('npm', viaShell ? npmArgs.map((arg) => (/[\s&|<>^()]/.test(arg) ? `"${arg}"` : arg)) : npmArgs, {
		stdio: 'inherit',
		shell: viaShell,
	});

	child.on('error', (error) => {
		console.error(chalk.red('Failed to start upgrade process:'), error.message);
		process.exit(1);
	});

	child.on('exit', (code) => {
		if (code === 0) {
			if (root) removeLeftoversIfWhole(root, runningPackageName());
			console.log(chalk.green(brandText('Crewly upgraded successfully!')));
			verifyAfterUpgrade();
		} else {
			console.error(
				chalk.red(`Upgrade failed. Try running manually: npm ${npmArgs.join(' ')}`)
			);
			process.exit(code ?? 1);
		}
	});
}

/**
 * Run `crewly doctor` from the freshly installed copy.
 *
 * npm can finish an install without running the packages' install scripts
 * (npm's `allowScripts` gate reported crewly, node-pty and better-sqlite3 as
 * "not yet covered" on a new Mac, 2026-11-20). When the Node version has not
 * changed the old native builds still load and nothing shows; when it has,
 * Crewly fails at the next start. Doctor loads the native modules and says how
 * to rebuild them, so a skipped script is caught here instead.
 */
function verifyAfterUpgrade(): void {
	const entry = process.argv[1];
	if (!entry) return;
	console.log(chalk.blue('Checking the new install (crewly doctor)...'));
	const doctor = spawn(process.execPath, [entry, 'doctor'], { stdio: 'inherit' });
	doctor.on('error', () => {
		console.log(chalk.yellow('Could not run the check. Run it yourself: crewly doctor'));
	});
	doctor.on('exit', (doctorCode) => {
		if (doctorCode !== 0) {
			console.log(chalk.yellow(brandText('The new install has a problem (see above). Fix it before restarting Crewly.')));
			process.exitCode = doctorCode ?? 1;
		}
	});
}

/**
 * Handles the --pro upgrade flow.
 *
 * Resolves the tarball source in priority order:
 * 1. If --token provided, log that Cloud API is not yet available and fall back to local
 * 2. If --source provided, use that path directly
 * 3. Otherwise, look for default tarball at ~/.crewly/downloads/crewly-pro.tar.gz
 *
 * @param options - Command options containing pro, token, and source fields
 */
async function handleProUpgrade(options: UpgradeOptions): Promise<void> {
	if (options.token) {
		console.log(chalk.yellow('Cloud API download is not yet available. Falling back to local installation.'));
	}

	let tarballPath: string;

	if (options.source) {
		tarballPath = options.source;
	} else {
		const crewlyHome = getCrewlyHome();
		tarballPath = join(
			crewlyHome,
			ADDON_CONSTANTS.PATHS.DOWNLOADS_DIR,
			ADDON_CONSTANTS.PRO_ADDON.DEFAULT_TARBALL
		);
		console.log(chalk.blue(`Looking for default tarball at ${tarballPath}`));
	}

	await installProAddon(tarballPath);
}
