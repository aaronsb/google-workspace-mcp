/**
 * changeGrant and the consent flow it runs (ADR-207), with the real planner and scope
 * maps and a stand-in for the browser.
 *
 * Three promises are tested here: a grant change asks Google for everything the install
 * holds plus what was named (#208); a token for an account other than the one a change
 * was planned for is never saved; and adding an account never changes what this install
 * already holds for it.
 */
import { beforeEach, describe, expect, it, vi, type MockedFunction } from 'vitest';

vi.mock('../../accounts/oauth.js', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../../accounts/oauth.js')>();
  return { ...actual, runOAuthFlow: vi.fn() };
});
vi.mock('../../accounts/credentials.js', async (importOriginal) => ({
  ...Object.fromEntries(Object.keys(await importOriginal<object>()).map((k) => [k, vi.fn()])),
  describeReadFailure: (await importOriginal<typeof import('../../accounts/credentials.js')>()).describeReadFailure,
}));
vi.mock('../../accounts/token-service.js');

import { runOAuthFlow } from '../../accounts/oauth.js';
import { hasCredential, readCredential, readDisconnectedRecord, saveCredential, listCredentials, listDisconnectedRecords } from '../../accounts/credentials.js';
import { authenticateAccount, changeGrant, heldGrant } from '../../accounts/auth.js';
import { planGrant } from '../../accounts/grant.js';

const mockFlow = runOAuthFlow as MockedFunction<typeof runOAuthFlow>;
const mockHas = hasCredential as MockedFunction<typeof hasCredential>;
const mockRead = readCredential as MockedFunction<typeof readCredential>;
const mockSave = saveCredential as MockedFunction<typeof saveCredential>;
const mockRecord = readDisconnectedRecord as MockedFunction<typeof readDisconnectedRecord>;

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
  // No other credential files: the case-insensitive lookup finds nothing to match.
  vi.mocked(listCredentials).mockResolvedValue([]);
  vi.mocked(listDisconnectedRecords).mockResolvedValue([]);
  mockSave.mockResolvedValue('/tmp/cred.json');
});

/** The plan a grant change builds for `email` from what this install holds. */
async function planFor(email: string, named: string[], extra: { access?: 'read' | 'readwrite' } = {}) {
  const held = await heldGrant(email);
  if (held.state !== 'held') throw new Error(`test setup: ${email} is not held (${held.state})`);
  return planGrant({ held: held.levels, heldScopes: held.scopes, named, ...extra });
}

describe('heldGrant', () => {
  it('is none when the install holds no token or record for the account', async () => {
    holds({});
    expect(await heldGrant('a@test.com')).toEqual({ state: 'none' });
  });

  it('is unknown for a credential that records no scopes', async () => {
    holds({ 'a@test.com': undefined });
    expect(await heldGrant('a@test.com')).toEqual({
      state: 'unknown', reason: 'its credential does not record which services it holds',
    });
  });

  it('is unknown for an unreadable credential, and names the failure without quoting the file', async () => {
    mockHas.mockResolvedValue(true);
    // V8 quotes the text it choked on, and in a credential file that text is the token.
    mockRead.mockImplementation(async () => JSON.parse('{"refresh_token":FAKE-TOKEN-TEXT}'));
    const held = await heldGrant('a@test.com');
    expect(held).toEqual({ state: 'unknown', reason: 'its credential could not be read (the credential file is not valid JSON)' });
    expect(JSON.stringify(held)).not.toContain('FAKE-TOKEN-TEXT');
  });

  it('reads each service at its own level from the record Google refused the token for', async () => {
    holds({});
    mockRecord.mockResolvedValue({
      type: 'disconnected', access: 'read', stillAllowWrites: ['docs'],
      scopes: [...BASE, `${G}gmail.readonly`, `${G}documents`], disconnectedAt: '2026-12-01T00:00:00.000Z',
    });
    const held = await heldGrant('a@test.com');
    expect(held.state === 'held' && Object.fromEntries(held.levels)).toEqual({ gmail: 'read', docs: 'readwrite' });
    expect(held.state === 'held' && held.from).toBe('disconnected');
  });
});

describe('changeGrant', () => {
  it('asks for every service the install holds when the caller names one (#208)', async () => {
    holds({ 'a@test.com': [...BASE, `${G}gmail.modify`, `${G}drive`, `${G}calendar`] });
    browserSignsInAs('a@test.com');

    const plan = await planFor('a@test.com', ['gmail']);
    const result = await changeGrant('id', 'secret', 'a@test.com', plan);

    expect(result.status).toBe('success');
    expect(sorted(mockFlow.mock.calls[0][2])).toEqual(sorted([
      ...BASE, `${G}gmail.modify`, `${G}gmail.settings.basic`, `${G}drive`, `${G}calendar`,
    ]));
    // Google preselects the account the change is for.
    expect(mockFlow.mock.calls[0][3]).toBe('a@test.com');
    const [savedFor, cred] = mockSave.mock.calls[0];
    expect(savedFor).toBe('a@test.com');
    expect(cred.scopes).toContain(`${G}drive`);
    expect(cred.access).toBe('readwrite');
  });

  it('stores a mixed install as read-only with the services that can still write', async () => {
    holds({ 'a@test.com': [...BASE, `${G}drive.readonly`] });
    browserSignsInAs('a@test.com');

    const plan = await planFor('a@test.com', ['docs'], { access: 'readwrite' });
    await changeGrant('id', 'secret', 'a@test.com', plan);

    const cred = mockSave.mock.calls[0][1];
    expect(cred.access).toBe('read');
    expect(cred.stillAllowWrites).toEqual(['docs']);
  });

  it('does not save a token for another account the install holds', async () => {
    holds({
      'a@test.com': [...BASE, `${G}gmail.modify`],
      'b@test.com': [...BASE, `${G}gmail.modify`, `${G}drive`],
    });
    browserSignsInAs('b@test.com');

    const plan = await planFor('a@test.com', ['gmail']);
    const result = await changeGrant('id', 'secret', 'a@test.com', plan);

    expect(result.status).toBe('error');
    expect(result.errorType).toBe('SignedInAsOtherAccount');
    expect(result.error).toContain('not a@test.com');
    // The page opens in the browser window in front; with one account per profile, the
    // person has to bring the right one forward.
    expect(result.error).toContain('browser profile signed in as a@test.com');
    expect(mockSave).not.toHaveBeenCalled();
  });

  it('does not save a token for another account even when it would lose nothing, since it would gain', async () => {
    // Saving a's plan for b would give b drive, which nobody asked b to have.
    holds({ 'a@test.com': [...BASE, `${G}drive`], 'b@test.com': [...BASE, `${G}gmail.modify`] });
    browserSignsInAs('b@test.com');

    const plan = await planFor('a@test.com', ['gmail']);
    const result = await changeGrant('id', 'secret', 'a@test.com', plan);

    expect(result.errorType).toBe('SignedInAsOtherAccount');
    expect(mockSave).not.toHaveBeenCalled();
  });

  it('does not save a token for an account the install does not hold', async () => {
    holds({ 'a@test.com': [...BASE, `${G}drive`] });
    browserSignsInAs('stranger@test.com');

    const result = await changeGrant('id', 'secret', 'a@test.com', await planFor('a@test.com', ['gmail']));

    expect(result.errorType).toBe('SignedInAsOtherAccount');
    expect(mockSave).not.toHaveBeenCalled();
  });

  it('matches the planned account without regard to case', async () => {
    holds({ 'a@test.com': [...BASE, `${G}drive`] });
    browserSignsInAs('A@Test.com');

    const result = await changeGrant('id', 'secret', 'a@test.com', await planFor('a@test.com', ['gmail']));

    expect(result.status).toBe('success');
  });

  it('keeps an unnamed service at the scopes it holds, not the full set for its level', async () => {
    // The person unticked gmail.settings.basic once. Naming drive must not ask for it again.
    holds({ 'a@test.com': [...BASE, `${G}gmail.modify`] });
    browserSignsInAs('a@test.com');

    await changeGrant('id', 'secret', 'a@test.com', await planFor('a@test.com', ['drive']));

    expect(sorted(mockFlow.mock.calls[0][2])).toEqual(sorted([...BASE, `${G}gmail.modify`, `${G}drive`]));
  });

  it('saves what the person granted for the planned account, even if they unticked something', async () => {
    // Unticking a permission on the consent screen is the person's decision (ADR-207 §1).
    holds({ 'a@test.com': [...BASE, `${G}gmail.modify`, `${G}drive`] });
    mockFlow.mockImplementation(async () => ({
      email: 'a@test.com', accessToken: 'at', refreshToken: 'new-rt', expiresIn: 3600,
      scopes: [...BASE, `${G}gmail.modify`],
    }));

    const plan = await planFor('a@test.com', ['gmail']);
    const result = await changeGrant('id', 'secret', 'a@test.com', plan);

    expect(result.status).toBe('success');
    expect(mockSave.mock.calls[0][1].scopes).not.toContain(`${G}drive`);
  });
});

describe('adding an account', () => {
  it('does not raise an account this install holds read-only', async () => {
    // `authenticate` with no email asks for every service with full access.
    holds({ 'a@test.com': [...BASE, `${G}gmail.readonly`] });
    browserSignsInAs('a@test.com');

    const result = await authenticateAccount('id', 'secret');

    expect(result.status).toBe('error');
    expect(result.errorType).toBe('SignedInAsHeldAccount');
    expect(result.error).toContain('gmail (read-only → full access)');
    // Reconnecting without changing anything is the likely intent, so that call is named.
    expect(result.error).toContain('{"operation":"authenticate","email":"a@test.com"}');
    expect(mockSave).not.toHaveBeenCalled();
  });

  it('does not drop a service from an account this install holds', async () => {
    holds({ 'a@test.com': [...BASE, `${G}gmail.modify`, `${G}drive`] });
    browserSignsInAs('a@test.com');

    const result = await authenticateAccount('id', 'secret', 'readwrite', 'gmail');

    expect(result.errorType).toBe('SignedInAsHeldAccount');
    expect(result.error).toContain('drive (dropped)');
    expect(mockSave).not.toHaveBeenCalled();
  });

  it('saves a new token for a held account when nothing it holds changes', async () => {
    holds({ 'a@test.com': [...BASE, `${G}gmail.modify`, `${G}gmail.settings.basic`] });
    browserSignsInAs('a@test.com');

    const result = await authenticateAccount('id', 'secret', 'readwrite', 'gmail');

    expect(result.status).toBe('success');
    expect(mockSave.mock.calls[0][0]).toBe('a@test.com');
  });

  it('saves a token for an account the install does not hold', async () => {
    holds({});
    browserSignsInAs('new@test.com');

    expect((await authenticateAccount('id', 'secret')).status).toBe('success');
  });

  it('preselects the address it was given, and still accepts the account the person chooses', async () => {
    // A hint, not a plan: adding an account takes whichever account signs in.
    holds({});
    browserSignsInAs('other@test.com');

    const result = await authenticateAccount('id', 'secret', 'readwrite', 'gmail', 'new@test.com');

    expect(mockFlow.mock.calls[0][3]).toBe('new@test.com');
    expect(result.status).toBe('success');
    expect(mockSave.mock.calls[0][0]).toBe('other@test.com');
  });
});

// Credential files are named by emailToSlug, which spells `.` as `_dot_` and `@` as `_at_`,
// so a.b@x.com and a_dot_b@x.com would share one file (#249).
describe('an address that would share its credential file', () => {
  it.each(['a_dot_b@x.com', 'mail_at_home@x.com', 'A_DOT_B@x.com'])('refuses to save a token for %s', async (address) => {
    holds({});
    browserSignsInAs(address);

    const result = await authenticateAccount('id', 'secret');

    expect(result.status).toBe('error');
    expect(result.errorType).toBe('AddressSharesCredentialFile');
    expect(result.error).toContain(address);
    expect(mockSave).not.toHaveBeenCalled();
  });

  it('still saves an ordinary address with dots and underscores', async () => {
    holds({});
    browserSignsInAs('first.last_name@x.com');

    expect((await authenticateAccount('id', 'secret')).status).toBe('success');
  });
});
