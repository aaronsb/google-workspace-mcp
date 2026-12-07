import {
  readCredential, saveCredential, hasCredential, readDisconnectedRecord, removeDisconnectedRecord,
} from './credentials.js';
import { credentialPath } from '../executor/paths.js';
import { runOAuthFlow, scopesForServices, ALL_SERVICES } from './oauth.js';
import type { AccessLevel } from './oauth.js';
import { levelsFromScopes, storedLevelFor, type GrantPlan, type ServiceLevels } from './grant.js';
import { getAccessToken, invalidateToken } from './token-service.js';

export interface AuthResult {
  status: 'success' | 'error';
  account?: string;
  credentialPath?: string;
  error?: string;
  errorType?: string;
  /** What the account was authorized for. */
  access?: AccessLevel;
  /**
   * Services asked for as read-only that can still write, because Google offers no
   * read-only scope for them. Non-empty means this account got more access than was
   * asked for, and the response has to say so (ADR-202).
   */
  stillAllowWrites?: string[];
}

export interface AccountStatus {
  email: string;
  tokenValid: boolean;
  scopes: string[];
  scopeCount: number;
  /** False for a registered account whose credential is gone: it is not authenticated. */
  hasCredential: boolean;
  hasRefreshToken: boolean;
  /** Absent on credentials written before ADR-202, which are all read/write. */
  access: AccessLevel;
  /** Services that can still write despite `access: 'read'`. Empty for full access. */
  stillAllowWrites: string[];
  /**
   * The level each service is held at, read from the granted scopes (ADR-207). An install
   * can hold some services read-only and others with full access. Absent without a
   * credential, and empty for a credential that records no scopes.
   */
  levels?: Record<string, AccessLevel>;
  /**
   * Present when Google refused the account's token and the server kept only a record of
   * what it had (ADR-205). Describes the past: nothing here grants access now.
   */
  disconnected?: {
    access: AccessLevel;
    stillAllowWrites: string[];
    scopes: string[];
    since: string;
  };
}

/** The access level an account holds or last held, and where that came from. */
export interface StoredAccess {
  access: AccessLevel;
  stillAllowWrites: string[];
  from: 'credential' | 'disconnected';
}

/**
 * Authenticate a new account via our own OAuth2 flow.
 * Requests all service scopes by default; `services` narrows the FIRST grant to the
 * named services, so an account never holds a scope it was not asked for — the
 * alternative (authorize everything, then narrow with `scopes`) leaves a window in which
 * the token is broader than intended and fails outright under a Workspace admin
 * allowlist that permits only the narrower set.
 *
 * `access` defaults to 'readwrite', so an account authorized without naming it is
 * granted exactly what it would have been before ADR-202.
 */
export async function authenticateAccount(
  clientId: string,
  clientSecret: string,
  access: AccessLevel = 'readwrite',
  services: string = ALL_SERVICES,
): Promise<AuthResult> {
  const { scopes, stillAllowWrites } = scopesForServices(services, access);
  const result = await runOAuth(clientId, clientSecret, scopes, access, stillAllowWrites);
  return { ...result, access, stillAllowWrites };
}

/**
 * Change the grant this install holds for an account (ADR-207): run the consent flow for
 * the whole set a plan describes, and store what Google granted.
 *
 * Nothing is revoked. Another install may hold its own token for the same account, and a
 * revoke would end that token too. The plan already carries every service this install
 * should keep, so the new token replaces the old one without losing anything the caller
 * did not name.
 */
export async function changeGrant(
  clientId: string,
  clientSecret: string,
  email: string,
  plan: GrantPlan,
): Promise<AuthResult> {
  const { access, stillAllowWrites } = storedLevelFor(plan);
  const result = await runOAuth(clientId, clientSecret, plan.scopes, access, stillAllowWrites, email);
  return { ...result, access, stillAllowWrites };
}

/**
 * The level each service is held at by this install's token for an account, read from the
 * scopes Google granted. Empty when the install holds no token for it. Undefined when the
 * credential records no scopes (written before ADR-201 added them), so what it holds is
 * unknown and a change cannot promise to keep it.
 */
export async function heldLevels(email: string): Promise<ServiceLevels | undefined> {
  if (!await hasCredential(email)) return new Map();
  const scopes = (await readCredential(email)).scopes ?? [];
  return scopes.length > 0 ? levelsFromScopes(scopes) : undefined;
}

/**
 * The access level stored for an account: from its credential, or, when Google refused
 * the credential's token, from the record kept in its place. Undefined when neither
 * exists or the credential cannot be read.
 *
 * Re-authentication defaults to this, so an account authorized read-only is asked for
 * read-only again rather than for the 'readwrite' default (ADR-205).
 */
export async function storedAccess(email: string): Promise<StoredAccess | undefined> {
  if (await hasCredential(email)) {
    try {
      const cred = await readCredential(email);
      // Absent means read/write — see AuthorizedUserCredential.access.
      return { access: cred.access ?? 'readwrite', stillAllowWrites: cred.stillAllowWrites ?? [], from: 'credential' };
    } catch {
      return undefined;
    }
  }
  const record = await readDisconnectedRecord(email);
  if (!record) return undefined;
  return { access: record.access, stillAllowWrites: record.stillAllowWrites, from: 'disconnected' };
}

/**
 * Check account status: token validity and granted scopes.
 * Reads scopes from the per-account credential file.
 * Validates token by attempting a refresh via the token service.
 */
export async function checkAccountStatus(email: string): Promise<AccountStatus> {
  const hasCred = await hasCredential(email);
  if (!hasCred) {
    const record = await readDisconnectedRecord(email);
    return {
      email,
      tokenValid: false,
      scopes: [],
      scopeCount: 0,
      hasCredential: false,
      hasRefreshToken: false,
      access: 'readwrite',
      stillAllowWrites: [],
      ...(record ? {
        disconnected: {
          access: record.access,
          stillAllowWrites: record.stillAllowWrites,
          scopes: record.scopes,
          since: record.disconnectedAt,
        },
      } : {}),
    };
  }

  const cred = await readCredential(email);
  const hasRefreshToken = Boolean(cred.refresh_token);
  const scopes = cred.scopes ?? [];

  let tokenValid = false;
  try {
    await getAccessToken(email);
    tokenValid = true;
  } catch {
    tokenValid = false;
  }

  return {
    email,
    tokenValid,
    scopes,
    scopeCount: scopes.length,
    hasCredential: true,
    hasRefreshToken,
    // Absent means read/write — see AuthorizedUserCredential.access.
    access: cred.access ?? 'readwrite',
    stillAllowWrites: cred.stillAllowWrites ?? [],
    levels: Object.fromEntries(levelsFromScopes(scopes)),
  };
}

// --- Internal ---

async function runOAuth(
  clientId: string,
  clientSecret: string,
  scopes: string[],
  access: AccessLevel = 'readwrite',
  stillAllowWrites: string[] = [],
  /** The account the request was planned for; absent when adding an account. */
  plannedFor?: string,
): Promise<AuthResult> {
  try {
    const result = await runOAuthFlow(clientId, clientSecret, scopes);

    // Which account is authorized is decided in the browser. When the person signs in as
    // an account this install already holds, other than the one the request was built
    // for, the request never accounted for what that account holds, and saving the new
    // token could drop services from it. The new token is discarded, not revoked: a
    // revoke would end the stored token, and every other install's, along with it.
    if (result.email.toLowerCase() !== plannedFor?.toLowerCase()) {
      const lost = await servicesLost(result.email, result.scopes);
      if (lost.length > 0) {
        return {
          status: 'error',
          account: result.email,
          errorType: 'SignedInAsHeldAccount',
          error:
            `The browser signed in as ${result.email}, which this server already holds` +
            (plannedFor ? `, not ${plannedFor}` : '') +
            `. Saving the new grant would drop or lower ${lost.join(', ')} for ${result.email}, so nothing was changed. ` +
            `To change ${result.email}, call manage_accounts {"operation":"scopes","email":"${result.email}","services":"<services>"}.`,
        };
      }
    }

    // `result.scopes` is what Google GRANTED, which is not always what was asked for:
    // the consent screen lets the user untick individual permissions before approving.
    // Storing what was granted rather than what was requested means the call-time check
    // in factory/safety.ts tests what the token can actually do (ADR-202).
    //
    // `access` is stored because nothing else records what this account was authorized
    // FOR. The granted scopes say what the token can do; they do not say whether a human
    // chose to hold it back. `status` reads it, and the call-time policy in ADR-202 will.
    //
    // It is NOT needed to protect `refresh`: refreshAccessToken posts grant_type=
    // refresh_token with no scope parameter and never writes a credential, so a refresh
    // cannot widen anything. An earlier version of this comment claimed otherwise.
    await saveCredential(result.email, {
      type: 'authorized_user',
      client_id: clientId,
      client_secret: clientSecret,
      refresh_token: result.refreshToken,
      scopes: result.scopes,
      access,
      ...(stillAllowWrites.length ? { stillAllowWrites } : {}),
    });

    invalidateToken(result.email);

    // The new credential supersedes any record kept when Google refused the last token.
    // If deleting it fails, the credential still wins wherever both are read.
    try {
      await removeDisconnectedRecord(result.email);
    } catch (err) {
      process.stderr.write(
        `[google-workspace-mcp] could not delete the disconnected record for ${result.email}: ` +
        `${(err as NodeJS.ErrnoException).code ?? 'unknown error'}\n`,
      );
    }

    return {
      status: 'success',
      account: result.email,
      credentialPath: credentialPath(result.email),
    };
  } catch (err) {
    return {
      status: 'error',
      error: (err as Error).message,
      errorType: (err as Error).name,
    };
  }
}

/**
 * Services the stored credential for `email` holds that `granted` would drop or lower from
 * full access to read-only. Empty when the install holds no credential for it, or when
 * the credential records no scopes to compare with.
 */
async function servicesLost(email: string, granted: string[]): Promise<string[]> {
  if (!await hasCredential(email)) return [];
  let stored: string[];
  try {
    stored = (await readCredential(email)).scopes ?? [];
  } catch {
    return [];
  }
  const before = levelsFromScopes(stored);
  const after = levelsFromScopes(granted);
  return [...before]
    .filter(([service, level]) => !after.has(service) || (level === 'readwrite' && after.get(service) === 'read'))
    .map(([service]) => service);
}
