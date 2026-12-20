import { isGoogleChatOwner } from './google-chat-owner.util.js';

describe('isGoogleChatOwner', () => {
  const env = { CREWLY_GCHAT_OWNER_IDS: ' users/111 , users/222' };

  it('is a configured account id', () => {
    expect(isGoogleChatOwner('users/111', env)).toBe(true);
    expect(isGoogleChatOwner('users/222', env)).toBe(true);
  });

  it('is not anyone else, a display name, or a missing sender', () => {
    expect(isGoogleChatOwner('users/333', env)).toBe(false);
    expect(isGoogleChatOwner('Steve', env)).toBe(false);
    expect(isGoogleChatOwner(undefined, env)).toBe(false);
  });

  it('is nobody when unset', () => {
    expect(isGoogleChatOwner('users/111', {})).toBe(false);
  });
});
