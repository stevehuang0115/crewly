import { describe, expect, it } from '@jest/globals';
import { BROWSER_OWNER_ASK_CONSTANTS } from '../../constants.js';
import { cleanOwnerAskReason, ownerAskLink, ownerAskMessage } from './browser-owner-ask.js';

describe('asking the owner to take the browser', () => {
	it('keeps the reason to one bounded line, and refuses an empty one', () => {
		expect(cleanOwnerAskReason('  The site wants\n a code  ')).toBe('The site wants a code');
		expect(cleanOwnerAskReason('   ')).toBeNull();
		expect(cleanOwnerAskReason(42)).toBeNull();
		const long = cleanOwnerAskReason('x'.repeat(1000));
		expect(long).toHaveLength(BROWSER_OWNER_ASK_CONSTANTS.REASON_MAX);
		expect(long?.endsWith('…')).toBe(true);
	});

	it('links to that agent’s browser in the portal, taking control on arrival', () => {
		expect(ownerAskLink('ce cole/1')).toBe('https://crewlyai.com/portal/next/browser?session=ce%20cole%2F1&take=1');
		// With this computer's queue the portal opens the browser here, not on the computer used last.
		expect(ownerAskLink('eve', '5ad0642a-66dd-4c1e-9a1b-0d6f0c7b1a2e')).toBe('https://crewlyai.com/portal/next/browser?session=eve&machine=5ad0642a-66dd-4c1e-9a1b-0d6f0c7b1a2e&take=1');
		expect(ownerAskLink('eve', 'not a queue&x=1')).toBe('https://crewlyai.com/portal/next/browser?session=eve&take=1');
		expect(ownerAskLink('eve', null)).toBe('https://crewlyai.com/portal/next/browser?session=eve&take=1');
		expect(ownerAskMessage('Enter the code.', 'eve', 'q-1')).toContain('?session=eve&machine=q-1&take=1)');
	});

	it('writes the link in the language of the reason', () => {
		expect(ownerAskMessage('The site wants the code sent to your phone.', 'eve')).toBe(
			'The site wants the code sent to your phone.\n\n[Open the browser and take over](https://crewlyai.com/portal/next/browser?session=eve&take=1)',
		);
		expect(ownerAskMessage('网站要你手机上的验证码。', 'eve')).toContain('[打开浏览器并接管](');
	});
});
