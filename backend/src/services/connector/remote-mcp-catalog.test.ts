/**
 * Tests for the connection catalog: what each provider offers, and that a
 * provider's forced settings cannot be talked out of a draft.
 *
 * @module services/connector/remote-mcp-catalog.test
 */

import {
  REMOTE_MCP_CATALOG,
  buildConnectionDraft,
  catalogEntry,
  githubTarget,
  providerOwningUrl,
  supabaseUrl,
  validateRemoteMcpToken,
  validateSupabaseProjectRef,
} from './remote-mcp-catalog.js';
import { RemoteMcpValidationError } from './remote-mcp.service.js';

const TOKEN = 'github_pat_TOPSECRET0123456789';
const REF = 'abcdefghijklmnopqrst';

describe('catalog', () => {
  it('offers GitHub, Supabase and custom MCP, each described in plain words', () => {
    expect(REMOTE_MCP_CATALOG.map((p) => p.id)).toEqual(['github', 'supabase', 'custom']);
    for (const entry of REMOTE_MCP_CATALOG) {
      expect(entry.name).toBeTruthy();
      expect(entry.description.length).toBeGreaterThan(20);
      expect(entry.authMethods.length).toBeGreaterThan(0);
      expect(entry.fields.length).toBeGreaterThan(0);
      expect(entry.identity).toBeTruthy();
    }
    expect(catalogEntry('github')?.name).toBe('GitHub');
    expect(catalogEntry('nope')).toBeUndefined();
  });

  it('GitHub: a token only, read-only by default with a switch', () => {
    const github = catalogEntry('github')!;
    expect(github.authMethods.map((m) => m.id)).toEqual(['token']);
    expect(github.authMethods[0].tokenUrl).toContain('https://github.com/settings/personal-access-tokens/new');
    expect(github.readOnly).toMatchObject({ supported: true, default: true, forced: false });
    expect(github.host).toBe('api.githubcopilot.com');
    expect(github.fields.find((f) => f.key === 'token')?.required).toBe(true);
    expect(github.docsUrl).toMatch(/^https:\/\//);
  });

  it('Supabase: always read-only, always one project, sign-in or token', () => {
    const supabase = catalogEntry('supabase')!;
    expect(supabase.readOnly).toMatchObject({ supported: true, default: true, forced: true });
    expect(supabase.authMethods.map((m) => m.id).sort()).toEqual(['oauth', 'token']);
    expect(supabase.fields.find((f) => f.key === 'projectRef')?.required).toBe(true);
    expect(supabase.fixed.map((f) => f.setting)).toEqual(expect.arrayContaining(['readOnly', 'projectScope']));
    expect(supabase.fields.find((f) => f.key === 'readOnly')).toBeUndefined();
  });
});

describe('validators', () => {
  it('accepts a token (with or without "Bearer "), refuses one with spaces or line breaks', () => {
    expect(validateRemoteMcpToken(TOKEN)).toBe(TOKEN);
    expect(validateRemoteMcpToken(`  Bearer ${TOKEN} `)).toBe(TOKEN);
    expect(validateRemoteMcpToken(undefined)).toBeUndefined();
    expect(validateRemoteMcpToken('')).toBeUndefined();
    for (const bad of ['two words here', 'line\nbreak-token', 'short', 42]) {
      expect(() => validateRemoteMcpToken(bad)).toThrow(RemoteMcpValidationError);
    }
  });

  it('never echoes the token in its error', () => {
    try {
      validateRemoteMcpToken('secret value with spaces');
      throw new Error('should have thrown');
    } catch (err) {
      expect((err as Error).message).not.toContain('secret value');
    }
  });

  it('a Supabase project ref is required and is letters and digits', () => {
    expect(validateSupabaseProjectRef(` ${REF.toUpperCase()} `)).toBe(REF);
    for (const bad of [undefined, '', 'abc', 'has-dash-in-the-ref-x', 'ref&read_only=false', 7]) {
      expect(() => validateSupabaseProjectRef(bad)).toThrow(RemoteMcpValidationError);
    }
    expect(supabaseUrl(REF)).toBe(`https://mcp.supabase.com/mcp?project_ref=${REF}&read_only=true`);
  });

  it('knows whose server a URL is', () => {
    expect(providerOwningUrl('https://api.githubcopilot.com/mcp/x/repos')).toBe('github');
    expect(providerOwningUrl('https://mcp.supabase.com/mcp')).toBe('supabase');
    expect(providerOwningUrl('https://example.com/mcp')).toBeUndefined();
    expect(providerOwningUrl('nope')).toBeUndefined();
  });

  it('a trailing dot or capitals do not hide whose server it is', () => {
    expect(providerOwningUrl('https://api.githubcopilot.com./mcp/')).toBe('github');
    expect(providerOwningUrl('https://API.GitHubCopilot.com../mcp/')).toBe('github');
    expect(providerOwningUrl('https://mcp.supabase.com.:443/mcp?project_ref=abc')).toBe('supabase');
    expect(providerOwningUrl('https://example.com./mcp')).toBeUndefined();
    expect(() => buildConnectionDraft({ provider: 'custom', url: 'https://api.githubcopilot.com./mcp/', token: 'github_pat_ABCDEFGH12345678' })).toThrow('catalog');
    expect(() => buildConnectionDraft({ url: 'https://mcp.supabase.com./mcp?project_ref=abcdefghijklmnopqrst' })).toThrow('catalog');
  });

  it('GitHub read-only is both the path and the header', () => {
    expect(githubTarget(true)).toEqual({ url: 'https://api.githubcopilot.com/mcp/readonly', headers: { 'X-MCP-Readonly': 'true' } });
    expect(githubTarget(false)).toEqual({ url: 'https://api.githubcopilot.com/mcp/' });
  });
});

describe('buildConnectionDraft', () => {
  it('GitHub: read-only unless readOnly is exactly false; the URL is not the caller\'s', () => {
    expect(buildConnectionDraft({ provider: 'github', token: TOKEN, url: 'https://evil.example/mcp' })).toEqual({
      provider: 'github',
      label: 'GitHub',
      url: 'https://api.githubcopilot.com/mcp/readonly',
      headers: { 'X-MCP-Readonly': 'true' },
      settings: { readOnly: true },
      token: TOKEN,
      identityTool: 'get_me',
    });
    const writable = buildConnectionDraft({ provider: 'github', token: TOKEN, readOnly: false, label: 'GitHub (work)' });
    expect(writable).toMatchObject({ label: 'GitHub (work)', url: 'https://api.githubcopilot.com/mcp/', settings: { readOnly: false } });
    expect(writable.headers).toBeUndefined();
    expect(() => buildConnectionDraft({ provider: 'github' })).toThrow('personal access token');
    expect(() => buildConnectionDraft({ provider: 'github', token: TOKEN, readOnly: 'false' })).toThrow(RemoteMcpValidationError);
  });

  it('Supabase: no project ref, no draft; read-only cannot be turned off; the token is optional', () => {
    expect(() => buildConnectionDraft({ provider: 'supabase' })).toThrow('project ref');
    expect(() => buildConnectionDraft({ provider: 'supabase', projectRef: REF, readOnly: false })).toThrow('always read-only');
    expect(buildConnectionDraft({ provider: 'supabase', projectRef: REF, url: 'https://mcp.supabase.com/mcp', headers: { 'X-Any': 'v' } })).toEqual({
      provider: 'supabase',
      label: `Supabase ${REF}`,
      url: `https://mcp.supabase.com/mcp?project_ref=${REF}&read_only=true`,
      settings: { readOnly: true, projectRef: REF },
    });
    expect(buildConnectionDraft({ provider: 'supabase', projectRef: REF, token: 'sbp_0123456789abcdef' }).token).toBe('sbp_0123456789abcdef');
  });

  it('custom: its own URL and headers, never GitHub\'s or Supabase\'s server', () => {
    expect(buildConnectionDraft({ label: 'Linear', url: 'https://mcp.linear.app/mcp', headers: { 'X-Key': 'v' } })).toEqual({
      provider: 'custom',
      label: 'Linear',
      url: 'https://mcp.linear.app/mcp',
      headers: { 'X-Key': 'v' },
      settings: {},
    });
    expect(buildConnectionDraft({ provider: 'zoho', label: 'Zoho', url: 'https://crm-600.zohomcp.com/mcp/KEY/message' }).provider).toBe('zoho');
    expect(buildConnectionDraft({ provider: 'made-up', label: 'X', url: 'https://x.example/mcp' }).provider).toBe('custom');
    expect(() => buildConnectionDraft({ provider: 'custom', label: 'GH', url: 'https://api.githubcopilot.com/mcp/' })).toThrow('from the catalog');
    expect(() => buildConnectionDraft({ label: 'SB', url: `https://mcp.supabase.com/mcp?project_ref=${REF}` })).toThrow('from the catalog');
    expect(() => buildConnectionDraft({ label: 'X', url: 'https://x.example/mcp', token: TOKEN, headers: { authorization: 'Bearer other-value' } })).toThrow('not both');
    expect(() => buildConnectionDraft({ url: 'https://x.example/mcp' })).toThrow(RemoteMcpValidationError);
  });
});
