import * as fs from 'node:fs/promises';
import * as path from 'node:path';
import { credentialPath, credentialsDir } from '../executor/paths.js';

export interface AuthorizedUserCredential {
  type: 'authorized_user';
  client_id: string;
  client_secret: string;
  refresh_token: string;
  /**
   * The scopes Google actually GRANTED. Can be fewer than were requested: the consent
   * screen lets the user untick individual permissions before approving.
   */
  scopes?: string[];
  /**
   * What this account was authorized for (ADR-202).
   *
   * ABSENT means read/write. Every credential written before ADR-202 lacks the field and
   * carries read/write scopes, so absence and 'readwrite' are the same claim — reading it
   * as 'read' would lock existing accounts out of operations their tokens permit.
   */
  access?: 'read' | 'readwrite';
  /**
   * Services that were asked for as read-only and can still write, because Google offers
   * no read-only scope for them and the caller confirmed anyway.
   *
   * Stored because `access` alone would misdescribe such an account: it says 'read' while
   * the token can change these services.
   */
  stillAllowWrites?: string[];
}

export async function hasCredential(email: string): Promise<boolean> {
  try {
    await fs.access(credentialPath(email));
    return true;
  } catch {
    return false;
  }
}

export async function saveCredential(email: string, credential: AuthorizedUserCredential): Promise<string> {
  if (credential?.type !== 'authorized_user') {
    throw new Error('Credential must have type "authorized_user"');
  }

  const filePath = credentialPath(email);
  await fs.mkdir(path.dirname(filePath), { recursive: true, mode: 0o700 });
  await fs.writeFile(filePath, JSON.stringify(credential, null, 2), { mode: 0o600 });

  return filePath;
}

export async function readCredential(email: string): Promise<AuthorizedUserCredential> {
  const filePath = credentialPath(email);
  const content = await fs.readFile(filePath, 'utf-8');
  const parsed = JSON.parse(content) as Record<string, unknown>;

  if (parsed.type !== 'authorized_user') {
    throw new Error(`Invalid credential for ${email}: expected type "authorized_user", got "${parsed.type}"`);
  }
  if (!parsed.refresh_token || typeof parsed.refresh_token !== 'string') {
    throw new Error(`Invalid credential for ${email}: missing or invalid refresh_token`);
  }
  if (!parsed.client_id || !parsed.client_secret) {
    throw new Error(`Invalid credential for ${email}: missing client_id or client_secret`);
  }

  return parsed as unknown as AuthorizedUserCredential;
}

/** Delete the credential file. Returns false when there was none to delete. */
export async function removeCredential(email: string): Promise<boolean> {
  try {
    await fs.unlink(credentialPath(email));
    return true;
  } catch (err: unknown) {
    if ((err as NodeJS.ErrnoException).code !== 'ENOENT') throw err;
    return false;
  }
}

/**
 * Delete the credential file only while it still holds this refresh token. Returns
 * whether it was deleted.
 *
 * For a token Google has refused: a re-authentication that finished in the meantime
 * wrote a new token to the same file, and that one must survive.
 */
export async function removeCredentialIfRefreshToken(email: string, refreshToken: string): Promise<boolean> {
  let current: AuthorizedUserCredential;
  try {
    current = await readCredential(email);
  } catch {
    return false;
  }
  if (current.refresh_token !== refreshToken) return false;
  return removeCredential(email);
}

export async function listCredentials(): Promise<string[]> {
  try {
    const dir = credentialsDir();
    const files = await fs.readdir(dir);
    return files
      .filter(f => f.endsWith('.json'))
      .map(f => f.replace(/\.json$/, ''));
  } catch {
    return [];
  }
}
