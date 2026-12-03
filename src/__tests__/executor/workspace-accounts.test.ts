/**
 * Per-account workspace folders (ADR-206): where an account's files go, what an account
 * may read, the modes folders are created with, and what removal deletes.
 *
 * Everything runs against a real temporary directory: the guarantees are about paths
 * and symlinks on a real file system, which a mocked fs cannot show.
 */
import { afterAll, afterEach, beforeEach, describe, expect, it } from 'vitest';

import * as fs from 'node:fs/promises';
import * as os from 'node:os';
import * as path from 'node:path';

import {
  accountSlug, accountWorkspaceDir, ensureAccountWorkspace, ensureWorkspaceDir,
  prepareAccountWrite, removeAccountWorkspace, resolveAccountPath, resolveAccountRead,
  verifyAccountReadable, workspaceRootExposure,
} from '../../executor/workspace.js';
import { emailToSlug } from '../../executor/paths.js';
import { registerAccounts } from '../support/registry.js';

const ALICE = 'alice@example.com';
const BOB = 'bob@example.org';

const base = path.join(os.tmpdir(), `gws-ws-accounts-${process.pid}-${Date.now()}`);
const root = path.join(base, 'workspace');
const aliceDir = path.join(root, 'alice_at_example_dot_com');
const bobDir = path.join(root, 'bob_at_example_dot_org');
const originalWorkspaceDir = process.env.WORKSPACE_DIR;
let restoreRegistry: () => void = () => {};

async function write(p: string, content = 'x'): Promise<void> {
  await fs.mkdir(path.dirname(p), { recursive: true });
  await fs.writeFile(p, content);
}

const mode = async (p: string) => (await fs.stat(p)).mode & 0o777;

beforeEach(async () => {
  await fs.rm(base, { recursive: true, force: true });
  await fs.mkdir(base, { recursive: true });
  process.env.WORKSPACE_DIR = root;
  restoreRegistry = await registerAccounts(path.join(base, 'config'), [ALICE, BOB]);
});

afterEach(async () => {
  restoreRegistry();
  await fs.rm(base, { recursive: true, force: true });
});

afterAll(() => {
  if (originalWorkspaceDir === undefined) delete process.env.WORKSPACE_DIR;
  else process.env.WORKSPACE_DIR = originalWorkspaceDir;
});

describe('the account folder', () => {
  it('is named by the slug the credential file uses', () => {
    expect(accountSlug(ALICE)).toBe(emailToSlug(ALICE));
    expect(accountWorkspaceDir(ALICE)).toBe(aliceDir);
  });

  it('refuses something that is not an address', () => {
    expect(() => accountWorkspaceDir('..')).toThrow(/not an account address/);
    expect(() => accountWorkspaceDir('nobody')).toThrow(/not an account address/);
  });

  it('refuses an address whose folder name another address also gets', () => {
    // a.b@x.com and a_dot_b@x.com both slug to a_dot_b_at_x_dot_com; emailToSlug drops
    // separators, so a/b@x.com would share ab@x.com's folder.
    for (const address of ['a_dot_b@x.com', 'a_DOT_b@x.com', 'a_at_b@x.com', 'A_At_b@x.com', 'a/b@x.com', 'a\\b@x.com']) {
      expect(() => accountSlug(address), address).toThrow(/would share its workspace folder with another address/);
    }
    expect(accountSlug('a.b@x.com')).toBe('a_dot_b_at_x_dot_com');
    expect(accountSlug('first_last@x.com')).toBe('first_last_at_x_dot_com');
  });

  it('holds every name resolved for the account, nested or not', () => {
    expect(resolveAccountPath(ALICE, 'report.pdf')).toBe(path.join(aliceDir, 'report.pdf'));
    expect(resolveAccountPath(ALICE, 'q1/summary.csv')).toBe(path.join(aliceDir, 'q1', 'summary.csv'));
    // An absolute name is a name, not a path out: it lands inside the folder.
    expect(resolveAccountPath(ALICE, `${bobDir}/secret.txt`).startsWith(aliceDir + path.sep)).toBe(true);
    expect(() => resolveAccountPath(ALICE, '../bob_at_example_dot_org/secret.txt')).toThrow(/traversal/);
  });
});

describe('a folder is created only for a registered account', () => {
  it('refuses an address no account is registered under, and creates nothing', async () => {
    await expect(prepareAccountWrite('carol@example.net', 'note.txt'))
      .rejects.toThrow(/carol@example\.net is not a registered account.*manage_accounts list/);
    await expect(fs.stat(root)).rejects.toThrow(/ENOENT/);
  });

  it('refuses a registered address spelled in another case, which removal would not find', async () => {
    await expect(ensureAccountWorkspace('Alice@Example.com'))
      .rejects.toThrow(/Alice@Example\.com is registered as alice@example\.com/);
    await expect(fs.stat(root)).rejects.toThrow(/ENOENT/);
  });
});

describe('modes', () => {
  it('creates the root and the account folder owner-only', async () => {
    const target = await prepareAccountWrite(ALICE, 'nested/dir/file.txt');

    expect(target).toBe(path.join(aliceDir, 'nested', 'dir', 'file.txt'));
    expect(await mode(root)).toBe(0o700);
    expect(await mode(aliceDir)).toBe(0o700);
    expect(await mode(path.join(aliceDir, 'nested'))).toBe(0o700);
  });

  it('leaves an existing root as it is, and says once that others can read it', async () => {
    await fs.mkdir(root, { mode: 0o755 });
    await fs.chmod(root, 0o755);

    await ensureAccountWorkspace(ALICE);

    expect(await mode(root)).toBe(0o755);
    expect(await mode(aliceDir)).toBe(0o700);
    const warning = workspaceRootExposure();
    expect(warning).toContain(root);
    expect(warning).toContain('0755');
  });

  it('has nothing to say about a root only its owner can read', async () => {
    await ensureWorkspaceDir();
    expect(workspaceRootExposure()).toBeUndefined();
  });

  it('refuses an account folder that is a symlink', async () => {
    await write(path.join(bobDir, 'secret.txt'), 'bob');
    await fs.symlink(bobDir, aliceDir);

    await expect(prepareAccountWrite(ALICE, 'note.txt')).rejects.toThrow(/not a plain directory/);
  });
});

describe('writes stay in the account folder', () => {
  it('refuses to write through a symlinked subfolder into another account', async () => {
    await write(path.join(bobDir, 'keep.txt'), 'bob');
    await fs.mkdir(aliceDir, { recursive: true });
    await fs.symlink(bobDir, path.join(aliceDir, 'shared'));

    await expect(prepareAccountWrite(ALICE, 'shared/new.txt')).rejects.toThrow(/Symlink escape/);
    expect(await fs.readdir(bobDir)).toEqual(['keep.txt']);
  });

  it('refuses to write through a broken symlink, which would create its target', async () => {
    await fs.mkdir(aliceDir, { recursive: true });
    await fs.mkdir(bobDir, { recursive: true });
    await fs.symlink(path.join(bobDir, 'planted.txt'), path.join(aliceDir, 'dangling.txt'));

    await expect(prepareAccountWrite(ALICE, 'dangling.txt')).rejects.toThrow(/broken symlink/);
  });
});

describe('reads stay in the account folder', () => {
  beforeEach(async () => {
    await write(path.join(aliceDir, 'mine.txt'), 'alice');
    await write(path.join(bobDir, 'secret.txt'), 'bob');
  });

  it('finds the account\'s own file', async () => {
    await expect(resolveAccountRead(ALICE, 'mine.txt')).resolves.toEqual({
      path: path.join(aliceDir, 'mine.txt'), legacy: false,
    });
  });

  it('cannot climb into another account\'s folder', async () => {
    await expect(resolveAccountRead(ALICE, '../bob_at_example_dot_org/secret.txt')).rejects.toThrow(/traversal/);
  });

  it('treats an absolute name as a name in its own folder, and says names are relative', async () => {
    const message = await resolveAccountRead(ALICE, path.join(bobDir, 'secret.txt'))
      .then(() => 'resolved', (err: Error) => err.message);
    expect(message).toBe(
      `No file at that path in the workspace folder of ${ALICE}: workspace names are relative to the ` +
      `account's folder (e.g. "reports/q1.pdf"), not absolute paths. ` +
      `manage_workspace list with email ${ALICE} shows the files there.`);
    expect(message).not.toContain(path.basename(base));
  });

  it('refuses a symlink in its folder that points into another account\'s folder', async () => {
    await fs.symlink(path.join(bobDir, 'secret.txt'), path.join(aliceDir, 'link.txt'));
    await expect(resolveAccountRead(ALICE, 'link.txt')).rejects.toThrow(/Symlink escape/);
  });

  it('refuses an absolute path into another account\'s folder', async () => {
    await expect(verifyAccountReadable(ALICE, path.join(bobDir, 'secret.txt'))).rejects.toThrow(/account's workspace folder/);
    await expect(verifyAccountReadable(ALICE, path.join(aliceDir, 'mine.txt'))).resolves.toEqual({
      path: path.join(aliceDir, 'mine.txt'), legacy: false,
    });
  });

  it('refuses an absolute path outside the workspace', async () => {
    await write(path.join(base, 'outside.txt'));
    await expect(verifyAccountReadable(ALICE, path.join(base, 'outside.txt'))).rejects.toThrow(/not a file in the workspace/);
  });
});

describe('files from before per-account folders', () => {
  beforeEach(async () => {
    await write(path.join(root, 'old-invoice.pdf'), 'legacy');
    await write(path.join(root, 'reports', 'q1.csv'), 'a,b');
    await write(path.join(bobDir, 'secret.txt'), 'bob');
    await fs.mkdir(aliceDir, { recursive: true });
  });

  it('are read when the account\'s folder has no file of that name', async () => {
    await expect(resolveAccountRead(ALICE, 'old-invoice.pdf')).resolves.toEqual({
      path: path.join(root, 'old-invoice.pdf'), legacy: true,
    });
    await expect(resolveAccountRead(ALICE, 'reports/q1.csv')).resolves.toMatchObject({ legacy: true });
  });

  it('lose to the account\'s own file of the same name', async () => {
    await write(path.join(aliceDir, 'old-invoice.pdf'), 'mine');
    await expect(resolveAccountRead(ALICE, 'old-invoice.pdf')).resolves.toEqual({
      path: path.join(aliceDir, 'old-invoice.pdf'), legacy: false,
    });
  });

  it('never include another account\'s folder', async () => {
    await expect(resolveAccountRead(ALICE, 'bob_at_example_dot_org/secret.txt')).rejects.toThrow(
      `No file named "bob_at_example_dot_org/secret.txt" in the workspace folder of ${ALICE}. `);
  });

  it('never include a root symlink that leads into another account\'s folder', async () => {
    await fs.symlink(path.join(bobDir, 'secret.txt'), path.join(root, 'innocent.txt'));
    await expect(resolveAccountRead(ALICE, 'innocent.txt')).rejects.toThrow(/account's workspace folder/);
  });

  it('may be read through an absolute path the server resolved earlier', async () => {
    await expect(verifyAccountReadable(BOB, path.join(root, 'old-invoice.pdf'))).resolves.toEqual({
      path: path.join(root, 'old-invoice.pdf'), legacy: true,
    });
  });
});

describe('removeAccountWorkspace', () => {
  beforeEach(async () => {
    await write(path.join(aliceDir, 'mine.txt'), 'alice');
    await write(path.join(aliceDir, 'deep', 'nested.txt'), 'alice');
    await write(path.join(bobDir, 'secret.txt'), 'bob');
    await write(path.join(root, 'old-invoice.pdf'), 'legacy');
  });

  it('deletes exactly the account\'s folder', async () => {
    const result = await removeAccountWorkspace(ALICE);

    expect(result).toEqual({ status: 'deleted', path: aliceDir });
    expect((await fs.readdir(root)).sort()).toEqual(['bob_at_example_dot_org', 'old-invoice.pdf']);
    await expect(fs.readFile(path.join(bobDir, 'secret.txt'), 'utf8')).resolves.toBe('bob');
  });

  it('does not follow a symlink inside the folder', async () => {
    await fs.symlink(bobDir, path.join(aliceDir, 'link-to-bob'));

    await removeAccountWorkspace(ALICE);

    await expect(fs.readFile(path.join(bobDir, 'secret.txt'), 'utf8')).resolves.toBe('bob');
  });

  it('refuses a folder that is a symlink, and leaves its target alone', async () => {
    await fs.rm(aliceDir, { recursive: true });
    await fs.symlink(bobDir, aliceDir);

    const result = await removeAccountWorkspace(ALICE);

    expect(result).toMatchObject({ status: 'refused', reason: expect.stringMatching(/symbolic link/) });
    await expect(fs.readFile(path.join(bobDir, 'secret.txt'), 'utf8')).resolves.toBe('bob');
    expect((await fs.lstat(aliceDir)).isSymbolicLink()).toBe(true);
  });

  it('refuses a file where the folder should be', async () => {
    await fs.rm(aliceDir, { recursive: true });
    await write(aliceDir, 'not a folder');

    await expect(removeAccountWorkspace(ALICE)).resolves.toMatchObject({ status: 'refused' });
  });

  it('is content when there is no folder', async () => {
    await expect(removeAccountWorkspace('carol@example.net')).resolves.toMatchObject({ status: 'absent' });
    expect((await fs.readdir(root)).sort()).toEqual(['alice_at_example_dot_com', 'bob_at_example_dot_org', 'old-invoice.pdf']);
  });
});
