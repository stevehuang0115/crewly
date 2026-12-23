/**
 * Tests for checking a connection and planning an in-place change.
 *
 * @module services/connector/remote-mcp-connect.service.test
 */

import { planUpdate, probeOptionsFor, staticHeadersOf, storedTokenOf, targetOfServer, toCheckOutcome, type ConnectionTarget } from './remote-mcp-connect.service.js';
import { RemoteMcpValidationError, type RemoteMcpServer } from './remote-mcp.service.js';

const TOKEN = 'github_pat_TOPSECRET0123456789';
const NOW = () => new Date('2026-12-23T10:00:00.000Z');

const github = (readOnly = true): RemoteMcpServer => ({
  id: 'github',
  label: 'GitHub',
  provider: 'github',
  url: readOnly ? 'https://api.githubcopilot.com/mcp/readonly' : 'https://api.githubcopilot.com/mcp/',
  headers: { ...(readOnly ? { 'X-MCP-Readonly': 'true' } : {}), Authorization: `Bearer ${TOKEN}` },
  hasToken: true,
  settings: { readOnly },
  createdAt: '2026-12-01T00:00:00.000Z',
});

const supabase: RemoteMcpServer = {
  id: 'supabase-abc',
  label: 'Supabase abc',
  provider: 'supabase',
  url: 'https://mcp.supabase.com/mcp?project_ref=abcdefghijklmnopqrst&read_only=true',
  settings: { readOnly: true, projectRef: 'abcdefghijklmnopqrst' },
  createdAt: '2026-12-01T00:00:00.000Z',
};

const custom: RemoteMcpServer = { id: 'linear', label: 'Linear', provider: 'custom', url: 'https://mcp.linear.app/mcp', headers: { 'X-Key': 'v1' }, createdAt: '2026-12-01T00:00:00.000Z' };

describe('helpers', () => {
  it('probe options: GitHub asks who it is; a pasted token is treated as one', () => {
    expect(probeOptionsFor('github', true)).toEqual({ identityTool: 'get_me', staticToken: true });
    expect(probeOptionsFor('supabase', false)).toEqual({});
    expect(probeOptionsFor('custom', true)).toEqual({ staticToken: true });
  });

  it('separates the stored token from the static headers', () => {
    expect(staticHeadersOf(github())).toEqual({ 'X-MCP-Readonly': 'true' });
    expect(storedTokenOf(github())).toBe(TOKEN);
    expect(staticHeadersOf(github(false))).toBeUndefined();
    // An Authorization header the owner typed is a header, not a token.
    const typed: RemoteMcpServer = { ...custom, headers: { Authorization: 'Bearer typed' } };
    expect(staticHeadersOf(typed)).toEqual({ Authorization: 'Bearer typed' });
    expect(storedTokenOf(typed)).toBeUndefined();
  });

  it('targetOfServer carries the provider, headers and settings', () => {
    expect(targetOfServer(github())).toEqual({ provider: 'github', url: github().url, headers: github().headers, settings: { readOnly: true }, hasToken: true });
    expect(targetOfServer({ id: 'x', label: 'X', url: 'https://x.example/mcp', createdAt: '' })).toEqual({ provider: 'custom', url: 'https://x.example/mcp', hasToken: false });
  });
});

describe('toCheckOutcome', () => {
  const target: ConnectionTarget = targetOfServer(github());

  it('GitHub: the login is the identity', () => {
    const out = toCheckOutcome(target, { ok: true, toolCount: 2, tools: ['get_me', 'search_code'], serverName: 'github-mcp-server', identity: 'octocat' }, NOW);
    expect(out.view).toEqual({
      ok: true,
      host: 'api.githubcopilot.com',
      readOnly: true,
      toolCount: 2,
      tools: ['get_me', 'search_code'],
      serverName: 'github-mcp-server',
      identity: { kind: 'github_login', value: 'octocat', checkedAt: '2026-12-23T10:00:00.000Z' },
    });
    expect(out.lastCheck).toEqual({ ok: true, at: '2026-12-23T10:00:00.000Z', toolCount: 2, tools: ['get_me', 'search_code'], serverName: 'github-mcp-server' });
    expect(out.identity).toEqual(out.view.identity);
    expect(JSON.stringify(out)).not.toContain(TOKEN);
  });

  it('GitHub without a login falls back to the server name; Supabase is its project', () => {
    expect(toCheckOutcome(target, { ok: true, toolCount: 0, tools: [], serverName: 'github-mcp-server' }, NOW).identity).toMatchObject({ kind: 'server_name', value: 'github-mcp-server' });
    const sb = toCheckOutcome(targetOfServer(supabase), { ok: true, toolCount: 9, tools: [], serverName: 'supabase' }, NOW);
    expect(sb.identity).toMatchObject({ kind: 'supabase_project', value: 'abcdefghijklmnopqrst' });
    expect(sb.view).toMatchObject({ readOnly: true, projectRef: 'abcdefghijklmnopqrst', host: 'mcp.supabase.com' });
    expect(toCheckOutcome(targetOfServer(custom), { ok: true, toolCount: 1, tools: ['a'] }, NOW).identity).toBeUndefined();
  });

  it('a failure keeps the reason, and the challenge only for the server side', () => {
    const refused = toCheckOutcome(target, { ok: false, error: 'The server refused the token (401).', tokenRejected: true }, NOW);
    expect(refused.view).toEqual({ ok: false, host: 'api.githubcopilot.com', readOnly: true, error: 'The server refused the token (401).', tokenRejected: true });
    expect(refused.lastCheck).toEqual({ ok: false, at: '2026-12-23T10:00:00.000Z', error: 'The server refused the token (401).' });
    expect(refused.identity).toBeUndefined();

    const oauth = toCheckOutcome(targetOfServer(supabase), { ok: false, error: 'sign in', needsAuth: true, wwwAuthenticate: 'Bearer resource_metadata="https://x"' }, NOW);
    expect(oauth.view).toMatchObject({ ok: false, needsAuth: true });
    expect(JSON.stringify(oauth.view)).not.toContain('resource_metadata');
    expect(oauth.lastCheck).toMatchObject({ ok: false, needsAuth: true });
    expect(oauth.wwwAuthenticate).toContain('resource_metadata');
  });
});

describe('planUpdate', () => {
  it('a rename or nothing at all needs no check', () => {
    expect(planUpdate(github(), {})).toMatchObject({ patch: {}, needsCheck: false, changed: [] });
    const plan = planUpdate(github(), { label: '  GitHub (work) ' });
    expect(plan).toMatchObject({ patch: { label: 'GitHub (work)' }, needsCheck: false, changed: ['label'] });
    // The target is still the connection as stored.
    expect(plan.target).toEqual(targetOfServer(github()));
  });

  it('GitHub: turning writes on moves the endpoint, drops the header and must be checked', () => {
    const plan = planUpdate(github(), { readOnly: false });
    expect(plan.patch).toEqual({ url: 'https://api.githubcopilot.com/mcp/', headers: null, settings: { readOnly: false } });
    expect(plan.target).toEqual({ provider: 'github', url: 'https://api.githubcopilot.com/mcp/', headers: { Authorization: `Bearer ${TOKEN}` }, settings: { readOnly: false }, hasToken: true });
    expect(plan).toMatchObject({ needsCheck: true, changed: ['readOnly'] });

    const back = planUpdate(github(false), { readOnly: true });
    expect(back.patch).toEqual({ url: 'https://api.githubcopilot.com/mcp/readonly', headers: { 'X-MCP-Readonly': 'true' }, settings: { readOnly: true } });
    // The same value changes nothing.
    expect(planUpdate(github(), { readOnly: true })).toMatchObject({ patch: {}, needsCheck: false, changed: [] });
    expect(() => planUpdate(github(), { readOnly: 'no' })).toThrow(RemoteMcpValidationError);
  });

  it('a new token is checked with the new token and clears the old identity', () => {
    const plan = planUpdate(github(), { token: 'github_pat_NEWNEWNEWNEW' });
    expect(plan.patch).toEqual({ token: 'github_pat_NEWNEWNEWNEW', identity: null });
    expect(plan.target.headers).toEqual({ 'X-MCP-Readonly': 'true', Authorization: 'Bearer github_pat_NEWNEWNEWNEW' });
    expect(plan).toMatchObject({ needsCheck: true, changed: ['token'] });
    expect(() => planUpdate(github(), { token: 'has spaces in it' })).toThrow(RemoteMcpValidationError);
    expect(() => planUpdate(github(), { token: 'github_pat_NEWNEWNEWNEW', removeToken: true })).toThrow('not both');
  });

  it.each(['Authorization', 'authorization', 'AUTHORIZATION'])('a token replaces a stored static %s header, so two are never sent', (name) => {
    const withHeader: RemoteMcpServer = { ...custom, headers: { 'X-Key': 'v1', [name]: 'Bearer OLDOLDOLDOLDOLD' } };
    const plan = planUpdate(withHeader, { token: 'tok_NEWNEWNEWNEWNEW' });
    expect(plan.patch).toEqual({ token: 'tok_NEWNEWNEWNEWNEW', headers: { 'X-Key': 'v1' }, identity: null });
    expect(plan.target.headers).toEqual({ 'X-Key': 'v1', Authorization: 'Bearer tok_NEWNEWNEWNEWNEW' });
    expect(Object.keys(plan.target.headers ?? {}).filter((h) => h.toLowerCase() === 'authorization')).toHaveLength(1);
    expect(plan).toMatchObject({ needsCheck: true, changed: ['token', 'headers'] });
    expect(JSON.stringify(plan)).not.toContain('OLDOLD');

    // The only header was the Authorization one: the stored headers are cleared.
    const only = planUpdate({ ...custom, headers: { [name]: 'Bearer OLDOLDOLDOLDOLD' } }, { token: 'tok_NEWNEWNEWNEWNEW' });
    expect(only.patch.headers).toBeNull();
    expect(only.target.headers).toEqual({ Authorization: 'Bearer tok_NEWNEWNEWNEWNEW' });
  });

  it('a token update leaves other static headers alone, and a rename leaves a static Authorization header alone', () => {
    const plan = planUpdate(custom, { token: 'tok_NEWNEWNEWNEWNEW' });
    expect(plan.patch).toEqual({ token: 'tok_NEWNEWNEWNEWNEW', identity: null });
    expect(plan.changed).toEqual(['token']);
    const renamed = planUpdate({ ...custom, headers: { authorization: 'Bearer OLDOLDOLDOLDOLD' } }, { label: 'Renamed' });
    expect(renamed.patch).toEqual({ label: 'Renamed' });
    expect(renamed.target.headers).toEqual({ authorization: 'Bearer OLDOLDOLDOLDOLD' });
  });

  it('GitHub cannot lose its token; Supabase can (it falls back to the sign-in)', () => {
    expect(() => planUpdate(github(), { removeToken: true })).toThrow('personal access token');
    const withToken: RemoteMcpServer = { ...supabase, hasToken: true, headers: { Authorization: 'Bearer sbp_0123456789abcdef' } };
    const plan = planUpdate(withToken, { removeToken: true });
    expect(plan.patch).toEqual({ token: null, identity: null });
    expect(plan.target).toEqual({ provider: 'supabase', url: supabase.url, settings: supabase.settings, hasToken: false });
    expect(planUpdate(supabase, { removeToken: true })).toMatchObject({ patch: {}, needsCheck: false });
  });

  it('Supabase stays read-only and on its project', () => {
    expect(() => planUpdate(supabase, { readOnly: false })).toThrow('always read-only');
    expect(planUpdate(supabase, { readOnly: true })).toMatchObject({ patch: {}, needsCheck: false });
    expect(() => planUpdate(supabase, { projectRef: 'zzzzzzzzzzzzzzzzzzzz' })).toThrow('cannot be changed');
    expect(() => planUpdate(supabase, { headers: { 'X-Read-Only': 'false' } })).toThrow('fixed');
    expect(() => planUpdate(github(), { headers: {} })).toThrow('fixed');
    expect(() => planUpdate(github(), { url: 'https://evil.example/mcp' })).toThrow('cannot be changed');
    expect(() => planUpdate(custom, { provider: 'github' })).toThrow('cannot be changed');
  });

  it('custom: headers can be replaced or cleared; it has no read-only switch', () => {
    const plan = planUpdate(custom, { headers: { 'X-Key': 'v2' } });
    expect(plan).toMatchObject({ patch: { headers: { 'X-Key': 'v2' } }, needsCheck: true, changed: ['headers'] });
    expect(plan.target.headers).toEqual({ 'X-Key': 'v2' });
    expect(planUpdate(custom, { headers: null })).toMatchObject({ patch: { headers: null } });
    expect(planUpdate(custom, { headers: null }).target.headers).toBeUndefined();
    expect(() => planUpdate(custom, { readOnly: true })).toThrow('no read-only switch');
    expect(() => planUpdate(custom, { token: 'key_0123456789', headers: { Authorization: 'Bearer other' } })).toThrow('not both');
  });

  it('no error carries a token', () => {
    for (const input of [{ token: 'bad token SECRETVALUE' }, { token: 'github_pat_SECRETVALUE1', removeToken: true }]) {
      try {
        planUpdate(github(), input);
        throw new Error('should have thrown');
      } catch (err) {
        expect((err as Error).message).not.toContain('SECRETVALUE');
      }
    }
  });
});
