/**
 * A real account registry in a temporary config directory. Workspace folders exist only
 * for registered accounts (ADR-206), so a test that writes workspace files registers the
 * accounts it acts for. Nothing is mocked: the file is the one the server reads.
 */
import * as fs from 'node:fs/promises';
import * as path from 'node:path';

/**
 * Point XDG_CONFIG_HOME at `configHome` and register `emails` there. Returns a function
 * that puts XDG_CONFIG_HOME back as it was.
 */
export async function registerAccounts(configHome: string, emails: string[]): Promise<() => void> {
  const saved = process.env.XDG_CONFIG_HOME;
  process.env.XDG_CONFIG_HOME = configHome;
  const file = path.join(configHome, 'google-workspace-mcp', 'accounts.json');
  await fs.mkdir(path.dirname(file), { recursive: true });
  await fs.writeFile(file, JSON.stringify({ accounts: emails.map(email => ({ email, category: 'personal' })) }));
  return () => {
    if (saved === undefined) delete process.env.XDG_CONFIG_HOME;
    else process.env.XDG_CONFIG_HOME = saved;
  };
}
