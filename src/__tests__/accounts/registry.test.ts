import { beforeEach, describe, expect, it, vi, type Mock } from 'vitest';
import * as fs from 'node:fs/promises';
import { listAccounts, getAccount, addAccount, unregisterAccount, authenticateAndAddAccount } from '../../accounts/registry.js';
import { authenticateAccount } from '../../accounts/auth.js';

vi.mock('node:fs/promises');
vi.mock('../../accounts/credentials.js');
vi.mock('../../accounts/auth.js');

const mockFs = vi.mocked(fs);

const emptyAccounts = JSON.stringify({ accounts: [] });
const twoAccounts = JSON.stringify({
  accounts: [
    { email: 'a@example.com', category: 'personal' },
    { email: 'b@example.com', category: 'work', description: 'Work account' },
  ],
});

describe('registry', () => {
  beforeEach(() => {
    process.env.XDG_CONFIG_HOME = '/tmp/test-config';
    process.env.XDG_DATA_HOME = '/tmp/test-data';
    mockFs.mkdir.mockResolvedValue(undefined);
    mockFs.writeFile.mockResolvedValue(undefined);
  });

  describe('listAccounts', () => {
    it('returns empty array when no accounts file', async () => {
      mockFs.readFile.mockRejectedValue(new Error('ENOENT'));
      const { hasCredential } = await import('../../accounts/credentials.js');
      const result = await listAccounts();
      expect(result).toEqual([]);
    });

    it('returns accounts with credential status', async () => {
      mockFs.readFile.mockResolvedValue(twoAccounts);
      const { hasCredential } = await import('../../accounts/credentials.js');
      (hasCredential as Mock).mockResolvedValue(true);

      const result = await listAccounts();
      expect(result).toHaveLength(2);
      expect(result[0]).toMatchObject({ email: 'a@example.com', hasCredential: true });
    });
  });

  describe('getAccount', () => {
    it('finds account by email', async () => {
      mockFs.readFile.mockResolvedValue(twoAccounts);
      const result = await getAccount('b@example.com');
      expect(result).toMatchObject({ email: 'b@example.com', category: 'work' });
    });

    it('returns undefined for unknown email', async () => {
      mockFs.readFile.mockResolvedValue(twoAccounts);
      const result = await getAccount('unknown@example.com');
      expect(result).toBeUndefined();
    });
  });

  describe('addAccount', () => {
    it('adds new account and writes file', async () => {
      mockFs.readFile.mockResolvedValue(emptyAccounts);
      const result = await addAccount('new@example.com', 'personal', 'My account');
      expect(result.email).toBe('new@example.com');
      expect(mockFs.writeFile).toHaveBeenCalled();
    });

    it('throws when account already exists', async () => {
      mockFs.readFile.mockResolvedValue(twoAccounts);
      await expect(addAccount('a@example.com')).rejects.toThrow('already exists');
    });
  });

  describe('unregisterAccount', () => {
    it('writes the registry without the account and reports that it was there', async () => {
      mockFs.readFile.mockResolvedValue(twoAccounts);

      expect(await unregisterAccount('a@example.com')).toBe(true);
      const written = JSON.parse(mockFs.writeFile.mock.calls.at(-1)![1] as string);
      expect(written.accounts.map((a: { email: string }) => a.email)).toEqual(['b@example.com']);
    });

    it('reports false and writes nothing when the account is not registered', async () => {
      mockFs.readFile.mockResolvedValue(emptyAccounts);
      mockFs.writeFile.mockClear();

      expect(await unregisterAccount('missing@example.com')).toBe(false);
      expect(mockFs.writeFile).not.toHaveBeenCalled();
    });
  });

  describe('authenticateAndAddAccount', () => {
    it('forwards services and the address to preselect to authenticateAccount', async () => {
      (authenticateAccount as Mock).mockResolvedValue({ status: 'error', error: 'cancelled' });

      await authenticateAndAddAccount('id', 'secret', 'personal', undefined, 'read', 'gmail,drive', 'new@test.com');

      expect(authenticateAccount).toHaveBeenCalledWith('id', 'secret', 'read', 'gmail,drive', 'new@test.com');
    });
  });
});
