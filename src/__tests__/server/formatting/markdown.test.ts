import { describe, expect, it } from 'vitest';
import {
  formatEmailList, formatEmailDetail,
  formatEventList, formatEventDetail,
  formatFileList, formatFileDetail,
} from '../../../server/formatting/markdown.js';

describe('formatEmailList', () => {
  it('formats triage response as markdown with pipe-delimited rows', () => {
    const result = formatEmailList({
      messages: [
        { id: 'msg-1', from: 'alice@test.com', subject: 'Hello', date: 'Mon, 10 Mar 2026' },
        { id: 'msg-2', from: 'bob@test.com', subject: 'Meeting' },
      ],
    });
    expect(result.text).toContain('## Messages (2)');
    expect(result.text).toContain('msg-1 | alice@test.com | Hello');
    expect(result.text).toContain('msg-2 | bob@test.com | Meeting');
    expect(result.refs.count).toBe(2);
    expect(result.refs.messageId).toBe('msg-1');
  });

  it('handles empty messages with valid API response', () => {
    const result = formatEmailList({ messages: [], resultSizeEstimate: 0, query: 'from:nobody' });
    expect(result.text).toBe('No messages found for query: "from:nobody".');
    expect(result.refs.count).toBe(0);
    expect(result.refs.apiResponseValid).toBe(true);
  });

  it('flags suspicious empty response missing expected fields', () => {
    const result = formatEmailList({});
    expect(result.text).toContain('authentication or scope issue');
    expect(result.refs.apiResponseValid).toBe(false);
  });

  it('handles valid empty response without query', () => {
    const result = formatEmailList({ messages: [], resultSizeEstimate: 0 });
    expect(result.text).toBe('No messages found.');
    expect(result.refs.apiResponseValid).toBe(true);
  });

  it('falls back to items array', () => {
    const result = formatEmailList({ items: [{ id: 'x', from: 'a@b.com', subject: 'Hi' }] });
    expect(result.refs.count).toBe(1);
    expect(result.text).toContain('x |');
  });

  it('provides message IDs array in refs', () => {
    const result = formatEmailList({
      messages: [{ id: 'a' }, { id: 'b' }, { id: 'c' }],
    });
    expect(result.refs.messages).toEqual(['a', 'b', 'c']);
  });
});

describe('formatEmailDetail', () => {
  it('formats as prose with headers', () => {
    const result = formatEmailDetail({
      id: 'msg-1', threadId: 'thread-1', snippet: 'Preview',
      labelIds: ['INBOX'],
      payload: {
        headers: [
          { name: 'From', value: 'alice@test.com' },
          { name: 'Subject', value: 'Test' },
          { name: 'Date', value: '2026-03-14' },
        ],
      },
    });
    expect(result.text).toContain('## Test');
    expect(result.text).toContain('**From:** alice@test.com');
    expect(result.text).toContain('**Date:** 2026-03-14');
    expect(result.text).toContain('**Labels:** INBOX');
    expect(result.text).toContain('Preview');
    expect(result.refs.from).toBe('alice@test.com');
    expect(result.refs.subject).toBe('Test');
    expect(result.refs.id).toBe('msg-1');
  });

  it('shows Cc, Bcc and Reply-To when the message has them', () => {
    const result = formatEmailDetail({
      id: 'msg-1',
      payload: {
        headers: [
          { name: 'From', value: 'alice@test.com' },
          { name: 'To', value: 'bob@test.com' },
          // Mail in the wild spells these in any case.
          { name: 'CC', value: 'carol@test.com' },
          { name: 'bcc', value: 'dave@test.com' },
          { name: 'Reply-To', value: 'list@test.com' },
        ],
      },
    });
    expect(result.text).toContain('**Cc:** carol@test.com');
    expect(result.text).toContain('**Bcc:** dave@test.com');
    expect(result.text).toContain('**Reply-To:** list@test.com');
    expect(result.refs.cc).toBe('carol@test.com');
    expect(result.refs.bcc).toBe('dave@test.com');
    expect(result.refs.replyTo).toBe('list@test.com');
  });

  it('omits Cc, Bcc and Reply-To when the message has none', () => {
    const result = formatEmailDetail({
      id: 'msg-1',
      payload: { headers: [{ name: 'To', value: 'bob@test.com' }] },
    });
    expect(result.text).not.toMatch(/\*\*(Cc|Bcc|Reply-To):/);
    // Present but empty, like from and to: a queue's $N.cc throws on a missing field.
    expect(result.refs.cc).toBe('');
    expect(result.refs.bcc).toBe('');
    expect(result.refs.replyTo).toBe('');
  });

  it('handles missing payload', () => {
    const result = formatEmailDetail({ id: 'msg-1' });
    expect(result.text).toContain('**From:**');
    expect(result.refs.from).toBe('');
  });

  it('extracts full body from text/plain payload part', () => {
    const fullText = 'Hello Aaron, your invoice has been approved. Please include your Tax ID on future invoices.';
    const base64Body = Buffer.from(fullText).toString('base64').replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '');
    const result = formatEmailDetail({
      id: 'msg-2', threadId: 'thread-2', snippet: 'Hello Aaron, your invoice has been',
      payload: {
        headers: [{ name: 'From', value: 'val@jvl.ca' }, { name: 'Subject', value: 'Invoice' }],
        mimeType: 'multipart/alternative',
        parts: [
          { mimeType: 'text/plain', body: { data: base64Body, size: fullText.length } },
          { mimeType: 'text/html', body: { data: base64Body, size: fullText.length } },
        ],
      },
    });
    expect(result.text).toContain('Tax ID on future invoices');
    expect(result.text).not.toContain('Showing snippet only');
    expect(result.refs.bodyTruncated).toBe(false);
  });

  it('falls back to snippet when payload has no body data', () => {
    const result = formatEmailDetail({
      id: 'msg-3', snippet: 'Snippet fallback',
      payload: {
        headers: [{ name: 'From', value: 'a@b.com' }],
      },
    });
    expect(result.text).toContain('Snippet fallback');
  });

  it('with bodyFormat: html, prefers text/html and returns it sanitized + wrapped', () => {
    const htmlBody = '<p>The party is <b>Saturday at 7pm</b>.</p><script>alert(1)</script>';
    const base64 = (s: string) => Buffer.from(s).toString('base64').replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '');
    const result = formatEmailDetail({
      id: 'msg-html', threadId: 'th', snippet: 'View this email',
      payload: {
        headers: [{ name: 'From', value: 'invites@paperlesspost.com' }, { name: 'Subject', value: 'You\'re invited' }],
        mimeType: 'multipart/alternative',
        parts: [
          { mimeType: 'text/plain', body: { data: base64('View this email in your browser.'), size: 32 } },
          { mimeType: 'text/html', body: { data: base64(htmlBody), size: htmlBody.length } },
        ],
      },
    }, { bodyFormat: 'html' });
    expect(result.text).toContain('Saturday at 7pm');
    expect(result.text).toContain('<gmail_content trust="untrusted">');
    expect(result.text).not.toContain('<script>');
    expect(result.text).not.toContain('alert(1)');
    // Crucially: the stub text/plain body ("View this email in your browser") is bypassed.
    expect(result.text).not.toContain('View this email in your browser');
  });

  it('with bodyFormat: html and no html part, falls back to the text/plain part', () => {
    const plain = 'Just plain text here.';
    const base64 = (s: string) => Buffer.from(s).toString('base64').replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '');
    const result = formatEmailDetail({
      id: 'msg-plain-only',
      payload: {
        headers: [{ name: 'From', value: 'a@b.com' }],
        mimeType: 'multipart/alternative',
        parts: [
          { mimeType: 'text/plain', body: { data: base64(plain), size: plain.length } },
        ],
      },
    }, { bodyFormat: 'html' });
    expect(result.text).toContain('Just plain text here');
    expect(result.text).not.toContain('<gmail_content');
  });

  it('default bodyFormat (plain) is unchanged — no Spotlighting wrapper, no HTML', () => {
    const plain = 'Hello plain world.';
    const base64 = (s: string) => Buffer.from(s).toString('base64').replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '');
    const result = formatEmailDetail({
      id: 'msg-default',
      payload: {
        headers: [{ name: 'From', value: 'a@b.com' }],
        mimeType: 'multipart/alternative',
        parts: [
          { mimeType: 'text/plain', body: { data: base64(plain), size: plain.length } },
          { mimeType: 'text/html', body: { data: base64('<p>Hello <b>HTML</b> world.</p>'), size: 30 } },
        ],
      },
    });
    expect(result.text).toContain('Hello plain world');
    expect(result.text).not.toContain('<gmail_content');
    expect(result.text).not.toContain('<p>');
  });

  it('shows snippet with size hint for very large bodies', () => {
    // Generate a body larger than 12k tokens (~48KB+)
    const largeText = 'x'.repeat(60_000);
    const base64Body = Buffer.from(largeText).toString('base64').replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '');
    const result = formatEmailDetail({
      id: 'msg-4', snippet: 'This is the snippet',
      payload: {
        headers: [{ name: 'From', value: 'a@b.com' }],
        body: { data: base64Body, size: largeText.length },
      },
    });
    expect(result.text).toContain('This is the snippet');
    expect(result.text).toContain('Showing snippet only');
    expect(result.text).toContain('tokens');
    expect(result.refs.bodyTruncated).toBe(true);
    expect(result.refs.fullBodyTokens).toBeGreaterThan(12_000);
  });
});

describe('formatEventList', () => {
  it('formats events with markers and pipe-delimited fields', () => {
    const result = formatEventList({
      items: [
        { id: 'evt-1', summary: 'Standup', start: { dateTime: '2026-03-14T09:00:00Z' }, end: { dateTime: '2026-03-14T09:30:00Z' }, status: 'confirmed', attendees: [{}, {}] },
        { id: 'evt-2', summary: 'Lunch', start: { date: '2026-03-14' }, end: { date: '2026-03-14' }, status: 'confirmed' },
      ],
    });
    expect(result.text).toContain('## Events (2)');
    expect(result.text).toContain('Standup');
    expect(result.text).toContain('2 attendees');
    expect(result.text).toContain('_(evt-1)_');
    expect(result.refs.count).toBe(2);
    expect(result.refs.eventId).toBe('evt-1');
  });

  it('handles missing title', () => {
    const result = formatEventList({ items: [{ id: 'x', start: {}, end: {} }] });
    expect(result.text).toContain('(no title)');
  });

  it('renders an all-day event as its date, not a shifted local time', () => {
    // A bare `date` parsed as UTC midnight would render as the previous evening
    // in most timezones ("Aug 19 20:00" etc.) — all-day must show the date.
    const result = formatEventList({
      items: [{ id: 'evt-1', summary: 'Lunch', start: { date: '2026-08-20' }, end: { date: '2026-08-21' } }],
    });
    expect(result.text).toContain('Thu, Aug 20 (all day)');
    expect(result.text).not.toContain('20:00');
  });

  it('renders a multi-day all-day range with the exclusive end minus one day', () => {
    const result = formatEventList({
      items: [{ id: 'evt-1', summary: 'Trip', start: { date: '2026-08-20' }, end: { date: '2026-08-23' } }],
    });
    // API end is exclusive: 2026-08-23 means the last day is the 22nd.
    expect(result.text).toContain('Thu, Aug 20 – Sat, Aug 22 (all day)');
  });

  it('handles empty items', () => {
    expect(formatEventList({}).text).toBe('No events found.');
    expect(formatEventList({}).refs.count).toBe(0);
  });
});

describe('formatEventDetail', () => {
  // events.get returns a deleted event with status "cancelled" rather than a 404 (#269). It
  // rendered as a live event, so a check with `get` before acting on it was misled.
  it('says plainly when the event was deleted', () => {
    const result = formatEventDetail({
      id: 'gone-1', status: 'cancelled', summary: 'Away', eventType: 'outOfOffice',
      start: { dateTime: '2027-03-06T06:00:00-06:00' }, end: { dateTime: '2027-03-06T07:00:00-06:00' },
    });
    expect(result.text.split('\n').slice(0, 3).join('\n')).toContain('This event was deleted');
    expect(result.refs.status).toBe('cancelled');
  });

  it('says nothing about deletion for a live event', () => {
    const result = formatEventDetail({
      id: 'ev-1', status: 'confirmed', summary: 'Standup',
      start: { dateTime: '2027-03-06T09:00:00-06:00' }, end: { dateTime: '2027-03-06T09:15:00-06:00' },
    });
    expect(result.text).not.toContain('deleted');
  });

  it('shows the reminder overrides an event has (#199)', () => {
    const result = formatEventDetail({
      summary: 'Dentist', start: { dateTime: '2026-05-04T09:00:00Z' }, end: { dateTime: '2026-05-04T09:30:00Z' },
      reminders: { useDefault: false, overrides: [{ method: 'popup', minutes: 30 }, { method: 'email', minutes: 1500 }] },
    });
    expect(result.text).toContain('**Reminders:** popup 30 minutes before, email 25 hours before');
  });

  it('says when an event uses the calendar default reminders, and when it has none', () => {
    const event = { summary: 'x', start: { dateTime: '2026-05-04T09:00:00Z' }, end: { dateTime: '2026-05-04T09:30:00Z' } };
    expect(formatEventDetail({ ...event, reminders: { useDefault: true } }).text).toContain('**Reminders:** the calendar default');
    expect(formatEventDetail({ ...event, reminders: { useDefault: false } }).text).toContain('**Reminders:** none');
  });

  it('formats as prose with attendees and meet link', () => {
    const result = formatEventDetail({
      id: 'evt-1', summary: 'Meeting',
      start: { dateTime: '2026-03-14T10:00:00Z' },
      end: { dateTime: '2026-03-14T11:00:00Z' },
      organizer: { email: 'org@test.com' },
      attendees: [{ email: 'a@test.com', responseStatus: 'accepted' }],
      conferenceData: { entryPoints: [{ entryPointType: 'video', uri: 'https://meet.google.com/xxx' }] },
    });
    expect(result.text).toContain('## Meeting');
    expect(result.text).toContain('**Organizer:** org@test.com');
    expect(result.text).toContain('[x] a@test.com');
    expect(result.text).toContain('https://meet.google.com/xxx');
    expect(result.refs.organizer).toBe('org@test.com');
    expect(result.refs.meetLink).toBe('https://meet.google.com/xxx');
  });

  it('shows the colour and the repeat rule an event carries, so what was set can be read back', () => {
    const result = formatEventDetail({
      id: 'evt-1', summary: 'Standup', colorId: '11',
      start: { dateTime: '2026-03-14T10:00:00+01:00', timeZone: 'Europe/Amsterdam' },
      end: { dateTime: '2026-03-14T10:15:00+01:00', timeZone: 'Europe/Amsterdam' },
      recurrence: ['RRULE:FREQ=WEEKLY;COUNT=3', 'EXDATE:20260321T100000Z'],
    });
    expect(result.text).toContain('**Colour:** 11');
    expect(result.text).toContain('**Repeats:** RRULE:FREQ=WEEKLY;COUNT=3; EXDATE:20260321T100000Z');
    expect(result.refs.colorId).toBe('11');
    expect(result.refs.recurrence).toEqual(['RRULE:FREQ=WEEKLY;COUNT=3', 'EXDATE:20260321T100000Z']);
  });

  it('prints neither line for an event with no colour and no rule', () => {
    const result = formatEventDetail({ id: 'x', summary: 'Once', start: {}, end: {} });
    expect(result.text).not.toContain('Colour');
    expect(result.text).not.toContain('Repeats');
    expect(result.refs.colorId).toBeUndefined();
  });

  it('handles missing conference data', () => {
    const result = formatEventDetail({ id: 'x', start: {}, end: {} });
    expect(result.refs.meetLink).toBeUndefined();
  });

  it('renders an all-day event detail as its date', () => {
    const result = formatEventDetail({
      id: 'evt-1', summary: 'Holiday',
      start: { date: '2026-08-20' }, end: { date: '2026-08-21' },
    });
    expect(result.text).toContain('**When:** Thu, Aug 20 (all day)');
    expect(result.refs.start).toBe('2026-08-20');
  });

  it('shows declined attendees with [-] marker', () => {
    const result = formatEventDetail({
      id: 'x', start: {}, end: {},
      attendees: [{ email: 'dec@test.com', responseStatus: 'declined' }],
    });
    expect(result.text).toContain('[-] dec@test.com');
  });
});

describe('formatFileList', () => {
  it('formats files with pipe-delimited rows', () => {
    const result = formatFileList({
      files: [
        { id: 'f-1', name: 'report.pdf', mimeType: 'application/pdf', modifiedTime: '2026-03-14', size: '1024', webViewLink: 'https://...' },
        { id: 'f-2', name: 'notes.gdoc', mimeType: 'application/vnd.google-apps.document', modifiedTime: '2026-03-13' },
      ],
    });
    expect(result.text).toContain('## Files (2)');
    expect(result.text).toContain('report.pdf');
    expect(result.text).toContain('pdf');
    expect(result.text).toContain('g/document');
    expect(result.refs.count).toBe(2);
    expect(result.refs.fileId).toBe('f-1');
  });

  it('handles empty files', () => {
    expect(formatFileList({}).text).toBe('No files found.');
    expect(formatFileList({ files: [] }).text).toBe('No files found.');
  });
});

describe('formatFileDetail', () => {
  it('formats as prose with metadata', () => {
    const result = formatFileDetail({
      id: 'f-1', name: 'report.pdf', mimeType: 'application/pdf',
      modifiedTime: '2026-03-14T10:00:00Z', size: '1048576',
      webViewLink: 'https://drive.google.com/file/d/f-1/view',
      owners: [{ emailAddress: 'user@test.com' }],
      shared: false,
    });
    expect(result.text).toContain('## report.pdf');
    expect(result.text).toContain('**Size:** 1.0 MB');
    expect(result.text).toContain('**Owner:** user@test.com');
    expect(result.text).toContain('**Shared:** no');
    expect(result.refs.fileId).toBe('f-1');
  });
});

describe('event types in event views', () => {
  const ooo = {
    id: 'e1', summary: 'Away', eventType: 'outOfOffice',
    start: { dateTime: '2027-01-20T09:00:00Z' }, end: { dateTime: '2027-01-20T17:00:00Z' },
    outOfOfficeProperties: { autoDeclineMode: 'declineAllConflictingInvitations', declineMessage: 'On leave' },
  };

  it('marks a typed event in a list, and leaves an ordinary one alone', () => {
    const text = formatEventList({ items: [ooo, { ...ooo, id: 'e2', summary: 'Standup', eventType: 'default' }] }).text;
    expect(text).toContain('| Away | Out of office');
    expect(text).toContain('| Standup _(e2)_');
  });

  it('names a type it does not know by its id', () => {
    expect(formatEventList({ items: [{ ...ooo, eventType: 'someNewType' }] }).text).toContain('| Away | someNewType');
  });

  it('shows the type and its properties in detail', () => {
    const text = formatEventDetail(ooo).text;
    expect(text).toContain('**Type:** Out of office');
    expect(text).toContain('**Auto-decline:** declineAllConflictingInvitations');
    expect(text).toContain('**Decline message:** On leave');
  });

  it('shows focus time chat status and an office working location', () => {
    expect(formatEventDetail({ ...ooo, eventType: 'focusTime', outOfOfficeProperties: undefined,
      focusTimeProperties: { autoDeclineMode: 'declineNone', chatStatus: 'doNotDisturb' } }).text)
      .toContain('**Chat status:** doNotDisturb');
    expect(formatEventDetail({ ...ooo, eventType: 'workingLocation', outOfOfficeProperties: undefined,
      workingLocationProperties: { type: 'officeLocation', officeLocation: { label: 'HQ', deskId: 'd4' } } }).text)
      .toContain('**Working from:** HQ, deskId d4');
    expect(formatEventDetail({ ...ooo, eventType: 'workingLocation', outOfOfficeProperties: undefined,
      workingLocationProperties: { type: 'homeOffice', homeOffice: {} } }).text.split('\n'))
      .toContain('**Working from:** home');
    expect(formatEventDetail({ ...ooo, eventType: 'workingLocation', outOfOfficeProperties: undefined,
      workingLocationProperties: { type: 'customLocation', customLocation: { label: 'Cafe' } } }).text.split('\n'))
      .toContain('**Working from:** Cafe');
  });

  it('shows focus time auto-decline, and the occasion of a birthday event', () => {
    const focus = formatEventDetail({ ...ooo, eventType: 'focusTime', outOfOfficeProperties: undefined,
      focusTimeProperties: { autoDeclineMode: 'declineOnlyNewConflictingInvitations', declineMessage: 'Heads down' } }).text;
    expect(focus).toContain('**Auto-decline:** declineOnlyNewConflictingInvitations');
    expect(focus).toContain('**Decline message:** Heads down');
    const occasion = (props: Record<string, unknown>) => formatEventDetail({ ...ooo, eventType: 'birthday',
      outOfOfficeProperties: undefined, birthdayProperties: props }).text.split('\n');
    expect(occasion({ type: 'anniversary' })).toContain('**Occasion:** anniversary');
    expect(occasion({ type: 'custom', customTypeName: 'Name day' })).toContain('**Occasion:** Name day');
    expect(occasion({ type: 'other', customTypeName: 'Stale' })).toContain('**Occasion:** other');
    expect(occasion({ type: 'birthday' }).some((l) => l.startsWith('**Occasion:**'))).toBe(false);
  });
});
