import type { SlackConfig } from '../../types/slack.types.js';
import { hasSlackOwner, isSlackOwner } from './slack-owner-check.js';

const listed = { allowedUserIds: ['U_LISTED'] } as SlackConfig;
const open = { allowedUserIds: [] } as unknown as SlackConfig;

describe('isSlackOwner', () => {
	it('is nobody when neither an allow-list nor an installer is known', () => {
		expect([isSlackOwner('U_ANY', null, null), isSlackOwner('U_ANY', open, undefined)]).toEqual([false, false]);
	});

	it('is the installer when one is known', () => {
		expect([isSlackOwner('U_OWNER', open, 'U_OWNER'), isSlackOwner('U_ANY', open, 'U_OWNER')]).toEqual([true, false]);
	});

	it('refuses an allow-listed user who is not the installer', () => {
		expect([isSlackOwner('U_LISTED', listed, 'U_OWNER'), isSlackOwner('U_OWNER', listed, 'U_OWNER')]).toEqual([false, true]);
	});

	it('is the allow-list only when no installer is known', () => {
		expect([isSlackOwner('U_LISTED', listed, null), isSlackOwner('U_ANY', listed, null)]).toEqual([true, false]);
	});

	it('is never an empty user id', () => {
		expect([isSlackOwner('', open, ''), isSlackOwner(undefined, null, null)]).toEqual([false, false]);
	});
});

describe('hasSlackOwner', () => {
	it('is false only when neither an installer nor an allow-list is known', () => {
		expect([hasSlackOwner(null, null), hasSlackOwner(open, undefined), hasSlackOwner(null, 'U_OWNER'), hasSlackOwner(listed, null)]).toEqual([false, false, true, true]);
	});
});
