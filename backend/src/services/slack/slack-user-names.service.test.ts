import { SLACK_MESSAGE_DISPLAY_CONSTANTS as C } from '../../constants.js';
import { isRawSlackUserId, SlackUserNamesService } from './slack-user-names.service.js';

describe('SlackUserNamesService', () => {
  let clock: number;
  let lookups: string[];
  const make = (answers: Record<string, string | null | Error | Promise<string | null>>, known: Record<string, string> = {}): SlackUserNamesService =>
    new SlackUserNamesService({
      lookup: async (id) => {
        lookups.push(id);
        const a = answers[id];
        if (a instanceof Error) throw a;
        return a ?? null;
      },
      known: (id) => known[id],
      now: () => clock,
    });

  beforeEach(() => {
    clock = 1_000_000;
    lookups = [];
  });

  it('tells a raw Slack id from a name', () => {
    expect(isRawSlackUserId('U0A1B2C3D')).toBe(true);
    expect(isRawSlackUserId('W1234567')).toBe(true);
    expect(isRawSlackUserId('Steve Huang')).toBe(false);
    expect(isRawSlackUserId('')).toBe(false);
    expect(isRawSlackUserId(undefined)).toBe(false);
  });

  it('asks Slack once, then answers from the cache until the name expires', async () => {
    const names = make({ U0STEVE01: 'Steve Huang' });
    expect(names.peek('U0STEVE01')).toBeUndefined();
    expect(await names.resolve('U0STEVE01')).toBe('Steve Huang');
    expect(await names.resolve('U0STEVE01')).toBe('Steve Huang');
    expect(names.peek('U0STEVE01')).toBe('Steve Huang');
    expect(lookups).toEqual(['U0STEVE01']);
    clock += C.NAME_CACHE_TTL_MS + 1;
    expect(names.peek('U0STEVE01')).toBeUndefined();
  });

  it('shares one lookup between callers asking at the same time', async () => {
    const names = make({ U0STEVE01: 'Steve' });
    const [a, b] = await Promise.all([names.resolve('U0STEVE01'), names.resolve('U0STEVE01')]);
    expect([a, b]).toEqual(['Steve', 'Steve']);
    expect(lookups).toHaveLength(1);
  });

  it('never rejects, and does not repeat a failed lookup for a while', async () => {
    const names = make({ U0NOSCOPE: new Error('missing_scope'), U0NONAME1: 'U0NONAME1' });
    expect(await names.resolve('U0NOSCOPE')).toBeUndefined();
    expect(await names.resolve('U0NOSCOPE')).toBeUndefined();
    // Slack answering with the id itself is not a name.
    expect(await names.resolve('U0NONAME1')).toBeUndefined();
    expect(lookups).toEqual(['U0NOSCOPE', 'U0NONAME1']);
    expect(names.unknown(['U0NOSCOPE', 'U0OTHER01', 'U0OTHER01'])).toEqual(['U0OTHER01']);
    clock += C.NAME_MISS_TTL_MS + 1;
    expect(names.unknown(['U0NOSCOPE'])).toEqual(['U0NOSCOPE']);
    await names.resolve('U0NOSCOPE');
    expect(lookups).toHaveLength(3);
  });

  it('uses a name the people directory already has without asking Slack', async () => {
    const names = make({}, { U0IRIS001: 'Iris' });
    expect(names.peek('U0IRIS001')).toBe('Iris');
    expect(await names.resolve('U0IRIS001')).toBe('Iris');
    expect(lookups).toEqual([]);
  });

  it('a picture is asked for once in the background and is there on the next read', async () => {
    const asked: string[] = [];
    const svc = new SlackUserNamesService({
      lookup: async () => null,
      picture: async (id) => {
        asked.push(id);
        return id === 'U0IRIS0001' ? 'https://avatars.slack-edge.com/iris_72.jpg' : id === 'U0BAD00001' ? 'javascript:alert(1)' : null;
      },
      now: () => clock,
    });
    expect(svc.picture('U0IRIS0001')).toBeUndefined();
    expect(svc.picture('U0IRIS0001')).toBeUndefined();
    await new Promise((r) => setImmediate(r));
    expect(svc.picture('U0IRIS0001')).toBe('https://avatars.slack-edge.com/iris_72.jpg');
    expect(asked).toEqual(['U0IRIS0001']);

    // No picture, or something that is not an https address: not asked again for a while.
    for (const id of ['U0NONE0001', 'U0BAD00001']) {
      expect(svc.picture(id)).toBeUndefined();
      await new Promise((r) => setImmediate(r));
      expect(svc.picture(id)).toBeUndefined();
    }
    expect(asked).toEqual(['U0IRIS0001', 'U0NONE0001', 'U0BAD00001']);
    clock += C.NAME_MISS_TTL_MS + 1;
    svc.picture('U0NONE0001');
    // The lookup starts on the next turn of the loop, never inside the read.
    await new Promise((r) => setImmediate(r));
    expect(asked).toHaveLength(4);
    expect(svc.picture(undefined)).toBeUndefined();
  });

  it('without a picture source, never asks', () => {
    expect(make({}).picture('U0IRIS0001')).toBeUndefined();
  });

  it('remembers names learnt elsewhere, ignoring ids and blanks', () => {
    const names = make({});
    names.remember('U0STEVE01', '  Steve  ');
    names.remember('U0OTHER01', 'U0OTHER01');
    names.remember('U0OTHER02', '');
    names.remember(undefined, 'x');
    expect(names.peek('U0STEVE01')).toBe('Steve');
    expect(names.peek('U0OTHER01')).toBeUndefined();
    expect(names.peek('U0OTHER02')).toBeUndefined();
  });

  it('resolveMany waits no longer than its timeout and lets a slow lookup finish in the background', async () => {
    let release: (name: string) => void = () => undefined;
    const slow = new Promise<string | null>((resolve) => {
      release = resolve;
    });
    const names = make({ U0FAST001: 'Fast', U0SLOW001: slow });
    const started = Date.now();
    expect(await names.resolveMany(['U0FAST001', 'U0SLOW001', 'U0FAST001'], 30)).toBe(true);
    expect(Date.now() - started).toBeLessThan(1000);
    expect(names.peek('U0FAST001')).toBe('Fast');
    expect(names.peek('U0SLOW001')).toBeUndefined();
    release('Slow');
    await slow;
    await new Promise((r) => setImmediate(r));
    expect(names.peek('U0SLOW001')).toBe('Slow');
    // Nothing left to ask: no wait at all.
    expect(await names.resolveMany(['U0FAST001', 'U0SLOW001'], 30)).toBe(false);
  });

  it('warm starts a lookup and returns at once', async () => {
    const names = make({ U0STEVE01: 'Steve' });
    names.warm('U0STEVE01');
    names.warm(undefined);
    expect(names.peek('U0STEVE01')).toBeUndefined();
    await new Promise((r) => setImmediate(r));
    expect(names.peek('U0STEVE01')).toBe('Steve');
  });
});
