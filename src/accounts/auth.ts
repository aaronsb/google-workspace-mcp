import {
  readCredential, saveCredential, hasCredential, readDisconnectedRecord, removeDisconnectedRecord,
} from './credentials.js';
import { credentialPath } from '../executor/paths.js';
import { runOAuthFlow, scopesForServices, ALL_SERVICES } from './oauth.js';
import type { AccessLevel } from './oauth.js';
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
 * Re-authenticate with a specific set of services.
 * Used by the `scopes` operation as an escape hatch.
 *
 * `access` has no default: the caller works it out from what it was asked for and what
 * the account had (storedAccess), and a default here would quietly undo that.
 */
export async function reauthWithServices(
  clientId: string,
  clientSecret: string,
  services: string,
  access: AccessLevel,
): Promise<AuthResult> {
  const { scopes, stillAllowWrites } = scopesForServices(services, access);
  const result = await runOAuth(clientId, clientSecret, scopes, access, stillAllowWrites);
  return { ...result, access, stillAllowWrites };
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
  };
}

// --- Internal ---

async function runOAuth(
  clientId: string,
  clientSecret: string,
  scopes: string[],
  access: AccessLevel = 'readwrite',
  stillAllowWrites: string[] = [],
): Promise<AuthResult> {
  try {
    const result = await runOAuthFlow(clientId, clientSecret, scopes);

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
