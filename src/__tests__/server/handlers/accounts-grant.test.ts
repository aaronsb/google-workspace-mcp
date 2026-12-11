/**
 * manage_accounts `scopes` and `authenticate` against the real planner, auth module and
 * scope maps (ADR-207). Only the browser, the credential store and the account registry
 * are stand-ins.
 *
 * accounts.test.ts replaces the planner to check what the handler passes it. That left
 * the seam between them untested, and the review of #258 found grants narrowed through
 * it: an address spelled with different case, a reconnect after Google refused a mixed
 * install's token, and a credential that cannot say what it holds.
 */
import { beforeEach, describe, expect, it, vi, type MockedFunction } from 'vitest';

import type { AuthorizedUserCredential, DisconnectedRecord } from '../../../accounts/credentials.js';

vi.mock('../../../accounts/oauth.js', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../../../accounts/oauth.js')>();
  return { ...actual, runOAuthFlow: vi.fn() };
});
vi.mock('../../../accounts/token-service.js');
vi.mock('../../../server/account-disconnect.js');

/** The install's credential store: email → credential, or a string that is not JSON. */
const store = vi.hoisted(() => ({
  creds: new Map<string, unknown>(),
  records: new Map<string, unknown>(),
  registered: [] as string[],
}));

/** The file name a credential is stored under, as emailToSlug makes it. */
const slug = vi.hoisted(() => (email: string) => email.replace(/@/g, '_at_').replace(/\./g, '_dot_'));

vi.mock('../../../accounts/credentials.js', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../../../accounts/credentials.js')>();
  return {
    describeReadFailure: actual.describeReadFailure,
    hasCredential: vi.fn(async (email: string) => [...store.creds.keys()].some(k => slug(k) === slug(email))),
    readCredential: vi.fn(async (email: string) => {
      const cred = [...store.creds].find(([k]) => slug(k) === slug(email))?.[1];
      if (typeof cred === 'string') return JSON.parse(cred);
      if (!cred) throw Object.assign(new Error('missing'), { code: 'ENOENT' });
      return cred;
    }),
    saveCredential: vi.fn(async (email: string, cred: unknown) => { store.creds.set(email, cred); return `/creds/${email}.json`; }),
    readDisconnectedRecord: vi.fn(async (email: string) => [...store.records].find(([k]) => slug(k) === slug(email))?.[1]),
    // Credential files are named by the slug of the address as stored.
    listCredentials: vi.fn(async () => [...store.creds.keys()].map(slug)),
    listDisconnectedRecords: vi.fn(async () => [...store.records.keys()].map(slug)),
    removeDisconnectedRecord: vi.fn(async (email: string) => store.records.delete(email)),
  };
});

vi.mock('../../../accounts/registry.js', async () => {
  const { authenticateAccount } = await import('../../../accounts/auth.js');
  return {
    listAccounts: vi.fn(async () => []),
    findRegisteredAccount: vi.fn(async (email: string) => {
      const match = store.registered.find(e => e === email) ?? store.registered.find(e => e.toLowerCase() === email.toLowerCase());
      return match ? { email: match, category: 'personal' } : undefined;
    }),
    authenticateAndAddAccount: vi.fn(async (id: string, secret: string, _c: string, _d: string, access: 'read' | 'readwrite', services?: string, loginHint?: string) =>
      authenticateAccount(id, secret, access, services, loginHint)),
  };
});

import { runOAuthFlow } from '../../../accounts/oauth.js';
import { handleAccounts } from '../../../server/handlers/accounts.js';

const mockFlow = runOAuthFlow as MockedFunction<typeof runOAuthFlow>;

const G = 'https://www.googleapis.com/auth/';
const BASE = ['openid', `${G}userinfo.email`];

function credential(scopes: string[] | undefined): AuthorizedUserCredential {
  return {
    type: 'authorized_user', client_id: 'id', client_secret: 'secret', refresh_token: 'rt',
    ...(scopes ? { scopes } : {}),
  };
}

/** The browser signs in as `email`; Google grants what was asked, less `withhold`. */
function browserSignsInAs(email: string, withhold: string[] = []) {
  mockFlow.mockImplementation(async (_id, _secret, scopes) => ({
    email, accessToken: 'at', refreshToken: 'new-rt', expiresIn: 3600,
    scopes: scopes.filter(s => !withhold.includes(s)),
  }));
}

/** The error a refused call throws; fails the test if the call was not refused. */
async function refusal(call: Promise<unknown>): Promise<Error> {
  const outcome = await call.then(() => undefined, (e: unknown) => e);
  if (!(outcome instanceof Error)) throw new Error('expected the call to be refused');
  return outcome;
}

/** The scopes the last consent flow asked Google for. */
const requested = () => mockFlow.mock.calls.at(-1)![2];
const savedScopes = (email: string) => (store.creds.get(email) as AuthorizedUserCredential).scopes;

beforeEach(() => {
  vi.clearAllMocks();
  store.creds.clear();
  store.records.clear();
  store.registered = [];
  process.env.GOOGLE_CLIENT_ID = 'test-id';
  process.env.GOOGLE_CLIENT_SECRET = 'test-secret';
});

describe('a grant change spelled with different case', () => {
  it('keeps what the install holds when the address differs only in case', async () => {
    store.registered = ['alice@example.com'];
    store.creds.set('alice@example.com', credential([...BASE, `${G}gmail.modify`, `${G}drive`, `${G}calendar`]));
    browserSignsInAs('alice@example.com');

    await handleAccounts({ operation: 'scopes', email: 'Alice@example.com', services: 'gmail' });

    expect(requested()).toEqual(expect.arrayContaining([`${G}drive`, `${G}calendar`]));
    expect(savedScopes('alice@example.com')).toEqual(expect.arrayContaining([`${G}drive`, `${G}calendar`]));
  });

  it('keeps what the install holds on authenticate spelled with different case', async () => {
    store.registered = ['alice@example.com'];
    store.creds.set('alice@example.com', credential([...BASE, `${G}gmail.readonly`, `${G}drive`]));
    browserSignsInAs('alice@example.com');

    const result = await handleAccounts({ operation: 'authenticate', email: 'ALICE@example.com', services: 'calendar' });

    expect(result.refs.status).toBe('success');
    expect(savedScopes('alice@example.com')).toEqual(expect.arrayContaining([`${G}calendar`, `${G}gmail.readonly`, `${G}drive`]));
    expect(savedScopes('alice@example.com')).not.toContain(`${G}gmail.modify`);
  });
});

describe('reconnecting after Google refused the token', () => {
  const mixed: DisconnectedRecord = {
    type: 'disconnected', access: 'read', stillAllowWrites: ['docs'],
    scopes: [...BASE, `${G}gmail.readonly`, `${G}documents`], disconnectedAt: '2026-12-01T00:00:00.000Z',
  };

  it('asks again for each service at the level it had', async () => {
    store.registered = ['a@test.com'];
    store.records.set('a@test.com', mixed);
    browserSignsInAs('a@test.com');

    await handleAccounts({ operation: 'authenticate', email: 'a@test.com' });

    // docs had full access and keeps it; gmail stays read-only; nothing else is added.
    expect([...requested()].sort()).toEqual([...BASE, `${G}gmail.readonly`, `${G}documents`].sort());
  });
});

describe('reconnecting an account this install holds', () => {
  it('asks for exactly what it holds when no services are named', async () => {
    // gmail.settings.basic was never granted; reconnecting must not ask for it, or for
    // any service the install does not hold.
    store.registered = ['a@test.com'];
    store.creds.set('a@test.com', credential([...BASE, `${G}gmail.modify`]));
    browserSignsInAs('a@test.com');

    const result = await handleAccounts({ operation: 'authenticate', email: 'a@test.com' });

    expect([...requested()].sort()).toEqual([...BASE, `${G}gmail.modify`].sort());
    expect(result.refs.added).toEqual([]);
  });

  it('applies a requested level to every service it holds when no services are named', async () => {
    store.registered = ['a@test.com'];
    store.creds.set('a@test.com', credential([...BASE, `${G}gmail.modify`, `${G}drive`]));
    browserSignsInAs('a@test.com');

    await handleAccounts({ operation: 'authenticate', email: 'a@test.com', access: 'read' });

    expect([...requested()].sort()).toEqual([...BASE, `${G}gmail.readonly`, `${G}drive.readonly`].sort());
  });

  it('refuses before the browser when the install holds no service and none is named', async () => {
    // The person unticked every service when the account was added; an empty request
    // would make Google refuse the consent page.
    store.registered = ['a@test.com'];
    store.creds.set('a@test.com', credential([...BASE]));

    const err = await refusal(handleAccounts({ operation: 'authenticate', email: 'a@test.com' }));

    expect(err.message).toContain('holds no service');
    expect(err.message).toContain('"services"');
    expect(mockFlow).not.toHaveBeenCalled();
  });

  it('refuses before the browser an address that would share its credential file (#249)', async () => {
    // first_dot_last@ and first.last@ share a file name, so the server cannot hold either safely.
    store.creds.set('first_dot_last@corp.com', credential([...BASE, `${G}drive`]));

    for (const call of [
      { operation: 'scopes', email: 'First_dot_Last@corp.com', services: 'gmail' },
      { operation: 'authenticate', email: 'first_dot_last@corp.com' },
    ]) {
      const err = await refusal(handleAccounts(call));
      expect(err.message).toContain('same name as another address');
    }
    expect(mockFlow).not.toHaveBeenCalled();
  });

  it('finds a disconnected record without regard to case when the registry has no entry', async () => {
    store.records.set('alice@example.com', {
      type: 'disconnected', access: 'readwrite', stillAllowWrites: [],
      scopes: [...BASE, `${G}drive`], disconnectedAt: '2026-12-01T00:00:00.000Z',
    });
    browserSignsInAs('alice@example.com');

    await handleAccounts({ operation: 'authenticate', email: 'Alice@example.com' });

    expect([...requested()].sort()).toEqual([...BASE, `${G}drive`].sort());
  });

  it('finds a credential by its address without regard to case when the registry has no entry', async () => {
    store.creds.set('alice@example.com', credential([...BASE, `${G}gmail.modify`, `${G}drive`]));
    browserSignsInAs('alice@example.com');

    await handleAccounts({ operation: 'scopes', email: 'Alice@example.com', services: 'calendar' });

    expect(requested()).toEqual(expect.arrayContaining([`${G}drive`, `${G}gmail.modify`, `${G}calendar`]));
  });
});

describe('a credential that cannot say what it holds', () => {
  it('refuses scopes for an unreadable credential, naming the failure but not the file text', async () => {
    store.registered = ['a@test.com'];
    store.creds.set('a@test.com', '{"refresh_token":FAKE-TOKEN-TEXT}');

    const err = await refusal(handleAccounts({ operation: 'scopes', email: 'a@test.com', services: 'gmail' }));

    expect(err.message).toContain('could not be read (the credential file is not valid JSON)');
    expect(err.message).toContain('"replace":true');
    expect(err.message).not.toContain('FAKE-TOKEN-TEXT');
    expect(mockFlow).not.toHaveBeenCalled();
  });

  it('refuses authenticate for an unreadable credential the same way', async () => {
    store.registered = ['a@test.com'];
    store.creds.set('a@test.com', '{"refresh_token":FAKE-TOKEN-TEXT}');

    const err = await refusal(handleAccounts({ operation: 'authenticate', email: 'a@test.com' }));

    expect(err.message).toContain('could not be read');
    expect(err.message).not.toContain('FAKE-TOKEN-TEXT');
    expect(mockFlow).not.toHaveBeenCalled();
  });

  it('replaces an unreadable credential when the caller names every service with replace', async () => {
    store.registered = ['a@test.com'];
    store.creds.set('a@test.com', '{"refresh_token":FAKE-TOKEN-TEXT}');
    browserSignsInAs('a@test.com');

    const result = await handleAccounts({ operation: 'scopes', email: 'a@test.com', services: 'gmail,drive', replace: true });

    expect(result.refs.status).toBe('success');
    expect(result.text).toContain('What this install held before is unknown');
  });

  it('sees a held account stored under another spelling when adding an account', async () => {
    store.registered = ['Alice@example.com'];
    store.creds.set('Alice@example.com', credential([...BASE, `${G}gmail.readonly`]));
    browserSignsInAs('alice@example.com');

    const result = await handleAccounts({ operation: 'authenticate' });

    expect(result.refs.status).toBe('error');
    expect(result.text).toContain('already holds');
    expect(store.creds.has('alice@example.com')).toBe(false);
  });

  it('refuses to replace such a credential when adding an account signs in as it', async () => {
    store.registered = ['a@test.com'];
    store.creds.set('a@test.com', credential(undefined));
    browserSignsInAs('a@test.com');

    const result = await handleAccounts({ operation: 'authenticate', services: 'gmail' });

    expect(result.refs.status).toBe('error');
    expect(result.text).toContain('"replace":true');
    expect(store.creds.get('a@test.com')).toEqual(credential(undefined));
  });

  it('reports status for an unreadable credential without quoting the file', async () => {
    store.registered = ['a@test.com'];
    store.creds.set('a@test.com', '{"refresh_token":FAKE-TOKEN-TEXT}');

    const err = await refusal(handleAccounts({ operation: 'status', email: 'a@test.com' }));

    expect(err.message).toContain('the credential file is not valid JSON');
    expect(err.message).toContain('"replace":true');
    expect(err.message).not.toContain('FAKE-TOKEN-TEXT');
  });

  it('refuses authenticate with services for a credential that records no scopes', async () => {
    // Saving a gmail-only token here would drop whatever the old credential held.
    store.registered = ['a@test.com'];
    store.creds.set('a@test.com', credential(undefined));

    await expect(handleAccounts({ operation: 'authenticate', email: 'a@test.com', services: 'gmail' }))
      .rejects.toThrow(/does not record which services it holds/);
    expect(mockFlow).not.toHaveBeenCalled();
  });
});

describe('adding an account', () => {
  it('preselects the address given on the consent page', async () => {
    browserSignsInAs('new@test.com');

    await handleAccounts({ operation: 'authenticate', email: 'new@test.com' });

    expect(mockFlow.mock.calls.at(-1)![3]).toBe('new@test.com');
  });
});

describe('what the response reports', () => {
  it('says what Google granted when the person unticked a service', async () => {
    store.registered = ['a@test.com'];
    store.creds.set('a@test.com', credential([...BASE, `${G}gmail.modify`]));
    browserSignsInAs('a@test.com', [`${G}drive`]);

    const result = await handleAccounts({ operation: 'scopes', email: 'a@test.com', services: 'drive' });

    expect(result.text).toContain('Not granted as asked: drive');
    expect(result.text).not.toMatch(/drive \(full access\)/);
    expect(result.refs.notGranted).toEqual(['drive']);
    // levels is what Google granted; plannedLevels is what was asked.
    expect(result.refs.levels).toEqual({ gmail: 'readwrite' });
    expect(result.refs.plannedLevels).toEqual({ gmail: 'readwrite', drive: 'readwrite' });
  });

  it('saves nothing when the browser signs in as another account', async () => {
    store.registered = ['a@test.com', 'b@test.com'];
    store.creds.set('a@test.com', credential([...BASE, `${G}drive`]));
    store.creds.set('b@test.com', credential([...BASE, `${G}gmail.modify`]));
    browserSignsInAs('b@test.com');

    const result = await handleAccounts({ operation: 'authenticate', email: 'a@test.com', services: 'gmail' });

    expect(result.refs.status).toBe('error');
    expect(result.text).toContain('signed in as b@test.com, not a@test.com');
    // The way forward for someone who meant b is named too.
    expect(result.text).toContain('{"operation":"authenticate","email":"b@test.com"}');
    expect(result.refs).not.toHaveProperty('levels');
    expect(savedScopes('b@test.com')).toEqual([...BASE, `${G}gmail.modify`]);
  });
});
