/**
 * changeGrant and the consent flow it runs (ADR-207), with the real planner and scope
 * maps and a stand-in for the browser.
 *
 * Two promises are tested here: a grant change asks Google for everything the install
 * holds plus what was named (#208), and a token for a different account the install
 * already holds is never saved over that account's credential when it would drop
 * something from it.
 */
import { beforeEach, describe, expect, it, vi, type MockedFunction } from 'vitest';

vi.mock('../../accounts/oauth.js', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../../accounts/oauth.js')>();
  return { ...actual, runOAuthFlow: vi.fn() };
});
vi.mock('../../accounts/credentials.js');
vi.mock('../../accounts/token-service.js');

import { runOAuthFlow } from '../../accounts/oauth.js';
import { hasCredential, readCredential, saveCredential } from '../../accounts/credentials.js';
import { changeGrant, heldLevels } from '../../accounts/auth.js';
import { planGrant } from '../../accounts/grant.js';

const mockFlow = runOAuthFlow as MockedFunction<typeof runOAuthFlow>;
const mockHas = hasCredential as MockedFunction<typeof hasCredential>;
const mockRead = readCredential as MockedFunction<typeof readCredential>;
const mockSave = saveCredential as MockedFunction<typeof saveCredential>;

const G = 'https://www.googleapis.com/auth/';
const BASE = ['openid', `${G}userinfo.email`];
const sorted = (xs: string[]) => [...xs].sort();

/** Credentials this install holds, by email. */
function holds(creds: Record<string, string[] | undefined>) {
  mockHas.mockImplementation(async (email) => email in creds);
  mockRead.mockImplementation(async (email) => ({
    type: 'authorized_user', client_id: 'id', client_secret: 'secret', refresh_token: `rt-${email}`,
    ...(creds[email] ? { scopes: creds[email] } : {}),
  }));
}

/** The browser signs in as `email`, and Google grants exactly what was asked. */
function browserSignsInAs(email: string) {
  mockFlow.mockImplementation(async (_id, _secret, scopes) => ({
    email, accessToken: 'at', refreshToken: 'new-rt', expiresIn: 3600, scopes,
  }));
}

beforeEach(() => {
  vi.resetAllMocks();
  mockSave.mockResolvedValue('/tmp/cred.json');
});

describe('heldLevels', () => {
  it('is empty when the install holds no token for the account', async () => {
    holds({});
    expect(await heldLevels('a@test.com')).toEqual(new Map());
  });

  it('is undefined for a credential that records no scopes', async () => {
    holds({ 'a@test.com': undefined });
    expect(await heldLevels('a@test.com')).toBeUndefined();
  });
});

describe('changeGrant', () => {
  it('asks for every service the install holds when the caller names one (#208)', async () => {
    holds({ 'a@test.com': [...BASE, `${G}gmail.modify`, `${G}drive`, `${G}calendar`] });
    browserSignsInAs('a@test.com');

    const plan = planGrant({ held: (await heldLevels('a@test.com'))!, named: ['gmail'] });
    const result = await changeGrant('id', 'secret', 'a@test.com', plan);

    expect(result.status).toBe('success');
    expect(sorted(mockFlow.mock.calls[0][2])).toEqual(sorted([
      ...BASE, `${G}gmail.modify`, `${G}gmail.settings.basic`, `${G}drive`, `${G}calendar`,
    ]));
    const [savedFor, cred] = mockSave.mock.calls[0];
    expect(savedFor).toBe('a@test.com');
    expect(cred.scopes).toContain(`${G}drive`);
    expect(cred.access).toBe('readwrite');
  });

  it('stores a mixed install as read-only with the services that can still write', async () => {
    holds({ 'a@test.com': [...BASE, `${G}drive.readonly`] });
    browserSignsInAs('a@test.com');

    const plan = planGrant({ held: (await heldLevels('a@test.com'))!, named: ['docs'], access: 'readwrite' });
    await changeGrant('id', 'secret', 'a@test.com', plan);

    const cred = mockSave.mock.calls[0][1];
    expect(cred.access).toBe('read');
    expect(cred.stillAllowWrites).toEqual(['docs']);
  });

  it('does not save a token for another held account that would lose services', async () => {
    holds({
      'a@test.com': [...BASE, `${G}gmail.modify`],
      'b@test.com': [...BASE, `${G}gmail.modify`, `${G}drive`],
    });
    browserSignsInAs('b@test.com');

    const plan = planGrant({ held: (await heldLevels('a@test.com'))!, named: ['gmail'] });
    const result = await changeGrant('id', 'secret', 'a@test.com', plan);

    expect(result.status).toBe('error');
    expect(result.errorType).toBe('SignedInAsHeldAccount');
    expect(result.error).toContain('drive');
    expect(mockSave).not.toHaveBeenCalled();
  });

  it('saves a token for another held account when it loses nothing', async () => {
    holds({ 'a@test.com': [...BASE, `${G}drive`], 'b@test.com': [...BASE, `${G}gmail.modify`] });
    browserSignsInAs('b@test.com');

    const plan = planGrant({ held: (await heldLevels('a@test.com'))!, named: ['gmail'] });
    await changeGrant('id', 'secret', 'a@test.com', plan);

    expect(mockSave.mock.calls[0][0]).toBe('b@test.com');
  });

  it('saves what the person granted for the planned account, even if they unticked something', async () => {
    // Unticking a permission on the consent screen is the person's decision (ADR-207 §1).
    holds({ 'a@test.com': [...BASE, `${G}gmail.modify`, `${G}drive`] });
    mockFlow.mockImplementation(async () => ({
      email: 'a@test.com', accessToken: 'at', refreshToken: 'new-rt', expiresIn: 3600,
      scopes: [...BASE, `${G}gmail.modify`],
    }));

    const plan = planGrant({ held: (await heldLevels('a@test.com'))!, named: ['gmail'] });
    const result = await changeGrant('id', 'secret', 'a@test.com', plan);

    expect(result.status).toBe('success');
    expect(mockSave.mock.calls[0][1].scopes).not.toContain(`${G}drive`);
  });
});
