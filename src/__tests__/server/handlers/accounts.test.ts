import { afterEach, beforeEach, describe, expect, it, vi, type MockedFunction, type Mock } from 'vitest';

import { handleAccounts } from '../../../server/handlers/accounts.js';

// Mock dependencies
vi.mock('../../../accounts/registry.js');
vi.mock('../../../accounts/auth.js');
vi.mock('../../../accounts/token-service.js');
vi.mock('../../../server/account-disconnect.js');
// The planner's own behaviour is tested against the real scope maps in grant.test.ts.
// Here it is a stand-in, so these tests see what the handler passes in and what it says
// about the plan it gets back.
//
// Granted scopes are spelled `service:level` here, which the stand-in levelsFromScopes
// reads, so a test can say what Google granted. A real scope URL reads as nothing.
vi.mock('../../../accounts/grant.js', () => ({
  planGrant: vi.fn(),
  levelsFromScopes: (scopes: string[]) => new Map(
    scopes.filter(s => /^[a-z]+:(read|readwrite)$/.test(s)).map(s => s.split(':') as [string, string]),
  ),
}));
// Mocked so the confirmation gate can be exercised in BOTH directions. Every real
// service has a read-only scope today, so nothing produces stillAllowWrites on its own —
// the gate exists for the service that does not, and that is what is simulated here.
vi.mock('../../../accounts/oauth.js', () => ({
  ALL_SERVICES: 'gmail,drive,calendar,sheets,docs,tasks,slides,meet',
  GOOGLE_PERMISSIONS_URL: 'https://myaccount.google.com/permissions',
  scopesForServices: vi.fn(() => ({ scopes: [], stillAllowWrites: [] })),
}));

import { listAccounts, authenticateAndAddAccount } from '../../../accounts/registry.js';
import { disconnectAccount } from '../../../server/account-disconnect.js';
import { changeGrant, checkAccountStatus, heldGrant } from '../../../accounts/auth.js';
import { planGrant, type GrantPlan } from '../../../accounts/grant.js';
import { getAccessToken, invalidateToken } from '../../../accounts/token-service.js';
import { scopesForServices } from '../../../accounts/oauth.js';

const mockListAccounts = listAccounts as MockedFunction<typeof listAccounts>;
const mockDisconnect = disconnectAccount as MockedFunction<typeof disconnectAccount>;
const mockCheckStatus = checkAccountStatus as MockedFunction<typeof checkAccountStatus>;
const mockChangeGrant = changeGrant as MockedFunction<typeof changeGrant>;
const mockHeld = heldGrant as MockedFunction<typeof heldGrant>;

/** What heldGrant reports for an install that holds these levels. */
function holds(levels: Record<string, 'read' | 'readwrite'>) {
  mockHeld.mockResolvedValue({
    state: 'held', from: 'credential', levels: new Map(Object.entries(levels)),
    scopes: Object.entries(levels).map(([service, level]) => `${service}:${level}`),
  });
}

/** changeGrant succeeds for a@test.com and Google grants exactly these levels. */
function grants(levels: Record<string, 'read' | 'readwrite'>) {
  mockChangeGrant.mockResolvedValue({
    status: 'success', account: 'a@test.com',
    scopes: Object.entries(levels).map(([service, level]) => `${service}:${level}`),
  });
}
const mockPlan = planGrant as MockedFunction<typeof planGrant>;

/** A plan the stand-in planner returns. */
function plan(over: Partial<Omit<GrantPlan, 'levels'>> & { levels: Record<string, 'read' | 'readwrite'> }): GrantPlan {
  return {
    scopes: [], stillAllowWrites: [], added: [], kept: [], removed: [], levelChanged: [],
    ...over,
    levels: new Map(Object.entries(over.levels)),
  };
}
const mockGetAccessToken = getAccessToken as MockedFunction<typeof getAccessToken>;
const mockInvalidateToken = invalidateToken as MockedFunction<typeof invalidateToken>;
const mockScopes = scopesForServices as MockedFunction<typeof scopesForServices>;
const mockAuthAdd = authenticateAndAddAccount as MockedFunction<typeof authenticateAndAddAccount>;

/** Pretend the named services have no read-only option. */
function noReadOnlyFor(...services: string[]) {
  mockScopes.mockReturnValue({ scopes: [], stillAllowWrites: services });
}

describe('handleAccounts', () => {
  beforeEach(() => {
    vi.resetAllMocks();
    // Default: everything can be read-only, so the gate stays out of the way.
    mockScopes.mockReturnValue({ scopes: [], stillAllowWrites: [] });
    // Default: the install holds no token for the account.
    mockHeld.mockResolvedValue({ state: 'none' });
  });

  describe('list', () => {
    it('returns markdown account list', async () => {
      mockListAccounts.mockResolvedValue([
        { email: 'a@test.com', category: 'personal', hasCredential: true } as any,
        { email: 'b@test.com', category: 'work', description: 'Work', hasCredential: false } as any,
      ]);

      const result = await handleAccounts({ operation: 'list' });

      expect(result.text).toContain('## Accounts (2)');
      expect(result.text).toContain('[x] a@test.com');
      expect(result.text).toContain('[ ] b@test.com');
      expect(result.text).toContain('Work');
      expect(result.refs.count).toBe(2);
    });

    it('marks an account with no credential as needing re-authentication', async () => {
      mockListAccounts.mockResolvedValue([
        { email: 'a@test.com', category: 'personal', hasCredential: true } as any,
        { email: 'b@test.com', category: 'work', hasCredential: false } as any,
      ]);

      const result = await handleAccounts({ operation: 'list' });
      const line = (email: string) => result.text.split('\n').find(l => l.includes(email)) ?? '';

      expect(line('b@test.com')).toContain('not authenticated');
      expect(line('a@test.com')).not.toContain('not authenticated');
      expect(result.refs.needsAuthentication).toEqual(['b@test.com']);
    });

    it('returns empty message when no accounts', async () => {
      mockListAccounts.mockResolvedValue([]);

      const result = await handleAccounts({ operation: 'list' });

      expect(result.text).toContain('No accounts configured');
      expect(result.refs.count).toBe(0);
    });
  });

  describe('remove', () => {
    const cleared = {
      email: 'a@test.com',
      removedRegistryEntry: true,
      removedCredential: true,
      removedDisconnectedRecord: false,
      discardedScratchpads: 2,
      workspaceFolder: { status: 'deleted' as const, path: '/ws/a_at_test_dot_com' },
    };

    it('says access was revoked at Google and what was cleared locally', async () => {
      mockDisconnect.mockResolvedValue({ ...cleared, revocation: { revoked: true } });

      const result = await handleAccounts({ operation: 'remove', email: 'a@test.com' });

      expect(mockDisconnect).toHaveBeenCalledWith('a@test.com');
      expect(result.text).toContain('Account removed: a@test.com');
      expect(result.text).toContain('Access revoked at Google');
      expect(result.text).toContain('stored credential');
      expect(result.text).toContain('account registry entry');
      expect(result.text).toContain("2 scratchpads holding this account's content");
      expect(result.text).toContain('workspace folder');
      expect(result.refs).toMatchObject({
        status: 'removed', email: 'a@test.com', revoked: true, workspaceFolder: 'deleted',
      });
    });

    it('does not list a workspace folder the account never had', async () => {
      mockDisconnect.mockResolvedValue({
        ...cleared, workspaceFolder: { status: 'absent', path: '/ws/a_at_test_dot_com' }, revocation: { revoked: true },
      });

      const result = await handleAccounts({ operation: 'remove', email: 'a@test.com' });

      expect(result.text).not.toContain('workspace folder');
      expect(result.refs).toMatchObject({ workspaceFolder: 'absent' });
    });

    it('says when the workspace folder was refused, and why', async () => {
      mockDisconnect.mockResolvedValue({
        ...cleared,
        workspaceFolder: { status: 'refused', path: '/ws/a_at_test_dot_com', reason: 'it is a symbolic link, not a folder' },
        revocation: { revoked: true },
      });

      const result = await handleAccounts({ operation: 'remove', email: 'a@test.com' });

      expect(result.text).toContain('Workspace folder not deleted: it is a symbolic link, not a folder');
      expect(result.refs).toMatchObject({
        workspaceFolder: 'refused', workspaceFolderError: 'it is a symbolic link, not a folder',
      });
    });

    it('says revocation did not go through, why, and where to revoke by hand', async () => {
      mockDisconnect.mockResolvedValue({
        ...cleared,
        revocation: { revoked: false, reason: 'could not reach Google (ENOTFOUND)' },
      });

      const result = await handleAccounts({ operation: 'remove', email: 'a@test.com' });

      expect(result.text).toContain('Account removed: a@test.com');
      expect(result.text).toContain('Revocation at Google did not go through: could not reach Google (ENOTFOUND)');
      expect(result.text).toContain('https://myaccount.google.com/permissions');
      expect(result.text).toContain('stored credential');
      expect(result.refs).toMatchObject({
        status: 'removed', revoked: false, revokeError: 'could not reach Google (ENOTFOUND)',
      });
    });

    it('does not claim to have deleted a registry entry the account never had', async () => {
      mockDisconnect.mockResolvedValue({
        ...cleared, removedRegistryEntry: false, discardedScratchpads: 0, revocation: { revoked: true },
      });

      const result = await handleAccounts({ operation: 'remove', email: 'a@test.com' });

      expect(result.text).not.toContain('account registry entry');
      expect(result.text).toContain('stored credential');
    });

    it('requires email', async () => {
      await expect(handleAccounts({ operation: 'remove' })).rejects.toThrow('email is required');
    });
  });

  describe('status', () => {
    it('returns formatted account status', async () => {
      mockCheckStatus.mockResolvedValue({
        email: 'a@test.com',
        tokenValid: true,
        scopes: ['https://www.googleapis.com/auth/gmail.modify', 'https://www.googleapis.com/auth/drive'],
        scopeCount: 2,
        hasCredential: true,
        hasRefreshToken: true,
      access: 'readwrite' as const,
      stillAllowWrites: [],
      });

      const result = await handleAccounts({ operation: 'status', email: 'a@test.com' });

      expect(result.text).toContain('## Account Status: a@test.com');
      expect(result.text).toContain('[x] Token valid');
      expect(result.text).toContain('[x] Has refresh token');
      expect(result.text).toContain('gmail.modify');
      expect(result.text).toContain('drive');
      expect(result.refs.tokenValid).toBe(true);
      expect(result.refs.scopeCount).toBe(2);
    });

    it('names the services a confirmed read-only account can still change', async () => {
      // `access` is the level ASKED FOR. Confirming through confirmWriteAccess stores
      // 'read' while the token can write those services, so the declared level alone
      // would assert something false about what this account can do.
      mockCheckStatus.mockResolvedValue({
        email: 'a@test.com', tokenValid: true,
        scopes: ['https://www.googleapis.com/auth/gmail.readonly'],
        scopeCount: 1, hasCredential: true, hasRefreshToken: true,
        access: 'read' as const, stillAllowWrites: ['meet'],
      });

      const result = await handleAccounts({ operation: 'status', email: 'a@test.com' });

      expect(result.text).toContain('Read-only, except: **meet**');
      expect(result.text).toContain('can still be changed');
    });

    it('describes an install that holds some services read-only and others with full access', async () => {
      // ADR-207: raising docs to full access on a read-only install leaves the rest
      // read-only. The level is read per service from the granted scopes.
      mockCheckStatus.mockResolvedValue({
        email: 'a@test.com', tokenValid: true,
        scopes: ['https://www.googleapis.com/auth/gmail.readonly', 'https://www.googleapis.com/auth/documents'],
        scopeCount: 2, hasCredential: true, hasRefreshToken: true,
        access: 'read' as const, stillAllowWrites: ['docs'],
        levels: { gmail: 'read', docs: 'readwrite' },
      });

      const result = await handleAccounts({ operation: 'status', email: 'a@test.com' });

      expect(result.text).toContain('Read-only, except: **docs**');
      expect(result.text).toContain('**Services:** gmail (read-only), docs (full access)');
      expect(result.refs.levels).toEqual({ gmail: 'read', docs: 'readwrite' });
    });

    it('says full access from the granted scopes even when the stored level says read', async () => {
      mockCheckStatus.mockResolvedValue({
        email: 'a@test.com', tokenValid: true,
        scopes: ['https://www.googleapis.com/auth/drive'], scopeCount: 1, hasCredential: true, hasRefreshToken: true,
        access: 'read' as const, stillAllowWrites: [], levels: { drive: 'readwrite' },
      });

      const result = await handleAccounts({ operation: 'status', email: 'a@test.com' });

      expect(result.text).toContain('[x] Full access');
    });

    it('says plainly read-only when nothing was confirmed', async () => {
      mockCheckStatus.mockResolvedValue({
        email: 'a@test.com', tokenValid: true, scopes: [], scopeCount: 0,
        hasCredential: true, hasRefreshToken: true, access: 'read' as const, stillAllowWrites: [],
      });

      const result = await handleAccounts({ operation: 'status', email: 'a@test.com' });
      expect(result.text).toContain('[x] Read-only — this account cannot send, edit or delete');
    });

    it('shows invalid token status', async () => {
      mockCheckStatus.mockResolvedValue({
        email: 'a@test.com',
        tokenValid: false,
        scopes: [],
        scopeCount: 0,
        hasCredential: true,
        hasRefreshToken: false,
      access: 'readwrite' as const,
      stillAllowWrites: [],
      });

      const result = await handleAccounts({ operation: 'status', email: 'a@test.com' });

      expect(result.text).toContain('[ ] Token invalid');
      expect(result.text).toContain('[ ] No refresh token');
      expect(result.refs.tokenValid).toBe(false);
    });

    // A registered account whose credential is gone: removed by hand, or deleted after
    // Google answered invalid_grant (ADR-205). It holds no access of any level.
    it('says a registered account with no credential needs re-authenticating', async () => {
      mockCheckStatus.mockResolvedValue({
        email: 'a@test.com',
        tokenValid: false,
        scopes: [],
        scopeCount: 0,
        hasCredential: false,
        hasRefreshToken: false,
        access: 'readwrite' as const,
        stillAllowWrites: [],
      });

      const result = await handleAccounts({ operation: 'status', email: 'a@test.com' });

      expect(result.text).toContain('No stored credential');
      expect(result.text).toContain('manage_accounts authenticate');
      expect(result.text).not.toContain('Full access');
      expect(result.refs).toMatchObject({ email: 'a@test.com', tokenValid: false, hasCredential: false });
    });

    it('requires email', async () => {
      await expect(handleAccounts({ operation: 'status' })).rejects.toThrow('email is required');
    });
  });

  describe('refresh', () => {
    it('invalidates cache and re-fetches token', async () => {
      mockGetAccessToken.mockResolvedValue('fresh-token');

      const result = await handleAccounts({ operation: 'refresh', email: 'a@test.com' });

      expect(result.text).toContain('Token refreshed for a@test.com');
      expect(result.refs.status).toBe('refreshed');
      expect(mockInvalidateToken).toHaveBeenCalledWith('a@test.com');
      expect(mockGetAccessToken).toHaveBeenCalledWith('a@test.com');
    });

    it('requires email', async () => {
      await expect(handleAccounts({ operation: 'refresh' })).rejects.toThrow('email is required');
    });
  });

  describe('authenticate', () => {
    const originalEnv = process.env;
    beforeEach(() => {
      process.env = { ...originalEnv, GOOGLE_CLIENT_ID: 'test-id', GOOGLE_CLIENT_SECRET: 'test-secret' };
      mockAuthAdd.mockResolvedValue({ status: 'success', account: 'a@test.com' });
    });
    afterEach(() => { process.env = originalEnv; });

    it('defaults to full access, so an existing caller is unaffected', async () => {
      await handleAccounts({ operation: 'authenticate' });
      expect(mockAuthAdd).toHaveBeenCalledWith('test-id', 'test-secret', 'personal', undefined, 'readwrite', undefined, undefined);
    });

    it('changes the grant of an account this install holds the way scopes does, keeping what it holds', async () => {
      // Reconnecting a held account with `services` used to replace its token with just
      // those services (ADR-207).
      holds({ drive: 'read' });
      const p = plan({ levels: { gmail: 'readwrite', drive: 'read' }, added: ['gmail'], kept: ['drive'] });
      mockPlan.mockReturnValue(p);
      grants({ gmail: 'readwrite', drive: 'read' });

      const result = await handleAccounts({ operation: 'authenticate', email: 'a@test.com', services: 'gmail' });

      expect(mockPlan).toHaveBeenCalledWith(expect.objectContaining({ named: ['gmail'], held: new Map([['drive', 'read']]) }));
      expect(mockChangeGrant).toHaveBeenCalledWith('test-id', 'test-secret', 'a@test.com', p);
      expect(mockAuthAdd).not.toHaveBeenCalled();
      expect(result.text).toContain("Kept from this install's grant: drive");
    });

    it('adds an account this install does not hold, as before', async () => {
      await handleAccounts({ operation: 'authenticate', email: 'new@test.com' });
      expect(mockAuthAdd).toHaveBeenCalled();
      expect(mockChangeGrant).not.toHaveBeenCalled();
    });

    it('passes services through to narrow the first grant', async () => {
      await handleAccounts({ operation: 'authenticate', access: 'read', services: 'gmail,drive,calendar' });
      expect(mockAuthAdd).toHaveBeenCalledWith('test-id', 'test-secret', 'personal', undefined, 'read', 'gmail,drive,calendar', undefined);
    });

    it('passes read through when asked', async () => {
      const result = await handleAccounts({ operation: 'authenticate', access: 'read' });
      expect(mockAuthAdd).toHaveBeenCalledWith('test-id', 'test-secret', 'personal', undefined, 'read', undefined, undefined);
      expect(result.text).toContain('read-only');
    });

    it('stops before the browser when a service cannot be read-only', async () => {
      noReadOnlyFor('meet');
      const result = await handleAccounts({ operation: 'authenticate', access: 'read' });

      expect(mockAuthAdd).not.toHaveBeenCalled();
      expect(result.refs.status).toBe('needs-confirmation');
      expect(result.text).toContain('Leave meet out of `services`');
      expect(result.text).not.toContain("operation: 'scopes'");
    });

    it('checks the named services, not every service, for the confirmation gate', async () => {
      await handleAccounts({ operation: 'authenticate', access: 'read', services: 'gmail' });

      expect(mockScopes).toHaveBeenCalledWith('gmail', 'read');
      expect(mockScopes).not.toHaveBeenCalledWith('gmail,drive,calendar,sheets,docs,tasks,slides,meet', 'read');
    });

    it('puts the normalized services in the retry hint when one cannot be read-only', async () => {
      noReadOnlyFor('meet');
      const result = await handleAccounts({ operation: 'authenticate', access: 'read', services: ' Gmail, MEET ,' });

      expect(mockAuthAdd).not.toHaveBeenCalled();
      expect(result.text).toContain('"services":"gmail,meet"');
      expect(result.text).toContain('Leave meet out of `services`');
    });

    it('rejects services that is not a string', async () => {
      await expect(handleAccounts({ operation: 'authenticate', services: ['gmail'] }))
        .rejects.toThrow(/services must be a comma-separated string/);
      expect(mockAuthAdd).not.toHaveBeenCalled();
    });

    it.each(['', '   ', ',', ', ,'])('rejects services %j that names no service', async (value) => {
      await expect(handleAccounts({ operation: 'authenticate', services: value }))
        .rejects.toThrow(/services names no service/);
      expect(mockAuthAdd).not.toHaveBeenCalled();
    });

    it('REJECTS an access value that is neither read nor readwrite', async () => {
      // The server registers tools on the low-level request-handler path, which does not
      // validate arguments against inputSchema — the enum there is advertisement. A cast
      // let 'read-only' through as full access: scopes widened, gate skipped, credential
      // written claiming read. Asking for read and silently getting write is the one
      // thing this feature exists to prevent.
      await expect(handleAccounts({ operation: 'authenticate', access: 'read-only' }))
        .rejects.toThrow(/access must be 'read' or 'readwrite'/);
      expect(mockAuthAdd).not.toHaveBeenCalled();
    });

    it('rejects a bad access value on scopes too', async () => {
      await expect(handleAccounts({
        operation: 'scopes', email: 'a@test.com', services: 'gmail', access: 'READ',
      })).rejects.toThrow(/access must be/);
      expect(mockChangeGrant).not.toHaveBeenCalled();
    });
  });

  describe('scopes', () => {
    const originalEnv = process.env;

    beforeEach(() => {
      process.env = { ...originalEnv, GOOGLE_CLIENT_ID: 'test-id', GOOGLE_CLIENT_SECRET: 'test-secret' };
    });

    afterEach(() => {
      process.env = originalEnv;
    });

    it('keeps the services the install holds when the caller names one (#208)', async () => {
      const held = () => new Map<string, 'read' | 'readwrite'>([['gmail', 'readwrite'], ['drive', 'readwrite'], ['calendar', 'readwrite']]);
      holds({ gmail: 'readwrite', drive: 'readwrite', calendar: 'readwrite' });
      const p = plan({ levels: { gmail: 'readwrite', drive: 'readwrite', calendar: 'readwrite' }, kept: ['drive', 'calendar'] });
      mockPlan.mockReturnValue(p);
      grants({ gmail: 'readwrite', drive: 'readwrite', calendar: 'readwrite' });

      const result = await handleAccounts({ operation: 'scopes', email: 'a@test.com', services: 'gmail' });

      expect(mockPlan).toHaveBeenCalledWith(expect.objectContaining({
        held: held(), named: ['gmail'], replace: false, access: undefined,
      }));
      expect(mockChangeGrant).toHaveBeenCalledWith('test-id', 'test-secret', 'a@test.com', p);
      expect(result.text).toContain("Kept from this install's grant: drive, calendar");
      expect(result.text).not.toContain('Removed');
      expect(result.refs.kept).toEqual(['drive', 'calendar']);
    });

    it('passes replace through and names what the install loses', async () => {
      holds({ gmail: 'readwrite', drive: 'readwrite' });
      mockPlan.mockReturnValue(plan({ levels: { gmail: 'readwrite' }, removed: ['drive'] }));
      grants({ gmail: 'readwrite' });

      const result = await handleAccounts({ operation: 'scopes', email: 'a@test.com', services: 'gmail', replace: true });

      expect(mockPlan).toHaveBeenCalledWith(expect.objectContaining({ replace: true }));
      expect(result.text).toContain('Removed (replace): drive');
      expect(result.text).toContain('consent screen does not show removals');
      expect(result.refs.removed).toEqual(['drive']);
    });

    it('passes a requested level through to the planner', async () => {
      mockPlan.mockReturnValue(plan({ levels: { gmail: 'read', drive: 'read' } }));
      grants({ gmail: 'readwrite' });

      await handleAccounts({ operation: 'scopes', email: 'a@test.com', services: 'gmail,drive', access: 'read' });

      expect(mockPlan).toHaveBeenCalledWith(expect.objectContaining({ named: ['gmail', 'drive'], access: 'read' }));
    });

    it('refuses to keep services it cannot see, for a credential that records none', async () => {
      // A credential written before ADR-201 records no scopes. Building a plan from an
      // empty held set would narrow it to the named services without saying so.
      mockHeld.mockResolvedValue({ state: 'unknown', reason: 'its credential does not record which services it holds' });

      await expect(handleAccounts({ operation: 'scopes', email: 'a@test.com', services: 'gmail' }))
        .rejects.toThrow(/does not record which services it holds.*replace: true/s);
      expect(mockChangeGrant).not.toHaveBeenCalled();
    });

    it('goes ahead for such a credential when the caller names the whole set with replace', async () => {
      mockHeld.mockResolvedValue({ state: 'unknown', reason: 'its credential does not record which services it holds' });
      mockPlan.mockReturnValue(plan({ levels: { gmail: 'readwrite' } }));
      grants({ gmail: 'readwrite' });

      const result = await handleAccounts({ operation: 'scopes', email: 'a@test.com', services: 'gmail', replace: true });

      expect(mockPlan).toHaveBeenCalledWith(expect.objectContaining({ held: new Map(), replace: true }));
      expect(mockChangeGrant).toHaveBeenCalled();
      // Nothing can be listed as removed, so the response says what it cannot know.
      expect(result.text).toContain('What this install held before is unknown');
    });

    it('rejects a replace value that is not a boolean', async () => {
      await expect(handleAccounts({ operation: 'scopes', email: 'a@test.com', services: 'gmail', replace: 'yes' }))
        .rejects.toThrow(/replace must be true or false/);
      expect(mockChangeGrant).not.toHaveBeenCalled();
    });

    it('stops before the browser when a service has no read-only option', async () => {
      // Authorizing first and reporting after would leave a token that can write,
      // revocable only through Google's own settings page.
      mockPlan.mockReturnValue(plan({ levels: { gmail: 'read', meet: 'read' }, stillAllowWrites: ['meet'] }));
      const result = await handleAccounts({
        operation: 'scopes', email: 'a@test.com', services: 'gmail,meet', access: 'read',
      });

      expect(mockChangeGrant).not.toHaveBeenCalled();
      expect(result.refs.status).toBe('needs-confirmation');
      expect(result.refs.stillAllowWrites).toEqual(['meet']);
      expect(result.text).toContain('Nothing has been authorized yet');
      expect(result.text).toContain('confirmWriteAccess');
      expect(result.text).toContain('Leave meet out of');
    });

    it('proceeds once the caller confirms, and says what was granted', async () => {
      mockPlan.mockReturnValue(plan({ levels: { gmail: 'read', meet: 'read' }, stillAllowWrites: ['meet'] }));
      grants({ gmail: 'readwrite' });

      const result = await handleAccounts({
        operation: 'scopes', email: 'a@test.com', services: 'gmail,meet',
        access: 'read', confirmWriteAccess: true,
      });

      expect(mockChangeGrant).toHaveBeenCalled();
      expect(result.text).toContain('meet had no read-only option');
    });

    it('requires email', async () => {
      await expect(handleAccounts({ operation: 'scopes', services: 'gmail' })).rejects.toThrow('email is required');
    });

    it('requires services', async () => {
      await expect(handleAccounts({ operation: 'scopes', email: 'a@test.com' })).rejects.toThrow('services is required');
    });
  });

  it('rejects unknown operation', async () => {
    await expect(handleAccounts({ operation: 'nope' })).rejects.toThrow('Unknown');
  });
});
