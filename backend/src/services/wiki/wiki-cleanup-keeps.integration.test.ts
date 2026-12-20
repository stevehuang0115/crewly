/**
 * A cleanup review's keeps, end to end: the real cleanup scan and the real
 * WorkItem bridge over a vault on disk, with the reviewer played by marking
 * the WorkItem verified.
 */

import { promises as fs } from 'fs';
import os from 'os';
import path from 'path';
import { WorkItem } from '../../types/v2/work-item.types.js';
import { WikiCleanupService } from './wiki-cleanup.service.js';
import { META_KIND_WIKI_CLEANUP, WikiWorkItemBridgeService } from './wiki-workitem-bridge.service.js';

jest.mock('../core/logger.service.js', () => ({
  LoggerService: {
    getInstance: () => ({
      createComponentLogger: () => ({ info: jest.fn(), warn: jest.fn(), error: jest.fn(), debug: jest.fn() }),
    }),
  },
}));

const DAY_MS = 24 * 60 * 60 * 1000;
/** The documented hold, spelled out so these tests state the behaviour on their own. */
const HOLD_DAYS = 30;
/** A cleanup batch needs this many candidates; the fixtures use exactly one batch. */
const PAGES = 10;
const START = Date.parse('2026-01-10T00:00:00.000Z');

const relPath = (i: number): string => `llm-curated/patterns/page-${i}.md`;
const ALL = Array.from({ length: PAGES }, (_, i) => relPath(i));

describe('wiki cleanup keep decisions', () => {
  let vault: string;
  let clock: number;
  let items: WorkItem[];
  let bridge: WikiWorkItemBridgeService;

  beforeEach(async () => {
    vault = await fs.mkdtemp(path.join(os.tmpdir(), 'wiki-keeps-it-'));
    await fs.writeFile(path.join(vault, 'SCHEMA.md'), '# Test vault\n', 'utf8');
    await fs.mkdir(path.join(vault, 'llm-curated/patterns'), { recursive: true });
    for (const rel of ALL) await fs.writeFile(path.join(vault, rel), `---\nconfidence: 0.2\n---\n${rel}\n`, 'utf8');
    clock = START;
    items = [];
    bridge = new WikiWorkItemBridgeService({
      targetAgent: 'reviewer',
      cooldownMs: 0,
      maxCreatesPerTick: 10,
      statePath: null,
      now: () => clock,
      discoverRoots: async () => [vault],
      discoverProjectRoots: async () => [],
      queueService: {
        list: async () => [],
        sweep: async () => ({ expired: [], releasedClaims: [], backlog: [] }),
      } as unknown as import('./wiki-queue.service.js').WikiQueueService,
      migrateService: {} as import('./wiki-migrate.service.js').WikiMigrateService,
      cleanupService: new WikiCleanupService(),
      taskPool: {
        getAllItems: async () => items,
        addToPool: async (wi: WorkItem) => {
          items.push(wi);
        },
      } as unknown as import('../task-pool/task-pool.service.js').TaskPoolService,
    });
  });

  afterEach(async () => {
    await fs.rm(vault, { recursive: true, force: true });
  });

  const batches = (): WorkItem[] => items.filter((wi) => wi.metadata?.['kind'] === META_KIND_WIKI_CLEANUP);
  const listed = (wi: WorkItem): string[] => (wi.metadata?.['candidates'] as Array<{ relPath: string }>).map((c) => c.relPath).sort();

  /** The review finishes now. */
  const finish = (wi: WorkItem, status: WorkItem['status'] = 'verified'): void => {
    wi.status = status;
    wi.completedAt = new Date(clock).toISOString();
  };

  /** A scan at the test's clock. */
  const scanNow = () => {
    // Held in a variable so a missing option shows up as behaviour, not as a type error.
    const input = { vaultPath: vault, nowMs: clock };
    return new WikiCleanupService().scan(input);
  };

  /** What the next batch would be built from. */
  const flagged = async (): Promise<string[]> => {
    const scan = await scanNow();
    if (!scan.ok || !('candidates' in scan)) throw new Error('scan failed');
    return scan.candidates.map((c) => c.relPath).sort();
  };

  /** First batch, reviewed with nothing deleted, then one more bridge pass. */
  const reviewAndKeepAll = async (): Promise<void> => {
    await bridge.tick();
    expect(batches()).toHaveLength(1);
    expect(listed(batches()[0])).toEqual([...ALL].sort());
    finish(batches()[0]);
    clock += DAY_MS;
    await bridge.tick();
  };

  it('does not list kept pages in the next batch', async () => {
    await reviewAndKeepAll();

    expect(batches()).toHaveLength(1);
    expect(await flagged()).toEqual([]);
    const scan = await scanNow();
    expect(scan).toMatchObject({ scannedCount: PAGES, summary: { keptOnHold: PAGES } });
  });

  it('flags a kept page again once its content changes', async () => {
    await reviewAndKeepAll();
    expect(await flagged()).toEqual([]);

    await fs.appendFile(path.join(vault, relPath(3)), 'new line\n', 'utf8');

    expect(await flagged()).toEqual([relPath(3)]);
  });

  it('flags kept pages again once the hold runs out, counted from the review', async () => {
    await reviewAndKeepAll();
    const reviewedAt = START;

    clock = reviewedAt + HOLD_DAYS * DAY_MS - 1;
    await bridge.tick();
    expect(await flagged()).toEqual([]);
    expect(batches()).toHaveLength(1);

    // The finished item is still in the pool: reading it again must not extend the hold.
    clock = reviewedAt + HOLD_DAYS * DAY_MS;
    await bridge.tick();
    expect(batches()).toHaveLength(2);
    expect(listed(batches()[1])).toEqual([...ALL].sort());
  });

  it('lists the next pages once the first batch is kept', async () => {
    const more = Array.from({ length: PAGES }, (_, i) => relPath(PAGES + i));
    for (const rel of more) await fs.writeFile(path.join(vault, rel), `---\nconfidence: 0.2\n---\n${rel}\n`, 'utf8');

    await bridge.tick();
    finish(batches()[0], 'done');
    clock += DAY_MS;
    await bridge.tick();

    expect(batches()).toHaveLength(2);
    const first = new Set(listed(batches()[0]));
    expect(listed(batches()[1]).filter((p) => first.has(p))).toEqual([]);
  });

  it.each(['failed', 'cancelled', 'rejected'] as const)('records nothing for a %s review', async (status) => {
    await bridge.tick();
    finish(batches()[0], status);
    clock += DAY_MS;
    await bridge.tick();

    expect(await flagged()).toEqual([...ALL].sort());
  });
});
