import * as fs from 'node:fs/promises';
import { accountsFilePath, configDir } from '../executor/paths.js';
import { hasCredential, readDisconnectedRecord } from './credentials.js';
import type { AccessLevel } from './oauth.js';
import { authenticateAccount, type AuthResult } from './auth.js';

export interface Account {
  email: string;
  category: 'personal' | 'work' | 'other';
  description?: string;
}

interface AccountsFile {
  accounts: Account[];
}

async function readAccounts(): Promise<AccountsFile> {
  try {
    const content = await fs.readFile(accountsFilePath(), 'utf-8');
    return JSON.parse(content) as AccountsFile;
  } catch {
    return { accounts: [] };
  }
}

async function writeAccounts(data: AccountsFile): Promise<void> {
  const dir = configDir();
  await fs.mkdir(dir, { recursive: true, mode: 0o700 });
  await fs.writeFile(accountsFilePath(), JSON.stringify(data, null, 2), { mode: 0o600 });
}

export interface ListedAccount extends Account {
  hasCredential: boolean;
  /**
   * The access level the account had, when Google refused its token and the server kept
   * only that record (ADR-205). Absent for an account with a credential.
   */
  disconnected?: { access: AccessLevel; scopes: string[] };
}

export async function listAccounts(): Promise<ListedAccount[]> {
  const { accounts } = await readAccounts();
  // Enrich with credential status
  const enriched = await Promise.all(
    accounts.map(async (account): Promise<ListedAccount> => {
      if (await hasCredential(account.email)) return { ...account, hasCredential: true };
      const record = await readDisconnectedRecord(account.email);
      return {
        ...account,
        hasCredential: false,
        ...(record ? { disconnected: { access: record.access, scopes: record.scopes } } : {}),
      };
    }),
  );
  return enriched;
}

export async function getAccount(email: string): Promise<Account | undefined> {
  const { accounts } = await readAccounts();
  return accounts.find(a => a.email === email);
}

/**
 * The registered account an address names, matched without regard to case, as mail
 * systems match addresses. An entry spelled exactly as given wins over one that differs
 * only in case.
 */
export async function findRegisteredAccount(email: string): Promise<Account | undefined> {
  const { accounts } = await readAccounts();
  const folded = email.toLowerCase();
  return accounts.find(a => a.email === email) ?? accounts.find(a => a.email.toLowerCase() === folded);
}

export async function addAccount(
  email: string,
  category: Account['category'] = 'personal',
  description?: string,
): Promise<Account> {
  const data = await readAccounts();

  if (data.accounts.some(a => a.email === email)) {
    throw new Error(`Account ${email} already exists`);
  }

  const account: Account = { email, category, description };
  data.accounts.push(account);
  await writeAccounts(data);
  return account;
}

/**
 * Delete the account's entry from accounts.json. Returns false when there was none.
 *
 * This is the registry's part of removing an account only. The credential, the grant at
 * Google and the server's in-memory state belong to the removal path in
 * server/account-disconnect.ts, which calls this.
 */
export async function unregisterAccount(email: string): Promise<boolean> {
  const data = await readAccounts();
  const index = data.accounts.findIndex(a => a.email === email);
  if (index === -1) return false;

  data.accounts.splice(index, 1);
  await writeAccounts(data);
  return true;
}

export async function authenticateAndAddAccount(
  clientId: string,
  clientSecret: string,
  category: Account['category'] = 'personal',
  description?: string,
  access: AccessLevel = 'readwrite',
  services?: string,
  /** The address the consent page preselects. */
  loginHint?: string,
): Promise<AuthResult> {
  const result = await authenticateAccount(clientId, clientSecret, access, services, loginHint);

  if (result.status === 'success' && result.account) {
    const existing = await getAccount(result.account);
    if (!existing) {
      await addAccount(result.account, category, description);
    }
  }

  return result;
}
