/**
 * Removing an account disconnects it (ADR-205): revoke at Google, then clear every local
 * trace the server holds for the account.
 *
 * The account files are real, in a temporary config and data directory, and so are the
 * token cache, the scratchpad manager, the session tracker and the account-list cache.
 * Only the network is faked: `fetch` answers Google's token and revocation endpoints.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import * as fs from 'node:fs/promises';
import * as os from 'node:os';
import * as path from 'node:path';

// The session tracker's baseline probes reach Google through the client. Every probe
// answers empty, which is enough for the tracker to hold state for the account.
vi.mock('../../google/client.js', () => ({
  call: vi.fn().mockResolvedValue({}),
}));
// The browser half of re-authentication. Everything else in oauth.js is real, so the
// scopes this receives are the ones the handler worked out from the access level.
vi.mock('../../accounts/oauth.js', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../../accounts/oauth.js')>();
  return { ...actual, runOAuthFlow: vi.fn() };
});

import { disconnectAccount, installRevocationHandling } from '../../server/account-disconnect.js';
import { addAccount, listAccounts } from '../../accounts/registry.js';
import { saveCredential, hasCredential, readCredential } from '../../accounts/credentials.js';
import { getAccessToken, _clearCache } from '../../accounts/token-service.js';
import { checkAccountStatus } from '../../accounts/auth.js';
import { runOAuthFlow } from '../../accounts/oauth.js';
import { accountAccess } from '../../factory/safety.js';
import { handleAccounts } from '../../server/handlers/accounts.js';
import { credentialPath, disconnectedRecordPath } from '../../executor/paths.js';
import { getScratchpadManager } from '../../server/scratchpad/handler.js';
import { getSessionTracker, sessionContext } from '../../server/session/index.js';
import { handleToolCall } from '../../server/handler.js';
import { call } from '../../google/client.js';
import { accountWorkspaceDir } from '../../executor/workspace.js';

const REVOKE_URL = 'https://oauth2.googleapis.com/revoke';
const TOKEN_URL = 'https://oauth2.googleapis.com/token';

const GONE = 'gone@example.com';
const KEPT = 'kept@example.com';

function credentialFor(refreshToken: string, access?: 'read' | 'readwrite', stillAllowWrites?: string[]) {
  return {
    type: 'authorized_user' as const,
    client_id: 'client-id',
    client_secret: 'client-secret',
    refresh_token: refreshToken,
    scopes: access === 'read'
      ? ['https://www.googleapis.com/auth/gmail.readonly']
      : ['https://www.googleapis.com/auth/gmail.modify'],
    ...(access ? { access } : {}),
    ...(stillAllowWrites ? { stillAllowWrites } : {}),
  };
}

/** Requests the fake network saw, by URL. */
let requests: Array<{ url: string; body: string }>;
/** What the revocation endpoint answers. */
let revokeAnswer: () => Promise<Response>;
/** What the token endpoint answers. */
let tokenAnswer: () => Promise<Response>;

const granted = () => Promise.resolve(new Response(
  JSON.stringify({ access_token: `access-${requests.length}`, expires_in: 3600 }),
  { status: 200 },
));
const invalidGrant = () => Promise.resolve(new Response(
  JSON.stringify({ error: 'invalid_grant', error_description: 'Token has been expired or revoked.' }),
  { status: 400 },
));

function fakeFetch(input: string | URL | Request, init?: RequestInit): Promise<Response> {
  const url = String(input);
  const body = init?.body instanceof URLSearchParams ? init.body.toString() : String(init?.body ?? '');
  requests.push({ url, body });
  if (url === TOKEN_URL) return tokenAnswer();
  if (url === REVOKE_URL) return revokeAnswer();
  return Promise.reject(new Error(`unexpected request to ${url}`));
}

let tmp: string;
const originalWorkspaceDir = process.env.WORKSPACE_DIR;

beforeEach(async () => {
  tmp = await fs.mkdtemp(path.join(os.tmpdir(), 'gwmcp-disconnect-'));
  process.env.XDG_CONFIG_HOME = path.join(tmp, 'config');
  process.env.XDG_DATA_HOME = path.join(tmp, 'data');
  // Removal deletes a workspace folder: keep it pointed at the temporary directory.
  process.env.WORKSPACE_DIR = path.join(tmp, 'workspace');
  requests = [];
  revokeAnswer = () => Promise.resolve(new Response('', { status: 200 }));
  tokenAnswer = granted;
  vi.stubGlobal('fetch', vi.fn(fakeFetch));
  _clearCache();
  getSessionTracker().reset();
  for (const sp of getScratchpadManager().list()) getScratchpadManager().discard(sp.id);
});

afterEach(async () => {
  vi.unstubAllGlobals();
  if (originalWorkspaceDir === undefined) delete process.env.WORKSPACE_DIR;
  else process.env.WORKSPACE_DIR = originalWorkspaceDir;
  await fs.rm(tmp, { recursive: true, force: true });
});

/** Two connected accounts, each with a cached token, a bound scratchpad and tracker state. */
async function twoConnectedAccounts(): Promise<{ goneScratchpad: string; keptScratchpad: string }> {
  for (const [email, token] of [[GONE, 'refresh-gone'], [KEPT, 'refresh-kept']] as const) {
    await addAccount(email, 'personal');
    await saveCredential(email, credentialFor(token));
    await getAccessToken(email);
    await getSessionTracker().ensureBaseline(email, 1);
  }
  const scratchpads = getScratchpadManager();
  const goneScratchpad = scratchpads.create({ content: 'imported from the removed account' });
  scratchpads.setBinding(goneScratchpad, { service: 'docs', resourceId: 'doc-1', account: GONE });
  const keptScratchpad = scratchpads.create({ content: 'imported from the other account' });
  scratchpads.setBinding(keptScratchpad, { service: 'docs', resourceId: 'doc-2', account: KEPT });
  // Prime the account-list cache the response footer uses.
  await sessionContext('manage_email', KEPT, getSessionTracker());
  return { goneScratchpad, keptScratchpad };
}

describe('disconnectAccount', () => {
  it('revokes the stored refresh token at Google', async () => {
    await twoConnectedAccounts();

    const result = await disconnectAccount(GONE);

    expect(result.revocation).toEqual({ revoked: true });
    const revokes = requests.filter(r => r.url === REVOKE_URL);
    expect(revokes.map(r => new URLSearchParams(r.body).get('token'))).toEqual(['refresh-gone']);
  });

  it('removes the registry entry and the credential file', async () => {
    await twoConnectedAccounts();

    await disconnectAccount(GONE);

    expect((await listAccounts()).map(a => a.email)).toEqual([KEPT]);
    expect(await hasCredential(GONE)).toBe(false);
    expect(await hasCredential(KEPT)).toBe(true);
  });

  it('leaves no cached access token to call with', async () => {
    await twoConnectedAccounts();

    await disconnectAccount(GONE);

    // With the cache cleared, getting a token means reading the credential, which is gone.
    await expect(getAccessToken(GONE)).rejects.toThrow();
  });

  it('discards scratchpads bound to the account and keeps the others', async () => {
    const { goneScratchpad, keptScratchpad } = await twoConnectedAccounts();

    const result = await disconnectAccount(GONE);

    expect(getScratchpadManager().get(goneScratchpad)).toBeNull();
    expect(getScratchpadManager().get(keptScratchpad)).not.toBeNull();
    expect(result.discardedScratchpads).toBe(1);
  });

  it('forgets the session tracker state for the account', async () => {
    await twoConnectedAccounts();

    await disconnectAccount(GONE);

    expect(getSessionTracker().getContext(GONE)).toBeUndefined();
    expect(getSessionTracker().getContext(KEPT)).toBeDefined();
  });

  it('drops the account from the account list shown in responses', async () => {
    await twoConnectedAccounts();
    // A third account, so the footer still lists accounts once one is gone.
    await addAccount('third@example.com', 'work');

    await disconnectAccount(GONE);

    const footer = await sessionContext('manage_email', KEPT, getSessionTracker());
    expect(footer).toContain('third@example.com');
    expect(footer).not.toContain(GONE);
  });

  it('completes the local removal when Google cannot be reached, and says why', async () => {
    await twoConnectedAccounts();
    revokeAnswer = () => Promise.reject(new Error('getaddrinfo ENOTFOUND oauth2.googleapis.com'));

    const result = await disconnectAccount(GONE);

    expect(result.revocation.revoked).toBe(false);
    expect(!result.revocation.revoked && result.revocation.reason).toMatch(/could not reach Google/);
    expect(await hasCredential(GONE)).toBe(false);
    expect((await listAccounts()).map(a => a.email)).toEqual([KEPT]);
  });

  it('completes the local removal when Google reports the token already invalid', async () => {
    await twoConnectedAccounts();
    revokeAnswer = () => Promise.resolve(new Response(
      JSON.stringify({ error: 'invalid_token', error_description: 'Token expired or revoked' }),
      { status: 400 },
    ));

    const result = await disconnectAccount(GONE);

    expect(result.revocation.revoked).toBe(false);
    expect(!result.revocation.revoked && result.revocation.reason).toMatch(/invalid_token/);
    expect(await hasCredential(GONE)).toBe(false);
  });

  it('never puts the refresh token in the result', async () => {
    await twoConnectedAccounts();
    revokeAnswer = () => Promise.resolve(new Response('{"error":"invalid_token"}', { status: 400 }));

    const result = await disconnectAccount(GONE);

    expect(JSON.stringify(result)).not.toContain('refresh-gone');
  });

  it('removes an orphaned credential that has no registry entry', async () => {
    await saveCredential('orphan@example.com', credentialFor('refresh-orphan'));

    const result = await disconnectAccount('orphan@example.com');

    expect(result.removedRegistryEntry).toBe(false);
    expect(result.removedCredential).toBe(true);
    expect(await hasCredential('orphan@example.com')).toBe(false);
    expect(requests.filter(r => r.url === REVOKE_URL)).toHaveLength(1);
  });

  it('removes a registered account that has no credential, without calling Google', async () => {
    await addAccount('nocred@example.com', 'personal');

    const result = await disconnectAccount('nocred@example.com');

    expect(result.removedRegistryEntry).toBe(true);
    expect(result.removedCredential).toBe(false);
    expect(result.revocation.revoked).toBe(false);
    expect(requests.filter(r => r.url === REVOKE_URL)).toHaveLength(0);
    expect(await listAccounts()).toEqual([]);
  });

  it('fails as not found when the server holds neither a registry entry nor a credential', async () => {
    await expect(disconnectAccount('nobody@example.com')).rejects.toThrow(/not found/);
  });
});

// Removal deletes the account's workspace folder, and the scratchpads its imports filled
// along with the files they wrote (ADR-206).
describe('disconnectAccount and the workspace', () => {
  async function filesIn(email: string, names: string[]): Promise<string> {
    const dir = accountWorkspaceDir(email);
    await fs.mkdir(dir, { recursive: true });
    for (const name of names) await fs.writeFile(path.join(dir, name), name);
    return dir;
  }

  it('deletes the account\'s folder and nothing else', async () => {
    await twoConnectedAccounts();
    const goneDir = await filesIn(GONE, ['invoice.pdf', 'notes.md']);
    const keptDir = await filesIn(KEPT, ['report.pdf']);
    const root = path.dirname(goneDir);
    await fs.writeFile(path.join(root, 'older.txt'), 'from an earlier release');

    const result = await disconnectAccount(GONE);

    expect(result.workspaceFolder).toEqual({ status: 'deleted', path: goneDir });
    expect((await fs.readdir(root)).sort()).toEqual([path.basename(keptDir), 'older.txt']);
    expect(await fs.readdir(keptDir)).toEqual(['report.pdf']);
  });

  it('says so in the remove response', async () => {
    await twoConnectedAccounts();
    await filesIn(GONE, ['invoice.pdf']);

    const response = await handleAccounts({ operation: 'remove', email: GONE });

    expect(response.text).toMatch(/Local data cleared: .*workspace folder/);
    expect(response.refs.workspaceFolder).toBe('deleted');
  });

  it('refuses a folder that is a symlink, leaves its target, and finishes the rest', async () => {
    await twoConnectedAccounts();
    const keptDir = await filesIn(KEPT, ['report.pdf']);
    await fs.symlink(keptDir, accountWorkspaceDir(GONE));

    const result = await disconnectAccount(GONE);

    expect(result.workspaceFolder).toMatchObject({ status: 'refused' });
    expect(await fs.readdir(keptDir)).toEqual(['report.pdf']);
    expect(await hasCredential(GONE)).toBe(false);
  });

  it('discards a scratchpad an import filled from the account, and deletes the file it wrote', async () => {
    await twoConnectedAccounts();
    const scratchpads = getScratchpadManager();
    const goneDir = await filesIn(GONE, ['sp-attachment.pdf']);
    const imported = scratchpads.create({ content: 'an email body' });
    scratchpads.recordSource(imported, GONE);
    scratchpads.attach(imported, {
      source: 'import', filename: 'sp-attachment.pdf', mimeType: 'application/pdf', size: 1,
      location: path.join(goneDir, 'sp-attachment.pdf'), owned: true,
    });
    const typed = scratchpads.create({ content: 'typed' });

    const result = await disconnectAccount(GONE);

    expect(scratchpads.get(imported)).toBeNull();
    expect(scratchpads.get(typed)).not.toBeNull();
    expect(result.discardedScratchpads).toBe(2); // the bound one and the imported one
    await expect(fs.stat(path.join(goneDir, 'sp-attachment.pdf'))).rejects.toThrow(/ENOENT/);
  });

  it('removes an address whose workspace folder is all that is left', async () => {
    const dir = await filesIn('leftover@example.com', ['old.pdf']);

    const result = await disconnectAccount('leftover@example.com');

    expect(result.workspaceFolder.status).toBe('deleted');
    await expect(fs.stat(dir)).rejects.toThrow(/ENOENT/);
  });
});

// Google answering a refresh with invalid_grant means the grant was revoked or expired on
// Google's side. The server forgets the account's data but keeps it listed, and keeps a
// record of the access level it had, with no token in it (ADR-205).
describe('invalid_grant from Google', () => {
  beforeEach(() => {
    installRevocationHandling();
  });

  /** Expire the cached token so the next call has to refresh, and have Google refuse. */
  function googleRevokes(): void {
    _clearCache();
    tokenAnswer = invalidGrant;
  }

  it('replaces the dead credential with a record of its access level and keeps the registry entry', async () => {
    await twoConnectedAccounts();
    googleRevokes();

    await expect(getAccessToken(GONE)).rejects.toThrow(/revoked or has expired/);

    expect(await hasCredential(GONE)).toBe(false);
    expect((await listAccounts()).map(a => ({ email: a.email, hasCredential: a.hasCredential }))).toEqual([
      { email: GONE, hasCredential: false },
      { email: KEPT, hasCredential: true },
    ]);
  });

  it('keeps the access level, the writable services and the granted scopes, and no token or secret', async () => {
    await addAccount(GONE, 'personal');
    await saveCredential(GONE, credentialFor('refresh-gone', 'read', ['meet']));
    googleRevokes();

    await expect(getAccessToken(GONE)).rejects.toThrow();

    const raw = await fs.readFile(disconnectedRecordPath(GONE), 'utf-8');
    expect(raw).not.toContain('refresh-gone');
    expect(raw).not.toContain('client-secret');
    const record = JSON.parse(raw);
    expect(record).toMatchObject({
      type: 'disconnected',
      access: 'read',
      stillAllowWrites: ['meet'],
      scopes: ['https://www.googleapis.com/auth/gmail.readonly'],
    });
    expect(Object.keys(record).sort()).toEqual(['access', 'disconnectedAt', 'scopes', 'stillAllowWrites', 'type']);
  });

  it('records a credential with no access field as full access', async () => {
    // Credentials written before ADR-202 lack the field and are read/write.
    await addAccount(GONE, 'personal');
    await saveCredential(GONE, credentialFor('refresh-gone'));
    googleRevokes();

    await expect(getAccessToken(GONE)).rejects.toThrow();

    expect(JSON.parse(await fs.readFile(disconnectedRecordPath(GONE), 'utf-8')).access).toBe('readwrite');
  });

  it('clears the in-memory state held for the account', async () => {
    const { goneScratchpad, keptScratchpad } = await twoConnectedAccounts();
    googleRevokes();

    await expect(getAccessToken(GONE)).rejects.toThrow();

    expect(getScratchpadManager().get(goneScratchpad)).toBeNull();
    expect(getScratchpadManager().get(keptScratchpad)).not.toBeNull();
    expect(getSessionTracker().getContext(GONE)).toBeUndefined();
    expect(getSessionTracker().getContext(KEPT)).toBeDefined();
  });

  it('does not touch a credential that a re-authentication replaced meanwhile', async () => {
    await twoConnectedAccounts();
    _clearCache();
    // Google refuses the old token while a new one has just been saved.
    tokenAnswer = async () => {
      await saveCredential(GONE, credentialFor('refresh-new'));
      return invalidGrant();
    };

    await expect(getAccessToken(GONE)).rejects.toThrow();

    expect(await hasCredential(GONE)).toBe(true);
    expect((await readCredential(GONE)).refresh_token).toBe('refresh-new');
    await expect(fs.access(disconnectedRecordPath(GONE))).rejects.toThrow();
  });

  it('then tells a call for the account to re-authenticate it', async () => {
    await twoConnectedAccounts();
    googleRevokes();
    await expect(getAccessToken(GONE)).rejects.toThrow();

    await expect(getAccessToken(GONE)).rejects.toThrow(/No stored credential for gone@example\.com.*manage_accounts/);
  });
});

/** An account Google disconnected: registered, with only the record of its access level. */
async function disconnectedReadOnlyAccount(email = GONE): Promise<void> {
  installRevocationHandling();
  await addAccount(email, 'personal');
  await saveCredential(email, credentialFor('refresh-old', 'read'));
  _clearCache();
  tokenAnswer = invalidGrant;
  await expect(getAccessToken(email)).rejects.toThrow(/revoked or has expired/);
  tokenAnswer = granted;
}

// Nothing that reads the credential may take the record for one.
describe('readers of a disconnected account', () => {
  it('finds no credential to read', async () => {
    await disconnectedReadOnlyAccount();

    expect(await hasCredential(GONE)).toBe(false);
    await expect(readCredential(GONE)).rejects.toMatchObject({ code: 'ENOENT' });
  });

  it('gets no token, and is told to authenticate', async () => {
    await disconnectedReadOnlyAccount();

    await expect(getAccessToken(GONE)).rejects.toThrow(/No stored credential for gone@example\.com.*authenticate/);
    expect(requests.filter(r => r.url === TOKEN_URL)).toHaveLength(1);
  });

  it('is not enforced from the record by the access policy, as for an account with no credential', async () => {
    await disconnectedReadOnlyAccount();
    const stderr = vi.spyOn(process.stderr, 'write').mockImplementation(() => true);

    const result = await accountAccess.evaluate(
      [], { operation: 'create', params: {}, account: GONE },
      'gmail', { service: 'gmail', googleService: 'gmail', resource: 'users.labels.create', type: 'action' },
    );

    stderr.mockRestore();
    expect(result.action).toBe('allow');
  });

  it('reports no credential in status, with the access level it had', async () => {
    await disconnectedReadOnlyAccount();

    const status = await checkAccountStatus(GONE);

    expect(status).toMatchObject({ hasCredential: false, hasRefreshToken: false, tokenValid: false, scopes: [] });
    expect(status.disconnected).toMatchObject({
      access: 'read', stillAllowWrites: [], scopes: ['https://www.googleapis.com/auth/gmail.readonly'],
    });
  });

  it('lists the account as needing re-authentication, with the access level it had', async () => {
    await disconnectedReadOnlyAccount();

    const [account] = await listAccounts();

    expect(account).toMatchObject({ email: GONE, hasCredential: false, disconnected: { access: 'read' } });
  });
});

describe('manage_accounts on a disconnected account', () => {
  const originalEnv = { ...process.env };
  const mockFlow = vi.mocked(runOAuthFlow);

  beforeEach(() => {
    process.env.GOOGLE_CLIENT_ID = 'client-id';
    process.env.GOOGLE_CLIENT_SECRET = 'client-secret';
    mockFlow.mockReset();
    mockFlow.mockImplementation(async (_id, _secret, scopes) => ({
      email: GONE, accessToken: 'access-new', refreshToken: 'refresh-new', expiresIn: 3600, scopes,
    }));
  });

  afterEach(() => {
    process.env.GOOGLE_CLIENT_ID = originalEnv.GOOGLE_CLIENT_ID;
    process.env.GOOGLE_CLIENT_SECRET = originalEnv.GOOGLE_CLIENT_SECRET;
  });

  /** The scopes the browser step was asked for, on its only call. */
  function requestedScopes(): string[] {
    expect(mockFlow).toHaveBeenCalledTimes(1);
    return mockFlow.mock.calls[0][2];
  }

  const isWriteScope = (s: string) => /gmail\.modify|\/auth\/drive$|\/auth\/calendar$|\/auth\/spreadsheets$/.test(s);

  it('status says it needs re-authentication and that it was read-only', async () => {
    await disconnectedReadOnlyAccount();

    const result = await handleAccounts({ operation: 'status', email: GONE });

    expect(result.text).toContain('needs re-authentication');
    expect(result.text).toContain('read-only');
    expect(result.text).toContain(`"email":"${GONE}"`);
    expect(result.text).toContain('gmail.readonly');
    expect(result.refs).toMatchObject({ hasCredential: false, needsAuthentication: true, previousAccess: 'read' });
  });

  it('list says it needs re-authentication and that it was read-only', async () => {
    await disconnectedReadOnlyAccount();
    await addAccount(KEPT, 'work');
    await saveCredential(KEPT, credentialFor('refresh-kept'));

    const result = await handleAccounts({ operation: 'list' });
    const line = (email: string) => result.text.split('\n').find(l => l.includes(email)) ?? '';

    expect(line(GONE)).toContain('needs re-authentication');
    expect(line(GONE)).toContain('read-only');
    expect(line(KEPT)).not.toContain('re-authentication');
    expect(result.refs.needsAuthentication).toEqual([GONE]);
  });

  it('authenticate without access asks for read-only scopes again', async () => {
    await disconnectedReadOnlyAccount();

    const result = await handleAccounts({ operation: 'authenticate', email: GONE });

    const scopes = requestedScopes();
    expect(scopes).toContain('https://www.googleapis.com/auth/gmail.readonly');
    expect(scopes.filter(isWriteScope)).toEqual([]);
    expect(result.text).toContain('read-only');
    expect(result.refs).toMatchObject({ access: 'read', accessFrom: 'stored' });
  });

  it('scopes without access asks for read-only scopes again', async () => {
    await disconnectedReadOnlyAccount();

    await handleAccounts({ operation: 'scopes', email: GONE, services: 'gmail,drive' });

    const scopes = requestedScopes();
    expect(scopes).toContain('https://www.googleapis.com/auth/drive.readonly');
    expect(scopes.filter(isWriteScope)).toEqual([]);
  });

  it('an explicit access overrides the stored level', async () => {
    await disconnectedReadOnlyAccount();

    const result = await handleAccounts({ operation: 'authenticate', email: GONE, access: 'readwrite' });

    expect(requestedScopes()).toContain('https://www.googleapis.com/auth/gmail.modify');
    expect(result.refs).toMatchObject({ access: 'readwrite', accessFrom: 'requested' });
  });

  it('with nothing stored for the account, defaults to full access', async () => {
    const result = await handleAccounts({ operation: 'authenticate', email: 'new@example.com' });

    expect(requestedScopes()).toContain('https://www.googleapis.com/auth/gmail.modify');
    expect(result.refs).toMatchObject({ access: 'readwrite', accessFrom: 'default' });
  });

  it('takes the level from a live credential too', async () => {
    await addAccount(GONE, 'personal');
    await saveCredential(GONE, credentialFor('refresh-old', 'read'));

    await handleAccounts({ operation: 'scopes', email: GONE, services: 'gmail' });

    expect(requestedScopes().filter(isWriteScope)).toEqual([]);
  });

  it('a stored read level with services that stayed writable still asks for confirmation first', async () => {
    installRevocationHandling();
    await addAccount(GONE, 'personal');
    await saveCredential(GONE, credentialFor('refresh-old', 'read', ['meet']));
    _clearCache();
    tokenAnswer = invalidGrant;
    await expect(getAccessToken(GONE)).rejects.toThrow();
    // Every real service has a read-only scope today; pretend gmail does not.
    const oauth = await vi.importActual<typeof import('../../accounts/oauth.js')>('../../accounts/oauth.js');
    const readonlyGmail = oauth.SERVICE_SCOPE_MAP_READONLY.gmail;
    delete oauth.SERVICE_SCOPE_MAP_READONLY.gmail;
    try {
      const result = await handleAccounts({ operation: 'authenticate', email: GONE, services: 'gmail' });

      expect(mockFlow).not.toHaveBeenCalled();
      expect(result.refs).toMatchObject({ status: 'needs-confirmation', stillAllowWrites: ['gmail'] });
      expect(result.text).toContain(`"email":"${GONE}"`);
    } finally {
      oauth.SERVICE_SCOPE_MAP_READONLY.gmail = readonlyGmail;
    }
  });

  it('a successful re-authentication replaces the record with a credential', async () => {
    await disconnectedReadOnlyAccount();

    const result = await handleAccounts({ operation: 'authenticate', email: GONE });

    expect(result.refs.status).toBe('success');
    const credential = await readCredential(GONE);
    expect(credential).toMatchObject({ refresh_token: 'refresh-new', access: 'read' });
    await expect(fs.access(disconnectedRecordPath(GONE))).rejects.toThrow();
    expect((await listAccounts())[0]).toMatchObject({ email: GONE, hasCredential: true });
    expect((await listAccounts())[0].disconnected).toBeUndefined();
  });

  it('remove deletes the record, so nothing is left', async () => {
    await disconnectedReadOnlyAccount();

    const result = await handleAccounts({ operation: 'remove', email: GONE });

    expect(result.text).toContain('Account removed');
    expect(result.text).toContain('stored access level');
    await expect(fs.access(disconnectedRecordPath(GONE))).rejects.toThrow();
    await expect(fs.access(credentialPath(GONE))).rejects.toThrow();
    expect(await listAccounts()).toEqual([]);
    // There was no token left to revoke.
    expect(requests.filter(r => r.url === REVOKE_URL)).toHaveLength(0);
  });

  it('remove deletes a record whose registry entry is already gone', async () => {
    await disconnectedReadOnlyAccount('orphan@example.com');
    const { unregisterAccount } = await import('../../accounts/registry.js');
    await unregisterAccount('orphan@example.com');

    await handleAccounts({ operation: 'remove', email: 'orphan@example.com' });

    await expect(fs.access(disconnectedRecordPath('orphan@example.com'))).rejects.toThrow();
  });
});

// Observed live: remove an account, then re-authenticate it with its email. The
// authenticate call used to run the session baseline for the account before the browser
// step stored a credential; every read failed and the tracker kept the failures as 0, so
// each later response said "0 unread" for an inbox of tens of thousands.
describe('removing an account and authenticating it again, through tool calls', () => {
  const originalEnv = { ...process.env };
  const mockFlow = vi.mocked(runOAuthFlow);
  const mockCall = vi.mocked(call);

  beforeEach(() => {
    process.env.GOOGLE_CLIENT_ID = 'client-id';
    process.env.GOOGLE_CLIENT_SECRET = 'client-secret';
    mockFlow.mockReset();
    mockFlow.mockImplementation(async (_id, _secret, scopes) => ({
      email: GONE, accessToken: 'access-new', refreshToken: 'refresh-new', expiresIn: 3600, scopes,
    }));
    // A read reaches Google only with a token for the account, as the real client does.
    mockCall.mockImplementation((async (_svc: string, method: string, params: Record<string, unknown>, opts: { account: string }) => {
      await getAccessToken(opts.account);
      if (method === 'users.labels.get') return { id: 'INBOX', messagesUnread: 80000 };
      if (method === 'users.messages.list') {
        const ids = String(params.q).startsWith('after:') ? 30 : 0;
        return { messages: Array.from({ length: ids }, (_, i) => ({ id: `m${i}` })) };
      }
      if (method === 'events.list') return { items: [] };
      return {};
    }) as unknown as typeof call);
  });

  afterEach(() => {
    process.env.GOOGLE_CLIENT_ID = originalEnv.GOOGLE_CLIENT_ID;
    process.env.GOOGLE_CLIENT_SECRET = originalEnv.GOOGLE_CLIENT_SECRET;
    mockCall.mockReset();
    mockCall.mockResolvedValue({});
  });

  it('ends with the real counts for the account, not zeros', async () => {
    await addAccount(GONE, 'personal');
    await saveCredential(GONE, credentialFor('refresh-gone'));
    expect((await handleToolCall('manage_email', { operation: 'triage', email: GONE })).text)
      .toContain('(80000 unread, 30 today)');

    await handleToolCall('manage_accounts', { operation: 'remove', email: GONE });
    const auth = await handleToolCall('manage_accounts', { operation: 'authenticate', email: GONE });
    expect(auth.refs.status).toBe('success');

    const after = await handleToolCall('manage_email', { operation: 'triage', email: GONE });
    expect(after.text).toContain('No new unread emails since session start (80000 unread, 30 today)');
    expect(after.text).not.toMatch(/\b0 unread\b/);
    expect(getSessionTracker().getContext(GONE)).toMatchObject({
      baselineUnreadCount: 80000, baselineTodayEmailCount: 30,
    });
  });
});
