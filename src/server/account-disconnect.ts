/**
 * Removing an account disconnects it: the grant is revoked at Google, and every trace of
 * the account the server holds locally is cleared.
 *
 * Each piece of per-account state is cleared by the module that owns it. This file is
 * the one place that knows the full list, so a new per-account cache adds itself here.
 *
 * References:
 * - ADR-205: what removal and a revocation from Google's side clear, and in what order.
 * - ADR-206: removal deletes the account's workspace folder.
 */

import {
  hasCredential, readCredential, removeCredential, readDisconnectedRecord, removeDisconnectedRecord,
} from '../accounts/credentials.js';
import { unregisterAccount } from '../accounts/registry.js';
import { revokeToken, type RevocationResult } from '../accounts/oauth.js';
import { invalidateToken, setRevocationHandler } from '../accounts/token-service.js';
import { removeAccountWorkspace, type FolderRemoval } from '../executor/workspace.js';
import { getScratchpadManager } from './scratchpad/handler.js';
import { getSessionTracker, invalidateAccountListCache } from './session/index.js';

export interface DisconnectResult {
  email: string;
  revocation: RevocationResult;
  /** Whether accounts.json had an entry for the account. */
  removedRegistryEntry: boolean;
  /** Whether a credential file existed and was deleted. */
  removedCredential: boolean;
  /**
   * Whether the record of the access level, kept after Google refused the account's
   * token, existed and was deleted.
   */
  removedDisconnectedRecord: boolean;
  /** Scratchpads discarded because they held content from the account. */
  discardedScratchpads: number;
  /** What happened to the account's workspace folder. */
  workspaceFolder: FolderRemoval;
}

/**
 * Clear what the running server holds in memory for an account: the cached access
 * token, scratchpads holding its content (and the files their imports wrote), the
 * session tracker's counts and next event, and the cached account list. Returns how
 * many scratchpads were discarded.
 */
export function forgetAccountState(email: string): { discardedScratchpads: number } {
  invalidateToken(email);
  const discardedScratchpads = getScratchpadManager().discardByAccount(email);
  getSessionTracker().forget(email);
  invalidateAccountListCache();
  return { discardedScratchpads };
}

/**
 * Have the token service clear this state when Google refuses an account's refresh
 * token. The token service replaces the dead credential with a record of its access
 * level itself; the registry entry stays.
 */
export function installRevocationHandling(): void {
  setRevocationHandler(email => { forgetAccountState(email); });
}

/**
 * Remove an account: revoke its refresh token at Google, then delete its registry entry,
 * its credential file or the record of its access level, clear its in-memory state, and
 * delete its workspace folder.
 *
 * The local steps run whatever Google answers, so an unreachable Google or a token it
 * already considers dead never leaves data behind. The result says whether revocation
 * went through, and whether the workspace folder was deleted or refused. Throws only
 * when the server holds none of a registry entry, a credential, a record and a
 * workspace folder for the address.
 */
export async function disconnectAccount(email: string): Promise<DisconnectResult> {
  const revocation = await revokeStoredGrant(email);
  const removedRegistryEntry = await unregisterAccount(email);
  const removedCredential = await removeCredential(email);
  const removedDisconnectedRecord = await removeDisconnectedRecord(email);
  const { discardedScratchpads } = forgetAccountState(email);
  const workspaceFolder = await removeAccountWorkspace(email);

  if (!removedRegistryEntry && !removedCredential && !removedDisconnectedRecord && workspaceFolder.status === 'absent') {
    throw new Error(`Account ${email} not found`);
  }

  return {
    email, revocation, removedRegistryEntry, removedCredential, removedDisconnectedRecord, discardedScratchpads,
    workspaceFolder,
  };
}

async function revokeStoredGrant(email: string): Promise<RevocationResult> {
  if (!await hasCredential(email)) {
    if (await readDisconnectedRecord(email)) {
      return { revoked: false, reason: 'Google had already refused this account\'s token, so there was none left to revoke' };
    }
    return { revoked: false, reason: 'the server held no credential for this account' };
  }
  let refreshToken: string;
  try {
    refreshToken = (await readCredential(email)).refresh_token;
  } catch {
    // The parse error is not passed on: JSON.parse quotes the text it choked on, and
    // that text is the credential.
    return { revoked: false, reason: 'the stored credential could not be read' };
  }
  return revokeToken(refreshToken);
}
