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

import { disconnectAccount, installRevocationHandling } from '../../server/account-disconnect.js';
import { addAccount, listAccounts } from '../../accounts/registry.js';
import { saveCredential, hasCredential } from '../../accounts/credentials.js';
import { getAccessToken, _clearCache } from '../../accounts/token-service.js';
import { getScratchpadManager } from '../../server/scratchpad/handler.js';
import { getSessionTracker, sessionContext } from '../../server/session/index.js';

const REVOKE_URL = 'https://oauth2.googleapis.com/revoke';
const TOKEN_URL = 'https://oauth2.googleapis.com/token';

const GONE = 'gone@example.com';
const KEPT = 'kept@example.com';

function credentialFor(refreshToken: string) {
  return {
    type: 'authorized_user' as const,
    client_id: 'client-id',
    client_secret: 'client-secret',
    refresh_token: refreshToken,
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

beforeEach(async () => {
  tmp = await fs.mkdtemp(path.join(os.tmpdir(), 'gwmcp-disconnect-'));
  process.env.XDG_CONFIG_HOME = path.join(tmp, 'config');
  process.env.XDG_DATA_HOME = path.join(tmp, 'data');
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

// Google answering a refresh with invalid_grant means the grant was revoked or expired on
// Google's side. The server forgets the account's data but keeps it listed (ADR-205).
describe('invalid_grant from Google', () => {
  beforeEach(() => {
    installRevocationHandling();
  });

  /** Expire the cached token so the next call has to refresh, and have Google refuse. */
  function googleRevokes(): void {
    _clearCache();
    tokenAnswer = invalidGrant;
  }

  it('deletes the dead credential and keeps the registry entry', async () => {
    await twoConnectedAccounts();
    googleRevokes();

    await expect(getAccessToken(GONE)).rejects.toThrow(/revoked or has expired/);

    expect(await hasCredential(GONE)).toBe(false);
    expect((await listAccounts()).map(a => ({ email: a.email, hasCredential: a.hasCredential }))).toEqual([
      { email: GONE, hasCredential: false },
      { email: KEPT, hasCredential: true },
    ]);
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

  it('does not delete a credential that a re-authentication replaced meanwhile', async () => {
    await twoConnectedAccounts();
    _clearCache();
    // Google refuses the old token while a new one has just been saved.
    tokenAnswer = async () => {
      await saveCredential(GONE, credentialFor('refresh-new'));
      return invalidGrant();
    };

    await expect(getAccessToken(GONE)).rejects.toThrow();

    expect(await hasCredential(GONE)).toBe(true);
  });

  it('then tells a call for the account to re-authenticate it', async () => {
    await twoConnectedAccounts();
    googleRevokes();
    await expect(getAccessToken(GONE)).rejects.toThrow();

    await expect(getAccessToken(GONE)).rejects.toThrow(/No stored credential for gone@example\.com.*manage_accounts/);
  });
});
