/**
 * Session context formatter — builds a markdown footer with ambient
 * workspace awareness (email deltas, next calendar event, available accounts).
 */

import type { SessionTracker } from './tracker.js';

/** Cached account list — populated on the first context call, reused until invalidated. */
let cachedAccounts: Array<{ email: string; category: string }> | null = null;

/** Forget the cached account list, so the next context call reads the registry again. */
export function invalidateAccountListCache(): void {
  cachedAccounts = null;
}

/** Load configured accounts, from the cache when it is filled. */
async function getConfiguredAccounts(): Promise<Array<{ email: string; category: string }>> {
  if (cachedAccounts) return cachedAccounts;
  try {
    const { listAccounts } = await import('../../accounts/registry.js');
    const accounts = await listAccounts();
    cachedAccounts = accounts.map(a => ({ email: a.email, category: a.category }));
  } catch {
    cachedAccounts = [];
  }
  return cachedAccounts;
}

/** Format the session context footer for a tool response. */
export async function sessionContext(
  _toolName: string,
  email: string | undefined,
  tracker: SessionTracker,
): Promise<string> {
  if (!email) return '';

  const session = tracker.getContext(email);
  if (!session?.initialized) return '';

  const lines: string[] = [];

  // Available accounts (shown on every response so agent knows what's configured)
  const accounts = await getConfiguredAccounts();
  if (accounts.length > 1) {
    const accountList = accounts
      .map(a => a.email === email ? `**${a.email}** (active)` : a.email)
      .join(', ');
    lines.push(`- Accounts: ${accountList}`);
  }

  // Email delta. A count the tracker could not read is unknown, and is not printed.
  const unread = session.currentUnreadCount;
  const baseline = session.baselineUnreadCount;
  if (session.unreadCountStale) {
    lines.push('- Inbox unread count may be stale after a recent change; no unread delta is shown.');
  } else if (unread === null || baseline === null) {
    lines.push('- Inbox unread count is unavailable; no unread delta is shown.');
  } else {
    const counts = session.currentTodayEmailCount === null
      ? `${unread} unread`
      : `${unread} unread, ${session.currentTodayEmailCount} today`;
    const delta = unread - baseline;
    if (delta > 0) {
      lines.push(`- ${delta} new unread email${delta !== 1 ? 's' : ''} since session start (${counts})`);
    } else if (delta < 0) {
      const abs = Math.abs(delta);
      lines.push(`- ${abs} fewer unread since session start (${counts})`);
    } else {
      lines.push(`- No new unread emails since session start (${counts})`);
    }
  }

  // Next event. When the calendar read failed there is nothing to say about it.
  if (session.nextEvent) {
    const label = formatEventTime(session.nextEvent.startTime);
    lines.push(`- Next: "${session.nextEvent.summary}" ${label}`);
  } else if (session.nextEvent === null) {
    lines.push('- No more events today');
  }

  return `\n\n---\n**Session context** (${email}):\n${lines.join('\n')}`;
}

/** Format event start as relative ("in 25 min") or absolute ("at 2:30 PM"). */
function formatEventTime(startTime: string): string {
  if (!startTime) return '';
  try {
    const start = new Date(startTime);
    if (isNaN(start.getTime())) return `at ${startTime}`;

    const diffMs = start.getTime() - Date.now();
    if (diffMs < 0) return 'now (started)';

    const diffMin = Math.round(diffMs / 60_000);
    if (diffMin < 120) {
      return diffMin <= 1 ? 'in 1 min' : `in ${diffMin} min`;
    }

    return `at ${start.toLocaleTimeString('en-US', { hour: 'numeric', minute: '2-digit', hour12: true })}`;
  } catch {
    return `at ${startTime}`;
  }
}
