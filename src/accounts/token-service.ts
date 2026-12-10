import { readCredential, replaceCredentialWithDisconnectedRecord, type AuthorizedUserCredential } from './credentials.js';

const GOOGLE_TOKEN_URL = 'https://oauth2.googleapis.com/token';
const REFRESH_TIMEOUT_MS = 30_000; // a stalled token endpoint must not hang every tool call
const EXPIRY_BUFFER = 60_000; // refresh 1 minute before expiry

interface CachedToken {
  accessToken: string;
  expiresAt: number;
}

/** In-memory access token cache — lives for the MCP session. */
const cache = new Map<string, CachedToken>();

/** In-flight refresh promises — deduplicates concurrent requests for the same account. */
const inflight = new Map<string, Promise<string>>();

/**
 * Bumped by every invalidation. A refresh caches its token only if the account's
 * generation is the one it started under, so a refresh that lands after the account was
 * removed or invalidated does not put a token back in the cache.
 */
const generations = new Map<string, number>();

/**
 * Called when Google refuses a refresh token with invalid_grant, after the token service
 * has dropped the cached token and replaced the dead credential with a record of its
 * access level. The server installs one
 * that clears the rest of its in-memory state for the account.
 */
type RevocationHandler = (email: string) => void;
let revocationHandler: RevocationHandler | undefined;

/** Set what runs when Google reports an account's grant revoked or expired. */
export function setRevocationHandler(handler: RevocationHandler | undefined): void {
  revocationHandler = handler;
}

export class TokenRefreshError extends Error {
  constructor(
    message: string,
    public readonly email: string,
    public readonly googleError?: string,
  ) {
    super(message);
    this.name = 'TokenRefreshError';
  }
}

/**
 * Get a valid access token for an account.
 *
 * Returns from cache if >60s remaining, otherwise exchanges
 * the stored refresh token for a fresh access token.
 */
export async function getAccessToken(email: string): Promise<string> {
  const cached = cache.get(email);
  if (cached && cached.expiresAt > Date.now() + EXPIRY_BUFFER) {
    return cached.accessToken;
  }

  // Deduplicate concurrent refresh requests for the same account
  const pending = inflight.get(email);
  if (pending) return pending;

  const promise = refreshAccessToken(email);
  inflight.set(email, promise);
  try {
    return await promise;
  } finally {
    inflight.delete(email);
  }
}

async function refreshAccessToken(email: string): Promise<string> {
  const generation = generations.get(email) ?? 0;
  const credential = await readStoredCredential(email);

  let response: Response;
  try {
    response = await fetch(GOOGLE_TOKEN_URL, {
      method: 'POST',
      headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
      body: new URLSearchParams({
        client_id: credential.client_id,
        client_secret: credential.client_secret,
        refresh_token: credential.refresh_token,
        grant_type: 'refresh_token',
      }),
      signal: AbortSignal.timeout(REFRESH_TIMEOUT_MS),
    });
  } catch (err) {
    if (err instanceof Error && err.name === 'TimeoutError') {
      throw new TokenRefreshError(
        `Token refresh for ${email} timed out after ${REFRESH_TIMEOUT_MS / 1000}s; try again.`,
        email,
      );
    }
    throw err;
  }

  if (!response.ok) {
    const body = await response.json().catch(() => ({})) as Record<string, unknown>;
    const googleError = body.error as string | undefined;

    if (response.status === 400 && googleError === 'invalid_grant') {
      await forgetRevokedGrant(email, credential.refresh_token);
      throw new TokenRefreshError(
        `Google reports that access for ${email} has been revoked or has expired. ` +
        `The server deleted its stored token and cleared what it held in memory for this account; ` +
        `the account stays listed, and its access level is kept. ` +
        `Re-authenticate with manage_accounts {"operation":"authenticate","email":"${email}"}, ` +
        `which asks for the same access level again.`,
        email,
        googleError,
      );
    }

    throw new TokenRefreshError(
      `Token refresh failed for ${email} (${response.status}): ${JSON.stringify(body)}`,
      email,
      googleError,
    );
  }

  const data = await response.json() as {
    access_token: string;
    expires_in: number;
  };

  if ((generations.get(email) ?? 0) === generation) {
    cache.set(email, {
      accessToken: data.access_token,
      expiresAt: Date.now() + (data.expires_in * 1000),
    });
  }

  return data.access_token;
}

/** Read the credential, turning a missing file into an error that says what to do. */
async function readStoredCredential(email: string): Promise<AuthorizedUserCredential> {
  try {
    return await readCredential(email);
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code === 'ENOENT') {
      throw new TokenRefreshError(
        `No stored credential for ${email}: the account is not authenticated. ` +
        `Authenticate it with manage_accounts → authenticate.`,
        email,
      );
    }
    throw err;
  }
}

/**
 * Google refused the refresh token: the grant was revoked on Google's side or expired.
 * Treat it as a disconnect: drop the cached token, replace the credential that holds the
 * dead token with a record of its access level and no token, and let the server clear
 * the rest. The registry entry stays, so the account shows as needing re-authentication,
 * and re-authentication asks for the level it had.
 *
 * References:
 * - ADR-205, decision 2: invalid_grant means Google disconnected the account.
 */
async function forgetRevokedGrant(email: string, refreshToken: string): Promise<void> {
  invalidateToken(email);
  try {
    await replaceCredentialWithDisconnectedRecord(email, refreshToken);
  } catch (err) {
    // Only file-system errors reach here, and they name the path, not the contents.
    process.stderr.write(
      `[google-workspace-mcp] could not replace the revoked credential for ${email}: ` +
      `${err instanceof Error ? err.message : String(err)}\n`,
    );
  }
  try {
    revocationHandler?.(email);
  } catch (err) {
    process.stderr.write(
      `[google-workspace-mcp] clearing state for revoked account ${email} failed: ` +
      `${err instanceof Error ? err.message : String(err)}\n`,
    );
  }
}

/**
 * Evict a cached token and any refresh in flight, so the next getAccessToken reads the
 * stored credential again. A refresh already in flight still answers its own caller but
 * does not cache what it got.
 */
export function invalidateToken(email: string): void {
  cache.delete(email);
  inflight.delete(email);
  generations.set(email, (generations.get(email) ?? 0) + 1);
}

/** Prefetch tokens for all given accounts (fire-and-forget, logs errors). */
export async function warmTokenCache(emails: string[]): Promise<void> {
  const results = await Promise.allSettled(
    emails.map(email => getAccessToken(email)),
  );

  for (let i = 0; i < results.length; i++) {
    const result = results[i];
    if (result.status === 'rejected') {
      process.stderr.write(
        `[google-workspace-mcp] token warmup failed for ${emails[i]}: ${(result.reason as Error).message}\n`,
      );
    }
  }
}

/** Visible for testing — clear the entire cache. */
export function _clearCache(): void {
  cache.clear();
  inflight.clear();
  generations.clear();
}
