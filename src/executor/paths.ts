import * as path from 'node:path';
import * as os from 'node:os';

const APP_NAME = 'google-workspace-mcp';

export function configDir(): string {
  const base = process.env.XDG_CONFIG_HOME || path.join(os.homedir(), '.config');
  return path.join(base, APP_NAME);
}

export function dataDir(): string {
  const base = process.env.XDG_DATA_HOME || path.join(os.homedir(), '.local', 'share');
  return path.join(base, APP_NAME);
}

export function credentialsDir(): string {
  return path.join(dataDir(), 'credentials');
}

/**
 * Whether `email` would get the same slug as another address. emailToSlug drops `/` and
 * `\` and spells `@` and `.` as `_at_` and `_dot_`, so an address that holds any of those
 * shares its slug with another one: `a_dot_b@x.com` and `a.b@x.com` both make
 * `a_dot_b_at_x_dot_com`. Credential files and workspace folders are named by the slug, so
 * such an address is refused rather than given another account's file (#249). Case is
 * ignored, as case-insensitive file systems ignore it.
 */
export function sharesSlug(email: string): boolean {
  return /[/\\]|_at_|_dot_/iu.test(email);
}

/** Why `email` cannot be held, said to the person: its credential file would collide. */
export function sharedSlugMessage(email: string): string {
  return `${email} contains "_at_", "_dot_", "/" or "\\", so its credential file would have the same name as ` +
    `another address's (a_dot_b@x.com and a.b@x.com both become a_dot_b_at_x_dot_com), and this server cannot hold that account.`;
}

export function emailToSlug(email: string): string {
  // Strip path separators to prevent traversal, then preserve uniqueness
  const safe = email.replace(/[/\\]/g, '');
  return safe.replace(/@/g, '_at_').replace(/\./g, '_dot_');
}

export function credentialPath(email: string): string {
  return path.join(credentialsDir(), `${emailToSlug(email)}.json`);
}

/**
 * Where an account's access level is kept after Google refused its refresh token
 * (ADR-205). A separate file, not a marker inside the credential, so that nothing that
 * reads a credential can mistake it for one: to every such reader the account simply has
 * no credential.
 */
export function disconnectedRecordPath(email: string): string {
  return path.join(credentialsDir(), 'disconnected', `${emailToSlug(email)}.json`);
}

export function accountsFilePath(): string {
  return path.join(configDir(), 'accounts.json');
}
