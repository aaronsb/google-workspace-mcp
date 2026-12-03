/**
 * Workspace handler — file CRUD within the sandboxed workspace directory.
 *
 * The workspace is the exchange point between the MCP server and the agent.
 * Files saved by getAttachment, download, and export land here, in the folder of the
 * account that fetched them. The agent can also read, write, and manage files directly,
 * including nested directories, always in one account's folder (`email`).
 *
 * Files at the root of the workspace predate per-account folders. Without `email`,
 * `list`, `read` and `delete` act on them so the user can tidy them; with `email`, a
 * read falls back to one when the account's folder has no file of that name, and
 * `move` adopts one into the account's folder.
 *
 * References:
 * - ADR-206: the per-account layout and the fallback to root files.
 */

import * as fs from 'node:fs/promises';
import * as path from 'node:path';
import { promisify } from 'node:util';
import { gzip, gunzip } from 'node:zlib';
import {
  accountWorkspaceDir, ensureAccountWorkspace, ensureWorkspaceDir, getWorkspaceDir,
  isAccountFolderName, listAccountFolders, noSuchFile, prepareAccountWrite, registeredAccount, resolveAccountPath,
  resolveAccountRead, resolveLegacyPath, sanitizePath, verifyLegacyPath, verifyPathSafety,
  type WorkspaceRead,
} from '../../executor/workspace.js';
import { emailToSlug } from '../../executor/paths.js';
import { listAccounts } from '../../accounts/registry.js';
import { isTextFile, buildImageBlockFromFile } from '../../executor/file-output.js';
import type { HandlerResponse } from '../formatting/markdown.js';

interface ListEntry { relativePath: string; size: number; isDir: boolean }

/**
 * Recursively list files under a directory, returning relative paths. Skips symlinks
 * whose target is not under `fence`, and anything `skipTop` names at the top level.
 */
async function listRecursive(
  root: string,
  fence: string,
  skipTop: (name: string, isDir: boolean) => boolean = () => false,
  subdir = '',
): Promise<ListEntry[]> {
  const entries: ListEntry[] = [];
  const dirPath = subdir ? path.join(root, subdir) : root;

  let dirents: import('node:fs').Dirent[];
  try {
    dirents = await fs.readdir(dirPath, { withFileTypes: true });
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code === 'ENOENT') return entries;
    throw err;
  }

  for (const dirent of dirents.sort((a, b) => a.name.localeCompare(b.name))) {
    if (!subdir && skipTop(dirent.name, dirent.isDirectory())) continue;
    const rel = subdir ? path.join(subdir, dirent.name) : dirent.name;
    const fullPath = path.join(root, rel);

    // Skip symlinks that leave the fence, and broken ones
    try {
      const real = await fs.realpath(fullPath);
      if (!real.startsWith(fence + path.sep) && real !== fence) continue;
    } catch {
      continue;
    }

    if (dirent.isDirectory()) {
      entries.push({ relativePath: rel, size: 0, isDir: true });
      entries.push(...await listRecursive(root, fence, skipTop, rel));
    } else {
      const stat = await fs.stat(fullPath);
      entries.push({ relativePath: rel, size: stat.size, isDir: false });
    }
  }

  return entries;
}

/** The root's entries from before per-account folders, recursively. */
async function listLegacy(subPath = ''): Promise<ListEntry[]> {
  const root = path.resolve(getWorkspaceDir());
  const realRoot = await fs.realpath(root).catch(() => root);
  const base = subPath ? resolveLegacyPath(subPath) : root;
  if (subPath) await verifyLegacyPath(base);
  // At the root, account folders are not legacy entries; a symlink is skipped when it
  // leads into one, because the fence is the real root and the walk never descends
  // through a top-level slug-shaped directory.
  const entries = await listRecursive(base, realRoot, (name, isDir) => !subPath && isDir && isAccountFolderName(name));
  const filtered: ListEntry[] = [];
  for (const entry of entries) {
    try {
      await verifyLegacyPath(path.join(base, entry.relativePath));
      filtered.push(entry);
    } catch {
      // a symlink into an account's folder
    }
  }
  return filtered;
}

/** Format a size value for display. */
function formatSize(size: number): string {
  if (size < 1024) return `${size} B`;
  if (size < 1024 * 1024) return `${(size / 1024).toFixed(1)} KB`;
  return `${(size / (1024 * 1024)).toFixed(1)} MB`;
}

function plural(n: number, one: string, many = `${one}s`): string {
  return `${n} ${n === 1 ? one : many}`;
}

function formatTree(entries: ListEntry[]): string {
  return entries.map(e => {
    const indent = '  '.repeat(e.relativePath.split(path.sep).length - 1);
    const suffix = e.isDir ? '/' : ` (${formatSize(e.size)})`;
    return `${indent}- ${path.basename(e.relativePath)}${suffix}`;
  }).join('\n');
}

/**
 * The top level of a listing: each file on its line, and each directory as one line
 * with the number and total size of the files under it.
 */
function formatCollapsed(entries: ListEntry[]): string {
  return entries.filter(e => !e.relativePath.includes(path.sep)).map(e => {
    if (!e.isDir) return `- ${e.relativePath} (${formatSize(e.size)})`;
    const inside = entries.filter(f => !f.isDir && f.relativePath.startsWith(e.relativePath + path.sep));
    const bytes = inside.reduce((n, f) => n + f.size, 0);
    return `- ${e.relativePath}/ (${plural(inside.length, 'file')}, ${formatSize(bytes)})`;
  }).join('\n');
}

/** A listing longer than this shows its directories one line each. */
const FULL_TREE_LIMIT = 100;

/**
 * A listing in full, or, past FULL_TREE_LIMIT entries, with each directory collapsed to
 * one line and a note saying so. Every file stays reachable: `path` lists a directory.
 */
function formatListing(entries: ListEntry[]): string {
  if (entries.length <= FULL_TREE_LIMIT || !entries.some(e => e.isDir)) return formatTree(entries);
  return `${formatCollapsed(entries)}\n\n_More than ${FULL_TREE_LIMIT} entries, so each directory is ` +
    'one line here: pass `path` to list one._';
}

function countLabel(entries: ListEntry[]): string {
  const files = entries.filter(e => !e.isDir).length;
  const dirs = entries.length - files;
  return [
    plural(files, 'file'),
    ...(dirs > 0 ? [plural(dirs, 'directory', 'directories')] : []),
  ].join(', ');
}

/** The root's older files, each directory one line: `path` (without `email`) lists one. */
function legacySection(entries: ListEntry[]): string {
  if (entries.length === 0) return '';
  const dirNote = entries.some(e => e.isDir) ? ' Pass `path` to list a directory\'s files.' : '';
  return `\n\n### From before per-account folders (${countLabel(entries)})\n` +
    '_Not tied to any account. Read or delete them without `email`; `move` one with `email` to keep ' +
    `it in that account's folder.${dirNote}_\n\n${formatCollapsed(entries)}`;
}

/** One line under an account's listing about the root's older files, which it does not list. */
function legacyMention(entries: ListEntry[]): string {
  const files = entries.filter(e => !e.isDir).length;
  if (files === 0) return '';
  return `\n\n_Also in the workspace: ${plural(files, 'file')} from before per-account folders, ` +
    'not tied to any account. `list` without `email` shows them._';
}

/**
 * The account a call names, as the registry spells it, or undefined when it names none.
 * An `email` that is not a registered account throws, so no operation acts on a folder
 * that removing an account would leave behind.
 */
async function optionalAccount(params: Record<string, unknown>): Promise<string | undefined> {
  const email = params.email;
  if (email === undefined || email === '') return undefined;
  if (typeof email !== 'string') throw new Error('email must be an account address');
  return registeredAccount(email);
}

async function requireAccount(params: Record<string, unknown>, operation: string): Promise<string> {
  const account = await optionalAccount(params);
  if (!account) {
    throw new Error(`email is required for ${operation}: workspace files are kept in a folder per account`);
  }
  return account;
}

/**
 * A root file from before per-account folders, for a call that names no account: the
 * name resolved at the root and checked to be no account's folder. When the root holds
 * no such entry, the error says where the name might be instead, since a file the
 * server saved for an account is in that account's folder: it names the registered
 * accounts whose folder holds the name, and nothing else in those folders.
 */
async function resolveLegacyEntry(filename: string, operation: 'read' | 'delete'): Promise<string> {
  const legacy = resolveLegacyPath(filename);
  await verifyLegacyPath(legacy);
  if (await fs.lstat(legacy).then(() => true, () => false)) return legacy;

  const holders: string[] = [];
  for (const { email } of await listAccounts()) {
    try {
      await fs.lstat(resolveAccountPath(email, filename));
      holders.push(email);
    } catch {
      // not in this account's folder, or not an address a folder is kept for
    }
  }
  const where = holders.length === 0
    ? 'Files the server saves are kept in the folder of the account they belong to: pass email to name it.'
    : `The folder${holders.length > 1 ? 's' : ''} of ${holders.join(' and ')} ` +
      `hold${holders.length > 1 ? '' : 's'} a file of that name: pass email to ${operation} it.`;
  throw new Error(`"${filename}" is not a file from before per-account folders. ${where}`);
}

/**
 * The error for a delete with `email` of a name the account's folder does not hold.
 * Delete with `email` never reaches the root, so a root file of that name is pointed to.
 */
async function noSuchToDelete(account: string, filename: string): Promise<Error> {
  const err = noSuchFile(account, filename, false);
  let legacy: string | undefined;
  try {
    legacy = resolveLegacyPath(filename);
    await verifyLegacyPath(legacy);
  } catch {
    return err;
  }
  if (await fs.lstat(legacy).then(() => true, () => false)) {
    err.message += ' A file of that name from before per-account folders is deleted without email.';
  }
  return err;
}

/** A name to read: the account's (with the root fallback), or a root file when no account is named. */
async function resolveRead(account: string | undefined, filename: string): Promise<WorkspaceRead> {
  if (account) return resolveAccountRead(account, filename);
  return { path: await resolveLegacyEntry(filename, 'read'), legacy: true };
}

const LEGACY_MARK = ' _(from before per-account folders)_';

async function handleList(params: Record<string, unknown>): Promise<HandlerResponse> {
  const wsStatus = await ensureWorkspaceDir();
  if (!wsStatus.valid) {
    return { text: `Workspace invalid: ${wsStatus.warning}`, refs: { valid: false } };
  }
  const account = await optionalAccount(params);
  const subPath = params.path ? String(params.path) : '';

  if (!account) {
    const legacy = await listLegacy(subPath);
    if (subPath) {
      return {
        text: `## ${sanitizePath(subPath)}/ (${countLabel(legacy)})${LEGACY_MARK}\n\n${formatListing(legacy)}`,
        refs: { legacy: true, entries: legacy.map(e => e.relativePath) },
      };
    }
    const root = path.resolve(getWorkspaceDir());
    const known = new Map((await listAccounts()).map(a => [emailToSlug(a.email), a.email]));
    const folders = await Promise.all((await listAccountFolders()).map(async (folder) => {
      const entries = await listRecursive(path.join(root, folder), path.join(await fs.realpath(root), folder));
      return { email: known.get(folder), folder, files: entries.filter(e => !e.isDir).length };
    }));
    const folderLines = folders.map(f =>
      `- ${f.email ?? f.folder}/ (${plural(f.files, 'file')})${f.email ? '' : ' _(no registered account)_'}`);
    const summary = plural(folders.length, 'account folder') +
      (legacy.length > 0 ? `, ${legacy.filter(e => !e.isDir).length} older files` : '');
    return {
      text: `## Workspace (${summary})\n\n**Path:** ${root}\n\n` +
        (folderLines.length > 0 ? folderLines.join('\n') : '_No account folders yet._') +
        '\n\n_Pass `email` to list one account\'s files._' +
        legacySection(legacy),
      refs: {
        path: root,
        accounts: folders,
        legacy: legacy.map(e => e.relativePath),
      },
    };
  }

  const dir = accountWorkspaceDir(account);
  let listRoot = dir;
  if (subPath) {
    listRoot = resolveAccountPath(account, subPath);
    await verifyPathSafety(listRoot, dir);
  }
  const realDir = path.join(await fs.realpath(path.resolve(getWorkspaceDir())), path.basename(dir));
  await verifyPathSafety(dir, dir);
  const entries = await listRecursive(listRoot, realDir);
  const legacy = subPath ? [] : await listLegacy();
  const label = listRoot === dir ? `Workspace: ${account}` : `${account}: ${path.relative(dir, listRoot)}/`;

  return {
    text: `## ${label} (${entries.length === 0 ? 'empty' : countLabel(entries)})\n\n**Path:** ${listRoot}` +
      (entries.length > 0 ? `\n\n${formatListing(entries)}` : '') +
      legacyMention(legacy),
    refs: {
      account,
      count: entries.length,
      files: entries.filter(e => !e.isDir).length,
      directories: entries.filter(e => e.isDir).length,
      path: listRoot,
      entries: entries.map(e => e.relativePath),
      legacy: legacy.map(e => e.relativePath),
    },
  };
}

async function handleRead(params: Record<string, unknown>): Promise<HandlerResponse> {
  const filename = params.filename as string;
  if (!filename) throw new Error('filename is required');
  const account = await optionalAccount(params);

  const { path: filePath, legacy } = await resolveRead(account, filename);
  const stat = await fs.stat(filePath);
  const mark = legacy ? LEGACY_MARK : '';
  const legacyRef = legacy ? { legacy: true } : {};

  // Try image block first (up to 5MB)
  const imageBlock = await buildImageBlockFromFile(filePath, filename);
  if (imageBlock) {
    return {
      text: `## ${filename}${mark}\n\n**Path:** ${filePath}\n**Size:** ${stat.size} bytes\n\n_Image included inline below._`,
      refs: { filename, path: filePath, size: stat.size, ...legacyRef },
      content: [imageBlock],
    };
  }

  if (stat.size > 100_000) {
    return {
      text: `File too large to return inline (${(stat.size / 1024).toFixed(1)} KB). Use the file path directly:${mark}\n\n**Path:** ${filePath}`,
      refs: { filename, path: filePath, size: stat.size, ...legacyRef },
    };
  }

  const buffer = await fs.readFile(filePath);

  if (isTextFile(filename)) {
    const content = buffer.toString('utf-8');
    const safeContent = content.replace(/```/g, '` ` `');
    return {
      text: `## ${filename}${mark}\n\n\`\`\`\n${safeContent}\n\`\`\``,
      refs: { filename, path: filePath, size: stat.size, content, ...legacyRef },
    };
  }

  return {
    text: `Binary file: **${filename}** (${(stat.size / 1024).toFixed(1)} KB)${mark}\n\n**Path:** ${filePath}`,
    refs: { filename, path: filePath, size: stat.size, ...legacyRef },
  };
}

async function handleDelete(params: Record<string, unknown>): Promise<HandlerResponse> {
  const filename = params.filename as string;
  if (!filename) throw new Error('filename is required');
  const account = await optionalAccount(params);

  // With an account: a name in its folder, never the folder itself. Without: a root file
  // from before per-account folders, never an account's folder.
  let filePath: string;
  let checkInside: (p: string) => Promise<void>;
  if (account) {
    const dir = accountWorkspaceDir(account);
    filePath = resolveAccountPath(account, filename);
    checkInside = (p) => verifyPathSafety(p, dir);
    await checkInside(filePath);
    if (!await fs.lstat(filePath).then(() => true, () => false)) throw await noSuchToDelete(account, filename);
  } else {
    filePath = await resolveLegacyEntry(filename, 'delete');
    checkInside = (p) => verifyLegacyPath(p);
  }

  const stat = await fs.lstat(filePath);

  // If it's a symlink, just unlink it (don't follow)
  if (stat.isSymbolicLink()) {
    await fs.unlink(filePath);
    return {
      text: `Symlink deleted: **${filename}**`,
      refs: { filename, status: 'deleted', type: 'symlink' },
    };
  }

  if (stat.isDirectory()) {
    // Verify no symlinks inside lead out of bounds before the recursive delete
    const verifyTreeSafety = async (dir: string): Promise<void> => {
      const entries = await fs.readdir(dir, { withFileTypes: true });
      for (const entry of entries) {
        const entryPath = path.join(dir, entry.name);
        try {
          await checkInside(entryPath);
        } catch {
          throw new Error(`Cannot delete: "${entry.name}" links outside the folder it is in`);
        }
        if (entry.isDirectory() && !entry.isSymbolicLink()) {
          await verifyTreeSafety(entryPath);
        }
      }
    };
    await verifyTreeSafety(filePath);

    await fs.rm(filePath, { recursive: true });
    return {
      text: `Directory deleted: **${filename}/**`,
      refs: { filename, status: 'deleted', type: 'directory' },
    };
  }

  await fs.unlink(filePath);

  return {
    text: `File deleted: **${filename}**`,
    refs: { filename, status: 'deleted', type: 'file' },
  };
}

export async function handleWorkspace(params: Record<string, unknown>): Promise<HandlerResponse> {
  const operation = params.operation as string;

  switch (operation) {
    case 'list':
      return handleList(params);

    case 'read':
      return handleRead(params);

    case 'write': {
      const filename = params.filename as string;
      const content = params.content as string;
      if (!filename) throw new Error('filename is required');
      if (content === undefined) throw new Error('content is required');
      const account = await requireAccount(params, 'write');

      const filePath = await prepareAccountWrite(account, filename);
      await fs.writeFile(filePath, content, 'utf-8');

      return {
        text: `File written: **${filename}** (${Buffer.byteLength(content)} bytes)\n\n**Path:** ${filePath}`,
        refs: { filename, path: filePath, size: Buffer.byteLength(content) },
      };
    }

    case 'delete':
      return handleDelete(params);

    case 'move': {
      const source = params.source as string;
      const destination = params.destination as string;
      if (!source) throw new Error('source is required');
      if (!destination) throw new Error('destination is required');
      const account = await requireAccount(params, 'move');

      // The source may be a root file from before per-account folders: moving it adopts
      // it into the account's folder.
      const { path: srcPath } = await resolveAccountRead(account, source);
      const destPath = await prepareAccountWrite(account, destination);
      await fs.rename(srcPath, destPath);

      return {
        text: `Moved: **${source}** → **${destination}**\n\n**Path:** ${destPath}`,
        refs: { source, destination, path: destPath },
      };
    }

    case 'mkdir': {
      const dirName = (params.path as string) || (params.filename as string);
      if (!dirName) throw new Error('path is required');
      const account = await requireAccount(params, 'mkdir');

      const accountDir = await ensureAccountWorkspace(account);
      const dirPath = resolveAccountPath(account, dirName);
      await verifyPathSafety(dirPath, accountDir);
      await fs.mkdir(dirPath, { recursive: true, mode: 0o700 });

      return {
        text: `Directory created: **${dirName}/**\n\n**Path:** ${dirPath}`,
        refs: { path: dirPath, name: dirName },
      };
    }

    case 'compress': {
      const filename = params.filename as string;
      if (!filename) throw new Error('filename is required');
      const account = await requireAccount(params, 'compress');

      const { path: srcPath } = await resolveAccountRead(account, filename);
      const outputName = (params.destination as string) || `${filename}.gz`;
      const destPath = await prepareAccountWrite(account, outputName);

      const buffer = await fs.readFile(srcPath);
      const compressed = await promisify(gzip)(buffer);
      await fs.writeFile(destPath, compressed);

      const ratio = buffer.length > 0
        ? ((1 - compressed.length / buffer.length) * 100).toFixed(1)
        : '0';

      return {
        text: `Compressed: **${filename}** → **${outputName}**\n\n` +
          `**Original:** ${formatSize(buffer.length)}\n` +
          `**Compressed:** ${formatSize(compressed.length)} (${ratio}% reduction)\n` +
          `**Path:** ${destPath}`,
        refs: {
          filename: outputName,
          path: destPath,
          originalSize: buffer.length,
          compressedSize: compressed.length,
          source: filename,
        },
      };
    }

    case 'decompress': {
      const filename = params.filename as string;
      if (!filename) throw new Error('filename is required');
      const account = await requireAccount(params, 'decompress');

      const { path: srcPath } = await resolveAccountRead(account, filename);

      // Default output: strip .gz extension, or append .out
      const defaultOutput = filename.endsWith('.gz')
        ? filename.slice(0, -3)
        : `${filename}.out`;
      const outputName = (params.destination as string) || defaultOutput;
      const destPath = await prepareAccountWrite(account, outputName);

      const buffer = await fs.readFile(srcPath);
      const decompressed = await promisify(gunzip)(buffer);
      await fs.writeFile(destPath, decompressed);

      return {
        text: `Decompressed: **${filename}** → **${outputName}**\n\n` +
          `**Compressed:** ${formatSize(buffer.length)}\n` +
          `**Decompressed:** ${formatSize(decompressed.length)}\n` +
          `**Path:** ${destPath}`,
        refs: {
          filename: outputName,
          path: destPath,
          compressedSize: buffer.length,
          decompressedSize: decompressed.length,
          source: filename,
        },
      };
    }

    default:
      throw new Error(`Unknown workspace operation: ${operation}`);
  }
}
