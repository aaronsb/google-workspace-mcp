/**
 * A birthday's yearly rule follows its date: Google requires `BYMONTH=2;BYMONTHDAY=-1` for one on
 * 29 February and a plain yearly rule otherwise. Measured live (2026-12-10): moving a birthday
 * onto 29 February without the rule is refused, and moving it off 29 February is accepted with
 * the old rule kept, so the birthday then repeats on the last day of February. `update` sets the
 * rule that matches the new date.
 */
import { beforeEach, describe, expect, it, vi } from 'vitest';

vi.mock('../../../google/client.js');

import { call } from '../../../google/client.js';
import { calendarPatch } from '../../../services/calendar/patch.js';

const mockCall = vi.mocked(call);

const birthday = (date: string, rule: string) => ({
  id: 'bday-1', summary: 'Birthday', eventType: 'birthday',
  start: { date }, end: { date }, recurrence: [rule],
});

function calendarHolds(event: Record<string, unknown>) {
  mockCall.mockImplementation(async (_service: string, resource: string) => {
    if (resource === 'events.get') return event;
    if (resource === 'events.patch') return { id: event.id, summary: event.summary };
    throw new Error(`unexpected ${resource}`);
  });
}

const sent = () => mockCall.mock.calls.find((c) => c[1] === 'events.patch')![2] as Record<string, unknown>;
const update = (params: Record<string, unknown>) => calendarPatch.customHandlers!.update(params, 'me@example.com');

beforeEach(() => { mockCall.mockReset(); });

describe('moving a birthday', () => {
  it('gives it the 29 February rule when it moves onto 29 February', async () => {
    calendarHolds(birthday('2027-03-01', 'RRULE:FREQ=YEARLY'));

    await update({ eventId: 'bday-1', start: '2028-02-29', end: '2028-02-29', allDay: true });

    expect(sent().recurrence).toEqual(['RRULE:FREQ=YEARLY;BYMONTH=2;BYMONTHDAY=-1']);
  });

  it('gives it the plain yearly rule when it moves off 29 February', async () => {
    calendarHolds(birthday('2028-02-29', 'RRULE:FREQ=YEARLY;BYMONTH=2;BYMONTHDAY=-1'));

    await update({ eventId: 'bday-1', start: '2028-03-01', end: '2028-03-01', allDay: true });

    expect(sent().recurrence).toEqual(['RRULE:FREQ=YEARLY']);
  });

  it('leaves the rule of an ordinary all-day event alone', async () => {
    calendarHolds({ id: 'ev-1', summary: 'Holiday', start: { date: '2027-03-01' }, end: { date: '2027-03-02' } });

    await update({ eventId: 'ev-1', start: '2028-02-29', end: '2028-02-29', allDay: true });

    expect(sent()).not.toHaveProperty('recurrence');
  });
});
