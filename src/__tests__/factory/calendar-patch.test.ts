import { vi } from 'vitest';

// Registered here, not in the shared helper: vi.mock hoists per-file.
// ONE seam (ADR-103): every calendar operation — agenda, freebusy, create,
// update, delete — goes through the Google API client we own. Nothing shells
// out, so the client is the only thing that needs mocking.
vi.mock('../../google/client.js');
/**
 * Tests for the calendar service patch — custom handlers and formatters
 * that extend the factory-generated handler.
 */
import { beforeEach, describe, expect, it } from 'vitest';

import { mockCall } from '../server/handlers/__mocks__/client.js';
import {
  calendarEventsListResponse, calendarInsertResponse,
  calendarFreeBusyResponse, calendarFreeBusyErrorResponse,
} from '../server/handlers/__mocks__/fixtures.js';
import { requestFor, queryOf } from '../support/request.js';
import { calendarPatch } from '../../services/calendar/patch.js';
import { loadManifest, buildResourceParams } from '../../factory/generator.js';
import type { PatchContext } from '../../factory/types.js';

function ctx(overrides: Partial<PatchContext> = {}): PatchContext {
  return {
    operation: 'list',
    params: {},
    account: 'user@test.com',
    ...overrides,
  };
}

describe('calendarPatch', () => {
  beforeEach(() => {
    mockCall.mockReset();
  });

  describe('formatList (events)', () => {
    it('defaults calendarId to primary in refs', () => {
      const result = calendarPatch.formatList!(calendarEventsListResponse, ctx({ operation: 'list' }));
      expect(result.refs.calendarId).toBe('primary');
    });

    it('enriches refs with calendarId for shared calendars', () => {
      const result = calendarPatch.formatList!(
        calendarEventsListResponse,
        ctx({ operation: 'list', params: { calendarId: 'shared@test.com' } }),
      );
      expect(result.refs.calendarId).toBe('shared@test.com');
    });

    it('adds calendar hint to output header for non-primary calendars', () => {
      const result = calendarPatch.formatList!(
        calendarEventsListResponse,
        ctx({ operation: 'list', params: { calendarId: 'shared@test.com' } }),
      );
      expect(result.text).toContain('calendar: shared@test.com');
    });

    it('does not add hint for primary calendar', () => {
      const result = calendarPatch.formatList!(calendarEventsListResponse, ctx({ operation: 'list' }));
      expect(result.text).not.toContain('calendar:');
    });
  });

  describe('beforeExecute.list', () => {
    // The hook used to do JSON surgery on a `--params` argv slot. It now takes
    // the params themselves, so the assertion looks at the params.
    it('defaults timeMin to the start of today when the caller gave none', async () => {
      const params = await calendarPatch.beforeExecute!.list({ calendarId: 'primary' }, ctx());
      expect(typeof params.timeMin).toBe('string');
      const now = new Date();
      const todayStart = new Date(now.getFullYear(), now.getMonth(), now.getDate()).toISOString();
      expect(params.timeMin).toBe(todayStart);
      expect(params.calendarId).toBe('primary'); // untouched params survive
    });

    it('leaves an explicit timeMin alone', async () => {
      const params = await calendarPatch.beforeExecute!.list({ timeMin: '2026-01-01T00:00:00Z' }, ctx());
      expect(params.timeMin).toBe('2026-01-01T00:00:00Z');
    });
  });

  describe('agenda custom handler', () => {
    // Agenda is built from raw Google: calendarList.list -> events.list per
    // calendar -> merge. These assert the two things that actually determine the
    // answer — the TIME WINDOW sent to Google, and the merge.
    //
    // calendarId is always set from the calendar we QUERIED, so it can never be
    // missing; there is deliberately no organizer-email fallback to test.

    /** Two calendars, one event each, so we can see the merge. */
    function mockTwoCalendars() {
      mockCall.mockImplementation(async (_service: string, resource: string, params: Record<string, unknown>) => {
        if (resource === 'calendarList.list') {
          return { items: [
            { id: 'work@test.com', summary: 'Work' },
            { id: 'home@test.com', summary: 'Home' },
          ] };
        }
        if (resource === 'events.list') {
          const isWork = params.calendarId === 'work@test.com';
          return { items: [{
            id: isWork ? 'evt-work' : 'evt-home',
            summary: isWork ? 'Standup' : 'Dentist',
            start: { dateTime: isWork ? '2026-07-12T09:00:00Z' : '2026-07-12T15:00:00Z' },
            end: { dateTime: isWork ? '2026-07-12T09:30:00Z' : '2026-07-12T16:00:00Z' },
          }] };
        }
        return {};
      });
    }

    /** The timeMin/timeMax we actually sent to Google, for the first events.list. */
    function windowSent() {
      const call = mockCall.mock.calls.find((c) => c[1] === 'events.list');
      const params = call![2] as { timeMin: string; timeMax: string };
      return { min: new Date(params.timeMin), max: new Date(params.timeMax) };
    }

    const DAY_MS = 24 * 60 * 60 * 1000;

    it('defaults to a one-day window starting at midnight today', async () => {
      mockTwoCalendars();
      await calendarPatch.customHandlers!.agenda({}, 'user@test.com');

      const { min, max } = windowSent();
      expect(min.getHours()).toBe(0);        // midnight LOCAL, not "now"
      expect(min.getMinutes()).toBe(0);
      expect(Math.round((max.getTime() - min.getTime()) / DAY_MS)).toBe(1);
    });

    it('week gives a 7-day window that still starts at midnight today', async () => {
      mockTwoCalendars();
      await calendarPatch.customHandlers!.agenda({ week: true }, 'user@test.com');

      const { min, max } = windowSent();
      // The bug this fixes: a ROLLING [now, now+7d] window means asking for your
      // week at 11am silently hides your 9am meeting.
      expect(min.getHours()).toBe(0);
      expect(Math.round((max.getTime() - min.getTime()) / DAY_MS)).toBe(7);
    });

    it('tomorrow gives the single day AFTER today', async () => {
      mockTwoCalendars();
      await calendarPatch.customHandlers!.agenda({ tomorrow: true }, 'user@test.com');

      const { min, max } = windowSent();
      const midnightToday = new Date();
      midnightToday.setHours(0, 0, 0, 0);
      expect(Math.round((min.getTime() - midnightToday.getTime()) / DAY_MS)).toBe(1);
      expect(Math.round((max.getTime() - min.getTime()) / DAY_MS)).toBe(1);
    });

    it('days: N gives an N-day window', async () => {
      mockTwoCalendars();
      await calendarPatch.customHandlers!.agenda({ days: 3 }, 'user@test.com');

      const { min, max } = windowSent();
      expect(Math.round((max.getTime() - min.getTime()) / DAY_MS)).toBe(3);
    });

    it('merges events from every calendar, sorted by start', async () => {
      mockTwoCalendars();
      const result = await calendarPatch.customHandlers!.agenda({}, 'user@test.com');

      const events = result.refs.events as Array<{ id: string; calendarId: string }>;
      expect(events.map((e) => e.id)).toEqual(['evt-work', 'evt-home']);   // 09:00 before 15:00
      expect(result.refs.count).toBe(2);
      expect(result.text).toContain('Standup');
      expect(result.text).toContain('Dentist');
    });

    it('carries the calendarId of the calendar each event came FROM', async () => {
      mockTwoCalendars();
      const result = await calendarPatch.customHandlers!.agenda({}, 'user@test.com');

      // This is the whole reason agenda exists rather than list: a follow-up `get`
      // on a shared calendar needs to know WHICH calendar. It is now always known,
      // because we set it from the calendar we queried.
      const events = result.refs.events as Array<{ id: string; calendarId: string }>;
      expect(events).toEqual([
        { id: 'evt-work', calendarId: 'work@test.com', summary: 'Standup' },
        { id: 'evt-home', calendarId: 'home@test.com', summary: 'Dentist' },
      ]);
    });

    it('filters to one calendar by id or by name substring', async () => {
      mockTwoCalendars();
      const result = await calendarPatch.customHandlers!.agenda({ calendarId: 'Work' }, 'user@test.com');

      const listed = mockCall.mock.calls.filter((c) => c[1] === 'events.list');
      expect(listed).toHaveLength(1);
      expect((listed[0][2] as { calendarId: string }).calendarId).toBe('work@test.com');
      expect(result.refs.count).toBe(1);
    });

    it('SURFACES an unreadable calendar instead of silently dropping it', async () => {
      // Swallowing a per-calendar failure means a calendar you have lost access to
      // contributes zero events and says NOTHING. Surface it instead.
      mockCall.mockImplementation(async (_service: string, resource: string, params: Record<string, unknown>) => {
        if (resource === 'calendarList.list') {
          return { items: [
            { id: 'ok@test.com', summary: 'Fine' },
            { id: 'gone@test.com', summary: 'Revoked' },
          ] };
        }
        if (params.calendarId === 'gone@test.com') throw new Error('Not Found');
        return { items: [{
          id: 'evt-1', summary: 'Standup',
          start: { dateTime: '2026-07-12T09:00:00Z' },
          end: { dateTime: '2026-07-12T09:30:00Z' },
        }] };
      });

      const result = await calendarPatch.customHandlers!.agenda({}, 'user@test.com');

      expect(result.refs.count).toBe(1);                      // the good calendar still works
      expect(result.text).toContain('Revoked');               // and the broken one is REPORTED
      expect(result.text).toContain('could not be read');
      expect(result.refs.unreadableCalendars).toHaveLength(1);
    });
  });

  describe('freebusy custom handler', () => {
    it('requires timeMin and timeMax', async () => {
      await expect(
        calendarPatch.customHandlers!.freebusy({ timeMax: 'Y' }, 'user@test.com'),
      ).rejects.toThrow('timeMin');
      await expect(
        calendarPatch.customHandlers!.freebusy({ timeMin: 'X' }, 'user@test.com'),
      ).rejects.toThrow('timeMax');
      expect(mockCall).not.toHaveBeenCalled();
    });

    it('sends the whole query as the POST body, with own calendar in items', async () => {
      mockCall.mockResolvedValue(calendarFreeBusyResponse);
      await calendarPatch.customHandlers!.freebusy(
        { timeMin: '2026-04-09T08:00:00Z', timeMax: '2026-04-09T17:00:00Z' },
        'user@test.com',
      );

      expect(mockCall).toHaveBeenCalledWith(
        'calendar',
        'freebusy.query',
        {
          timeMin: '2026-04-09T08:00:00Z',
          timeMax: '2026-04-09T17:00:00Z',
          items: [{ id: 'user@test.com' }],
        },
        expect.objectContaining({ account: 'user@test.com' }),
      );
    });

    it('puts nothing in the query string (the original bug)', async () => {
      mockCall.mockResolvedValue(calendarFreeBusyResponse);
      await calendarPatch.customHandlers!.freebusy(
        { timeMin: 'X', timeMax: 'Y' },
        'user@test.com',
      );

      // freebusy.query declares no query params: timeMin/timeMax/items are the
      // request BODY. Passing them as query params returned an empty result.
      const request = await requestFor('calendar', 'freebusy.query', mockCall.mock.calls[0][2]);
      expect(request.method).toBe('POST');
      expect(queryOf(request)).toEqual({});
      expect(request.body).toEqual({ timeMin: 'X', timeMax: 'Y', items: [{ id: 'user@test.com' }] });
    });

    it('includes attendees in items', async () => {
      mockCall.mockResolvedValue(calendarFreeBusyResponse);
      await calendarPatch.customHandlers!.freebusy(
        { timeMin: 'X', timeMax: 'Y', attendees: 'colleague@test.com, other@test.com' },
        'user@test.com',
      );

      expect(mockCall.mock.calls[0][2].items).toEqual([
        { id: 'user@test.com' },
        { id: 'colleague@test.com' },
        { id: 'other@test.com' },
      ]);
    });

    it('deduplicates own email from attendees', async () => {
      mockCall.mockResolvedValue(calendarFreeBusyResponse);
      await calendarPatch.customHandlers!.freebusy(
        { timeMin: 'X', timeMax: 'Y', attendees: 'user@test.com, colleague@test.com' },
        'user@test.com',
      );

      expect(mockCall.mock.calls[0][2].items).toEqual([
        { id: 'user@test.com' },
        { id: 'colleague@test.com' },
      ]);
    });

    it('deduplicates across attendees and calendarId params', async () => {
      mockCall.mockResolvedValue(calendarFreeBusyResponse);
      await calendarPatch.customHandlers!.freebusy(
        { timeMin: 'X', timeMax: 'Y', attendees: 'a@test.com', calendarId: 'a@test.com, b@test.com' },
        'user@test.com',
      );

      expect(mockCall.mock.calls[0][2].items).toEqual([
        { id: 'user@test.com' },
        { id: 'a@test.com' },
        { id: 'b@test.com' },
      ]);
    });

    it('formats busy blocks with human-readable times', async () => {
      mockCall.mockResolvedValue(calendarFreeBusyResponse);
      const result = await calendarPatch.customHandlers!.freebusy(
        { timeMin: 'X', timeMax: 'Y' },
        'user@test.com',
      );

      expect(result.text).toContain('## Availability');
      expect(result.text).toContain('user@test.com');
      expect(result.text).toContain('2 busy blocks');
      expect(result.text).toContain('colleague@test.com');
      expect(result.text).toContain('Free for entire range');
    });

    it('populates busyBlocks in refs', async () => {
      mockCall.mockResolvedValue(calendarFreeBusyResponse);
      const result = await calendarPatch.customHandlers!.freebusy(
        { timeMin: 'X', timeMax: 'Y' },
        'user@test.com',
      );

      const busy = result.refs.busyBlocks as Array<{ calendar: string }>;
      expect(busy).toHaveLength(2);
      expect(busy[0].calendar).toBe('user@test.com');
    });

    it('surfaces API errors per calendar instead of showing Free', async () => {
      mockCall.mockResolvedValue(calendarFreeBusyErrorResponse);
      const result = await calendarPatch.customHandlers!.freebusy(
        { timeMin: 'X', timeMax: 'Y' },
        'user@test.com',
      );

      expect(result.text).toContain('Unable to check (notFound)');
      expect(result.text).not.toContain('private@test.com**: Free');
    });
  });

  describe('create custom handler', () => {
    // create is events.insert with a JSON body, so these assert what Google is
    // actually sent.

    it('routes via events.insert with the event in the body', async () => {
      mockCall.mockResolvedValue(calendarInsertResponse);
      await calendarPatch.customHandlers!.create(
        { summary: 'Meeting', start: '2026-05-01T10:00:00Z', end: '2026-05-01T11:00:00Z', location: 'Room A' },
        'user@test.com',
      );

      const [service, resourcePath, params, options] = mockCall.mock.calls[0];
      expect(service).toBe('calendar');
      expect(resourcePath).toBe('events.insert');
      expect(options).toMatchObject({ account: 'user@test.com' });

      const request = await requestFor('calendar', 'events.insert', params);
      expect(request.method).toBe('POST');
      expect(request.url).toContain('/calendars/primary/events');
      expect(request.body).toMatchObject({
        summary: 'Meeting',
        location: 'Room A',
        start: { dateTime: '2026-05-01T10:00:00Z' },
        end: { dateTime: '2026-05-01T11:00:00Z' },
      });
    });

    it('asks Google to mint a Meet link when meet: true', async () => {
      mockCall.mockResolvedValue(calendarInsertResponse);
      const result = await calendarPatch.customHandlers!.create(
        { summary: 'Meeting', start: 'X', end: 'Y', meet: true },
        'user@test.com',
      );

      // The flag was `--meet`. The reality is a conferenceData.createRequest in
      // the body PLUS conferenceDataVersion=1 in the query — without the latter
      // Google accepts the request and silently ignores the conference.
      const request = await requestFor('calendar', 'events.insert', mockCall.mock.calls[0][2]);
      expect(queryOf(request).conferenceDataVersion).toBe('1');
      const conferenceData = request.body!.conferenceData as Record<string, any>;
      expect(conferenceData.conferenceSolutionKey).toBeUndefined();
      expect(conferenceData.createRequest.conferenceSolutionKey.type).toBe('hangoutsMeet');
      expect(conferenceData.createRequest.requestId).toEqual(expect.any(String));

      expect(result.text).toContain('with Google Meet');
    });

    it('reuses the same requestId for an identical event (idempotency key)', async () => {
      // requestId is Google's idempotency key: a retried create with the same key
      // reuses the conference instead of minting a second one.
      mockCall.mockResolvedValue(calendarInsertResponse);
      const args = { summary: 'Meeting', start: 'X', end: 'Y', meet: true };

      await calendarPatch.customHandlers!.create(args, 'user@test.com');
      await calendarPatch.customHandlers!.create(args, 'user@test.com');

      const requestIdOf = (i: number) =>
        ((mockCall.mock.calls[i][2].conferenceData as any).createRequest.requestId as string);
      expect(requestIdOf(0)).toBe(requestIdOf(1));

      // ...and a DIFFERENT event must not collide with it.
      await calendarPatch.customHandlers!.create({ ...args, summary: 'Other' }, 'user@test.com');
      expect(requestIdOf(2)).not.toBe(requestIdOf(0));
    });

    it('sends no conferenceData at all when meet is false/undefined', async () => {
      mockCall.mockResolvedValue(calendarInsertResponse);
      await calendarPatch.customHandlers!.create(
        { summary: 'Meeting', start: 'X', end: 'Y' },
        'user@test.com',
      );

      const params = mockCall.mock.calls[0][2];
      expect(params.conferenceData).toBeUndefined();
      expect(params.conferenceDataVersion).toBeUndefined();
      const request = await requestFor('calendar', 'events.insert', params);
      expect(request.body!.conferenceData).toBeUndefined();
      expect(queryOf(request).conferenceDataVersion).toBeUndefined();
    });

    it('includes calendarId in refs', async () => {
      mockCall.mockResolvedValue(calendarInsertResponse);
      const result = await calendarPatch.customHandlers!.create(
        { summary: 'X', start: 'Y', end: 'Z', calendarId: 'shared@test.com' },
        'user@test.com',
      );

      expect(result.refs.calendarId).toBe('shared@test.com');
      expect(result.text).toContain('**Calendar:** shared@test.com');
      const request = await requestFor('calendar', 'events.insert', mockCall.mock.calls[0][2]);
      expect(request.url).toContain('/calendars/shared%40test.com/events');
    });

    it('defaults calendarId to primary', async () => {
      mockCall.mockResolvedValue(calendarInsertResponse);
      const result = await calendarPatch.customHandlers!.create(
        { summary: 'X', start: 'Y', end: 'Z' },
        'user@test.com',
      );

      expect(result.refs.calendarId).toBe('primary');
      expect(mockCall.mock.calls[0][2].calendarId).toBe('primary');
    });

    it('converts comma-separated attendees into an array of {email} objects', async () => {
      // What determines whether the guests are actually invited is the SHAPE of
      // `attendees` in the JSON body: an array of {email} objects.
      mockCall.mockResolvedValue(calendarInsertResponse);
      await calendarPatch.customHandlers!.create(
        { summary: 'X', start: 'Y', end: 'Z', attendees: 'a@b.com, c@d.com' },
        'user@test.com',
      );

      const request = await requestFor('calendar', 'events.insert', mockCall.mock.calls[0][2]);
      expect(request.body!.attendees).toEqual([
        { email: 'a@b.com' },
        { email: 'c@d.com' },
      ]);
    });

    describe('all-day events (allDay: true)', () => {
      it('sends date fields, with an EXCLUSIVE end computed from the inclusive last day', async () => {
        // The Calendar API's all-day end date is one day AFTER the last day of
        // the event. The caller thinks in inclusive days, so '2026-07-12' as the
        // last day must become end.date '2026-07-13'.
        mockCall.mockResolvedValue(calendarInsertResponse);
        await calendarPatch.customHandlers!.create(
          { summary: 'Vacation', start: '2026-07-12', end: '2026-07-12', allDay: true },
          'user@test.com',
        );

        const request = await requestFor('calendar', 'events.insert', mockCall.mock.calls[0][2]);
        expect(request.body!.start).toEqual({ date: '2026-07-12' });
        expect(request.body!.end).toEqual({ date: '2026-07-13' });
        expect(request.body!.dateTime).toBeUndefined();
      });

      it('extends a multi-day inclusive range by one day for the API', async () => {
        mockCall.mockResolvedValue(calendarInsertResponse);
        await calendarPatch.customHandlers!.create(
          { summary: 'Conference', start: '2026-07-12', end: '2026-07-14', allDay: true },
          'user@test.com',
        );

        const request = await requestFor('calendar', 'events.insert', mockCall.mock.calls[0][2]);
        expect(request.body!.start).toEqual({ date: '2026-07-12' });
        expect(request.body!.end).toEqual({ date: '2026-07-15' });
      });

      it('defaults a missing end to the start date (a one-day event)', async () => {
        mockCall.mockResolvedValue(calendarInsertResponse);
        await calendarPatch.customHandlers!.create(
          { summary: 'Birthday', start: '2026-07-12', allDay: true },
          'user@test.com',
        );

        const request = await requestFor('calendar', 'events.insert', mockCall.mock.calls[0][2]);
        expect(request.body!.start).toEqual({ date: '2026-07-12' });
        expect(request.body!.end).toEqual({ date: '2026-07-13' });
      });

      it('uses the date part when an ISO datetime is passed', async () => {
        mockCall.mockResolvedValue(calendarInsertResponse);
        await calendarPatch.customHandlers!.create(
          { summary: 'Holiday', start: '2026-07-12T00:00:00Z', end: '2026-07-14T23:59:59Z', allDay: true },
          'user@test.com',
        );

        const request = await requestFor('calendar', 'events.insert', mockCall.mock.calls[0][2]);
        expect(request.body!.start).toEqual({ date: '2026-07-12' });
        expect(request.body!.end).toEqual({ date: '2026-07-15' });
      });

      it('rejects values that are not dates', async () => {
        await expect(
          calendarPatch.customHandlers!.create(
            { summary: 'X', start: 'noon-ish', allDay: true },
            'user@test.com',
          ),
        ).rejects.toThrow(/YYYY-MM-DD/);
        expect(mockCall).not.toHaveBeenCalled();
      });

      it('still requires an end for TIMED events (the all-day-only relaxation)', async () => {
        await expect(
          calendarPatch.customHandlers!.create(
            { summary: 'Meeting', start: '2026-07-12T09:00:00Z' },
            'user@test.com',
          ),
        ).rejects.toThrow(/end is required for timed events/);
        expect(mockCall).not.toHaveBeenCalled();
      });

      it('renders the inclusive range and marks the event all-day', async () => {
        mockCall.mockResolvedValue(calendarInsertResponse);
        const result = await calendarPatch.customHandlers!.create(
          { summary: 'Trip', start: '2026-07-12', end: '2026-07-14', allDay: true },
          'user@test.com',
        );

        expect(result.text).toContain('(all day)');
        expect(result.text).toContain('**When:** 2026-07-12 – 2026-07-14');
        expect(result.refs.allDay).toBe(true);
        expect(result.refs.start).toBe('2026-07-12');
        expect(result.refs.end).toBe('2026-07-14');
      });

      it('renders a single-day event as just its date', async () => {
        mockCall.mockResolvedValue(calendarInsertResponse);
        const result = await calendarPatch.customHandlers!.create(
          { summary: 'Trip', start: '2026-07-12', allDay: true },
          'user@test.com',
        );

        expect(result.text).toContain('**When:** 2026-07-12');
        expect(result.text).not.toContain(' – ');
      });

      it('scopes the Meet idempotency key to allDay so timed/all-day twins differ', async () => {
        mockCall.mockResolvedValue(calendarInsertResponse);
        await calendarPatch.customHandlers!.create(
          { summary: 'X', start: '2026-07-12', end: '2026-07-12', allDay: true, meet: true },
          'user@test.com',
        );
        await calendarPatch.customHandlers!.create(
          { summary: 'X', start: '2026-07-12T00:00:00Z', end: '2026-07-12T01:00:00Z', meet: true },
          'user@test.com',
        );

        const requestIdOf = (i: number) =>
          ((mockCall.mock.calls[i][2].conferenceData as any).createRequest.requestId as string);
        expect(requestIdOf(0)).not.toBe(requestIdOf(1));
      });
    });
  });

  describe('update custom handler', () => {
    it('requires eventId', async () => {
      await expect(
        calendarPatch.customHandlers!.update({ summary: 'X' }, 'user@test.com'),
      ).rejects.toThrow('eventId');
    });

    it('rejects updates with no fields to change', async () => {
      await expect(
        calendarPatch.customHandlers!.update({ eventId: 'evt-1' }, 'user@test.com'),
      ).rejects.toThrow('at least one field');
      expect(mockCall).not.toHaveBeenCalled();
    });

    it('routes via events.patch, with the ids in the path and the changes in the body', async () => {
      mockCall.mockResolvedValue({ id: 'evt-1', summary: 'New title' });
      await calendarPatch.customHandlers!.update(
        { eventId: 'evt-1', summary: 'New title' },
        'user@test.com',
      );

      const [service, resourcePath, params, options] = mockCall.mock.calls[0];
      expect(service).toBe('calendar');
      expect(resourcePath).toBe('events.patch');
      expect(options).toMatchObject({ account: 'user@test.com' });
      expect(params).toEqual({ calendarId: 'primary', eventId: 'evt-1', sendUpdates: 'all', summary: 'New title' });

      // The manifest-driven path would have sent an empty body and Google would
      // have returned 200 without applying anything. Assert the split explicitly.
      const request = await requestFor('calendar', 'events.patch', params);
      expect(request.method).toBe('PATCH');
      expect(request.body).toEqual({ summary: 'New title' });
      expect(request.url).toContain('/calendars/primary/events/evt-1');
    });

    it('maps start and end to dateTime objects', async () => {
      mockCall.mockResolvedValue({ id: 'evt-1' });
      await calendarPatch.customHandlers!.update(
        { eventId: 'evt-1', start: '2026-05-01T10:00:00Z', end: '2026-05-01T11:00:00Z' },
        'user@test.com',
      );

      const body = (await requestFor('calendar', 'events.patch', mockCall.mock.calls.find((c) => c[1] === 'events.patch')![2])).body!;
      // The null counterpart is what lets events.patch clear an all-day event's
      // `date` fields; without it the merge leaves both shapes set and Google 400s.
      expect(body.start).toEqual({ dateTime: '2026-05-01T10:00:00Z', date: null });
      expect(body.end).toEqual({ dateTime: '2026-05-01T11:00:00Z', date: null });
    });

    it('maps start and end to exclusive date fields when allDay: true', async () => {
      mockCall.mockResolvedValue({ id: 'evt-1' });
      await calendarPatch.customHandlers!.update(
        { eventId: 'evt-1', start: '2026-07-12', end: '2026-07-14', allDay: true },
        'user@test.com',
      );

      const body = (await requestFor('calendar', 'events.patch', mockCall.mock.calls.find((c) => c[1] === 'events.patch')![2])).body!;
      expect(body.start).toEqual({ date: '2026-07-12', dateTime: null });
      expect(body.end).toEqual({ date: '2026-07-15', dateTime: null });
    });

    it('shortens an already-all-day event when only the end is patched', async () => {
      // An end without a start has no anchor, so the end date itself is the
      // inclusive last day (exclusive end = date + 1). `body.start` stays unset,
      // so the event keeps the start it already had.
      mockCall
        .mockResolvedValueOnce({ id: 'evt-1', start: { date: '2026-07-18' } })
        .mockResolvedValueOnce({ id: 'evt-1' });

      await calendarPatch.customHandlers!.update(
        { eventId: 'evt-1', end: '2026-07-20', allDay: true },
        'user@test.com',
      );

      const body = (await requestFor('calendar', 'events.patch', mockCall.mock.calls[1][2])).body!;
      expect(body.end).toEqual({ date: '2026-07-21', dateTime: null });
      expect(body.start).toBeUndefined();
    });

    it('derives the missing start from the event on record when converting TO all-day', async () => {
      // A datetime projects onto a date by taking its date part, so the side the
      // caller left out is recoverable. Deriving from the EXISTING start rather
      // than from the supplied end keeps the event's span.
      mockCall
        .mockResolvedValueOnce({
          id: 'evt-1',
          start: { dateTime: '2026-07-18T09:00:00Z' },
          end: { dateTime: '2026-07-18T10:00:00Z' },
        })
        .mockResolvedValueOnce({ id: 'evt-1' });

      await calendarPatch.customHandlers!.update(
        { eventId: 'evt-1', end: '2026-07-20', allDay: true },
        'user@test.com',
      );

      const body = (await requestFor('calendar', 'events.patch', mockCall.mock.calls[1][2])).body!;
      expect(body.start).toEqual({ date: '2026-07-18', dateTime: null });
      expect(body.end).toEqual({ date: '2026-07-21', dateTime: null });
    });

    it('refuses to invent a time of day when converting FROM all-day', async () => {
      // The missing side would be a datetime. Any default silently rewrites when
      // the event happens, so this is the caller's choice to make, not ours.
      mockCall.mockResolvedValueOnce({
        id: 'evt-1',
        start: { date: '2026-07-18' },
        end: { date: '2026-07-19' },
      });

      await expect(
        calendarPatch.customHandlers!.update(
          { eventId: 'evt-1', start: '2026-07-18T09:00:00Z' },
          'user@test.com',
        ),
      ).rejects.toThrow(/time of day/);

      // Only the lookup happened — no patch was attempted.
      expect(mockCall).toHaveBeenCalledTimes(1);
    });

    it('spends one read, to check the event declines nothing, when both start and end are supplied', async () => {
      // A move of an event that declines conflicting invitations needs a preview (ADR-309),
      // so its timing changes cost one read; the shape of the event needs no second one.
      mockCall.mockResolvedValue({ id: 'evt-1' });

      await calendarPatch.customHandlers!.update(
        { eventId: 'evt-1', start: '2026-07-12', end: '2026-07-14', allDay: true },
        'user@test.com',
      );

      expect(mockCall.mock.calls.map((c) => c[1])).toEqual(['events.get', 'events.patch']);
    });

    it('converts comma-separated attendees string into array of {email}', async () => {
      mockCall.mockResolvedValue({ id: 'evt-1' });
      await calendarPatch.customHandlers!.update(
        { eventId: 'evt-1', attendees: 'a@b.com, c@d.com , e@f.com' },
        'user@test.com',
      );

      const body = (await requestFor('calendar', 'events.patch', mockCall.mock.calls.find((c) => c[1] === 'events.patch')![2])).body!;
      expect(body.attendees).toEqual([
        { email: 'a@b.com' },
        { email: 'c@d.com' },
        { email: 'e@f.com' },
      ]);
    });

    it('clears attendees when attendees is an empty string', async () => {
      mockCall.mockResolvedValue({ id: 'evt-1' });
      await calendarPatch.customHandlers!.update(
        { eventId: 'evt-1', attendees: '' },
        'user@test.com',
      );

      // An empty array is a meaningful body value (Google replaces the guest list
      // wholesale), so read it off the params — an empty array in the body would
      // otherwise be indistinguishable from "absent" only if it were dropped.
      expect(mockCall.mock.calls[0][2].attendees).toEqual([]);
      const body = (await requestFor('calendar', 'events.patch', mockCall.mock.calls.find((c) => c[1] === 'events.patch')![2])).body!;
      expect(body.attendees).toEqual([]);
    });

    describe('a guest who stays on the list keeps their response', () => {
      // Google treats a guest sent as a bare { email } as newly invited: their response and note
      // are gone. Checked live: adding or removing one guest reset everyone else to needsAction.
      const onRecord = {
        id: 'evt-1',
        attendees: [
          { email: 'user@test.com', self: true, organizer: true, responseStatus: 'accepted' },
          { email: 'A@test.com', displayName: 'Ann', responseStatus: 'accepted' },
          { email: 'b@test.com', responseStatus: 'declined', comment: 'cannot make it' },
        ],
      };
      const sentAttendees = async () =>
        (await requestFor('calendar', 'events.patch', mockCall.mock.calls.find((c) => c[1] === 'events.patch')![2])).body!.attendees;

      it('when a guest is added, matching addresses whatever their case', async () => {
        mockCall.mockImplementation(async (_s: string, resource: string) =>
          resource === 'events.get' ? onRecord : { id: 'evt-1' });

        await calendarPatch.customHandlers!.update(
          { eventId: 'evt-1', attendees: 'user@test.com, a@test.com, B@Test.com, c@test.com' },
          'user@test.com',
        );

        expect(await sentAttendees()).toEqual([...onRecord.attendees, { email: 'c@test.com' }]);
      });

      it('when a guest is removed', async () => {
        mockCall.mockImplementation(async (_s: string, resource: string) =>
          resource === 'events.get' ? onRecord : { id: 'evt-1' });

        await calendarPatch.customHandlers!.update(
          { eventId: 'evt-1', attendees: 'user@test.com, a@test.com' },
          'user@test.com',
        );

        expect(await sentAttendees()).toEqual(onRecord.attendees.slice(0, 2));
      });

      it('in the order the guests were given', async () => {
        mockCall.mockImplementation(async (_s: string, resource: string) =>
          resource === 'events.get' ? onRecord : { id: 'evt-1' });

        await calendarPatch.customHandlers!.update(
          { eventId: 'evt-1', attendees: 'b@test.com, user@test.com' },
          'user@test.com',
        );

        expect(await sentAttendees()).toEqual([onRecord.attendees[2], onRecord.attendees[0]]);
      });

      it('reading the event from the calendar and account the update is for', async () => {
        mockCall.mockImplementation(async (_s: string, resource: string) =>
          resource === 'events.get' ? onRecord : { id: 'evt-1' });

        await calendarPatch.customHandlers!.update(
          { eventId: 'evt-1', calendarId: 'team@test.com', attendees: 'b@test.com' },
          'user@test.com',
        );

        const read = mockCall.mock.calls.find((c) => c[1] === 'events.get')!;
        expect(read[2]).toEqual({ calendarId: 'team@test.com', eventId: 'evt-1' });
        expect(read[3]).toEqual({ account: 'user@test.com' });
      });

      it('or changing nothing when the event cannot be read', async () => {
        mockCall.mockImplementation(async (_s: string, resource: string) => {
          if (resource === 'events.get') throw new Error('Google 403: rate limit');
          return { id: 'evt-1' };
        });

        await expect(calendarPatch.customHandlers!.update(
          { eventId: 'evt-1', attendees: 'b@test.com' },
          'user@test.com',
        )).rejects.toThrow(/403/);
        expect(mockCall.mock.calls.map((c) => c[1])).toEqual(['events.get']);
      });

      it('when the Meet link is removed in the same update', async () => {
        mockCall.mockImplementation(async (_s: string, resource: string) =>
          resource === 'events.get' ? { ...onRecord, conferenceData: { conferenceId: 'x' } } : { id: 'evt-1' });

        await calendarPatch.customHandlers!.update(
          { eventId: 'evt-1', meet: false, attendees: 'b@test.com' },
          'user@test.com',
        );

        const write = mockCall.mock.calls.find((c) => c[1] === 'events.update')!;
        expect((write[2] as { attendees: unknown[] }).attendees).toEqual([onRecord.attendees[2]]);
      });

      it('reading the event once when the update needs it for its times too', async () => {
        mockCall.mockImplementation(async (_s: string, resource: string) =>
          resource === 'events.get' ? { ...onRecord, start: { dateTime: '2027-03-10T15:00:00Z' } } : { id: 'evt-1' });

        await calendarPatch.customHandlers!.update(
          { eventId: 'evt-1', start: '2027-03-10T16:00:00Z', attendees: 'b@test.com' },
          'user@test.com',
        );

        expect(mockCall.mock.calls.map((c) => c[1])).toEqual(['events.get', 'events.patch']);
        expect(await sentAttendees()).toEqual([onRecord.attendees[2]]);
      });
    });

    it('adds conferenceData to the body + conferenceDataVersion=1 to the query when meet: true', async () => {
      mockCall.mockResolvedValue({ id: 'evt-1', hangoutLink: 'https://meet.google.com/abc' });
      await calendarPatch.customHandlers!.update(
        { eventId: 'evt-1', meet: true },
        'user@test.com',
      );

      const params = mockCall.mock.calls[0][2];
      const request = await requestFor('calendar', 'events.patch', params);
      expect(queryOf(request).conferenceDataVersion).toBe('1');
      const conferenceData = request.body!.conferenceData as Record<string, any>;
      expect(conferenceData).toBeDefined();
      expect(conferenceData.createRequest.conferenceSolutionKey.type).toBe('hangoutsMeet');
    });

    it('removes an existing Meet link when meet: false', async () => {
      // Measured against live Google, because no amount of reading the code could settle
      // it: events.patch with `conferenceData: null` returns 200 and leaves the link in
      // place, and so does `{}`. Only a full events.update omitting conferenceData
      // removes it. The manifest used to tell the model Google forbids removal outright.
      mockCall
        .mockResolvedValueOnce({ id: 'evt-1', summary: 'Standup', location: 'Room A', hangoutLink: 'https://meet.google.com/abc' })
        .mockResolvedValueOnce({ id: 'evt-1', summary: 'Standup', location: 'Room A' });

      await calendarPatch.customHandlers!.update({ eventId: 'evt-1', meet: false }, 'user@test.com');

      // Read first, then a full replace — not a patch.
      expect(mockCall.mock.calls[0][1]).toBe('events.get');
      expect(mockCall.mock.calls[1][1]).toBe('events.update');
      const params = mockCall.mock.calls[1][2];
      expect(params.conferenceData).toBeUndefined();
      const request = await requestFor('calendar', 'events.update', params);
      // Without the version the omission is ignored rather than read as a removal.
      expect(queryOf(request).conferenceDataVersion).toBe('1');
    });

    it('preserves the rest of the event when removing a Meet link', async () => {
      // events.update REPLACES the resource. A version of this that skipped the read
      // wiped the probe event's location during development — silently, with a 200.
      mockCall
        .mockResolvedValueOnce({
          id: 'evt-1', summary: 'Standup', location: 'Room A', description: 'notes',
          attendees: [{ email: 'a@test.com' }], hangoutLink: 'https://meet.google.com/abc',
        })
        .mockResolvedValueOnce({ id: 'evt-1' });

      await calendarPatch.customHandlers!.update({ eventId: 'evt-1', meet: false }, 'user@test.com');

      const params = mockCall.mock.calls[1][2];
      expect(params.summary).toBe('Standup');
      expect(params.location).toBe('Room A');
      expect(params.description).toBe('notes');
      expect(params.attendees).toEqual([{ email: 'a@test.com' }]);
    });

    it('strips server-owned fields rather than echoing them back', async () => {
      mockCall
        .mockResolvedValueOnce({
          id: 'evt-1', etag: '"123"', kind: 'calendar#event', htmlLink: 'https://x',
          created: '2026-01-01', updated: '2026-01-02', iCalUID: 'uid@google.com',
          sequence: 3, creator: { email: 'c@test.com' }, organizer: { email: 'o@test.com' },
          hangoutLink: 'https://meet.google.com/abc', conferenceData: { conferenceId: 'abc' },
          summary: 'Standup',
        })
        .mockResolvedValueOnce({ id: 'evt-1' });

      await calendarPatch.customHandlers!.update({ eventId: 'evt-1', meet: false }, 'user@test.com');

      const params = mockCall.mock.calls[1][2];
      for (const field of ['etag', 'kind', 'htmlLink', 'created', 'updated', 'iCalUID',
        'sequence', 'creator', 'organizer', 'hangoutLink', 'conferenceData']) {
        expect(params[field]).toBeUndefined();
      }
      expect(params.summary).toBe('Standup');
    });

    it('applies other changes in the same call that removes the link', async () => {
      mockCall
        .mockResolvedValueOnce({ id: 'evt-1', summary: 'Old', location: 'Room A', hangoutLink: 'https://meet.google.com/abc' })
        .mockResolvedValueOnce({ id: 'evt-1' });

      await calendarPatch.customHandlers!.update(
        { eventId: 'evt-1', meet: false, summary: 'New' }, 'user@test.com');

      const params = mockCall.mock.calls[1][2];
      expect(params.summary).toBe('New');      // caller's change wins over the read
      expect(params.location).toBe('Room A');  // untouched field survives
    });

    it('treats meet: false as a change on its own', async () => {
      // It used to fall through to the "nothing to change" guard, so the one request
      // that could remove a link was rejected as empty.
      mockCall
        .mockResolvedValueOnce({ id: 'evt-1', summary: 'Standup' })
        .mockResolvedValueOnce({ id: 'evt-1' });

      await expect(calendarPatch.customHandlers!.update(
        { eventId: 'evt-1', meet: false }, 'user@test.com')).resolves.toBeDefined();
    });

    it('honors explicit calendarId', async () => {
      mockCall.mockResolvedValue({ id: 'evt-1' });
      await calendarPatch.customHandlers!.update(
        { eventId: 'evt-1', summary: 'X', calendarId: 'shared@test.com' },
        'user@test.com',
      );

      expect(mockCall.mock.calls[0][2].calendarId).toBe('shared@test.com');
      const request = await requestFor('calendar', 'events.patch', mockCall.mock.calls[0][2]);
      expect(request.url).toContain('/calendars/shared%40test.com/events/evt-1');
    });

    it('lists changed fields in response text and refs', async () => {
      mockCall.mockResolvedValue({ id: 'evt-1', summary: 'New' });
      const result = await calendarPatch.customHandlers!.update(
        { eventId: 'evt-1', summary: 'New', location: 'Room B' },
        'user@test.com',
      );

      expect(result.text).toContain('summary');
      expect(result.text).toContain('location');
      expect(result.refs.changed).toEqual(['summary', 'location']);
    });
  });

  describe('delete custom handler', () => {
    it('routes via events.delete and reports the deletion', async () => {
      mockCall.mockResolvedValue({});
      const result = await calendarPatch.customHandlers!.delete(
        { eventId: 'evt-1' },
        'user@test.com',
      );

      expect(mockCall).toHaveBeenCalledWith(
        'calendar',
        'events.delete',
        { calendarId: 'primary', eventId: 'evt-1', sendUpdates: 'all' },
        expect.objectContaining({ account: 'user@test.com' }),
      );
      expect(result.text).toContain('Event deleted: evt-1');
      expect(result.refs.status).toBe('deleted');
    });
  });

  describe('sendUpdates (who Google emails)', () => {
    // Without sendUpdates the Calendar API emails nobody: an event created "with guests"
    // has them on it, but no invitation goes out, and the call still returns 200.
    // sendUpdates is a QUERY param on every event write, per the descriptor.

    it('emails every guest on create by default', async () => {
      mockCall.mockResolvedValue(calendarInsertResponse);
      await calendarPatch.customHandlers!.create(
        { summary: 'Review', start: 'X', end: 'Y', attendees: 'a@test.com, b@test.com' },
        'user@test.com',
      );

      const request = await requestFor('calendar', 'events.insert', mockCall.mock.calls[0][2]);
      expect(queryOf(request).sendUpdates).toBe('all');
      expect(request.body!.sendUpdates).toBeUndefined();
      expect(request.body!.attendees).toEqual([{ email: 'a@test.com' }, { email: 'b@test.com' }]);
    });

    it('passes the caller\'s choice through on create', async () => {
      mockCall.mockResolvedValue(calendarInsertResponse);
      await calendarPatch.customHandlers!.create(
        { summary: 'Review', start: 'X', end: 'Y', attendees: 'a@test.com', sendUpdates: 'none' },
        'user@test.com',
      );

      const request = await requestFor('calendar', 'events.insert', mockCall.mock.calls[0][2]);
      expect(queryOf(request).sendUpdates).toBe('none');
    });

    it('emails guests about an update by default, and honours externalOnly', async () => {
      mockCall.mockResolvedValue({ id: 'evt-1', summary: 'Moved' });
      await calendarPatch.customHandlers!.update({ eventId: 'evt-1', summary: 'Moved' }, 'user@test.com');
      await calendarPatch.customHandlers!.update(
        { eventId: 'evt-1', summary: 'Moved', sendUpdates: 'externalOnly' }, 'user@test.com',
      );

      const first = await requestFor('calendar', 'events.patch', mockCall.mock.calls[0][2]);
      expect(first.method).toBe('PATCH');
      expect(queryOf(first).sendUpdates).toBe('all');
      const second = await requestFor('calendar', 'events.patch', mockCall.mock.calls[1][2]);
      expect(queryOf(second).sendUpdates).toBe('externalOnly');
    });

    it('carries sendUpdates through the full update that removes a Meet link', async () => {
      mockCall
        .mockResolvedValueOnce({ id: 'evt-1', summary: 'Standup', hangoutLink: 'https://meet.google.com/abc' })
        .mockResolvedValueOnce({ id: 'evt-1', summary: 'Standup' });

      await calendarPatch.customHandlers!.update(
        { eventId: 'evt-1', meet: false, sendUpdates: 'none' }, 'user@test.com',
      );

      expect(mockCall.mock.calls[1][1]).toBe('events.update');
      const request = await requestFor('calendar', 'events.update', mockCall.mock.calls[1][2]);
      expect(queryOf(request).sendUpdates).toBe('none');
    });

    it('lets delete skip the cancellation email', async () => {
      mockCall.mockResolvedValue({});
      await calendarPatch.customHandlers!.delete({ eventId: 'evt-1', sendUpdates: 'none' }, 'user@test.com');

      const request = await requestFor('calendar', 'events.delete', mockCall.mock.calls[0][2]);
      expect(queryOf(request).sendUpdates).toBe('none');
    });

    it('rejects an unknown value before anything reaches Google', async () => {
      await expect(calendarPatch.customHandlers!.create(
        { summary: 'Review', start: 'X', end: 'Y', sendUpdates: 'everyone' }, 'user@test.com',
      )).rejects.toThrow('sendUpdates must be one of all, externalOnly, none');
      expect(mockCall).not.toHaveBeenCalled();
    });

    it('defaults to all on quickAdd, which the manifest maps straight to Google', async () => {
      const quickAdd = loadManifest().services.calendar.operations.quickAdd;
      const params = buildResourceParams(quickAdd, { text: 'Lunch with Alice tomorrow at noon' });

      const request = await requestFor('calendar', 'events.quickAdd', params);
      expect(queryOf(request).sendUpdates).toBe('all');
    });
  });
  describe('colour, recurrence and time zone', () => {
    // events.insert / events.patch accept `colorId`, `recurrence` and a per-end
    // `timeZone`; the tool used to drop all three. Asserted on what Google is sent.
    const base = { summary: 'Standup', start: '2026-05-04T09:00:00', end: '2026-05-04T09:15:00' };
    const bodyOf = async (resource: string) =>
      (await requestFor('calendar', resource, mockCall.mock.calls.find((c) => c[1] === resource)![2])).body!;

    describe('create', () => {
      it('sends colorId when given', async () => {
        mockCall.mockResolvedValue(calendarInsertResponse);
        await calendarPatch.customHandlers!.create({ ...base, colorId: '5' }, 'user@test.com');
        expect((await bodyOf('events.insert')).colorId).toBe('5');
      });

      it.each(['0', '12', 'red', '1.5'])('rejects colorId %s and names the valid range', async (bad) => {
        await expect(
          calendarPatch.customHandlers!.create({ ...base, colorId: bad }, 'user@test.com'),
        ).rejects.toThrow('colorId must be a number from 1 to 11');
        expect(mockCall).not.toHaveBeenCalled();
      });

      it('sends a recurrence rule as an array, with the time zone on both ends', async () => {
        mockCall.mockResolvedValue(calendarInsertResponse);
        await calendarPatch.customHandlers!.create(
          { ...base, recurrence: 'RRULE:FREQ=WEEKLY;BYDAY=MO,WE', timeZone: 'Europe/Amsterdam' },
          'user@test.com',
        );
        const body = await bodyOf('events.insert');
        expect(body.recurrence).toEqual(['RRULE:FREQ=WEEKLY;BYDAY=MO,WE']);
        expect(body.start).toEqual({ dateTime: '2026-05-04T09:00:00', timeZone: 'Europe/Amsterdam' });
        expect(body.end).toEqual({ dateTime: '2026-05-04T09:15:00', timeZone: 'Europe/Amsterdam' });
      });

      it('takes several lines (RRULE plus EXDATE) separated by newlines', async () => {
        mockCall.mockResolvedValue(calendarInsertResponse);
        await calendarPatch.customHandlers!.create(
          { ...base, timeZone: 'UTC', recurrence: 'RRULE:FREQ=DAILY;COUNT=5\nEXDATE:20260506T090000Z' },
          'user@test.com',
        );
        expect((await bodyOf('events.insert')).recurrence)
          .toEqual(['RRULE:FREQ=DAILY;COUNT=5', 'EXDATE:20260506T090000Z']);
      });

      it('adds the RRULE: prefix to a bare rule', async () => {
        mockCall.mockResolvedValue(calendarInsertResponse);
        await calendarPatch.customHandlers!.create(
          { ...base, timeZone: 'UTC', recurrence: 'FREQ=DAILY;COUNT=3' },
          'user@test.com',
        );
        expect((await bodyOf('events.insert')).recurrence).toEqual(['RRULE:FREQ=DAILY;COUNT=3']);
      });

      it('rejects a recurrence line that is not RRULE, EXRULE, RDATE or EXDATE', async () => {
        await expect(
          calendarPatch.customHandlers!.create({ ...base, timeZone: 'UTC', recurrence: 'every monday' }, 'user@test.com'),
        ).rejects.toThrow('recurrence');
        expect(mockCall).not.toHaveBeenCalled();
      });

      it('requires timeZone for a recurring TIMED event (Google rejects it otherwise)', async () => {
        await expect(
          calendarPatch.customHandlers!.create({ ...base, recurrence: 'RRULE:FREQ=DAILY' }, 'user@test.com'),
        ).rejects.toThrow('timeZone is required');
        expect(mockCall).not.toHaveBeenCalled();
      });

      it('does not require timeZone for a recurring all-day event', async () => {
        mockCall.mockResolvedValue(calendarInsertResponse);
        await calendarPatch.customHandlers!.create(
          { summary: 'Holiday', start: '2026-05-04', allDay: true, recurrence: 'RRULE:FREQ=YEARLY' },
          'user@test.com',
        );
        const body = await bodyOf('events.insert');
        expect(body.recurrence).toEqual(['RRULE:FREQ=YEARLY']);
        expect(body.start).toEqual({ date: '2026-05-04' });
      });

      it('sends a timeZone on a single timed event too', async () => {
        mockCall.mockResolvedValue(calendarInsertResponse);
        await calendarPatch.customHandlers!.create({ ...base, timeZone: 'America/New_York' }, 'user@test.com');
        const body = await bodyOf('events.insert');
        expect(body.start).toEqual({ dateTime: '2026-05-04T09:00:00', timeZone: 'America/New_York' });
        expect(body.recurrence).toBeUndefined();
      });

      it('leaves the body exactly as before when none of the three is given', async () => {
        mockCall.mockResolvedValue(calendarInsertResponse);
        await calendarPatch.customHandlers!.create(base, 'user@test.com');
        const body = await bodyOf('events.insert');
        expect(body).not.toHaveProperty('colorId');
        expect(body).not.toHaveProperty('recurrence');
        expect(body.start).toEqual({ dateTime: '2026-05-04T09:00:00' });
      });
    });

    describe('update', () => {
      const timedEvent = { start: { dateTime: '2026-05-04T09:00:00+02:00' }, end: { dateTime: '2026-05-04T09:15:00+02:00' } };
      const timedEventWithZone = {
        start: { dateTime: '2026-05-04T09:00:00+02:00', timeZone: 'Europe/Amsterdam' },
        end: { dateTime: '2026-05-04T09:15:00+02:00', timeZone: 'Europe/Amsterdam' },
      };
      const allDayEvent = { start: { date: '2026-05-04' }, end: { date: '2026-05-05' } };
      const patchBody = async () => {
        const i = mockCall.mock.calls.findIndex((c) => c[1] === 'events.patch');
        return (await requestFor('calendar', 'events.patch', mockCall.mock.calls[i][2])).body!;
      };

      it('accepts a numeric colorId on create and as the only update field', async () => {
        mockCall.mockResolvedValue(calendarInsertResponse);
        await calendarPatch.customHandlers!.create({ ...base, colorId: 11 }, 'user@test.com');
        expect((await bodyOf('events.insert')).colorId).toBe('11');
        mockCall.mockReset();
        mockCall.mockResolvedValue({ id: 'evt-1' });
        await calendarPatch.customHandlers!.update({ eventId: 'evt-1', colorId: 11 }, 'user@test.com');
        expect(await bodyOf('events.patch')).toEqual({ colorId: '11' });
      });

      it('accepts recurrence as an array, and it still needs a timeZone on a timed event', async () => {
        mockCall.mockResolvedValue(calendarInsertResponse);
        await calendarPatch.customHandlers!.create(
          { ...base, timeZone: 'UTC', recurrence: ['RRULE:FREQ=WEEKLY', 'EXDATE:20260511T090000Z'] },
          'user@test.com',
        );
        expect((await bodyOf('events.insert')).recurrence).toEqual(['RRULE:FREQ=WEEKLY', 'EXDATE:20260511T090000Z']);
        await expect(
          calendarPatch.customHandlers!.create({ ...base, recurrence: ['RRULE:FREQ=WEEKLY'] }, 'user@test.com'),
        ).rejects.toThrow('timeZone is required');
      });

      it('upper-cases the rule keyword', async () => {
        mockCall.mockResolvedValue(calendarInsertResponse);
        await calendarPatch.customHandlers!.create(
          { ...base, timeZone: 'UTC', recurrence: 'rrule:freq=weekly\nexdate;value=date:20260511' },
          'user@test.com',
        );
        expect((await bodyOf('events.insert')).recurrence).toEqual(['RRULE:freq=weekly', 'EXDATE;value=date:20260511']);
      });

      it('rejects an invalid timeZone on create and update', async () => {
        await expect(
          calendarPatch.customHandlers!.create({ ...base, timeZone: 'Mars/Olympus' }, 'user@test.com'),
        ).rejects.toThrow('timeZone must be an IANA time zone name');
        await expect(
          calendarPatch.customHandlers!.update({ eventId: 'evt-1', timeZone: 'Mars/Olympus' }, 'user@test.com'),
        ).rejects.toThrow('timeZone must be an IANA time zone name');
        expect(mockCall).not.toHaveBeenCalled();
      });

      it('applies a lone timeZone to a timed event, after reading its shape', async () => {
        mockCall.mockResolvedValueOnce(timedEvent).mockResolvedValue({ id: 'evt-1' });
        const res = await calendarPatch.customHandlers!.update({ eventId: 'evt-1', timeZone: 'UTC' }, 'user@test.com');
        const body = await patchBody();
        expect(body.start).toEqual({ timeZone: 'UTC' });
        expect(body.end).toEqual({ timeZone: 'UTC' });
        expect(res.text).toContain('start, end');
      });

      it('refuses a lone timeZone on an all-day event and sends nothing', async () => {
        mockCall.mockResolvedValueOnce(allDayEvent);
        await expect(
          calendarPatch.customHandlers!.update({ eventId: 'evt-1', timeZone: 'UTC' }, 'user@test.com'),
        ).rejects.toThrow('nothing to change on an all-day event');
        expect(mockCall).toHaveBeenCalledTimes(1);
      });

      it('skips timeZone on an all-day event and leaves it out of the changed fields', async () => {
        mockCall.mockResolvedValueOnce(allDayEvent).mockResolvedValue({ id: 'evt-1' });
        const res = await calendarPatch.customHandlers!.update(
          { eventId: 'evt-1', timeZone: 'UTC', colorId: '3' },
          'user@test.com',
        );
        expect(await patchBody()).toEqual({ colorId: '3' });
        expect(res.text).toContain('Fields changed:** colorId');
      });

      it('refuses recurrence on a timed event that has no time zone', async () => {
        mockCall.mockResolvedValueOnce(timedEvent);
        await expect(
          calendarPatch.customHandlers!.update({ eventId: 'evt-1', recurrence: 'RRULE:FREQ=WEEKLY' }, 'user@test.com'),
        ).rejects.toThrow('timeZone is required');
        expect(mockCall).toHaveBeenCalledTimes(1);
      });

      it('accepts recurrence on a timed event that already carries a time zone', async () => {
        mockCall.mockResolvedValueOnce(timedEventWithZone).mockResolvedValue({ id: 'evt-1' });
        await calendarPatch.customHandlers!.update({ eventId: 'evt-1', recurrence: 'RRULE:FREQ=WEEKLY' }, 'user@test.com');
        expect(await patchBody()).toEqual({ recurrence: ['RRULE:FREQ=WEEKLY'] });
      });

      it('accepts recurrence on an all-day event without a time zone', async () => {
        mockCall.mockResolvedValueOnce(allDayEvent).mockResolvedValue({ id: 'evt-1' });
        await calendarPatch.customHandlers!.update({ eventId: 'evt-1', recurrence: 'RRULE:FREQ=YEARLY' }, 'user@test.com');
        expect(await patchBody()).toEqual({ recurrence: ['RRULE:FREQ=YEARLY'] });
      });

      it('sets colorId on its own', async () => {
        mockCall.mockResolvedValue({ id: 'evt-1' });
        await calendarPatch.customHandlers!.update({ eventId: 'evt-1', colorId: '11' }, 'user@test.com');
        expect(await bodyOf('events.patch')).toEqual({ colorId: '11' });
      });

      it('rejects an invalid colorId', async () => {
        await expect(
          calendarPatch.customHandlers!.update({ eventId: 'evt-1', colorId: '99' }, 'user@test.com'),
        ).rejects.toThrow('colorId must be a number from 1 to 11');
      });

      it('replaces the recurrence rule and puts the time zone on both ends', async () => {
        mockCall.mockResolvedValueOnce(timedEvent).mockResolvedValue({ id: 'evt-1' });
        await calendarPatch.customHandlers!.update(
          { eventId: 'evt-1', recurrence: 'RRULE:FREQ=WEEKLY', timeZone: 'Europe/Amsterdam' },
          'user@test.com',
        );
        const body = await patchBody();
        expect(body.recurrence).toEqual(['RRULE:FREQ=WEEKLY']);
        expect(body.start).toEqual({ timeZone: 'Europe/Amsterdam' });
        expect(body.end).toEqual({ timeZone: 'Europe/Amsterdam' });
      });

      it('merges the time zone into a start and end that are also being changed', async () => {
        mockCall.mockResolvedValue({ id: 'evt-1' });
        await calendarPatch.customHandlers!.update(
          { eventId: 'evt-1', start: '2026-05-01T10:00:00', end: '2026-05-01T11:00:00', timeZone: 'UTC' },
          'user@test.com',
        );
        const body = await bodyOf('events.patch');
        expect(body.start).toEqual({ dateTime: '2026-05-01T10:00:00', date: null, timeZone: 'UTC' });
        expect(body.end).toEqual({ dateTime: '2026-05-01T11:00:00', date: null, timeZone: 'UTC' });
      });

      it('names the new fields in the nothing-to-change error', async () => {
        await expect(
          calendarPatch.customHandlers!.update({ eventId: 'evt-1' }, 'user@test.com'),
        ).rejects.toThrow('colorId, recurrence');
      });

      it('reports the new fields as changed', async () => {
        mockCall.mockResolvedValue({ id: 'evt-1', summary: 'Standup' });
        const res = await calendarPatch.customHandlers!.update({ eventId: 'evt-1', colorId: '3' }, 'user@test.com');
        expect(res.text).toContain('colorId');
      });
    });
  });

  describe('reminders (#199)', () => {
    // Without these an event got the calendar's default notification and nothing else.
    const base = { summary: 'Dentist', start: '2026-05-04T09:00:00', end: '2026-05-04T09:30:00' };
    const bodyOf = async (resource: string) =>
      (await requestFor('calendar', resource, mockCall.mock.calls.find((c) => c[1] === resource)![2])).body!;

    it('sends reminder overrides on create, in the order given', async () => {
      mockCall.mockResolvedValue(calendarInsertResponse);
      const res = await calendarPatch.customHandlers!.create(
        { ...base, reminders: 'popup:10080, popup:2880, email:1440' }, 'user@test.com');
      expect((await bodyOf('events.insert')).reminders).toEqual({
        useDefault: false,
        overrides: [
          { method: 'popup', minutes: 10080 },
          { method: 'popup', minutes: 2880 },
          { method: 'email', minutes: 1440 },
        ],
      });
      expect(res.text).toContain('**Reminders:** popup 1 week before, popup 2 days before, email 1 day before');
    });

    it('leaves reminders out of create when not given, so the calendar default applies', async () => {
      mockCall.mockResolvedValue(calendarInsertResponse);
      await calendarPatch.customHandlers!.create(base, 'user@test.com');
      expect(await bodyOf('events.insert')).not.toHaveProperty('reminders');
    });

    it('returns an event to the calendar default with "default"', async () => {
      mockCall.mockResolvedValue({ id: 'evt-1', summary: 'Dentist' });
      await calendarPatch.customHandlers!.update({ eventId: 'evt-1', reminders: 'default' }, 'user@test.com');
      // events.patch merges objects, so the overrides are cleared explicitly.
      expect(await bodyOf('events.patch')).toEqual({ reminders: { useDefault: true, overrides: [] } });
    });

    it('turns every reminder off with "none"', async () => {
      mockCall.mockResolvedValue({ id: 'evt-1', summary: 'Dentist' });
      const res = await calendarPatch.customHandlers!.update({ eventId: 'evt-1', reminders: 'none' }, 'user@test.com');
      expect(await bodyOf('events.patch')).toEqual({ reminders: { useDefault: false, overrides: [] } });
      expect(res.text).toContain('Fields changed:** reminders');
    });

    it('replaces the overrides on update', async () => {
      mockCall.mockResolvedValue({ id: 'evt-1', summary: 'Dentist' });
      await calendarPatch.customHandlers!.update({ eventId: 'evt-1', reminders: 'email:60' }, 'user@test.com');
      expect(await bodyOf('events.patch')).toEqual({
        reminders: { useDefault: false, overrides: [{ method: 'email', minutes: 60 }] },
      });
    });

    it.each([
      ['sms:10', 'method must be popup or email'],
      ['popup', 'popup:MINUTES'],
      ['popup:-5', 'between 0 and 40320'],
      ['popup:40321', 'between 0 and 40320'],
      ['popup:1.5', 'between 0 and 40320'],
      ['popup:1,popup:2,popup:3,popup:4,popup:5,popup:6', 'at most 5'],
    ])('refuses reminders %j before calling Google', async (bad, message) => {
      await expect(calendarPatch.customHandlers!.create({ ...base, reminders: bad }, 'user@test.com'))
        .rejects.toThrow(message);
      await expect(calendarPatch.customHandlers!.update({ eventId: 'evt-1', reminders: bad }, 'user@test.com'))
        .rejects.toThrow(message);
      expect(mockCall).not.toHaveBeenCalled();
    });

    it('names reminders in the nothing-to-change error', async () => {
      await expect(calendarPatch.customHandlers!.update({ eventId: 'evt-1' }, 'user@test.com'))
        .rejects.toThrow('reminders');
    });

    it('declares reminders on create and update in the manifest', () => {
      const ops = loadManifest().services.calendar.operations;
      expect(ops.create.params?.reminders?.type).toBe('string');
      expect(ops.update.params?.reminders?.type).toBe('string');
    });
  });

  describe('event types', () => {
    // Out of office, focus time, working location and birthday events: Google fixes the type at
    // creation and refuses an event whose fixed fields are wrong. Asserted on what Google is sent.
    const timed = { summary: 'Away', start: '2027-01-20T09:00:00Z', end: '2027-01-20T17:00:00Z' };
    const bodyOf = async (resource: string) =>
      (await requestFor('calendar', resource, mockCall.mock.calls.find((c) => c[1] === resource)![2])).body!;
    const create = (params: Record<string, unknown>) =>
      calendarPatch.customHandlers!.create(params, 'user@test.com');
    const update = (params: Record<string, unknown>) =>
      calendarPatch.customHandlers!.update({ eventId: 'evt-1', ...params }, 'user@test.com');

    describe('create', () => {
      it('sends no type for an ordinary event', async () => {
        mockCall.mockResolvedValue(calendarInsertResponse);
        await create(timed);
        const body = await bodyOf('events.insert');
        expect(body.eventType).toBeUndefined();
        expect(body.transparency).toBeUndefined();
      });

      it('makes an out of office event that declines nothing', async () => {
        mockCall.mockResolvedValue(calendarInsertResponse);
        await create({ ...timed, eventType: 'outOfOffice' });
        const body = await bodyOf('events.insert');
        expect(body.eventType).toBe('outOfOffice');
        expect(body.transparency).toBe('opaque');
        expect(body.outOfOfficeProperties).toEqual({ autoDeclineMode: 'declineNone' });
      });

      it('makes a focus time event with its chat status, declining nothing', async () => {
        mockCall.mockResolvedValue(calendarInsertResponse);
        await create({ ...timed, eventType: 'focusTime', chatStatus: 'doNotDisturb' });
        const body = await bodyOf('events.insert');
        expect(body.eventType).toBe('focusTime');
        expect(body.transparency).toBe('opaque');
        expect(body.focusTimeProperties).toEqual({ autoDeclineMode: 'declineNone', chatStatus: 'doNotDisturb' });
      });

      it('makes a public, transparent home office working location', async () => {
        mockCall.mockResolvedValue(calendarInsertResponse);
        await create({ ...timed, eventType: 'workingLocation', workingLocation: 'homeOffice' });
        const body = await bodyOf('events.insert');
        expect(body.eventType).toBe('workingLocation');
        expect(body.visibility).toBe('public');
        expect(body.transparency).toBe('transparent');
        expect(body.workingLocationProperties).toEqual({ type: 'homeOffice', homeOffice: {} });
      });

      it('maps the office fields onto officeLocation', async () => {
        mockCall.mockResolvedValue(calendarInsertResponse);
        await create({
          ...timed, eventType: 'workingLocation', workingLocation: 'officeLocation',
          workingLocationLabel: 'HQ', officeBuildingId: 'b1', officeFloorId: 'f2', officeFloorSectionId: 's3', officeDeskId: 'd4',
        });
        expect((await bodyOf('events.insert')).workingLocationProperties).toEqual({
          type: 'officeLocation',
          officeLocation: { label: 'HQ', buildingId: 'b1', floorId: 'f2', floorSectionId: 's3', deskId: 'd4' },
        });
      });

      it('puts the label of a custom location on customLocation', async () => {
        mockCall.mockResolvedValue(calendarInsertResponse);
        await create({ ...timed, eventType: 'workingLocation', workingLocation: 'customLocation', workingLocationLabel: 'Cafe' });
        expect((await bodyOf('events.insert')).workingLocationProperties)
          .toEqual({ type: 'customLocation', customLocation: { label: 'Cafe' } });
      });

      it('sends only the office and custom fields given, with no nulls, on create', async () => {
        mockCall.mockResolvedValue(calendarInsertResponse);
        await create({ ...timed, eventType: 'workingLocation', workingLocation: 'officeLocation', workingLocationLabel: 'HQ' });
        expect((await bodyOf('events.insert')).workingLocationProperties)
          .toEqual({ type: 'officeLocation', officeLocation: { label: 'HQ' } });
        mockCall.mockClear();
        await create({ ...timed, eventType: 'workingLocation', workingLocation: 'customLocation' });
        expect((await bodyOf('events.insert')).workingLocationProperties)
          .toEqual({ type: 'customLocation', customLocation: {} });
      });

      it.each([
        [{ eventType: 'workingLocation' }, 'workingLocation is required'],
        [{ eventType: 'workingLocation', workingLocation: 'garage' }, 'workingLocation must be one of'],
        [{ eventType: 'workingLocation', workingLocation: 'homeOffice', workingLocationLabel: 'x' }, 'homeOffice takes no label'],
        [{ eventType: 'workingLocation', workingLocation: 'customLocation', officeDeskId: 'd' }, 'customLocation takes only workingLocationLabel'],
        [{ eventType: 'outOfOffice', chatStatus: 'available' }, 'chatStatus applies only to focusTime'],
        [{ eventType: 'focusTime', chatStatus: 'busy' }, 'chatStatus must be one of'],
        [{ workingLocation: 'homeOffice' }, 'applies only to workingLocation'],
        [{ eventType: 'outOfOffice', officeDeskId: 'd' }, 'officeDeskId applies only to workingLocation'],
        [{ eventType: 'workingLocation', workingLocation: 'homeOffice', officeBuildingId: 'b' }, 'homeOffice takes no label or office fields (got officeBuildingId)'],
        [{ eventType: 'fromGmail' }, 'cannot create them'],
        [{ eventType: 'meeting' }, 'eventType must be one of'],
        [{ eventType: 'birthday', recurrence: 'RRULE:FREQ=YEARLY;COUNT=5' }, 'leave recurrence out'],
        [{ eventType: 'birthday', allDay: false }, 'A birthday is an all-day event'],
        [{ eventTypes: 'outOfOffice' }, 'eventTypes filters `list`'],
      ])('refuses %j before calling Google', async (extra, message) => {
        await expect(create({ ...timed, ...extra })).rejects.toThrow(message);
        expect(mockCall).not.toHaveBeenCalled();
      });

      it('makes a birthday a private, transparent, yearly single day, even without allDay', async () => {
        mockCall.mockResolvedValue(calendarInsertResponse);
        await create({ summary: 'Sam', start: '2027-01-25', eventType: 'birthday' });
        const body = await bodyOf('events.insert');
        expect(body.eventType).toBe('birthday');
        expect(body.start).toEqual({ date: '2027-01-25' });
        expect(body.end).toEqual({ date: '2027-01-26' });
        expect(body.recurrence).toEqual(['RRULE:FREQ=YEARLY']);
        expect(body.visibility).toBe('private');
        expect(body.transparency).toBe('transparent');
        expect(body.birthdayProperties).toEqual({ type: 'birthday' });
      });

      it('gives a 29 February birthday the rule Google requires', async () => {
        mockCall.mockResolvedValue(calendarInsertResponse);
        await create({ summary: 'Leap', start: '2028-02-29', eventType: 'birthday' });
        expect((await bodyOf('events.insert')).recurrence).toEqual(['RRULE:FREQ=YEARLY;BYMONTH=2;BYMONTHDAY=-1']);
      });

      it('gives a 29 February birthday given with a time the same rule', async () => {
        mockCall.mockResolvedValue(calendarInsertResponse);
        await create({ summary: 'Leap', start: '2028-02-29T10:00:00Z', eventType: 'birthday' });
        const body = await bodyOf('events.insert');
        expect(body.start).toEqual({ date: '2028-02-29' });
        expect(body.recurrence).toEqual(['RRULE:FREQ=YEARLY;BYMONTH=2;BYMONTHDAY=-1']);
      });

      it('takes eventType default as an ordinary event', async () => {
        mockCall.mockResolvedValue(calendarInsertResponse);
        await create({ ...timed, eventType: 'default' });
        const body = await bodyOf('events.insert');
        expect(body.eventType).toBeUndefined();
        expect(body.transparency).toBeUndefined();
      });

      it('shows the yearly rule of a birthday in the response', async () => {
        mockCall.mockResolvedValue(calendarInsertResponse);
        const res = await create({ summary: 'Sam', start: '2027-01-25', eventType: 'birthday' });
        expect(res.text).toContain('**Repeats:** RRULE:FREQ=YEARLY');
        expect(res.refs.recurrence).toEqual(['RRULE:FREQ=YEARLY']);
      });

      it('names the type in the response', async () => {
        mockCall.mockResolvedValue(calendarInsertResponse);
        const res = await create({ ...timed, eventType: 'outOfOffice' });
        expect(res.text).toContain('**Type:** Out of office');
        expect(res.refs.eventType).toBe('outOfOffice');
      });
    });

    describe('update', () => {
      it('refuses to change the type, before calling Google', async () => {
        await expect(update({ eventType: 'default' })).rejects.toThrow('eventType cannot change');
        expect(mockCall).not.toHaveBeenCalled();
      });

      it('changes the chat status of a focus time event', async () => {
        mockCall.mockResolvedValue({ id: 'evt-1' });
        await update({ chatStatus: 'available' });
        expect((await bodyOf('events.patch')).focusTimeProperties).toEqual({ chatStatus: 'available' });
      });

      it('replaces a working location whole, clearing the other kinds', async () => {
        // events.patch merges nested objects: without the nulls, a home office changed to a
        // custom location would keep its homeOffice object as well.
        mockCall.mockResolvedValue({ id: 'evt-1' });
        await update({ workingLocation: 'customLocation', workingLocationLabel: 'Cafe' });
        expect((await bodyOf('events.patch')).workingLocationProperties).toEqual({
          type: 'customLocation', customLocation: { label: 'Cafe' }, homeOffice: null, officeLocation: null,
        });
      });

      it('clears the office details the caller left out, so the old desk does not stay', async () => {
        mockCall.mockResolvedValue({ id: 'evt-1' });
        await update({ workingLocation: 'officeLocation', workingLocationLabel: 'Annex' });
        expect((await bodyOf('events.patch')).workingLocationProperties).toEqual({
          type: 'officeLocation',
          officeLocation: { label: 'Annex', buildingId: null, floorId: null, floorSectionId: null, deskId: null },
          homeOffice: null, customLocation: null,
        });
      });

      it('clears the office label the caller left out', async () => {
        mockCall.mockResolvedValue({ id: 'evt-1' });
        await update({ workingLocation: 'officeLocation', officeDeskId: 'd9' });
        expect(((await bodyOf('events.patch')).workingLocationProperties as Record<string, unknown>).officeLocation)
          .toEqual({ label: null, buildingId: null, floorId: null, floorSectionId: null, deskId: 'd9' });
      });

      it('clears the label of a custom location the caller left without one', async () => {
        mockCall.mockResolvedValue({ id: 'evt-1' });
        await update({ workingLocation: 'customLocation' });
        expect(((await bodyOf('events.patch')).workingLocationProperties as Record<string, unknown>).customLocation)
          .toEqual({ label: null });
      });

      it('refuses eventTypes, which filters lists and changes nothing here', async () => {
        await expect(update({ eventTypes: 'focusTime' })).rejects.toThrow('changes nothing on update');
        expect(mockCall).not.toHaveBeenCalled();
      });

      it('refuses an unknown chat status, before calling Google', async () => {
        await expect(update({ chatStatus: 'busy' })).rejects.toThrow('chatStatus must be one of');
        expect(mockCall).not.toHaveBeenCalled();
      });

      it('keeps the type and the rest of its properties when a Meet link is removed', async () => {
        // Removal is a full events.update. Without eventType Google treats the body as a
        // default event and refuses it ("focusTimeProperties requires an event type of focusTime").
        mockCall
          .mockResolvedValueOnce({
            id: 'evt-1', eventType: 'focusTime',
            focusTimeProperties: { autoDeclineMode: 'declineNone', declineMessage: 'Heads down', chatStatus: 'doNotDisturb' },
          })
          .mockResolvedValueOnce({ id: 'evt-1' });
        await update({ meet: false, chatStatus: 'available' });
        const params = mockCall.mock.calls[1][2];
        expect(mockCall.mock.calls[1][1]).toBe('events.update');
        expect(params.eventType).toBe('focusTime');
        expect(params.focusTimeProperties)
          .toEqual({ autoDeclineMode: 'declineNone', declineMessage: 'Heads down', chatStatus: 'available' });
      });

      it('refuses a working location field without the kind', async () => {
        await expect(update({ workingLocationLabel: 'Cafe' })).rejects.toThrow('workingLocation is required');
        expect(mockCall).not.toHaveBeenCalled();
      });
    });

    describe('list', () => {
      it('refuses eventType, which list would otherwise drop and list every type', async () => {
        await expect(calendarPatch.beforeExecute!.list({}, ctx({ params: { eventType: 'outOfOffice' } })))
          .rejects.toThrow('pass eventTypes');
      });

      it('refuses eventType on the agenda too, before calling Google', async () => {
        await expect(calendarPatch.customHandlers!.agenda({ eventType: 'outOfOffice' }, 'user@test.com'))
          .rejects.toThrow('pass eventTypes');
        expect(mockCall).not.toHaveBeenCalled();
      });

      it('sends no eventTypes from the agenda when none was given', async () => {
        mockCall.mockImplementation(async (_s: string, resource: string) =>
          resource === 'calendarList.list' ? { items: [{ id: 'primary@test.com', summary: 'Me' }] } : { items: [] });
        await calendarPatch.customHandlers!.agenda({}, 'user@test.com');
        const sent = mockCall.mock.calls.find((c) => c[1] === 'events.list')![2];
        const request = await requestFor('calendar', 'events.list', sent);
        expect(new URL(request.url).searchParams.has('eventTypes')).toBe(false);
      });

      it('marks a typed event in the agenda', async () => {
        mockCall.mockImplementation(async (_s: string, resource: string) => {
          if (resource === 'calendarList.list') return { items: [{ id: 'primary@test.com', summary: 'Me' }] };
          if (resource === 'events.list') {
            return { items: [
              { id: 'e1', summary: 'Away', eventType: 'outOfOffice', start: { dateTime: '2026-07-12T09:00:00Z' }, end: { dateTime: '2026-07-12T17:00:00Z' } },
              { id: 'e2', summary: 'Standup', eventType: 'default', start: { dateTime: '2026-07-12T18:00:00Z' }, end: { dateTime: '2026-07-12T18:15:00Z' } },
            ] };
          }
          return {};
        });
        const text = (await calendarPatch.customHandlers!.agenda({}, 'user@test.com')).text;
        expect(text).toContain('Away (Out of office)');
        expect(text).toMatch(/Standup _\(Me\)_/);
      });

      it('filters the agenda by eventTypes, once per type', async () => {
        mockCall.mockImplementation(async (_s: string, resource: string) =>
          resource === 'calendarList.list' ? { items: [{ id: 'primary@test.com', summary: 'Me' }] } : { items: [] });
        await calendarPatch.customHandlers!.agenda({ eventTypes: 'outOfOffice,focusTime' }, 'user@test.com');
        const sent = mockCall.mock.calls.find((c) => c[1] === 'events.list')![2];
        const request = await requestFor('calendar', 'events.list', sent);
        expect(new URL(request.url).searchParams.getAll('eventTypes')).toEqual(['outOfOffice', 'focusTime']);
      });

      it('sends eventTypes once per type', async () => {
        const list = loadManifest().services.calendar.operations.list;
        const params = buildResourceParams(list, { eventTypes: 'outOfOffice, focusTime' });
        const request = await requestFor('calendar', 'events.list', params);
        expect(new URL(request.url).searchParams.getAll('eventTypes')).toEqual(['outOfOffice', 'focusTime']);
      });
    });

    describe('quickAdd', () => {
      it('refuses the event-type parameters, which quickAdd would drop', async () => {
        await expect(calendarPatch.beforeExecute!.quickAdd({ text: 'Away tomorrow' },
          ctx({ operation: 'quickAdd', params: { text: 'Away tomorrow', eventType: 'outOfOffice', officeDeskId: 'd' } })))
          .rejects.toThrow('takes no eventType, officeDeskId; use create');
      });

      it.each(['eventType', 'eventTypes', 'chatStatus', 'workingLocation', 'workingLocationLabel',
        'officeBuildingId', 'officeFloorId', 'officeFloorSectionId', 'officeDeskId'])('refuses %s on its own', async (name) => {
        const params = { text: 'Away tomorrow', [name]: 'outOfOffice' };
        await expect(calendarPatch.beforeExecute!.quickAdd({ text: 'Away tomorrow' },
          ctx({ operation: 'quickAdd', params }))).rejects.toThrow(`takes no ${name};`);
      });

      it('takes eventType default, which is what quickAdd makes', async () => {
        const params = { text: 'Lunch tomorrow at noon', eventType: 'default' };
        await expect(calendarPatch.beforeExecute!.quickAdd({ text: params.text },
          ctx({ operation: 'quickAdd', params }))).resolves.toEqual({ text: params.text });
      });

      it('passes an ordinary quickAdd through unchanged', async () => {
        const params = { text: 'Lunch tomorrow at noon' };
        await expect(calendarPatch.beforeExecute!.quickAdd(params,
          ctx({ operation: 'quickAdd', params }))).resolves.toEqual(params);
      });
    });
  });
});
