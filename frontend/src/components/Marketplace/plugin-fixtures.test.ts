import { describe, it, expect } from 'vitest';
import { entryFixture, detailFixture } from './plugin-fixtures';

describe('plugin fixtures', () => {
  it('detail fixture extends the list entry with the same id', () => {
    expect(detailFixture.id).toBe(entryFixture.id);
  });
});
