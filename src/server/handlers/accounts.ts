import { listAccounts, authenticateAndAddAccount, type ListedAccount } from '../../accounts/registry.js';
import { checkAccountStatus, reauthWithServices, storedAccess, type AccountStatus } from '../../accounts/auth.js';
import { scopesForServices, ALL_SERVICES, GOOGLE_PERMISSIONS_URL, type AccessLevel } from '../../accounts/oauth.js';
import { getAccessToken, invalidateToken } from '../../accounts/token-service.js';
import { disconnectAccount, type DisconnectResult } from '../account-disconnect.js';
import { nextSteps } from '../formatting/next-steps.js';
import { getActivePolicies } from '../../factory/safety.js';
import { manifest } from '../../factory/registry.js';
import { checkWorkspaceStatus } from '../../executor/workspace.js';
import { VERSION } from '../../version.js';
import type { HandlerResponse } from '../handler.js';

/** 'read-only' or 'full access', as said to a person. */
function accessWords(access: AccessLevel): string {
  return access === 'read' ? 'read-only' : 'full access';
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
      auth = ` — needs re-authentication: Google refused its token (it had ${accessWords(a.disconnected.access)}); ` +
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
    const level = had.access === 'read'
      ? (had.stillAllowWrites.length
        ? `read-only, except ${had.stillAllowWrites.join(', ')}, which had no read-only option`
        : 'read-only')
      : 'full access';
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
  // `access` is the level ASKED FOR. An account confirmed through confirmWriteAccess is
  // stored as 'read' while holding write scopes for the services that had no read-only
  // option, so the declared level alone would assert something false. The services that
  // stayed writable are stored with it and named here.
  const stillWritable = status.stillAllowWrites ?? [];
  const level = status.access === 'read'
    ? (stillWritable.length
      ? `[~] Read-only, except: **${stillWritable.join(', ')}** — those have no read-only option and can still be changed`
      : '[x] Read-only — this account cannot send, edit or delete')
    : '[x] Full access — this account can create, edit and delete';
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
      const email = (params.email as string | undefined)?.trim() || undefined;
      const resolved = await resolveAccess(params, email);
      const access = resolved.access;
      // Optional: narrow the first grant to named services (same format as `scopes`).
      // Absent means every service, exactly as before — the argument is only passed
      // through when a caller actually supplied it. A supplied value that names nothing
      // is rejected rather than read as "everything": asking to narrow and silently
      // getting the broadest grant is the failure this parameter exists to prevent.
      let services: string | undefined;
      if (params.services !== undefined) {
        if (typeof params.services !== 'string') {
          throw new Error(`services must be a comma-separated string, got ${typeof params.services}`);
        }
        const names = params.services.split(',').map(s => s.trim().toLowerCase()).filter(Boolean);
        if (names.length === 0) {
          throw new Error(
            `services names no service: '${params.services}'. ` +
            `Give a comma-separated list (e.g. gmail,drive,calendar) or omit it for every service.`,
          );
        }
        services = names.join(',');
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
      const services = params.services as string;
      if (!email) throw new Error('email is required for scopes');
      if (!services) throw new Error('services is required for scopes (comma-separated: gmail,drive,calendar,sheets,etc.)');
      const clientId = process.env.GOOGLE_CLIENT_ID;
      const clientSecret = process.env.GOOGLE_CLIENT_SECRET;
      if (!clientId || !clientSecret) {
        throw new Error('GOOGLE_CLIENT_ID and GOOGLE_CLIENT_SECRET environment variables are required');
      }
      const resolved = await resolveAccess(params, email);
      const access = resolved.access;

      // Same gate as authenticate — say it before the browser opens, not after.
      const warning = writeAccessWarning(
        scopesForServices(services, access).stillAllowWrites,
        params,
        `manage_accounts {"operation":"scopes","email":"${email}","services":"${services}","access":"read","confirmWriteAccess":true}`,
        true,
      );
      if (warning) return warning;

      const result = await reauthWithServices(clientId, clientSecret, services, access);
      const grantNote = result.stillAllowWrites?.length
        ? `\n\n> Read-only was requested. ${result.stillAllowWrites.join(', ')} had no read-only option and can still be changed by this account.`
        : '';
      const statusText = result.status === 'success'
        ? `Scopes updated for **${result.account}**: ${services} (${accessWords(access)}${accessNote(resolved)})${grantNote}`
        : `Scope update failed: ${result.error}`;
      return {
        text: statusText + nextSteps('accounts', 'scopes', { email }),
        refs: {
          status: result.status, email: result.account, services,
          access, accessFrom: resolved.from, stillAllowWrites: result.stillAllowWrites ?? [],
        },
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
