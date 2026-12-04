import { isSlackOwnerUser, type SlackOwnerSource } from './slack-owner.util.js';

const source = (installer: string | null, allowed?: string[]): SlackOwnerSource => ({
  getOwnerUserId: () => installer,
  getConfig: () => ({ allowedUserIds: allowed }),
});

describe('isSlackOwnerUser', () => {
  it('is the installer when known, even with a wider allow-list', () => {
    const s = source('U0OWNER', ['U0OWNER', 'U0MATE']);
    expect([isSlackOwnerUser('U0OWNER', s), isSlackOwnerUser('U0MATE', s)]).toEqual([true, false]);
  });

  it('falls back to the allow-list without an installer', () => {
    const s = source(null, ['U0LISTED']);
    expect([isSlackOwnerUser('U0LISTED', s), isSlackOwnerUser('U0OTHER', s)]).toEqual([true, false]);
  });

  it('is nobody when nothing is configured, or without a user', () => {
    expect(isSlackOwnerUser('U0ANY', source(null))).toBe(false);
    expect(isSlackOwnerUser('U0ANY', source(null, []))).toBe(false);
    expect(isSlackOwnerUser('U0ANY', {})).toBe(false);
    expect(isSlackOwnerUser('', source('', ['']))).toBe(false);
    expect(isSlackOwnerUser(undefined, source('U0OWNER'))).toBe(false);
  });
});
