// electron-builder "afterPack" hook, macOS only: sign the packed app ad hoc.
//
// There is no Apple developer certificate yet (`mac.identity: null`), so
// electron-builder signs nothing. But packing changes the files inside
// Electron's bundle, which breaks the signature Electron shipped with, and an
// Apple Silicon Mac refuses to run a bundle whose signature does not match
// ("Crewly is damaged and can't be opened"). An ad hoc signature (`codesign
// --sign -`) seals the bundle again. It names no developer, so the first open
// still needs "Open Anyway"; see the README.
const { execFileSync } = require('node:child_process');
const path = require('node:path');

exports.default = async function adhocSign(context) {
	if (context.electronPlatformName !== 'darwin') return;
	const app = path.join(context.appOutDir, `${context.packager.appInfo.productFilename}.app`);
	execFileSync('/usr/bin/codesign', ['--force', '--deep', '--sign', '-', app], { stdio: 'inherit' });
	execFileSync('/usr/bin/codesign', ['--verify', '--deep', '--strict', app], { stdio: 'inherit' });
	console.log(`  • signed ad hoc  ${app}`);
};
