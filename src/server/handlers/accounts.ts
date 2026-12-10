import { listAccounts, authenticateAndAddAccount, findRegisteredAccount, type ListedAccount } from '../../accounts/registry.js';
import {
  changeGrant, checkAccountStatus, heldGrant, replaceCall, storedAccess, storedCredentialAddress,
  type AccountStatus, type AuthResult, type HeldGrant,
} from '../../accounts/auth.js';
import { levelsFromScopes, planGrant, type GrantPlan, type ServiceLevels } from '../../accounts/grant.js';
import { scopesForServices, ALL_SERVICES, GOOGLE_PERMISSIONS_URL, type AccessLevel } from '../../accounts/oauth.js';
import { getAccessToken, invalidateToken } from '../../accounts/token-service.js';
import { disconnectAccount, type DisconnectResult } from '../account-disconnect.js';
import { nextSteps } from '../formatting/next-steps.js';
import { getActivePolicies } from '../../factory/safety.js';
import { manifest } from '../../factory/registry.js';
import { checkWorkspaceStatus } from '../../executor/workspace.js';
import { sharedSlugMessage, sharesSlug } from '../../executor/paths.js';
import { VERSION } from '../../version.js';
import type { HandlerResponse } from '../handler.js';

/** 'read-only' or 'full access', as said to a person. */
function accessWords(access: AccessLevel): string {
  return access === 'read' ? 'read-only' : 'full access';
}

/**
 * What an account held before Google refused its token: each service at its level when
 * the record lists the scopes, else the single level it was authorized at.
 */
function describeHad(had: { access: AccessLevel; scopes: string[] }): string {
  const levels = levelsFromScopes(had.scopes);
  return levels.size > 0 ? describeLevels(levels) : accessWords(had.access);
}

/** The call that reconnects an account at the level it had. */
function reauthenticateCall(email: string): string {
  return `manage_accounts {"operation":"authenticate","email":"${email}"}`;
}

function formatAccountList(accounts: ListedAccount[]): { text: string; refs: Record<string, unknown> } {
  // An account without a credential was never finished, was cleaned up by hand, or was
  // revoked on Google's side. In the last case the server kept the access level it had
  // (ADR-205), and re-authenticating with its email asks for that level again.
  const lines = accounts.map(a => {
    const cred = a.hasCredential ? '[x]' : '[ ]';
    const desc = a.description ? ` — ${a.description}` : '';
    let auth = '';
    if (a.disconnected) {
      auth = ` — needs re-authentication: Google refused its token (it had ${describeHad(a.disconnected)}); ` +
        `reconnect with ${reauthenticateCall(a.email)}`;
    } else if (!a.hasCredential) {
      auth = ' — not authenticated; reconnect with manage_accounts authenticate';
    }
    return `${cred} ${a.email} (${a.category})${desc}${auth}`;
  });

  return {
    text: `## Accounts (${accounts.length})\n\n${lines.join('\n')}`,
    refs: {
      count: accounts.length,
      accounts: accounts.map(a => a.email),
      needsAuthentication: accounts.filter(a => !a.hasCredential).map(a => a.email),
      email: accounts[0]?.email,
    },
  };
}

function formatStatus(status: AccountStatus): { text: string; refs: Record<string, unknown> } {
  // No credential means no access at all, so none of the lines below would be true.
  // What it had is still worth saying: re-authenticating asks for it again.
  if (!status.hasCredential && status.disconnected) {
    const had = status.disconnected;
    const level = describeHad(had);
    const scopeList = had.scopes.length > 0
      ? had.scopes.map(s => `- ${s.replace('https://www.googleapis.com/auth/', '')}`).join('\n')
      : '(none recorded)';
    return {
      text: [
        `## Account Status: ${status.email}`,
        '',
        '[ ] This account needs re-authentication — Google refused this account\'s token: it was revoked, or it expired ' +
        '(an OAuth app in Google\'s Testing mode gets tokens that expire after seven days). ' +
        'The server holds no token for it.',
        `It had **${level}**. ${reauthenticateCall(status.email)} asks for the same again; ` +
        'pass `access` to choose differently.',
        `**Scopes it had (${had.scopes.length}):**`,
        scopeList,
      ].join('\n'),
      refs: {
        email: status.email, tokenValid: false, hasCredential: false, needsAuthentication: true,
        previousAccess: had.access, previousStillAllowWrites: had.stillAllowWrites,
        ...(had.since ? { disconnectedAt: had.since } : {}),
      },
    };
  }
  if (!status.hasCredential) {
    return {
      text: [
        `## Account Status: ${status.email}`,
        '',
        '[ ] No stored credential — this account is registered but not authenticated. ' +
        'Its access was removed, or Google reported it revoked or expired. ' +
        'Reconnect it with manage_accounts authenticate.',
      ].join('\n'),
      refs: { email: status.email, tokenValid: false, hasCredential: false },
    };
  }

  const valid = status.tokenValid ? '[x] Token valid' : '[ ] Token invalid';
  const refresh = status.hasRefreshToken ? '[x] Has refresh token' : '[ ] No refresh token';
  // Say what this account can DO, not just which scope strings it holds — the scope list
  // below is accurate and takes a Google reference to read.
  //
  //
  // The level comes from the granted scopes, service by service, because that is what the
  // token can do and what the call-time policy enforces. An install can hold some services
  // read-only and others with full access (ADR-207). A credential that records no scopes
  // falls back to the stored level and the services stored as still able to write.
  const levels = Object.entries(status.levels ?? {});
  const writable = levels.length
    ? levels.filter(([, l]) => l === 'readwrite').map(([s]) => s)
    : (status.access === 'read' ? status.stillAllowWrites ?? [] : []);
  const readOnly = levels.length ? levels.some(([, l]) => l === 'read') : status.access === 'read';
  const level = !readOnly
    ? '[x] Full access — this account can create, edit and delete'
    : writable.length
      ? `[~] Read-only, except: **${writable.join(', ')}** — those can still be changed`
      : '[x] Read-only — this account cannot send, edit or delete';
  const perService = levels.length
    ? [`**Services:** ${levels.map(([s, l]) => `${s} (${accessWords(l)})`).join(', ')}`]
    : [];
  const scopeList = status.scopes.length > 0
    ? status.scopes.map(s => `- ${s.replace('https://www.googleapis.com/auth/', '')}`).join('\n')
    : '(no scopes)';

  return {
    text: [
      `## Account Status: ${status.email}`,
      '',
      valid,
      refresh,
      level,
      ...perService,
      `**Scopes (${status.scopeCount}):**`,
      scopeList,
    ].join('\n'),
    refs: {
      email: status.email,
      tokenValid: status.tokenValid,
      scopeCount: status.scopeCount,
      scopes: status.scopes,
      access: status.access,
      stillAllowWrites: status.stillAllowWrites ?? [],
      ...(levels.length ? { levels: status.levels } : {}),
    },
  };
}

/** Say what removing an account did: at Google, and on this machine. */
function formatRemoval(result: DisconnectResult): string {
  const google = result.revocation.revoked
    ? '- Access revoked at Google.'
    : `- Revocation at Google did not go through: ${result.revocation.reason}. ` +
      `The grant may still be active; remove this app's access at ${GOOGLE_PERMISSIONS_URL}.`;

  const cleared: string[] = [];
  if (result.removedCredential) cleared.push('stored credential');
  if (result.removedDisconnectedRecord) cleared.push('stored access level');
  if (result.removedRegistryEntry) cleared.push('account registry entry');
  cleared.push('cached access token');
  if (result.discardedScratchpads > 0) {
    cleared.push(`${result.discardedScratchpads} scratchpad${result.discardedScratchpads === 1 ? '' : 's'} holding this account's content`);
  }
  cleared.push('session context');
  if (result.workspaceFolder.status === 'deleted') cleared.push('workspace folder');

  const folder = result.workspaceFolder;
  return [
    `Account removed: ${result.email}`,
    '',
    google,
    `- Local data cleared: ${cleared.join(', ')}.`,
    ...(folder.status === 'refused'
      ? [`- Workspace folder not deleted: ${folder.reason}. Check ${folder.path} and delete it by hand.`]
      : []),
  ].join('\n');
}

/**
 * Read the requested access level, rejecting anything that is not one of the two.
 *
 * This was a cast. The server registers tools through the low-level
 * `setRequestHandler(CallToolRequestSchema, …)` path, which does NOT validate arguments
 * against `inputSchema` — the enum in tools.ts is advertisement, not enforcement. So
 * `access: 'read-only'` (a plausible thing to send, since the description says "read-only"
 * three times) fell through `|| 'readwrite'` unchanged, requested FULL scopes, produced an
 * empty stillAllowWrites, skipped the confirmation gate entirely, and wrote a credential
 * claiming read. Asking for read and silently receiving write is the one thing this
 * feature exists to prevent.
 */
function requestedAccess(params: Record<string, unknown>): AccessLevel | undefined {
  const raw = params.access;
  if (raw === undefined) return undefined;
  if (raw !== 'read' && raw !== 'readwrite') {
    throw new Error(
      `access must be 'read' or 'readwrite', got '${String(raw)}'. ` +
      `Use 'read' for an account that should only look things up.`,
    );
  }
  return raw;
}

/**
 * A comma-separated service list, lowercased. A list that names nothing is rejected
 * rather than read as "everything": asking for a narrow grant and silently getting the
 * broadest one is the failure the parameter exists to prevent.
 */
function parseServices(raw: unknown): string[] {
  if (typeof raw !== 'string') {
    throw new Error(`services must be a comma-separated string, got ${typeof raw}`);
  }
  const names = [...new Set(raw.split(',').map(s => s.trim().toLowerCase()).filter(Boolean))];
  if (names.length === 0) {
    throw new Error(`services names no service: '${raw}'. Give a comma-separated list (e.g. gmail,drive,calendar).`);
  }
  return names;
}

/** `gmail (full access), drive (read-only)`. */
function describeLevels(levels: ServiceLevels): string {
  return [...levels].map(([service, level]) => `${service} (${accessWords(level)})`).join(', ');
}

/**
 * The lines a grant change adds to its response: what it added, kept, changed and dropped,
 * and anything planned that Google did not grant, because the person unticked it on the
 * consent screen.
 */
function describeChange(plan: GrantPlan, granted: ServiceLevels, heldUnknown: boolean): string {
  const lines: string[] = [];
  if (plan.added.length) lines.push(`- Added: ${plan.added.join(', ')}`);
  if (plan.levelChanged.length) {
    lines.push(`- Changed level: ${plan.levelChanged.map(s => `${s} → ${accessWords(plan.levels.get(s)!)}`).join(', ')}`);
  }
  if (plan.kept.length) lines.push(`- Kept from this install's grant: ${plan.kept.join(', ')}`);
  if (plan.removed.length) {
    lines.push(`- Removed (replace): ${plan.removed.join(', ')}. Google's consent screen does not show removals; tell the person these services no longer work on this install.`);
  }
  if (heldUnknown) {
    lines.push(`- What this install held before is unknown, because its credential did not record it. Any service not listed above no longer works on this install.`);
  }
  const notGranted = notGrantedAsPlanned(plan, granted);
  if (notGranted.length) {
    lines.push(`- Not granted as asked: ${notGranted.join(', ')}. The person unticked it on the consent screen; it works only as listed above.`);
  }
  return lines.length ? `\n\n${lines.join('\n')}` : '';
}

/** Planned services Google granted at a lower level than planned, or not at all. */
function notGrantedAsPlanned(plan: GrantPlan, granted: ServiceLevels): string[] {
  return [...plan.levels]
    .filter(([service, level]) => !granted.has(service) || (level === 'readwrite' && granted.get(service) === 'read'))
    .map(([service]) => service);
}

/** The response text and refs for a grant change that ran. */
function grantChangeResult(
  result: AuthResult, plan: GrantPlan, heldUnknown: boolean,
  labels: { success: string; failure: string },
): { text: string; refs: Record<string, unknown> } {
  if (result.status !== 'success') {
    return {
      text: `${labels.failure}: ${result.error}`,
      refs: { status: result.status, account: result.account, email: result.account, ...planRefs(plan) },
    };
  }
  // Report what Google granted, not what was asked: the person can untick a permission.
  const granted = levelsFromScopes(result.scopes ?? []);
  return {
    text: `${labels.success} **${result.account}**: ${describeLevels(granted)}${describeChange(plan, granted, heldUnknown)}`,
    refs: {
      status: result.status, account: result.account, email: result.account, ...planRefs(plan),
      levels: Object.fromEntries(granted), notGranted: notGrantedAsPlanned(plan, granted),
    },
  };
}

/**
 * The refusal for a grant change that would have to guess what the install holds. The
 * caller can name every service it should hold with `replace: true`, which is also how
 * an unreadable credential is replaced.
 */
function unknownGrantRefusal(email: string, held: Extract<HeldGrant, { state: 'unknown' }>, operation: string): Error {
  return new Error(
    `${operation} cannot keep what this install holds for ${email}, because ${held.reason}. ` +
    `Name every service it should hold and pass replace: true, e.g. ${replaceCall(email)}`,
  );
}

/**
 * The address an account is stored under: its registry entry, else its credential file,
 * each matched without regard to case; else the address as given.
 */
async function storedAddress(given: string): Promise<string> {
  // Refused before the browser opens; the sign-in would refuse to save it anyway (#249).
  if (sharesSlug(given)) throw new Error(sharedSlugMessage(given));
  return (await findRegisteredAccount(given))?.email ?? (await storedCredentialAddress(given)) ?? given;
}

/** The parts of a plan a response carries in refs. `levels`, what Google granted, is added on success. */
function planRefs(plan: GrantPlan): Record<string, unknown> {
  return {
    services: [...plan.levels.keys()].join(','),
    plannedLevels: Object.fromEntries(plan.levels),
    added: plan.added, kept: plan.kept, removed: plan.removed, levelChanged: plan.levelChanged,
  };
}

/** The access level to ask for, and why. */
interface ResolvedAccess {
  access: AccessLevel;
  /** requested: the caller named it. stored: the account's credential or record had it. default: neither. */
  from: 'requested' | 'stored' | 'default';
}

/**
 * The access level a (re-)authentication asks for: the one the caller named; else the
 * one stored for the account, from its credential or from the record kept after Google
 * refused its token; else 'readwrite', as before ADR-202.
 *
 * Without the stored level, a read-only account whose token expired (weekly, for an
 * OAuth app in Google's Testing mode) came back with full access the first time an agent
 * re-authenticated it without naming a level (ADR-205).
 */
async function resolveAccess(params: Record<string, unknown>, email: string | undefined): Promise<ResolvedAccess> {
  const requested = requestedAccess(params);
  if (requested) return { access: requested, from: 'requested' };
  const stored = email ? await storedAccess(email) : undefined;
  if (stored) return { access: stored.access, from: 'stored' };
  return { access: 'readwrite', from: 'default' };
}

/** Says where the access level came from, when the caller did not name it. */
function accessNote(resolved: ResolvedAccess): string {
  return resolved.from === 'stored'
    ? ' — the level this account had before; pass `access` to choose differently'
    : '';
}

/**
 * Stop before the browser opens when read-only access was asked for and some services
 * cannot provide it.
 *
 * Reporting this afterwards is too late: by then the token exists carrying write
 * permissions, and taking it back means a manual trip to Google's permissions page. So
 * the first call returns this instead of authorizing anything, and the caller either
 * confirms or drops those services from the list.
 *
 * Returns null when there is nothing to warn about.
 */
function writeAccessWarning(
  stillAllowWrites: string[],
  params: Record<string, unknown>,
  retry: string,
  /**
   * Both `authenticate` and `scopes` take a `services` list, so either can be told to
   * leave a service out of it. Kept as a parameter for a caller that has no such list.
   */
  canNarrowServices: boolean,
): HandlerResponse | null {
  if (stillAllowWrites.length === 0) return null;
  if (params.confirmWriteAccess === true) return null;

  const names = stillAllowWrites.join(', ');
  return {
    text:
      `Read-only access was requested, but Google has no read-only permission for: **${names}**.\n\n` +
      `Authorizing anyway would let this account change ${stillAllowWrites.length === 1 ? 'that service' : 'those services'}, ` +
      `not just read from ${stillAllowWrites.length === 1 ? 'it' : 'them'}. Nothing has been authorized yet.\n\n` +
      `Either:\n` +
      (canNarrowServices
        ? `- Leave ${names} out of \`services\` and re-run, to keep this account read-only.\n`
        : `- Authorize with \`operation: 'scopes'\` instead, listing only the services you want read-only.\n`) +
      `- Or re-run with \`confirmWriteAccess: true\` to accept it: ${retry}\n`,
    refs: { status: 'needs-confirmation', stillAllowWrites },
  };
}

export async function handleAccounts(params: Record<string, unknown>): Promise<HandlerResponse> {
  const operation = params.operation as string;

  switch (operation) {
    case 'list': {
      process.stderr.write(`[google-workspace-mcp] accounts.list: reading accounts file\n`);
      const accounts = await listAccounts();
      process.stderr.write(`[google-workspace-mcp] accounts.list: found ${accounts.length} accounts\n`);
      if (accounts.length === 0) {
        return {
          text: 'No accounts configured.' + nextSteps('accounts', 'list_empty'),
          refs: { count: 0 },
        };
      }
      const formatted = formatAccountList(accounts);
      return {
        text: formatted.text + nextSteps('accounts', 'list'),
        refs: formatted.refs,
      };
    }

    case 'authenticate': {
      const clientId = process.env.GOOGLE_CLIENT_ID;
      const clientSecret = process.env.GOOGLE_CLIENT_SECRET;
      if (!clientId || !clientSecret) {
        throw new Error(
          'GOOGLE_CLIENT_ID and GOOGLE_CLIENT_SECRET environment variables are required. ' +
          'Create OAuth credentials at https://console.cloud.google.com/apis/credentials',
        );
      }
      const category = (params.category as string) || 'personal';
      const description = params.description as string | undefined;
      // Optional: the account being reconnected. Only used to find the access level it
      // had; which account is authorized is decided in the browser.
      if (params.email !== undefined && typeof params.email !== 'string') {
        throw new Error(`email must be a string, got ${typeof params.email}`);
      }
      const given = (params.email as string | undefined)?.trim() || undefined;
      // Credential files are named by the address as stored, so a reconnect that spells it
      // with different case must still find what this install holds.
      const email = given ? await storedAddress(given) : undefined;
      const resolved = await resolveAccess(params, email);
      const access = resolved.access;
      // Optional: the services to ask for (same format as `scopes`). Absent means every
      // service for an account this install does not hold, and, for one it holds, exactly
      // what it holds.
      const services = params.services !== undefined ? parseServices(params.services).join(',') : undefined;

      // An account this install holds, or held until Google refused its token, is a grant
      // change built the way `scopes` builds one: every service it holds is kept at the
      // scopes it holds, so reconnecting never narrows it (ADR-207). With no services named
      // it names none, so a reconnect asks for exactly what is held, or, when `access` is
      // passed, for every held service at that level.
      const held: HeldGrant = email ? await heldGrant(email) : { state: 'none' };
      if (email && held.state === 'unknown') throw unknownGrantRefusal(email, held, 'authenticate');
      if (email && held.state === 'held') {
        if (held.levels.size === 0 && !services) {
          // Google refuses a consent request that asks for nothing.
          throw new Error(
            `This install holds no service for ${email}, so there is nothing to reconnect. ` +
            `Name the services to ask for: manage_accounts {"operation":"authenticate","email":"${email}","services":"gmail,calendar"}`,
          );
        }
        const plan = planGrant({
          held: held.levels, heldScopes: held.scopes,
          named: services ? services.split(',') : requestedAccess(params) ? [...held.levels.keys()] : [],
          access: requestedAccess(params), defaultAccess: access,
        });
        const warning = writeAccessWarning(
          plan.stillAllowWrites, params,
          `manage_accounts {"operation":"authenticate","email":"${email}",${services ? `"services":"${services}",` : ''}"access":"read","confirmWriteAccess":true}`,
          true,
        );
        if (warning) return warning;
        const result = await changeGrant(clientId, clientSecret, email, plan);
        const outcome = grantChangeResult(result, plan, false, { success: 'Account re-authenticated:', failure: 'Authentication failed' });
        return {
          text: outcome.text + nextSteps('accounts', 'authenticate'),
          // The same fields the add-account path reports, so the shape does not depend on the path.
          refs: { ...outcome.refs, access, accessFrom: resolved.from, stillAllowWrites: plan.stillAllowWrites },
        };
      }

      // Check what this access level would actually grant BEFORE opening a browser.
      const warning = writeAccessWarning(
        scopesForServices(services ?? ALL_SERVICES, access).stillAllowWrites,
        params,
        `manage_accounts {"operation":"authenticate",${email ? `"email":"${email}",` : ''}${services ? `"services":"${services}",` : ''}"access":"read","confirmWriteAccess":true}`,
        true,
      );
      if (warning) return warning;

      const result = await authenticateAndAddAccount(
        clientId, clientSecret,
        category as 'personal' | 'work' | 'other',
        description,
        access,
        ...(services ? [services] : []),
      );
      const grantNote = result.stillAllowWrites?.length
        ? `\n\n> Read-only was requested. ${result.stillAllowWrites.join(', ')} had no read-only option and can still be changed by this account.`
        : '';
      // The level was chosen for `email`, but the person may have signed in as another
      // account in the browser. Say so rather than let it pass unnoticed.
      const otherAccount = result.status === 'success' && email && result.account
        && result.account.toLowerCase() !== email.toLowerCase()
        ? `\n\n> Signed in as ${result.account}, not ${email}. The access level was chosen for ${email}.`
        : '';
      const statusText = result.status === 'success'
        ? `Account authenticated: **${result.account}** (${accessWords(access)}${accessNote(resolved)})${grantNote}${otherAccount}`
        : `Authentication failed: ${result.error}`;
      return {
        text: statusText + nextSteps('accounts', 'authenticate'),
        refs: {
          status: result.status, account: result.account, email: result.account,
          access, accessFrom: resolved.from, stillAllowWrites: result.stillAllowWrites ?? [],
        },
      };
    }

    case 'remove': {
      const email = params.email as string;
      if (!email) throw new Error('email is required for remove');
      const result = await disconnectAccount(email);
      return {
        text: formatRemoval(result) + nextSteps('accounts', 'remove'),
        refs: {
          status: 'removed',
          email,
          revoked: result.revocation.revoked,
          ...(result.revocation.revoked ? {} : { revokeError: result.revocation.reason }),
          discardedScratchpads: result.discardedScratchpads,
          workspaceFolder: result.workspaceFolder.status,
          ...(result.workspaceFolder.status === 'refused' ? { workspaceFolderError: result.workspaceFolder.reason } : {}),
        },
      };
    }

    case 'status': {
      const email = params.email as string;
      if (!email) throw new Error('email is required for status');
      const status = await checkAccountStatus(email);
      const formatted = formatStatus(status);
      return {
        text: formatted.text + nextSteps('accounts', 'status', { email }),
        refs: formatted.refs,
      };
    }

    case 'refresh': {
      const email = params.email as string;
      if (!email) throw new Error('email is required for refresh');
      invalidateToken(email);
      await getAccessToken(email);
      return {
        text: `Token refreshed for ${email}` + nextSteps('accounts', 'refresh', { email }),
        refs: { status: 'refreshed', email },
      };
    }

    case 'scopes': {
      const email = params.email as string;
      if (!email) throw new Error('email is required for scopes');
      if (params.services === undefined) {
        throw new Error('services is required for scopes (comma-separated: gmail,drive,calendar,sheets,etc.)');
      }
      if (params.replace !== undefined && typeof params.replace !== 'boolean') {
        throw new Error(`replace must be true or false, got ${typeof params.replace}`);
      }
      const named = parseServices(params.services);
      const replace = params.replace === true;
      const clientId = process.env.GOOGLE_CLIENT_ID;
      const clientSecret = process.env.GOOGLE_CLIENT_SECRET;
      if (!clientId || !clientSecret) {
        throw new Error('GOOGLE_CLIENT_ID and GOOGLE_CLIENT_SECRET environment variables are required');
      }

      // Each install's token is its grant (ADR-207). The request keeps every service this
      // install holds unless the caller says replace, because Google's consent screen
      // shows only what is being added and never what is being lost.
      const account = await storedAddress(email);
      const held = await heldGrant(account);
      if (held.state === 'unknown' && !replace) throw unknownGrantRefusal(account, held, 'scopes');
      const resolved = await resolveAccess(params, account);
      const plan = planGrant({
        held: held.state === 'held' ? held.levels : new Map(),
        heldScopes: held.state === 'held' ? held.scopes : undefined,
        named, access: requestedAccess(params), defaultAccess: resolved.access, replace,
      });

      // Same gate as authenticate — say it before the browser opens, not after.
      const warning = writeAccessWarning(
        plan.stillAllowWrites,
        params,
        `manage_accounts {"operation":"scopes","email":"${account}","services":"${named.join(',')}",` +
          `${replace ? '"replace":true,' : ''}"access":"read","confirmWriteAccess":true}`,
        true,
      );
      if (warning) return warning;

      const result = await changeGrant(clientId, clientSecret, account, plan);
      const grantNote = result.status === 'success' && plan.stillAllowWrites.length
        ? `\n\n> Read-only was requested. ${plan.stillAllowWrites.join(', ')} had no read-only option and can still be changed by this account.`
        : '';
      const outcome = grantChangeResult(result, plan, held.state === 'unknown', { success: 'Scopes updated for', failure: 'Scope update failed' });
      return {
        text: outcome.text + grantNote + nextSteps('accounts', 'scopes', { email: account }),
        refs: { ...outcome.refs, replace, accessFrom: resolved.from, stillAllowWrites: plan.stillAllowWrites },
      };
    }

    case 'capabilities': {
      const policies = getActivePolicies();
      const services = Object.entries(manifest.services).map(([name, def]) => ({
        service: name,
        tool: def.tool_name,
        operations: Object.keys(def.operations),
      }));
      const workspace = checkWorkspaceStatus();

      const parts: string[] = [];

      // Version
      parts.push(`## Server Version\n\n**@aaronsb/google-workspace-mcp** v${VERSION}\n`);

      // Services
      const totalOps = services.reduce((sum, s) => sum + s.operations.length, 0);
      parts.push(`## Services (${services.length} services, ${totalOps} operations)\n`);
      for (const s of services) {
        parts.push(`**${s.tool}** (${s.operations.length}): ${s.operations.join(', ')}`);
      }

      // Safety policies
      parts.push('');
      if (policies.length > 0) {
        parts.push(`## Safety Policies (${policies.length} active)\n`);
        for (const p of policies) {
          parts.push(`- **${p.name}**: ${p.description}`);
        }
      } else {
        parts.push('## Safety Policies\n\nNo safety policies active — all operations are allowed.');
      }

      // Workspace
      parts.push('');
      parts.push('## Workspace Directory\n');
      parts.push(`**Path:** ${workspace.path}`);
      parts.push(`**Status:** ${workspace.valid ? 'valid' : 'invalid — ' + workspace.warning}`);

      return {
        text: parts.join('\n'),
        refs: {
          version: VERSION,
          totalServices: services.length,
          totalOperations: totalOps,
          activePolicies: policies.map(p => p.name),
          workspacePath: workspace.path,
          workspaceValid: workspace.valid,
        },
      };
    }

    default:
      throw new Error(`Unknown accounts operation: ${operation}`);
  }
}
