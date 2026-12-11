import {
  readCredential, saveCredential, hasCredential, readDisconnectedRecord, removeDisconnectedRecord,
  describeReadFailure, listCredentials, listDisconnectedRecords,
} from './credentials.js';
import { credentialPath, emailToSlug, sharedSlugMessage, sharesSlug } from '../executor/paths.js';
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
  /** The scopes Google granted, which can be fewer than were asked for. */
  scopes?: string[];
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
  /** The address the consent page preselects; whichever account the person chooses is added. */
  loginHint?: string,
): Promise<AuthResult> {
  const { scopes, stillAllowWrites } = scopesForServices(services, access);
  const result = await runOAuth(clientId, clientSecret, scopes, access, stillAllowWrites, undefined, loginHint);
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
 * What this install holds for an account, which a grant change builds on (ADR-207).
 *
 * - `held`: the scopes Google granted, from the credential, or, when Google refused the
 *   credential's token, from the record kept in its place. A reconnect after a refusal
 *   asks again for what was held, service by service.
 * - `unknown`: a credential exists but cannot say what it holds, because it cannot be
 *   read or records no scopes (written before ADR-201 added them). A change cannot
 *   promise to keep what it cannot see.
 * - `none`: the install holds nothing for the account.
 *
 * `email` must be spelled as the account is stored; credential files are named by it.
 */
export type HeldGrant =
  | { state: 'held'; scopes: string[]; levels: ServiceLevels; from: 'credential' | 'disconnected' }
  | { state: 'unknown'; reason: string }
  | { state: 'none' };

/**
 * The spelling of `email` that this install's credential, or the record kept after Google
 * refused it, is stored under, matched without regard to case, as mail systems match
 * addresses. Undefined when there is none. Files are named by the address as stored, so a
 * spelling that differs only in case would otherwise find nothing held.
 *
 * The address is rebuilt from the one given, taking each character's case from the file
 * name, rather than decoded from the file name: `first_dot_last@` and `first.last@` share
 * a file name, so decoding cannot tell them apart. Two files that differ only in case are
 * refused rather than picked between.
 */
export async function storedCredentialAddress(email: string): Promise<string | undefined> {
  if (await hasCredential(email) || await readDisconnectedRecord(email)) return email;
  const wanted = emailToSlug(email).toLowerCase();
  const matches = [...new Set([...await listCredentials(), ...await listDisconnectedRecords()])]
    .filter((s) => s.toLowerCase() === wanted);
  if (matches.length > 1) {
    throw new Error(
      `This server holds more than one credential for ${email}, spelled with different case (${matches.join(', ')}). ` +
      `Remove the one that is not in use with manage_accounts {"operation":"remove","email":"<address>"}.`,
    );
  }
  return matches.length === 1 ? withCaseOf(email, matches[0]) : undefined;
}

/** `email` with each character's case taken from `slug`, the file name emailToSlug made from it. */
function withCaseOf(email: string, slug: string): string {
  let out = '';
  let i = 0;
  for (const ch of email) {
    if (ch === '@') { out += '@'; i += '_at_'.length; }
    else if (ch === '.') { out += '.'; i += '_dot_'.length; }
    else if (ch === '/' || ch === '\\') { out += ch; }      // emailToSlug drops these
    else { out += slug[i] ?? ch; i += 1; }
  }
  return out;
}

/** The refusal for a grant change on a credential that cannot say what it holds. */
export function replaceCall(email: string): string {
  return `manage_accounts {"operation":"scopes","email":"${email}","services":"${ALL_SERVICES}","replace":true}`;
}

export async function heldGrant(email: string): Promise<HeldGrant> {
  if (await hasCredential(email)) {
    let scopes: string[];
    try {
      scopes = (await readCredential(email)).scopes ?? [];
    } catch (err) {
      return { state: 'unknown', reason: `its credential could not be read (${describeReadFailure(err)})` };
    }
    if (scopes.length === 0) return { state: 'unknown', reason: 'its credential does not record which services it holds' };
    return { state: 'held', scopes, levels: levelsFromScopes(scopes), from: 'credential' };
  }
  const record = await readDisconnectedRecord(email);
  if (record && record.scopes.length > 0) {
    return { state: 'held', scopes: record.scopes, levels: levelsFromScopes(record.scopes), from: 'disconnected' };
  }
  return { state: 'none' };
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

  let cred: Awaited<ReturnType<typeof readCredential>>;
  try {
    cred = await readCredential(email);
  } catch (err) {
    // The parse error quotes the file, so only the kind of failure is named.
    throw new Error(
      `The credential for ${email} could not be read (${describeReadFailure(err)}). ` +
      `Replace it by naming every service it should hold: ${replaceCall(email)}`,
    );
  }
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
  /** When adding an account, the address to preselect. A planned account is preselected too. */
  loginHint?: string,
): Promise<AuthResult> {
  try {
    const result = await runOAuthFlow(clientId, clientSecret, scopes, plannedFor ?? loginHint);

    // Credential files are named by the address's slug, and this address would share its
    // file with another account's, so saving it could overwrite that one (#249).
    if (sharesSlug(result.email)) {
      return {
        status: 'error',
        account: result.email,
        errorType: 'AddressSharesCredentialFile',
        error: `Nothing was saved. ${sharedSlugMessage(result.email)}`,
      };
    }

    // Which account is authorized is decided in the browser, so the token may be for an
    // account other than the one the request was built for. A rejected token is
    // discarded, not revoked: a revoke would end the stored token, and every other
    // install's, along with it.
    //
    // A grant change was planned from what this install holds for one account, so a
    // token for any other account is wrong for it: it would hand that account services
    // nobody asked for it to have, or drop some it holds.
    if (plannedFor && result.email.toLowerCase() !== plannedFor.toLowerCase()) {
      return {
        status: 'error',
        account: result.email,
        errorType: 'SignedInAsOtherAccount',
        error:
          `The browser signed in as ${result.email}, not ${plannedFor}. The request was built from what this ` +
          `server holds for ${plannedFor}, so nothing was saved. Run the call again and choose ${plannedFor} in the browser; ` +
          `the page opens in the browser window that was in front last, so someone who keeps one Google account per ` +
          `browser profile brings the browser profile signed in as ${plannedFor} to the front first. ` +
          `To connect ${result.email} instead, call manage_accounts {"operation":"authenticate","email":"${result.email}"}.`,
      };
    }
    // Adding an account asks for a fixed set. When the person signs in as an account this
    // install already holds, saving that set would change what it holds without anyone
    // asking: drop a service, or raise a read-only one to full access.
    if (!plannedFor) {
      const held = await heldGrant(await storedCredentialAddress(result.email) ?? result.email);
      if (held.state === 'unknown') {
        return {
          status: 'error',
          account: result.email,
          errorType: 'HeldGrantUnknown',
          error:
            `The browser signed in as ${result.email}, which this server already holds, but ${held.reason}, so ` +
            `saving the new grant could drop what it holds. Nothing was saved. To replace it, name every service ` +
            `it should hold: ${replaceCall(result.email)}`,
        };
      }
      const changed = levelsChanged(held, result.scopes);
      if (changed.length > 0) {
        return {
          status: 'error',
          account: result.email,
          errorType: 'SignedInAsHeldAccount',
          error:
            `The browser signed in as ${result.email}, which this server already holds. Saving the new grant would ` +
            `change ${changed.join(', ')} for ${result.email}, so nothing was saved. To reconnect it as it is, call ` +
            `manage_accounts {"operation":"authenticate","email":"${result.email}"}; to change what it holds, call ` +
            `manage_accounts {"operation":"scopes","email":"${result.email}","services":"<services>"}.`,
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
      scopes: result.scopes,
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
 * How `granted` would change what this install holds, one entry per service whose level
 * differs: `drive (dropped)`, `gmail (read-only → full access)`. Empty when the install
 * holds nothing to compare with.
 */
function levelsChanged(held: HeldGrant, granted: string[]): string[] {
  if (held.state !== 'held') return [];
  const after = levelsFromScopes(granted);
  const words = (level: AccessLevel | undefined) =>
    level === 'readwrite' ? 'full access' : level === 'read' ? 'read-only' : 'not held';
  const services = new Set([...held.levels.keys(), ...after.keys()]);
  return [...services]
    .filter((service) => held.levels.get(service) !== after.get(service))
    .map((service) => after.has(service)
      ? `${service} (${words(held.levels.get(service))} → ${words(after.get(service))})`
      : `${service} (dropped)`);
}
