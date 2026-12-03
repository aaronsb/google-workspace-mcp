/**
 * Workspace directory — safe sandbox for file I/O operations.
 *
 * All file operations (Drive upload/download, Docs export, Sheets CSV export)
 * are jailed to this directory. Prevents agents from accidentally operating on
 * home directories, document folders, or Google Drive mount points.
 *
 * Inside the root, each registered account has its own folder named by the slug its
 * credential file uses, from the address as the registry spells it. Everything the
 * server writes for an account goes there, a read by name looks there first, and
 * removing the account deletes the folder. Files that earlier
 * releases wrote at the root stay there ("legacy" files): a read may fall back to one,
 * but never to another account's folder.
 *
 * References:
 * - ADR-206: the per-account layout, modes, the reader fallback and removal.
 */

import { statSync, type Stats } from 'node:fs';
import * as fs from 'node:fs/promises';
import * as path from 'node:path';
import { dataDir, emailToSlug } from './paths.js';
import { findRegisteredAccount } from '../accounts/registry.js';

/** Folders the server creates are readable by their owner only. */
const PRIVATE_DIR_MODE = 0o700;

const DEFAULT_WORKSPACE = path.join(dataDir(), 'workspace');

/** Paths that must never be used as the workspace root. */
const FORBIDDEN_PATHS = [
  // Home directory itself
  () => process.env.HOME ?? '',
  () => process.env.USERPROFILE ?? '',
  // Common document directories (only when HOME/USERPROFILE is set)
  () => process.env.HOME ? path.join(process.env.HOME, 'Documents') : '',
  () => process.env.HOME ? path.join(process.env.HOME, 'Desktop') : '',
  () => process.env.HOME ? path.join(process.env.HOME, 'Downloads') : '',
  // Windows equivalents
  () => process.env.USERPROFILE ? path.join(process.env.USERPROFILE, 'Documents') : '',
  () => process.env.USERPROFILE ? path.join(process.env.USERPROFILE, 'Desktop') : '',
  () => process.env.USERPROFILE ? path.join(process.env.USERPROFILE, 'Downloads') : '',
];

/** Path substrings that indicate a Google Drive mount. */
const GDRIVE_PATTERNS = [
  'google-drive',
  'Google Drive',
  'GoogleDrive',
  'gdrive',
  'My Drive',
];

/** Validate and return the workspace directory path. */
export function getWorkspaceDir(): string {
  const configured = process.env.WORKSPACE_DIR;
  // Ignore unresolved mcpb template variables (e.g. "${user_config.workspace_dir}")
  if (configured && !configured.includes('${')) {
    return configured;
  }
  return DEFAULT_WORKSPACE;
}

/**
 * Validate workspace dir is safe. Throws if it IS a protected directory.
 * Being a subdirectory OF a protected directory is fine (e.g. ~/Documents/mcp-workspace/).
 */
export function validateWorkspaceDir(dir: string): void {
  const resolved = path.resolve(dir);

  // Must not BE a protected directory (subdirectories are OK)
  for (const getForbidden of FORBIDDEN_PATHS) {
    const forbidden = getForbidden();
    if (forbidden && path.resolve(forbidden) === resolved) {
      throw new Error(
        `Workspace directory cannot be ${resolved} itself — ` +
        `use a subdirectory like ${resolved}/mcp-workspace or ${DEFAULT_WORKSPACE}`,
      );
    }
  }

  // Check for Google Drive mount points
  for (const pattern of GDRIVE_PATTERNS) {
    if (resolved.toLowerCase().includes(pattern.toLowerCase())) {
      throw new Error(
        `Workspace directory cannot be inside a Google Drive mount (${resolved}) — ` +
        `this could cause sync conflicts and data loss`,
      );
    }
  }

  // Must not be the filesystem root
  if (resolved === '/' || resolved === 'C:\\') {
    throw new Error('Workspace directory cannot be the filesystem root');
  }
}

export interface WorkspaceStatus {
  path: string;
  valid: boolean;
  warning?: string;
}

/** Check workspace directory status without crashing. */
export function checkWorkspaceStatus(): WorkspaceStatus {
  const dir = getWorkspaceDir();
  try {
    validateWorkspaceDir(dir);
    return { path: dir, valid: true };
  } catch (err) {
    return {
      path: dir,
      valid: false,
      warning: (err as Error).message,
    };
  }
}

/** Ensure the workspace directory exists and is validated. Returns status instead of throwing. */
export async function ensureWorkspaceDir(): Promise<WorkspaceStatus> {
  const status = checkWorkspaceStatus();
  if (status.valid) {
    // A root that already exists keeps its mode: it may be a folder the user chose and
    // shares on purpose. workspaceRootExposure reports one that others can read.
    await fs.mkdir(status.path, { recursive: true, mode: PRIVATE_DIR_MODE });
  }
  return status;
}

/**
 * Sanitize a single filename segment (no path separators).
 * Strips null bytes, control characters, path separators, and other dangerous chars.
 */
export function sanitizeFilename(filename: string): string {
  return filename
    // Remove null bytes and control characters
    // eslint-disable-next-line no-control-regex
    .replace(/[\x00-\x1f\x7f]/g, '')
    // Remove path separators (prevent directory traversal via filename)
    .replace(/[/\\]/g, '_')
    // Remove other potentially dangerous characters
    .replace(/[<>:"|?*]/g, '_')
    // Collapse multiple underscores
    .replace(/_+/g, '_')
    // Remove leading dots (hidden files) and trailing dots/spaces (Windows)
    .replace(/^\.+/, '')
    .replace(/[. ]+$/, '')
    // Fallback if nothing remains
    || 'unnamed';
}

/**
 * Sanitize a path that may contain directory separators.
 * Each segment is sanitized individually; empty and traversal segments are rejected.
 */
export function sanitizePath(inputPath: string): string {
  // Normalize separators to forward slash, then split
  const segments = inputPath.replace(/\\/g, '/').split('/').filter(Boolean);

  if (segments.length === 0) return 'unnamed';

  const sanitized = segments.map(segment => {
    // Reject traversal segments before sanitization
    if (segment === '..' || segment === '.') {
      throw new Error(`Path traversal segment rejected: "${segment}"`);
    }
    return sanitizeFilename(segment);
  });

  return sanitized.join(path.sep);
}

/** Whether `p` is `dir` or lies under it. Both must be absolute and normalized. */
function isInside(p: string, dir: string): boolean {
  return p === dir || p.startsWith(dir + path.sep);
}

function errorCode(err: unknown): string | undefined {
  return (err as NodeJS.ErrnoException).code;
}

/**
 * Resolve a file path at the workspace ROOT, sanitizing each segment and refusing
 * traversal. Only legacy files live at the root now; account files are resolved by
 * resolveAccountPath.
 */
export function resolveWorkspacePath(filename: string): string {
  const dir = path.resolve(getWorkspaceDir());
  const resolved = path.resolve(dir, sanitizePath(filename));
  if (!isInside(resolved, dir)) {
    throw new Error(
      `Path traversal detected: "${filename}" resolves outside workspace directory`,
    );
  }
  return resolved;
}

/**
 * The real path of `p`, allowing its tail not to exist yet: the nearest ancestor that
 * exists is resolved and the missing segments are appended. A missing segment that is a
 * broken symlink is refused, because writing through it would create the link's target
 * wherever it points.
 */
async function realpathAllowMissing(p: string): Promise<string> {
  const missing: string[] = [];
  let current = path.resolve(p);
  for (;;) {
    try {
      const real = await fs.realpath(current);
      return path.join(real, ...missing.reverse());
    } catch (err) {
      const code = errorCode(err);
      if (code !== 'ENOENT' && code !== 'ENOTDIR') throw err;
      const isLink = await fs.lstat(current).then(s => s.isSymbolicLink(), () => false);
      if (isLink) {
        throw new Error(`Symlink escape detected: "${p}" passes through a broken symlink`);
      }
      const parent = path.dirname(current);
      if (parent === current) return path.resolve(p);
      missing.push(path.basename(current));
      current = parent;
    }
  }
}

/**
 * Where `base` (the root or a folder under it) is once the ROOT's symlinks are resolved,
 * without resolving the base's own: an account folder replaced by a symlink to another
 * account's folder must not count as the first account's folder.
 */
async function realBase(base: string): Promise<string> {
  const root = path.resolve(getWorkspaceDir());
  const resolvedBase = path.resolve(base);
  if (!isInside(resolvedBase, root)) {
    throw new Error(`"${base}" is outside the workspace directory`);
  }
  const realRoot = await realpathAllowMissing(root);
  const rel = path.relative(root, resolvedBase);
  return rel ? path.join(realRoot, rel) : realRoot;
}

/**
 * Verify a path is safe to read or write after symlink resolution: its real path, or
 * the real path of its nearest existing ancestor when it does not exist yet, lies under
 * `base`. `base` defaults to the workspace root; pass an account's folder to hold the
 * path to that account. Call it before any fs operation on a workspace path.
 */
export async function verifyPathSafety(filePath: string, base: string = getWorkspaceDir()): Promise<void> {
  const expected = await realBase(base);
  const real = await realpathAllowMissing(filePath);
  if (!isInside(real, expected)) {
    const where = path.resolve(base) === path.resolve(getWorkspaceDir()) ? 'workspace' : 'its workspace folder';
    throw new Error(`Symlink escape detected: "${filePath}" resolves to "${real}" outside ${where}`);
  }
}

// ── Per-account folders ─────────────────────────────────────

/**
 * Whether a name directly under the root has the shape of an account folder: the slug
 * emailToSlug makes from an address, `<local>_at_<domain>` with the domain's dots spelled
 * `_dot_`. Anything of that shape is treated as an account's folder and never as a
 * legacy file, whether or not an account by that name is registered.
 *
 * The match ignores case. On a case-insensitive file system (WSL's /mnt/c, exFAT, SMB,
 * ext4 with casefold) `BOB_AT_X_DOT_COM` opens Bob's folder, and Linux realpath keeps
 * the case it was given, so the name itself has to be recognised; nothing downstream
 * normalises it.
 */
export function isAccountFolderName(name: string): boolean {
  return /^[^/\\]+_at_[^/\\]*_dot_[^/\\]+$/iu.test(name);
}

/**
 * The folder name for an account: the slug its credential file is named by. An address
 * holding `/` or `\` (which emailToSlug drops), `_at_` or `_dot_` (which the slug spells
 * `@` and `.` with) is refused, because another address would get the same folder:
 * `a_dot_b@x.com` and `a.b@x.com` both make `a_dot_b_at_x_dot_com`. Case is ignored, as
 * the folder match ignores it.
 */
export function accountSlug(account: string): string {
  if (/[/\\]|_at_|_dot_/iu.test(account)) {
    throw new Error(`"${account}" would share its workspace folder with another address`);
  }
  const slug = emailToSlug(account);
  if (!account.includes('@') || !isAccountFolderName(slug) || sanitizeFilename(slug) !== slug) {
    throw new Error(`"${account}" is not an account address`);
  }
  return slug;
}

/**
 * The registered spelling of an address a workspace operation names. A folder exists
 * only for a registered account, named from the address as the registry holds it, so
 * removing the account always finds it: `Bob@X.com` resolves to a registered
 * `bob@x.com`, and an address no account is registered under is refused.
 */
export async function registeredAccount(email: string): Promise<string> {
  const account = await findRegisteredAccount(email);
  if (!account) {
    throw new Error(
      `${email} is not a registered account: workspace files are kept only for registered accounts. ` +
      'manage_accounts list shows them.',
    );
  }
  accountSlug(account.email);
  return account.email;
}

/** The account's folder, `<workspace root>/<slug>`. The one place it is worked out. */
export function accountWorkspaceDir(account: string): string {
  return path.join(path.resolve(getWorkspaceDir()), accountSlug(account));
}

/**
 * Resolve a workspace name for an account: sanitized, traversal refused, and joined
 * under the account's folder. Every writer and reader resolves names through this.
 */
export function resolveAccountPath(account: string, filename: string): string {
  const dir = accountWorkspaceDir(account);
  const resolved = path.resolve(dir, sanitizePath(filename));
  if (!isInside(resolved, dir) || resolved === dir) {
    throw new Error(`Path traversal detected: "${filename}" resolves outside the account's workspace folder`);
  }
  return resolved;
}

/**
 * Make sure the workspace root and the account's folder exist, and that the folder is a
 * real directory rather than a symlink. Returns the folder. Every folder the server
 * creates is created here, so this is where an account that is not registered, or not
 * spelled as the registry holds it, is refused: its folder would outlive the account's
 * removal. Callers that take an address without authenticating it resolve it with
 * registeredAccount first.
 */
export async function ensureAccountWorkspace(account: string): Promise<string> {
  const registered = await registeredAccount(account);
  if (registered !== account) {
    throw new Error(`${account} is registered as ${registered}: use that spelling`);
  }
  const status = await ensureWorkspaceDir();
  if (!status.valid) throw new Error(`Workspace directory invalid: ${status.warning}`);
  const dir = accountWorkspaceDir(account);
  try {
    await fs.mkdir(dir, { mode: PRIVATE_DIR_MODE });
  } catch (err) {
    if (errorCode(err) !== 'EEXIST') throw err;
  }
  const stat = await fs.lstat(dir);
  if (stat.isSymbolicLink() || !stat.isDirectory()) {
    throw new Error(`The workspace folder for ${account} is not a plain directory: ${dir}`);
  }
  return dir;
}

/**
 * Prepare to write `filename` for an account: create the folders, check the path stays
 * in the account's folder after symlinks resolve, and create its parent directories.
 * Returns the absolute path to write.
 */
export async function prepareAccountWrite(account: string, filename: string): Promise<string> {
  const dir = await ensureAccountWorkspace(account);
  const target = resolveAccountPath(account, filename);
  await verifyPathSafety(target, dir);
  await fs.mkdir(path.dirname(target), { recursive: true, mode: PRIVATE_DIR_MODE });
  return target;
}

/** A path to read, and whether it is a root file from before per-account folders. */
export interface WorkspaceRead {
  path: string;
  legacy: boolean;
}

async function lexists(p: string): Promise<boolean> {
  return fs.lstat(p).then(() => true, () => false);
}

/**
 * Resolve a name an account reads: its own folder first and, when the name is not
 * there, a legacy file of that name at the root. Another account's folder is never
 * reached: names cannot climb out, and both candidates are checked after symlinks
 * resolve. A name found in neither place throws a sentence saying where it looked,
 * with no absolute path in it.
 */
export async function resolveAccountRead(account: string, filename: string): Promise<WorkspaceRead> {
  const own = resolveAccountPath(account, filename);
  const dir = accountWorkspaceDir(account);
  if (!await lexists(own)) {
    const legacy = legacyCandidate(filename);
    if (legacy && await lexists(legacy)) {
      await verifyLegacyPath(legacy);
      return { path: legacy, legacy: true };
    }
    // A name through a symlink out of the folder is refused as such, whether or not
    // its target exists, so the refusal says nothing about another folder's files.
    await verifyPathSafety(own, dir);
    throw noSuchFile(account, filename, legacy !== undefined);
  }
  await verifyPathSafety(own, dir);
  return { path: own, legacy: false };
}

/** Where a legacy file of this name would be, or undefined when the name cannot be one. */
function legacyCandidate(filename: string): string | undefined {
  try {
    return resolveLegacyPath(filename);
  } catch {
    return undefined;
  }
}

/** A name as the workspace holds it, for a message: sanitized, with forward slashes. */
function displayName(filename: string): string {
  return sanitizePath(filename).split(path.sep).join('/');
}

/**
 * The error for a name an account's folder does not hold. `rootToo` says the read also
 * looked for a file of that name from before per-account folders. An absolute name is
 * read as a name inside the folder, so quoting it back would mislead; the message says
 * names are relative instead, and carries no path.
 */
export function noSuchFile(account: string, filename: string, rootToo: boolean): Error {
  const list = `manage_workspace list with email ${account} shows the files there.`;
  if (/^([/\\]|[A-Za-z]:)/.test(filename)) {
    return new Error(
      `No file at that path in the workspace folder of ${account}: workspace names are relative ` +
      `to the account's folder (e.g. "reports/q1.pdf"), not absolute paths. ${list}`,
    );
  }
  return new Error(
    `No file named "${displayName(filename)}" in the workspace folder of ${account}` +
    (rootToo ? ', nor among the files from before per-account folders' : '') + `. ${list}`,
  );
}

/**
 * Check an already-resolved absolute path (a scratchpad attachment, an absolute upload
 * path) is one the account may read: inside its own folder, or a legacy root file.
 */
export async function verifyAccountReadable(account: string, filePath: string): Promise<WorkspaceRead> {
  const resolved = path.resolve(filePath);
  const dir = accountWorkspaceDir(account);
  if (isInside(resolved, dir)) {
    await verifyPathSafety(resolved, dir);
    if (!await lexists(resolved)) throw noSuchFile(account, path.relative(dir, resolved), false);
    return { path: resolved, legacy: false };
  }
  await verifyLegacyPath(resolved);
  if (!await lexists(resolved)) {
    const name = displayName(path.relative(path.resolve(getWorkspaceDir()), resolved));
    throw new Error(`No file named "${name}" among the files from before per-account folders.`);
  }
  return { path: resolved, legacy: true };
}

/**
 * Resolve a name at the root, for a legacy file. A name that would pass through a
 * folder shaped like an account's is refused.
 */
export function resolveLegacyPath(filename: string): string {
  const resolved = resolveWorkspacePath(filename);
  const root = path.resolve(getWorkspaceDir());
  const segments = path.relative(root, resolved).split(path.sep);
  if (resolved === root || (segments.length > 1 && isAccountFolderName(segments[0]))) {
    throw new Error(`"${filename}" is not a file from before per-account folders`);
  }
  return resolved;
}

/**
 * Check a path is a legacy entry once symlinks resolve: under the root, and neither an
 * account's folder nor inside one.
 */
export async function verifyLegacyPath(filePath: string): Promise<void> {
  const realRoot = await realBase(getWorkspaceDir());
  const real = await realpathAllowMissing(filePath);
  const rel = path.relative(realRoot, real);
  if (!rel || !isInside(real, realRoot)) {
    throw new Error(`"${filePath}" is not a file in the workspace`);
  }
  const segments = rel.split(path.sep);
  if (isAccountFolderName(segments[0])) {
    const entry = await fs.lstat(path.join(realRoot, segments[0])).catch(() => null);
    if (segments.length > 1 || entry?.isDirectory()) {
      throw new Error(`"${filePath}" is in an account's workspace folder, not one this call can read`);
    }
  }
}

/** The account folders under the root, by folder name. A symlink is not a folder. */
export async function listAccountFolders(): Promise<string[]> {
  const root = path.resolve(getWorkspaceDir());
  const entries = await fs.readdir(root, { withFileTypes: true }).catch(() => []);
  return entries
    .filter(e => e.isDirectory() && isAccountFolderName(e.name))
    .map(e => e.name)
    .sort();
}

/** What deleting an account's folder did. */
export type FolderRemoval =
  | { status: 'deleted' | 'absent'; path: string }
  | { status: 'refused'; path: string; reason: string };

/**
 * Delete an account's folder and everything in it. Refuses anything but a real
 * directory (not a symlink) directly under the root and named exactly by the account's
 * slug. A missing folder is `absent`, and so is any folder under a root that fails
 * validation, since the server never writes to one.
 */
export async function removeAccountWorkspace(account: string): Promise<FolderRemoval> {
  let slug: string;
  try {
    slug = accountSlug(account);
  } catch {
    return { status: 'absent', path: '' };
  }
  const status = checkWorkspaceStatus();
  const root = path.resolve(status.path);
  const dir = accountWorkspaceDir(account);
  if (!status.valid) return { status: 'absent', path: dir };

  const refuse = (reason: string): FolderRemoval => ({ status: 'refused', path: dir, reason });
  if (path.dirname(dir) !== root || path.basename(dir) !== slug) {
    return refuse('it is not directly under the workspace root');
  }

  let stat: Stats;
  try {
    stat = await fs.lstat(dir);
  } catch (err) {
    if (errorCode(err) === 'ENOENT') return { status: 'absent', path: dir };
    throw err;
  }
  if (stat.isSymbolicLink()) return refuse('it is a symbolic link, not a folder');
  if (!stat.isDirectory()) return refuse('it is not a folder');
  if (await fs.realpath(dir) !== path.join(await fs.realpath(root), slug)) {
    return refuse('it does not resolve to its own place under the workspace root');
  }

  // fs.rm unlinks symlinks inside the folder rather than following them.
  await fs.rm(dir, { recursive: true });
  return { status: 'deleted', path: dir };
}

/**
 * A warning for an existing workspace root that other local users can read, or
 * undefined. It names the root and its mode, nothing inside it.
 */
export function workspaceRootExposure(): string | undefined {
  if (process.platform === 'win32') return undefined;
  const status = checkWorkspaceStatus();
  if (!status.valid) return undefined;
  let mode: number;
  try {
    mode = statSync(status.path).mode & 0o777;
  } catch {
    return undefined;
  }
  if ((mode & 0o044) === 0) return undefined;
  return `workspace ${status.path} is readable by other local users (mode ${mode.toString(8).padStart(4, '0')}). ` +
    'Account folders inside it are owner-only; files at its top level from earlier releases keep their own modes.';
}
