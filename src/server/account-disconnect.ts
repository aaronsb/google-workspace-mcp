/**
 * Removing an account disconnects it: the grant is revoked at Google, and every trace of
 * the account the server holds locally is cleared.
 *
 * Each piece of per-account state is cleared by the module that owns it. This file is
 * the one place that knows the full list, so a new per-account cache adds itself here.
 *
 * References:
 * - ADR-204: what removal and a revocation from Google's side clear, and in what order.
 */

import { hasCredential, readCredential, removeCredential } from '../accounts/credentials.js';
import { unregisterAccount } from '../accounts/registry.js';
import { revokeToken, type RevocationResult } from '../accounts/oauth.js';
import { invalidateToken, setRevocationHandler } from '../accounts/token-service.js';
import { getScratchpadManager } from './scratchpad/handler.js';
import { getSessionTracker, invalidateAccountListCache } from './session/index.js';

export interface DisconnectResult {
  email: string;
  revocation: RevocationResult;
  /** Whether accounts.json had an entry for the account. */
  removedRegistryEntry: boolean;
  /** Whether a credential file existed and was deleted. */
  removedCredential: boolean;
  /** Scratchpads discarded because their live binding named the account. */
  discardedScratchpads: number;
}

/**
 * Clear what the running server holds in memory for an account: the cached access
 * token, scratchpads bound to it, the session tracker's counts and next event, and the
 * cached account list. Returns how many scratchpads were discarded.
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
 * token. The token service deletes the dead credential itself; the registry entry stays.
 */
export function installRevocationHandling(): void {
  setRevocationHandler(email => { forgetAccountState(email); });
}

/**
 * Remove an account: revoke its refresh token at Google, then delete its registry entry
 * and credential file and clear its in-memory state.
 *
 * The local steps run whatever Google answers, so an unreachable Google or a token it
 * already considers dead never leaves data behind. The result says whether revocation
 * went through. Throws only when the server holds neither a registry entry nor a
 * credential for the address.
 */
export async function disconnectAccount(email: string): Promise<DisconnectResult> {
  const revocation = await revokeStoredGrant(email);
  const removedRegistryEntry = await unregisterAccount(email);
  const removedCredential = await removeCredential(email);
  const { discardedScratchpads } = forgetAccountState(email);

  if (!removedRegistryEntry && !removedCredential) {
    throw new Error(`Account ${email} not found`);
  }

  return { email, revocation, removedRegistryEntry, removedCredential, discardedScratchpads };
}

async function revokeStoredGrant(email: string): Promise<RevocationResult> {
  if (!await hasCredential(email)) {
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
