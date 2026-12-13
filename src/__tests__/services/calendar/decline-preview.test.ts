/**
 * Moving an event that declines conflicting invitations needs a preview first (ADR-309).
 *
 * An out-of-office or focus-time event made in Google Calendar can decline every invitation
 * that overlaps it. Moving or stretching it through `update` makes Google decline the
 * meetings in the new window and send the decline to each organizer, which the call never
 * sees. `previewUpdate` lists those meetings and mints the token; `update` refuses the move
 * without it. Every other update runs as before.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

vi.mock('../../../google/client.js');

import { call } from '../../../google/client.js';
import { calendarPatch } from '../../../services/calendar/patch.js';
import { runAsToolCall } from '../../../server/call-context.js';
import { loadManifest } from '../../../factory/generator.js';
import { configurePolicies, draftOnlyEmail, readOnly } from '../../../factory/safety.js';

const mockCall = vi.mocked(call);
const ACCOUNT = 'me@example.com';

const away = (mode: string, extra: Record<string, unknown> = {}) => ({
  id: 'ooo-1', summary: 'Away', eventType: 'outOfOffice', status: 'confirmed',
  start: { dateTime: '2027-03-01T09:00:00-06:00' }, end: { dateTime: '2027-03-01T17:00:00-06:00' },
  outOfOfficeProperties: { autoDeclineMode: mode, declineMessage: 'Out today' },
  ...extra,
});

/** What the calendar holds in the window the event would move into. */
const inNewWindow = [
  { id: 'inv-1', summary: 'Planning', status: 'confirmed',
    start: { dateTime: '2027-03-02T10:00:00-06:00' }, end: { dateTime: '2027-03-02T11:00:00-06:00' },
    organizer: { email: 'bob@example.com' },
    attendees: [{ email: ACCOUNT, self: true, responseStatus: 'needsAction' }, { email: 'bob@example.com', organizer: true }] },
  { id: 'own-1', summary: 'My own meeting', status: 'confirmed',
    start: { dateTime: '2027-03-02T13:00:00-06:00' }, end: { dateTime: '2027-03-02T14:00:00-06:00' },
    organizer: { email: ACCOUNT, self: true }, attendees: [{ email: ACCOUNT, self: true, organizer: true }] },
  { id: 'gone-1', summary: 'Already declined', status: 'confirmed',
    start: { dateTime: '2027-03-02T15:00:00-06:00' }, end: { dateTime: '2027-03-02T16:00:00-06:00' },
    organizer: { email: 'carol@example.com' }, attendees: [{ email: ACCOUNT, self: true, responseStatus: 'declined' }] },
  // The event itself, as an instance of a series: only the id check leaves it out.
  { id: 'ooo-1_20270302', recurringEventId: 'ooo-1', summary: 'Away (instance)', status: 'confirmed',
    start: { dateTime: '2027-03-02T09:00:00-06:00' }, end: { dateTime: '2027-03-02T17:00:00-06:00' },
    organizer: { email: 'someone@example.com' }, attendees: [{ email: ACCOUNT, self: true, responseStatus: 'accepted' }] },
  { id: 'ooo-1', summary: 'Away (itself)', status: 'confirmed',
    start: { dateTime: '2027-03-01T09:00:00-06:00' }, end: { dateTime: '2027-03-01T17:00:00-06:00' },
    organizer: { email: 'someone@example.com' }, attendees: [{ email: ACCOUNT, self: true, responseStatus: 'accepted' }] },
];

function calendarHolds(event: Record<string, unknown>) {
  mockCall.mockImplementation(async (_service: string, resource: string) => {
    if (resource === 'events.get') return event;
    if (resource === 'events.list') return { items: inNewWindow };
    if (resource === 'events.patch' || resource === 'events.update') return { id: event.id, summary: event.summary };
    if (resource === 'calendars.get') return { id: 'primary', timeZone: 'America/Chicago' };
    throw new Error(`unexpected ${resource}`);
  });
}

const move = { eventId: 'ooo-1', start: '2027-03-02T09:00:00-06:00', end: '2027-03-02T17:00:00-06:00' };
/** Every write the handler sent: events.patch, or the events.update that removes a Meet link. */
const patched = () => mockCall.mock.calls.filter((c) => c[1] === 'events.patch' || c[1] === 'events.update');
const update = (params: Record<string, unknown>) => runAsToolCall(() => calendarPatch.customHandlers!.update(params, ACCOUNT));
const preview = (params: Record<string, unknown>) => runAsToolCall(() => calendarPatch.customHandlers!.previewUpdate(params, ACCOUNT));

beforeEach(() => { mockCall.mockReset(); });

describe('update on an event that declines conflicting invitations', () => {
  it('refuses a move without a preview, and sends nothing', async () => {
    calendarHolds(away('declineAllConflictingInvitations'));

    const res = await update(move);

    expect(res.refs.blocked).toBe(true);
    expect(res.text).toContain('previewUpdate');
    expect(res.text).toContain('declines');
    expect(res.text.match(/\bso\b/g)).toHaveLength(1);
    expect(patched()).toEqual([]);
  });

  it('refuses stretching it by its end alone', async () => {
    calendarHolds(away('declineAllConflictingInvitations'));

    const res = await update({ eventId: 'ooo-1', end: '2027-03-03T17:00:00-06:00' });

    expect(res.refs.blocked).toBe(true);
    expect(patched()).toEqual([]);
  });

  it('applies the move with the token its preview returned', async () => {
    calendarHolds(away('declineAllConflictingInvitations'));

    const previewed = await preview(move);
    const res = await update({ ...move, previewToken: previewed.refs.previewToken });

    expect(res.refs.blocked).toBeUndefined();
    expect(patched()).toHaveLength(1);
    expect(patched()[0][2]).toMatchObject({ eventId: 'ooo-1', start: { dateTime: move.start }, end: { dateTime: move.end } });
  });

  it('refuses a token previewed for a different change', async () => {
    calendarHolds(away('declineAllConflictingInvitations'));

    const previewed = await preview(move);
    const res = await update({ ...move, end: '2027-03-02T18:00:00-06:00', previewToken: previewed.refs.previewToken });

    expect(res.refs.blocked).toBe(true);
    expect(res.text).toContain('does not match this change');
    expect(patched()).toEqual([]);
  });

  describe('with a guest list', () => {
    const guests = (bob: string) => ({ attendees: [
      { email: ACCOUNT, self: true, organizer: true, responseStatus: 'accepted' },
      { email: 'bob@example.com', responseStatus: bob },
    ] });
    const withGuests = { ...move, attendees: `${ACCOUNT}, bob@example.com` };

    it('accepts its token after a guest replies between the preview and the update', async () => {
      calendarHolds(away('declineAllConflictingInvitations', guests('needsAction')));
      const previewed = await preview(withGuests);
      calendarHolds(away('declineAllConflictingInvitations', guests('accepted')));

      const res = await update({ ...withGuests, previewToken: previewed.refs.previewToken });

      expect(res.refs.blocked).toBeUndefined();
      expect((patched()[0][2] as { attendees: unknown[] }).attendees[1]).toEqual({ email: 'bob@example.com', responseStatus: 'accepted' });
    });

    it('refuses its token when the guest list changed', async () => {
      calendarHolds(away('declineAllConflictingInvitations', guests('needsAction')));
      const previewed = await preview(withGuests);

      const res = await update({ ...withGuests, attendees: ACCOUNT, previewToken: previewed.refs.previewToken });

      expect(res.refs.blocked).toBe(true);
      expect(patched()).toEqual([]);
    });
  });

  it('refuses a token minted in the same call', async () => {
    calendarHolds(away('declineAllConflictingInvitations'));

    const res = await runAsToolCall(async () => {
      const previewed = await calendarPatch.customHandlers!.previewUpdate(move, ACCOUNT);
      return calendarPatch.customHandlers!.update({ ...move, previewToken: previewed.refs.previewToken }, ACCOUNT);
    });

    expect(res.refs.blocked).toBe(true);
    expect(patched()).toEqual([]);
  });

  it.each([
    ['a repeat rule alone', { eventId: 'ooo-1', recurrence: 'RRULE:FREQ=DAILY', timeZone: 'America/Chicago' }],
    ['a time zone alone', { eventId: 'ooo-1', timeZone: 'Europe/Amsterdam' }],
    ['a conversion to all-day', { eventId: 'ooo-1', start: '2027-03-02', end: '2027-03-02', allDay: true }],
    ['a move that also removes the Meet link', { ...move, meet: false }],
  ])('refuses %s without a preview', async (_label, params) => {
    calendarHolds(away('declineAllConflictingInvitations'));

    const res = await update(params);

    expect(res.refs.blocked).toBe(true);
    expect(patched()).toEqual([]);
  });

  it("refuses a token previewed before the event's decline mode changed", async () => {
    // Previewed while it declined only new invitations, which lists nothing; then switched in Calendar.
    calendarHolds(away('declineOnlyNewConflictingInvitations'));
    const previewed = await preview(move);
    calendarHolds(away('declineAllConflictingInvitations'));

    const res = await update({ ...move, previewToken: previewed.refs.previewToken });

    expect(res.refs.blocked).toBe(true);
    expect(patched()).toEqual([]);
  });

  it('gates a focus-time event the same way', async () => {
    calendarHolds({
      ...away('declineOnlyNewConflictingInvitations'), eventType: 'focusTime', outOfOfficeProperties: undefined,
      focusTimeProperties: { autoDeclineMode: 'declineOnlyNewConflictingInvitations', chatStatus: 'doNotDisturb' },
    });

    expect((await update(move)).refs.blocked).toBe(true);
  });

  it('lets a change that does not touch the timing through without a preview or an extra read', async () => {
    calendarHolds(away('declineAllConflictingInvitations'));

    const res = await update({ eventId: 'ooo-1', summary: 'Away (dentist)' });

    expect(res.refs.blocked).toBeUndefined();
    expect(mockCall.mock.calls.map((c) => c[1])).toEqual(['events.patch']);
  });

  it('lets a move of an event that declines nothing through', async () => {
    calendarHolds(away('declineNone'));

    const res = await update(move);

    expect(res.refs.blocked).toBeUndefined();
    expect(patched()).toHaveLength(1);
  });

  it('lets a move of an ordinary event through', async () => {
    calendarHolds({ id: 'ooo-1', summary: 'Standup', start: { dateTime: '2027-03-01T09:00:00-06:00' }, end: { dateTime: '2027-03-01T09:15:00-06:00' } });

    expect((await update(move)).refs.blocked).toBeUndefined();
    expect(patched()).toHaveLength(1);
  });
});

// Google mails each decline to the meeting's organizer, and sendUpdates does not govern it, so
// under draft-only-email the move is refused outright, as a forwarding filter is (ADR-309).
describe('under the draft-only-email policy', () => {
  beforeEach(() => configurePolicies([draftOnlyEmail]));
  afterEach(() => configurePolicies([]));

  it.each(['declineAllConflictingInvitations', 'declineOnlyNewConflictingInvitations'])(
    'refuses a move of an event that is set to %s, even with a token', async (mode) => {
      calendarHolds(away(mode));
      configurePolicies([]);
      const previewed = await preview(move);
      configurePolicies([draftOnlyEmail]);

      const res = await update({ ...move, previewToken: previewed.refs.previewToken });

      expect(res.refs.blocked).toBe(true);
      expect(res.text).toContain('draft-only-email');
      expect(patched()).toEqual([]);
    });

  it('says so in the preview, and mints no token', async () => {
    calendarHolds(away('declineAllConflictingInvitations'));

    const res = await preview(move);

    expect(res.text).toContain('draft-only-email');
    expect(res.refs.previewToken).toBeUndefined();
  });

  it('still lets an ordinary move through', async () => {
    calendarHolds(away('declineNone'));

    expect((await update(move)).refs.blocked).toBeUndefined();
  });
});

describe('a deleted event', () => {
  // events.get answers for a deleted event with status "cancelled" (#269).
  it('is refused, not previewed as live', async () => {
    calendarHolds(away('declineAllConflictingInvitations', { status: 'cancelled' }));

    const previewed = await preview(move);
    const res = await update(move);

    expect(previewed.text).toContain('This event was deleted');
    expect(previewed.refs.previewToken).toBeUndefined();
    expect(res.refs.blocked).toBe(true);
    expect(res.text).toContain('This event was deleted');
    expect(patched()).toEqual([]);
  });
});

describe('previewUpdate', () => {
  it('lists the invitations Google would decline and who hears about it', async () => {
    calendarHolds(away('declineAllConflictingInvitations'));

    const res = await preview(move);

    // Only invitations from others that are not already declined; not the event itself.
    expect(res.refs.wouldDecline).toBe(1);
    expect(res.text).toContain('decline 1 invitation that overlaps the new window');
    expect(res.text).toContain('Planning');
    expect(res.text).toContain('bob@example.com');
    expect(res.text).not.toContain('My own meeting');
    expect(res.text).not.toContain('Already declined');
    expect(res.text).toContain('Out today');
    expect(typeof res.refs.previewToken).toBe('string');
    expect(patched()).toEqual([]);
    const listed = mockCall.mock.calls.find((c) => c[1] === 'events.list')![2];
    expect(listed).toMatchObject({ timeMin: move.start, timeMax: move.end, singleEvents: true });
  });

  it('lists the window in absolute time when the move is given in local time and a zone', async () => {
    calendarHolds(away('declineAllConflictingInvitations'));

    await preview({ eventId: 'ooo-1', start: '2027-03-02T09:00:00', end: '2027-03-02T17:00:00', timeZone: 'America/Chicago' });

    const listed = mockCall.mock.calls.find((c) => c[1] === 'events.list')![2];
    // Google's events.list requires an offset; 09:00 in Chicago in March 2027 is 15:00 UTC.
    expect(listed).toMatchObject({ timeMin: '2027-03-02T15:00:00.000Z', timeMax: '2027-03-02T23:00:00.000Z' });
  });

  it("falls back to the calendar's zone for a local time when neither the change nor the event names one", async () => {
    calendarHolds(away('declineAllConflictingInvitations'));

    await preview({ eventId: 'ooo-1', start: '2027-03-02T09:00:00', end: '2027-03-02T17:00:00' });

    const listed = mockCall.mock.calls.find((c) => c[1] === 'events.list')![2];
    expect(listed).toMatchObject({ timeMin: '2027-03-02T15:00:00.000Z' });
  });

  it('does not count or deny declines for a repeat rule change, which it cannot enumerate', async () => {
    calendarHolds(away('declineAllConflictingInvitations'));

    const res = await preview({ eventId: 'ooo-1', recurrence: 'RRULE:FREQ=DAILY', timeZone: 'America/Chicago' });

    expect(res.text).toContain('cannot list');
    expect(res.text).not.toContain('nothing is declined');
    expect(res.refs.wouldDecline).toBeUndefined();
    expect(typeof res.refs.previewToken).toBe('string');
    expect(mockCall.mock.calls.some((c) => c[1] === 'events.list')).toBe(false);
  });

  it('does not claim "at least 0" when a full first page holds nothing it would decline', async () => {
    calendarHolds(away('declineAllConflictingInvitations'));
    const base = mockCall.getMockImplementation()!;
    mockCall.mockImplementation(async (...args: Parameters<typeof base>) =>
      args[1] === 'events.list' ? { items: [], nextPageToken: 'more' } : base(...args));

    const res = await preview(move);

    expect(res.text).not.toContain('at least 0');
    expect(res.text).toContain('did not check');
  });

  it('is allowed under the read-only safety policy, since it only reads', () => {
    expect(readOnly.evaluate([], { operation: 'previewUpdate', account: ACCOUNT, params: {} } as never, 'calendar', undefined as never))
      .toEqual({ action: 'allow' });
  });

  it('says no existing meeting is declined for an event that declines only new invitations', async () => {
    calendarHolds(away('declineOnlyNewConflictingInvitations'));

    const res = await preview(move);

    expect(res.refs.wouldDecline).toBe(0);
    expect(res.text).toContain('invitations that arrive later');
    expect(typeof res.refs.previewToken).toBe('string');
    expect(mockCall.mock.calls.some((c) => c[1] === 'events.list')).toBe(false);
  });

  it('says no preview is needed for a change that declines nothing', async () => {
    calendarHolds(away('declineNone'));

    const res = await preview(move);

    expect(res.text).toContain('needs no preview');
    expect(res.refs.previewToken).toBeUndefined();
  });

  it('is declared in the manifest with update, which takes the token', () => {
    const ops = loadManifest().services.calendar.operations;
    expect(ops.previewUpdate).toBeDefined();
    expect(ops.previewUpdate.type).not.toBe('action');
    expect(Object.keys(ops.previewUpdate.params ?? {})).toEqual(
      expect.arrayContaining(['eventId', 'start', 'end', 'recurrence', 'allDay', 'timeZone']),
    );
    expect(ops.update.params?.previewToken?.type).toBe('string');
  });
});
