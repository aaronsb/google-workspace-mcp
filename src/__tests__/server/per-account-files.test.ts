/**
 * Every tool that writes a workspace file puts it in the folder of the account it acted
 * for, and every tool that reads one by name stays in that folder (ADR-206). One test
 * per writer and per reader, across Gmail, Drive, the scratchpad and manage_workspace,
 * so a writer that builds its own path shows up here.
 *
 * Only the Google client is mocked. The workspace is a real temporary directory.
 */
import { afterAll, afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import * as fs from 'node:fs/promises';
import * as os from 'node:os';
import * as path from 'node:path';

vi.mock('../../google/client.js');
import { mockCall, mockDownload, mockUpload } from './handlers/__mocks__/client.js';

import { gmailPatch } from '../../services/gmail/patch.js';
import { drivePatch } from '../../services/drive/patch.js';
import { handleScratchpad, getScratchpadManager } from '../../server/scratchpad/handler.js';
import { handleWorkspace } from '../../server/handlers/workspace.js';
import { registerAccounts } from '../support/registry.js';

const ALICE = 'alice@example.com';
const BOB = 'bob@example.org';

const base = path.join(os.tmpdir(), `gws-per-account-${process.pid}-${Date.now()}`);
const root = path.join(base, 'workspace');
const aliceDir = path.join(root, 'alice_at_example_dot_com');
const bobDir = path.join(root, 'bob_at_example_dot_org');
const originalWorkspaceDir = process.env.WORKSPACE_DIR;
let restoreRegistry: () => void = () => {};

const b64url = (s: string) => Buffer.from(s).toString('base64url');

/** Every file under the root that is NOT in Bob's folder. */
async function filesOutsideBob(): Promise<string[]> {
  const all = await fs.readdir(root, { recursive: true, withFileTypes: true }).catch(() => []);
  return all
    .filter(d => !d.isDirectory())
    .map(d => path.join(d.parentPath, d.name))
    .filter(p => !p.startsWith(bobDir + path.sep));
}

/** Gmail serves message `msg-1` with a text body and one attachment, `invoice.pdf`. */
function gmailServesMessage(): void {
  mockCall.mockImplementation(async (_svc, method) => {
    if (method === 'users.messages.get') {
      return {
        id: 'msg-1',
        payload: {
          mimeType: 'multipart/mixed',
          headers: [{ name: 'Subject', value: 'Invoice' }, { name: 'Date', value: 'Tue, 19 Aug 2026 11:12:00 -0400' }],
          parts: [
            { mimeType: 'text/plain', body: { data: b64url('hello body') } },
            { mimeType: 'application/pdf', filename: 'invoice.pdf', body: { attachmentId: 'att-1', size: 4 } },
          ],
        },
      } as never;
    }
    if (method === 'users.messages.attachments.get') return { data: b64url('%PDF') } as never;
    throw new Error(`unexpected call ${method}`);
  });
}

/** Drive serves `meta` and writes `bytes` wherever the download is pointed. */
function driveServes(meta: Record<string, unknown>, bytes = 'drive bytes'): void {
  mockCall.mockResolvedValue(meta as never);
  mockDownload.mockImplementation(async (_svc, _method, _params, out) => {
    await fs.mkdir(path.dirname(out), { recursive: true });
    await fs.writeFile(out, bytes);
    return out;
  });
}

beforeEach(async () => {
  await fs.rm(base, { recursive: true, force: true });
  await fs.mkdir(root, { recursive: true });
  process.env.WORKSPACE_DIR = root;
  restoreRegistry = await registerAccounts(path.join(base, 'config'), [ALICE, BOB]);
  mockUpload.mockResolvedValue({ id: 'uploaded-1', name: 'x' } as never);
});

afterEach(() => {
  restoreRegistry();
  mockCall.mockReset();
  mockDownload.mockReset();
  mockUpload.mockReset();
});

afterAll(async () => {
  if (originalWorkspaceDir === undefined) delete process.env.WORKSPACE_DIR;
  else process.env.WORKSPACE_DIR = originalWorkspaceDir;
  await fs.rm(base, { recursive: true, force: true });
});

describe('writers land in the acting account\'s folder', () => {
  it('Gmail getAttachment', async () => {
    gmailServesMessage();
    const result = await gmailPatch.customHandlers!.getAttachment!({ messageId: 'msg-1', filename: 'invoice.pdf' }, BOB);

    expect(result.refs.path).toBe(path.join(bobDir, 'invoice.pdf'));
    expect(await filesOutsideBob()).toEqual([]);
  });

  it('Gmail archive', async () => {
    gmailServesMessage();
    const result = await gmailPatch.customHandlers!.archive!({ messageId: 'msg-1' }, BOB);

    expect(String(result.refs.path).startsWith(bobDir + path.sep)).toBe(true);
    expect(await filesOutsideBob()).toEqual([]);
  });

  it('Drive download', async () => {
    driveServes({ name: 'photo.png', mimeType: 'image/png' });
    const result = await drivePatch.customHandlers!.download!({ fileId: 'f1' }, BOB);

    expect(result.refs.path).toBe(path.join(bobDir, 'photo.png'));
    expect(result.refs.filename).toBe('photo.png');
    expect(await filesOutsideBob()).toEqual([]);
  });

  it('Drive export', async () => {
    driveServes({ name: 'Plan' });
    const result = await drivePatch.customHandlers!.export!({ fileId: 'f1', mimeType: 'text/plain' }, BOB);

    expect(result.refs.path).toBe(path.join(bobDir, 'Plan.txt'));
    expect(await filesOutsideBob()).toEqual([]);
  });

  it('scratchpad import of an email\'s attachments', async () => {
    gmailServesMessage();
    const id = getScratchpadManager().create();
    await handleScratchpad({ operation: 'import', scratchpadId: id, source: 'email', sourceParams: { email: BOB, messageId: 'msg-1' } });

    const [att] = getScratchpadManager().getAttachments(id)!.values();
    expect(path.dirname(att.location)).toBe(bobDir);
    expect(await filesOutsideBob()).toEqual([]);
  });

  it('scratchpad import of a Doc\'s embedded images', async () => {
    mockDownload.mockImplementation(async (_svc, _method, _params, out) => {
      await fs.writeFile(out, `![pic](data:image/png;base64,${Buffer.from('png').toString('base64')})\n`);
      return out;
    });
    const id = getScratchpadManager().create();
    await handleScratchpad({ operation: 'import', scratchpadId: id, source: 'doc', sourceParams: { email: BOB, documentId: 'd1' } });

    const [att] = getScratchpadManager().getAttachments(id)!.values();
    expect(path.dirname(att.location)).toBe(bobDir);
    expect(await filesOutsideBob()).toEqual([]);
  });

  it('scratchpad import of a Drive file', async () => {
    driveServes({ name: 'notes.txt', mimeType: 'text/plain' }, 'line');
    const id = getScratchpadManager().create();
    const result = await handleScratchpad({ operation: 'import', scratchpadId: id, source: 'drive_file', sourceParams: { email: BOB, fileId: 'f1' } });

    expect(result.refs.error).toBeUndefined();
    expect(await fs.readdir(bobDir)).toEqual(['notes.txt']);
    expect(await filesOutsideBob()).toEqual([]);
  });

  it('scratchpad attach from Drive', async () => {
    driveServes({ name: 'chart.png', mimeType: 'image/png' });
    const id = getScratchpadManager().create();
    await handleScratchpad({ operation: 'attach', scratchpadId: id, source: 'drive', fileId: 'f1', email: BOB });

    expect(await fs.readdir(bobDir)).toEqual(['chart.png']);
    expect(await filesOutsideBob()).toEqual([]);
  });

  it('scratchpad send to the workspace', async () => {
    const id = getScratchpadManager().create({ content: 'draft text' });
    const result = await handleScratchpad({
      operation: 'send', scratchpadId: id, target: 'workspace', targetParams: { email: BOB, filename: 'out/draft.md' },
    });

    expect(result.refs.path).toBe(path.join(bobDir, 'out', 'draft.md'));
    expect(await filesOutsideBob()).toEqual([]);
  });

  it('scratchpad send to the workspace needs the account', async () => {
    const id = getScratchpadManager().create({ content: 'draft text' });
    const result = await handleScratchpad({
      operation: 'send', scratchpadId: id, target: 'workspace', targetParams: { filename: 'draft.md' },
    });

    expect(result.refs.error).toBe(true);
    expect(result.text).toContain('email');
  });

  it('manage_workspace write', async () => {
    await handleWorkspace({ operation: 'write', email: BOB, filename: 'n.md', content: 'x' });
    expect(await fs.readdir(bobDir)).toEqual(['n.md']);
    expect(await filesOutsideBob()).toEqual([]);
  });
});

// A folder exists only for a registered account, under the spelling the registry holds,
// so removing the account finds it (ADR-206). Gmail and Drive write only after Google
// accepted the account's credential, but on a case-insensitive file system `BOB@...`
// opens Bob's credential file; the scratchpad's workspace target reaches no Google API.
describe('writers refuse an account that is not registered as named', () => {
  const MIXED = 'BOB@Example.org';
  const UNREGISTERED = 'carol@example.net';

  async function nothingCreated(): Promise<void> {
    expect(await fs.readdir(root)).toEqual([]);
  }

  it('Gmail getAttachment, for an address spelled unlike the registry', async () => {
    gmailServesMessage();
    await expect(gmailPatch.customHandlers!.getAttachment!({ messageId: 'msg-1', filename: 'invoice.pdf' }, MIXED))
      .rejects.toThrow(/BOB@Example\.org is registered as bob@example\.org/);
    await nothingCreated();
  });

  it('Gmail archive, for an unregistered address', async () => {
    gmailServesMessage();
    await expect(gmailPatch.customHandlers!.archive!({ messageId: 'msg-1' }, UNREGISTERED))
      .rejects.toThrow(/not a registered account.*manage_accounts list/);
    await nothingCreated();
  });

  it('Drive download, for an address spelled unlike the registry', async () => {
    driveServes({ name: 'photo.png', mimeType: 'image/png' });
    await expect(drivePatch.customHandlers!.download!({ fileId: 'f1' }, MIXED)).rejects.toThrow(/registered as bob@example\.org/);
    await nothingCreated();
  });

  it('Drive export, for an unregistered address', async () => {
    driveServes({ name: 'Plan' });
    await expect(drivePatch.customHandlers!.export!({ fileId: 'f1', mimeType: 'text/plain' }, UNREGISTERED))
      .rejects.toThrow(/not a registered account/);
    await nothingCreated();
  });

  it('scratchpad import of an email\'s attachments, for an unregistered address', async () => {
    gmailServesMessage();
    const id = getScratchpadManager().create();
    const result = await handleScratchpad({ operation: 'import', scratchpadId: id, source: 'email', sourceParams: { email: UNREGISTERED, messageId: 'msg-1' } });

    expect(result.text).toMatch(/not a registered account/);
    await nothingCreated();
  });

  it('scratchpad import of a Doc\'s embedded images, for an unregistered address', async () => {
    mockDownload.mockImplementation(async (_svc, _method, _params, out) => {
      await fs.writeFile(out, `![pic](data:image/png;base64,${Buffer.from('png').toString('base64')})\n`);
      return out;
    });
    const id = getScratchpadManager().create();
    const result = await handleScratchpad({ operation: 'import', scratchpadId: id, source: 'doc', sourceParams: { email: UNREGISTERED, documentId: 'd1' } });

    expect(result.text).toMatch(/not a registered account/);
    await nothingCreated();
  });

  it('scratchpad attach from Drive, resolving the registered spelling', async () => {
    driveServes({ name: 'chart.png', mimeType: 'image/png' });
    const id = getScratchpadManager().create();
    const refused = await handleScratchpad({ operation: 'attach', scratchpadId: id, source: 'drive', fileId: 'f1', email: UNREGISTERED });
    expect(refused.text).toMatch(/not a registered account/);
    await nothingCreated();

    await handleScratchpad({ operation: 'attach', scratchpadId: id, source: 'drive', fileId: 'f1', email: MIXED });
    expect(await fs.readdir(root)).toEqual(['bob_at_example_dot_org']);
  });

  it('scratchpad send to the workspace, resolving the registered spelling', async () => {
    const id = getScratchpadManager().create({ content: 'draft text' });
    const refused = await handleScratchpad({
      operation: 'send', scratchpadId: id, target: 'workspace', targetParams: { email: UNREGISTERED, filename: 'draft.md' },
    });
    expect(refused.refs.error).toBe(true);
    expect(refused.text).toMatch(/not a registered account.*manage_accounts list/);
    await nothingCreated();

    const sent = await handleScratchpad({
      operation: 'send', scratchpadId: id, target: 'workspace', targetParams: { email: MIXED, filename: 'draft.md' },
    });
    expect(sent.refs.path).toBe(path.join(bobDir, 'draft.md'));
    expect(await fs.readdir(root)).toEqual(['bob_at_example_dot_org']);
  });

  it('scratchpad attach from the workspace, resolving the registered spelling', async () => {
    await fs.mkdir(bobDir, { recursive: true });
    await fs.writeFile(path.join(bobDir, 'bob.pdf'), 'bob');
    const id = getScratchpadManager().create();

    const refused = await handleScratchpad({ operation: 'attach', scratchpadId: id, source: 'workspace', email: UNREGISTERED, filename: 'bob.pdf' });
    expect(refused.text).toMatch(/not a registered account/);

    const ok = await handleScratchpad({ operation: 'attach', scratchpadId: id, source: 'workspace', email: MIXED, filename: 'bob.pdf' });
    expect(getScratchpadManager().getAttachments(id)!.get(ok.refs.refId as string)!.location).toBe(path.join(bobDir, 'bob.pdf'));
  });
});

describe('readers stay in the acting account\'s folder', () => {
  beforeEach(async () => {
    await fs.mkdir(aliceDir, { recursive: true });
    await fs.writeFile(path.join(aliceDir, 'alice-only.pdf'), 'alice');
    await fs.mkdir(bobDir, { recursive: true });
    await fs.writeFile(path.join(bobDir, 'bob.pdf'), 'bob');
  });

  const send = (attachments: string) => gmailPatch.customHandlers!.send!(
    { to: 'x@example.net', subject: 's', body: 'b', attachments }, BOB);

  it('Gmail send attaches the account\'s own file', async () => {
    await send('bob.pdf');
    const raw = String(mockUpload.mock.calls[0][3].media);
    expect(raw).toContain('filename="bob.pdf"');
  });

  it('Gmail send refuses a name that climbs into another account\'s folder', async () => {
    await expect(send('../alice_at_example_dot_com/alice-only.pdf')).rejects.toThrow(/traversal/);
    expect(mockUpload).not.toHaveBeenCalled();
  });

  it('Gmail send refuses a symlink into another account\'s folder', async () => {
    await fs.symlink(path.join(aliceDir, 'alice-only.pdf'), path.join(bobDir, 'link.pdf'));
    await expect(send('link.pdf')).rejects.toThrow(/Symlink escape/);
    expect(mockUpload).not.toHaveBeenCalled();
  });

  it('Gmail send falls back to a root file from before per-account folders', async () => {
    await fs.writeFile(path.join(root, 'old.pdf'), 'old');
    await send('old.pdf');
    expect(String(mockUpload.mock.calls[0][3].media)).toContain('filename="old.pdf"');
  });

  it('Drive upload refuses an absolute path into another account\'s folder', async () => {
    await expect(drivePatch.customHandlers!.upload!({ filePath: path.join(aliceDir, 'alice-only.pdf') }, BOB))
      .rejects.toThrow(/account's workspace folder/);
    expect(mockUpload).not.toHaveBeenCalled();
  });

  it('Drive upload reads the account\'s own file by name', async () => {
    await drivePatch.customHandlers!.upload!({ filePath: 'bob.pdf' }, BOB);
    expect(mockUpload.mock.calls[0][3].media).toEqual(Buffer.from('bob'));
  });

  it('scratchpad attach from the workspace reads only the named account\'s folder', async () => {
    const id = getScratchpadManager().create();
    const refused = await handleScratchpad({
      operation: 'attach', scratchpadId: id, source: 'workspace', email: BOB, filename: '../alice_at_example_dot_com/alice-only.pdf',
    });
    expect(refused.text).toMatch(/Cannot attach workspace file: Path traversal/);

    const ok = await handleScratchpad({ operation: 'attach', scratchpadId: id, source: 'workspace', email: BOB, filename: 'bob.pdf' });
    expect(getScratchpadManager().getAttachments(id)!.get(ok.refs.refId as string)!.location).toBe(path.join(bobDir, 'bob.pdf'));
  });

  it('scratchpad send by email refuses an attachment held in another account\'s folder', async () => {
    const id = getScratchpadManager().create({ content: 'body' });
    await handleScratchpad({ operation: 'attach', scratchpadId: id, source: 'workspace', email: ALICE, filename: 'alice-only.pdf' });

    const result = await handleScratchpad({
      operation: 'send', scratchpadId: id, target: 'email', targetParams: { email: BOB, to: 'x@example.net', subject: 's' },
    });

    expect(result.refs.error).toBe(true);
    expect(result.text).toMatch(/account's workspace folder/);
    expect(mockUpload).not.toHaveBeenCalled();
  });
});

// A name the account's folder does not hold (nor, where the read falls back, the root)
// is said in a sentence by every reader that takes one: no raw ENOENT, no absolute path.
describe('readers say in a sentence when a file is not there', () => {
  const missing = (name: string) =>
    `No file named "${name}" in the workspace folder of ${BOB}, nor among the files from before ` +
    `per-account folders. manage_workspace list with email ${BOB} shows the files there.`;

  beforeEach(async () => {
    await fs.mkdir(bobDir, { recursive: true });
    await fs.writeFile(path.join(bobDir, 'bob.pdf'), 'bob');
  });

  async function message(call: Promise<unknown>): Promise<string> {
    return call.then(() => 'succeeded', (err: Error) => err.message);
  }

  it('Gmail send attachments', async () => {
    const text = await message(gmailPatch.customHandlers!.send!(
      { to: 'x@example.net', subject: 's', body: 'b', attachments: 'missing.pdf' }, BOB));

    expect(text).toBe(missing('missing.pdf'));
    expect(text).not.toContain(base);
    expect(mockUpload).not.toHaveBeenCalled();
  });

  it('Drive upload by name', async () => {
    const text = await message(drivePatch.customHandlers!.upload!({ filePath: 'missing.pdf' }, BOB));

    expect(text).toBe(missing('missing.pdf'));
    expect(mockUpload).not.toHaveBeenCalled();
  });

  it('Drive upload by absolute path into the account\'s folder', async () => {
    const text = await message(drivePatch.customHandlers!.upload!({ filePath: path.join(bobDir, 'gone.pdf') }, BOB));

    expect(text).toBe(
      `No file named "gone.pdf" in the workspace folder of ${BOB}. ` +
      `manage_workspace list with email ${BOB} shows the files there.`);
    expect(mockUpload).not.toHaveBeenCalled();
  });

  it('Drive upload by absolute path to a root file', async () => {
    const text = await message(drivePatch.customHandlers!.upload!({ filePath: path.join(root, 'gone.pdf') }, BOB));

    expect(text).toBe('No file named "gone.pdf" among the files from before per-account folders.');
  });

  it('scratchpad attach from the workspace', async () => {
    const id = getScratchpadManager().create();
    const result = await handleScratchpad({ operation: 'attach', scratchpadId: id, source: 'workspace', email: BOB, filename: 'missing.pdf' });

    expect(result.text).toContain(`Cannot attach workspace file: ${missing('missing.pdf')}`);
    expect(result.text).not.toContain(base);
  });

  it('scratchpad send by email, when an attached file has since gone', async () => {
    const id = getScratchpadManager().create({ content: 'body' });
    await handleScratchpad({ operation: 'attach', scratchpadId: id, source: 'workspace', email: BOB, filename: 'bob.pdf' });
    await fs.rm(path.join(bobDir, 'bob.pdf'));

    const result = await handleScratchpad({
      operation: 'send', scratchpadId: id, target: 'email', targetParams: { email: BOB, to: 'x@example.net', subject: 's' },
    });

    expect(result.text).toContain(`No file named "bob.pdf" in the workspace folder of ${BOB}.`);
    expect(result.text).not.toContain(base);
    expect(mockUpload).not.toHaveBeenCalled();
  });
});
