import type { SlackConfig } from '../../types/slack.types.js';
import { isSlackOwner } from './slack-owner-check.js';

const listed = { allowedUserIds: ['U_LISTED'] } as SlackConfig;
const open = { allowedUserIds: [] } as unknown as SlackConfig;

describe('isSlackOwner', () => {
	it('is nobody when neither an allow-list nor an installer is known', () => {
		expect([isSlackOwner('U_ANY', null, null), isSlackOwner('U_ANY', open, undefined)]).toEqual([false, false]);
	});

	it('is the installer when there is no allow-list', () => {
		expect([isSlackOwner('U_OWNER', open, 'U_OWNER'), isSlackOwner('U_ANY', open, 'U_OWNER')]).toEqual([true, false]);
	});

	it('is the allow-list when there is one, over the installer', () => {
		expect([isSlackOwner('U_LISTED', listed, 'U_OWNER'), isSlackOwner('U_OWNER', listed, 'U_OWNER')]).toEqual([true, false]);
	});

	it('is never an empty user id', () => {
		expect([isSlackOwner('', open, ''), isSlackOwner(undefined, null, null)]).toEqual([false, false]);
	});
});
