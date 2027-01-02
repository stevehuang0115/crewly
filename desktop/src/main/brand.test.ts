import assert from 'node:assert/strict';
import { test } from 'node:test';

import { BRAND_NAMES, SETTINGS_DIR, brandOfAppName, brandText } from './brand';
import { stringsFor } from './strings';

test('the build name decides the brand; anything else is the first name', () => {
	assert.equal(brandOfAppName('ForOne'), 'forone');
	assert.equal(brandOfAppName('ForOne OS'), 'forone');
	assert.equal(brandOfAppName('Crewly'), 'crewly');
	assert.equal(brandOfAppName('Electron'), 'crewly');
	assert.equal(brandOfAppName(undefined), 'crewly');
});

test('settings stay under the first name', () => {
	assert.equal(SETTINGS_DIR, 'Crewly');
});

test('texts follow the brand in both languages and on both systems', () => {
	assert.equal(brandText('Crewly could not start', 'crewly'), 'Crewly could not start');
	for (const platform of ['win32', 'darwin']) {
		for (const locale of ['en-US', 'zh-CN']) {
			const first = stringsFor(locale, platform);
			const next = stringsFor(locale, platform, 'forone');
			assert.equal(first.appName, BRAND_NAMES.crewly);
			assert.equal(next.appName, BRAND_NAMES.forone);
			assert.ok(JSON.stringify(first).includes('Crewly'));
			assert.ok(!JSON.stringify(next).includes('Crewly'), `${platform} ${locale}`);
			assert.deepEqual(Object.keys(next.steps), Object.keys(first.steps));
		}
	}
	assert.equal(stringsFor('en', 'win32', 'forone').trayOpen, 'Open ForOne');
	assert.equal(stringsFor('zh', 'darwin', 'forone').trayQuit, '退出 ForOne');
});
