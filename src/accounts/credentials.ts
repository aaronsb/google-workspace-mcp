import * as fs from 'node:fs/promises';
import * as path from 'node:path';
import { credentialPath, credentialsDir, disconnectedRecordPath } from '../executor/paths.js';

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

/**
 * What is left of an account's credential once Google has refused its refresh token: the
 * access level it was authorized for and what it was granted, and nothing that grants
 * access. No refresh token, no client secret, no client id (ADR-205).
 *
 * Kept because the credential is the only record of the level a person chose (ADR-202).
 * An OAuth app in Google's Testing mode gets refresh tokens that expire after seven days,
 * so without this record a read-only account would come back from its weekly
 * re-authentication with full access, because nothing remembered otherwise.
 *
 * It lives in its own file (disconnectedRecordPath), so a reader of the credential never
 * sees it: to `hasCredential`, `readCredential`, the token service and the access policy
 * the account has no credential, and they say so as they always have.
 */
export interface DisconnectedRecord {
  type: 'disconnected';
  /** The level the credential held. A credential with no `access` field is recorded as 'readwrite'. */
  access: 'read' | 'readwrite';
  /** As on the credential: services asked for read-only that could still write. */
  stillAllowWrites: string[];
  /** The scopes Google had granted, for `status` to show. They grant nothing now. */
  scopes: string[];
  /** When Google refused the token (ISO 8601). */
  disconnectedAt: string;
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

/**
 * Say why a credential could not be read, without repeating the error's message.
 *
 * The message can carry the file's own text: V8's JSON.parse errors quote a snippet of
 * the input, which in a credential file is part of a refresh token or client secret, and
 * a filesystem error names the file's path. stderr often ends up in an MCP client's log
 * file, and a tool response goes to the model, so this names only the kind of failure
 * (#243).
 */
export function describeReadFailure(err: unknown): string {
  if (err instanceof SyntaxError) return 'the credential file is not valid JSON';
  const code = (err as { code?: unknown } | null)?.code;
  if (typeof code === 'string') return code;
  return err instanceof Error ? err.name : 'unknown error';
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

/**
 * Replace the credential with a DisconnectedRecord, only while it still holds this
 * refresh token. Returns whether it did.
 *
 * For a token Google has refused: a re-authentication that finished in the meantime
 * wrote a new token to the same file, and that one must survive.
 *
 * The record is built field by field from the credential, never copied from it, so the
 * refresh token and the client secret cannot ride along. It is written before the
 * credential is deleted: a failure in between leaves the dead credential in place, which
 * the next refresh refuses again, and while both exist the credential is what counts.
 */
export async function replaceCredentialWithDisconnectedRecord(
  email: string,
  refreshToken: string,
  now: Date = new Date(),
): Promise<boolean> {
  let current: AuthorizedUserCredential;
  try {
    current = await readCredential(email);
  } catch {
    // Unreadable or already gone. The error is not passed on: a JSON parse error quotes
    // the text it choked on, and that text is the credential.
    return false;
  }
  if (current.refresh_token !== refreshToken) return false;

  const record: DisconnectedRecord = {
    type: 'disconnected',
    // Absent means read/write — see AuthorizedUserCredential.access.
    access: current.access === 'read' ? 'read' : 'readwrite',
    stillAllowWrites: stringArray(current.stillAllowWrites),
    scopes: stringArray(current.scopes),
    disconnectedAt: now.toISOString(),
  };
  const filePath = disconnectedRecordPath(email);
  await fs.mkdir(path.dirname(filePath), { recursive: true, mode: 0o700 });
  await fs.writeFile(filePath, JSON.stringify(record, null, 2), { mode: 0o600 });

  return removeCredentialIfRefreshToken(email, refreshToken);
}

/**
 * Read an account's DisconnectedRecord. Undefined when there is none, or when the file
 * is not one: an unreadable record means the level is unknown, not that it was 'read'.
 */
export async function readDisconnectedRecord(email: string): Promise<DisconnectedRecord | undefined> {
  let parsed: Record<string, unknown>;
  try {
    parsed = JSON.parse(await fs.readFile(disconnectedRecordPath(email), 'utf-8')) as Record<string, unknown>;
  } catch {
    return undefined;
  }
  if (parsed?.type !== 'disconnected') return undefined;
  if (parsed.access !== 'read' && parsed.access !== 'readwrite') return undefined;
  // Rebuilt rather than returned as parsed, so a hand-edited file that grew a token
  // still hands nobody one.
  return {
    type: 'disconnected',
    access: parsed.access,
    stillAllowWrites: stringArray(parsed.stillAllowWrites),
    scopes: stringArray(parsed.scopes),
    disconnectedAt: typeof parsed.disconnectedAt === 'string' ? parsed.disconnectedAt : '',
  };
}

/** Delete the DisconnectedRecord. Returns false when there was none to delete. */
export async function removeDisconnectedRecord(email: string): Promise<boolean> {
  try {
    await fs.unlink(disconnectedRecordPath(email));
    return true;
  } catch (err: unknown) {
    if ((err as NodeJS.ErrnoException).code !== 'ENOENT') throw err;
    return false;
  }
}

function stringArray(value: unknown): string[] {
  return Array.isArray(value) ? value.filter((v): v is string => typeof v === 'string') : [];
}

/** The file names (without .json) of the records kept for accounts Google refused. */
export async function listDisconnectedRecords(): Promise<string[]> {
  try {
    const files = await fs.readdir(path.dirname(disconnectedRecordPath('x@x')));
    return files.filter(f => f.endsWith('.json')).map(f => f.replace(/\.json$/, ''));
  } catch {
    return [];
  }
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
