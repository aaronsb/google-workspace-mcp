/**
 * Outbound mail: threading, recipients, and the reply-all rules.
 *
 * These are worth testing precisely because they are the kind of thing that is
 * WRONG SILENTLY: a forward that breaks a thread, or a reply-all that mails you
 * your own reply, produces no error — it just looks stupid in someone else's
 * inbox.
 *
 * The forward-threading test exists because it was got WRONG once, on a confident
 * but invented belief that Gmail starts a new thread on forward. It does not.
 * See the header comment in src/services/gmail/mail.ts.
 */
import { beforeEach, describe, expect, it, vi, type MockedFunction } from 'vitest';

vi.mock('../../../google/client.js');
import { call, upload } from '../../../google/client.js';
import { replyMail, forwardMail, splitAddresses, emailOf } from '../../../services/gmail/mail.js';

const mockCall = call as MockedFunction<typeof call>;
const mockUpload = upload as MockedFunction<typeof upload>;

const ACCOUNT = 'me@test.com';
const ORIGINAL_MESSAGE_ID = '<original-abc@mail.test.com>';
const ORIGINAL_THREAD = 'thread-123';

/** A message from someone else, addressed to us and two other people. */
function originalMessage(from = 'alice@test.com') {
  return {
    id: 'msg-1',
    threadId: ORIGINAL_THREAD,
    payload: {
      mimeType: 'text/plain',
      headers: [
        { name: 'Message-ID', value: ORIGINAL_MESSAGE_ID },
        { name: 'References', value: '<older-1@mail.test.com>' },
        { name: 'Subject', value: 'Quarterly numbers' },
        { name: 'From', value: from },
        { name: 'To', value: `${ACCOUNT}, bob@test.com` },
        { name: 'Cc', value: 'carol@test.com' },
        { name: 'Date', value: 'Mon, 6 Jul 2026 10:00:00 -0500' },
      ],
      body: { data: Buffer.from('the original body').toString('base64url') },
    },
  };
}

/** An original whose sender and body carry characters HTML treats as markup. */
function originalWithMarkup() {
  const original = originalMessage('Alice <alice@test.com>');
  original.payload.body.data = Buffer.from('Line one\r\nSam <sam@test.com> & co').toString('base64url');
  return original;
}

/** The RFC 5322 bytes we actually handed to Google. */
function sentMessage(): string {
  return (mockUpload.mock.calls[0][3] as { media: Buffer }).media.toString('utf-8');
}

/** The body we handed to Google, decoded. Single-part messages only. */
function sentBody(): string {
  return Buffer.from(sentMessage().split('\r\n\r\n')[1], 'base64').toString('utf-8');
}

/** The upload metadata — this is where threadId rides. */
function sentMetadata(): Record<string, unknown> {
  return (mockUpload.mock.calls[0][3] as { metadata: Record<string, unknown> }).metadata;
}

const headerLine = (msg: string, name: string): string => {
  const match = msg.split('\r\n\r\n')[0]
    .split('\r\n')
    .find((l) => l.toLowerCase().startsWith(`${name.toLowerCase()}:`));
  return match ? match.slice(name.length + 1).trim() : '';
};

beforeEach(() => {
  mockCall.mockReset();
  mockUpload.mockReset();
  mockUpload.mockResolvedValue({ id: 'sent-1', threadId: ORIGINAL_THREAD });
});

describe('forwardMail', () => {
  it('THREADS the forward — In-Reply-To, References, and the original threadId', async () => {
    // This is the regression. A forward is a continuation of the message's
    // identity, not a new conversation, and every real client behaves this way:
    // checked against live mail, forwards from Gmail, Outlook/Exchange and Yahoo
    // all carry In-Reply-To + References, and Gmail binds them to the original
    // thread. An earlier version of forwardMail deliberately did NOT thread, on a
    // belief that was simply invented.
    mockCall.mockResolvedValue(originalMessage());

    await forwardMail(ACCOUNT, { messageId: 'msg-1', to: 'dave@test.com', includeAttachments: false });

    const msg = sentMessage();
    expect(headerLine(msg, 'In-Reply-To')).toBe(ORIGINAL_MESSAGE_ID);
    // References carries the CHAIN, not just the parent, or clients cannot rebuild the tree.
    expect(headerLine(msg, 'References')).toContain('<older-1@mail.test.com>');
    expect(headerLine(msg, 'References')).toContain(ORIGINAL_MESSAGE_ID);
    // …and Gmail's own thread binding.
    expect(sentMetadata()).toMatchObject({ threadId: ORIGINAL_THREAD });
  });

  it('prefixes Fwd: once, not twice', async () => {
    mockCall.mockResolvedValue({
      ...originalMessage(),
      payload: {
        ...originalMessage().payload,
        headers: [
          ...originalMessage().payload.headers.filter((h) => h.name !== 'Subject'),
          { name: 'Subject', value: 'Fwd: Quarterly numbers' },
        ],
      },
    });

    await forwardMail(ACCOUNT, { messageId: 'msg-1', to: 'dave@test.com', includeAttachments: false });
    expect(headerLine(sentMessage(), 'Subject')).toBe('Fwd: Quarterly numbers');
  });

  const FORWARDED_TEXT =
    '---------- Forwarded message ---------\n' +
    'From: Alice <alice@test.com>\n' +
    'Date: Mon, 6 Jul 2026 10:00:00 -0500\n' +
    'Subject: Quarterly numbers\n' +
    `To: ${ACCOUNT}, bob@test.com\n` +
    'Cc: carol@test.com\n' +
    '\n' +
    'Line one\r\nSam <sam@test.com> & co';

  it('an HTML forward escapes the forwarded header and original, keeping line breaks', async () => {
    mockCall.mockResolvedValue(originalWithMarkup());

    await forwardMail(ACCOUNT, {
      messageId: 'msg-1', to: 'dave@test.com', body: '<p>FYI</p>', html: true, includeAttachments: false,
    });

    expect(sentBody()).toBe(
      '<p>FYI</p><br><br>---------- Forwarded message ---------<br>' +
      'From: Alice &lt;alice@test.com&gt;<br>' +
      'Date: Mon, 6 Jul 2026 10:00:00 -0500<br>' +
      'Subject: Quarterly numbers<br>' +
      `To: ${ACCOUNT}, bob@test.com<br>` +
      'Cc: carol@test.com<br>' +
      '<br>' +
      'Line one<br>Sam &lt;sam@test.com&gt; &amp; co',
    );
  });

  it('an HTML forward without a note starts at the forwarded header', async () => {
    mockCall.mockResolvedValue(originalWithMarkup());

    await forwardMail(ACCOUNT, { messageId: 'msg-1', to: 'dave@test.com', html: true, includeAttachments: false });

    expect(sentBody()).toMatch(/^---------- Forwarded message ---------<br>From: Alice &lt;/);
  });

  it('a plain forward keeps the header and original as they are', async () => {
    mockCall.mockResolvedValue(originalWithMarkup());

    await forwardMail(ACCOUNT, { messageId: 'msg-1', to: 'dave@test.com', body: 'FYI', includeAttachments: false });

    expect(sentBody()).toBe(`FYI\n\n${FORWARDED_TEXT}`);
  });
});

describe('replyMail', () => {
  it('threads the reply and prefixes Re: once', async () => {
    mockCall.mockResolvedValue(originalMessage());

    await replyMail(ACCOUNT, { messageId: 'msg-1', body: 'ack' });

    const msg = sentMessage();
    expect(headerLine(msg, 'Subject')).toBe('Re: Quarterly numbers');
    expect(headerLine(msg, 'In-Reply-To')).toBe(ORIGINAL_MESSAGE_ID);
    expect(sentMetadata()).toMatchObject({ threadId: ORIGINAL_THREAD });
  });

  it('reply goes ONLY to the sender — not to everyone on the thread', async () => {
    mockCall.mockResolvedValue(originalMessage());

    await replyMail(ACCOUNT, { messageId: 'msg-1', body: 'ack' });

    const msg = sentMessage();
    expect(headerLine(msg, 'To')).toBe('alice@test.com');
    expect(msg).not.toContain('bob@test.com');      // a plain reply must not fan out
    expect(msg).not.toContain('carol@test.com');
  });

  it('reply-all keeps the sender in To, moves everyone else to Cc, and EXCLUDES you', async () => {
    mockCall.mockResolvedValue(originalMessage());

    await replyMail(ACCOUNT, { messageId: 'msg-1', body: 'ack', all: true });

    const msg = sentMessage();
    expect(headerLine(msg, 'To')).toBe('alice@test.com');

    const cc = headerLine(msg, 'Cc');
    expect(cc).toContain('bob@test.com');
    expect(cc).toContain('carol@test.com');
    // The bug this guards: mailing yourself a copy of your own reply, visibly, in
    // the Cc line. Your own address must never survive.
    expect(cc).not.toContain(ACCOUNT);
    expect(headerLine(msg, 'To')).not.toContain(ACCOUNT);
  });

  it('reply-all to your OWN message reaches the people you originally wrote to', async () => {
    // Replying-all to a message YOU sent: the sender is you, so "reply to the
    // sender" would mail yourself and nobody else. The people to reach are the
    // original recipients. Gmail behaves this way; so do we.
    mockCall.mockResolvedValue(originalMessage(ACCOUNT));

    await replyMail(ACCOUNT, { messageId: 'msg-1', body: 'following up', all: true });

    const msg = sentMessage();
    expect(headerLine(msg, 'To')).toBe('bob@test.com');       // ACCOUNT stripped from the original To
    expect(headerLine(msg, 'Cc')).toContain('carol@test.com');
    expect(msg).not.toContain(`To: ${ACCOUNT}`);
  });

  it('refuses to send a reply that would reach nobody', async () => {
    // A message from yourself, to yourself. After excluding your own address there
    // is no recipient left. Silently sending a message to nobody is worse than
    // failing.
    mockCall.mockResolvedValue({
      ...originalMessage(ACCOUNT),
      payload: {
        ...originalMessage(ACCOUNT).payload,
        headers: [
          ...originalMessage(ACCOUNT).payload.headers.filter((h) => h.name !== 'To' && h.name !== 'Cc'),
          { name: 'To', value: ACCOUNT },
        ],
      },
    });

    await expect(
      replyMail(ACCOUNT, { messageId: 'msg-1', body: 'hi', all: true }),
    ).rejects.toThrow(/no recipient/i);
    expect(mockUpload).not.toHaveBeenCalled();
  });

  // Address headers split on the commas between addresses, not on a comma inside a
  // quoted name such as "Doe, Jane". Splitting there sent replies to "Doe and to
  // Jane" <jane@test.com>.
  const withHeaders = (from: string, extra: Array<{ name: string; value: string }>) => {
    const original = originalMessage(from);
    const names = new Set(extra.map((h) => h.name));
    original.payload.headers = original.payload.headers.filter((h) => !names.has(h.name)).concat(extra);
    return original;
  };

  it('replies to a sender whose quoted name has a comma', async () => {
    // No space after the comma: rejoining the broken pieces with ", " would change it.
    mockCall.mockResolvedValue(originalMessage('"Doe,Jane" <jane@test.com>'));

    await replyMail(ACCOUNT, { messageId: 'msg-1', body: 'hi' });

    expect(headerLine(sentMessage(), 'To')).toBe('"Doe,Jane" <jane@test.com>');
  });

  it('keeps every quoted name with a comma whole on reply-all', async () => {
    mockCall.mockResolvedValue(withHeaders('alice@test.com', [
      { name: 'To', value: `${ACCOUNT}, "Doe, Jane" <jane@test.com>` },
      { name: 'Cc', value: '"Doe, John" <john@test.com>, "Roe \\"JR,Rick" <rick@test.com>' },
    ]));

    await replyMail(ACCOUNT, { messageId: 'msg-1', body: 'hi', all: true });

    const msg = sentMessage();
    expect(headerLine(msg, 'To')).toBe('alice@test.com');
    expect(headerLine(msg, 'Cc')).toBe(
      '"Doe, Jane" <jane@test.com>, "Doe, John" <john@test.com>, "Roe \\"JR,Rick" <rick@test.com>');
  });

  it('still finds an address that follows a quoted name with a comma', async () => {
    mockCall.mockResolvedValue(withHeaders('alice@test.com', [
      { name: 'To', value: `"Doe,Jane" <jane@test.com>, ${ACCOUNT}` },
      { name: 'Cc', value: '' },
    ]));

    await replyMail(ACCOUNT, { messageId: 'msg-1', body: 'hi', all: true });

    expect(headerLine(sentMessage(), 'Cc')).toBe('"Doe,Jane" <jane@test.com>');
  });

  it.each([
    ['two quotes inside names', `Jane O"Brien <jane@test.com>, ${ACCOUNT}, Pat O"Neil <pat@test.com>`,
      'Jane O"Brien <jane@test.com>, Pat O"Neil <pat@test.com>'],
    ['your own name with a quote inside it', `Me O"Me <${ACCOUNT}>, bob@test.com, Pat O"Neil <pat@test.com>`,
      'bob@test.com, Pat O"Neil <pat@test.com>'],
    ['quotes inside comments', `a@test.com (5" disk), ${ACCOUNT}, b@test.com (3" disk)`,
      'a@test.com (5" disk), b@test.com (3" disk)'],
    ['a backslash outside quotes', `Doe\\, ${ACCOUNT}, bob@test.com`, 'Doe\\, bob@test.com'],
    ['a quote that opens a name after a comma with no space', `"Doe,Jane" <jane@test.com>,"Roe,Rick" <rick@test.com>,${ACCOUNT}`,
      '"Doe,Jane" <jane@test.com>, "Roe,Rick" <rick@test.com>'],
  ])('keeps each address separate on reply-all with %s', async (_label, toLine, cc) => {
    mockCall.mockResolvedValue(withHeaders('alice@test.com', [
      { name: 'To', value: toLine },
      { name: 'Cc', value: '' },
    ]));

    await replyMail(ACCOUNT, { messageId: 'msg-1', body: 'hi', all: true });

    expect(headerLine(sentMessage(), 'Cc')).toBe(cc);
  });

  it('removes your own address on reply-all when a quote never closes', async () => {
    mockCall.mockResolvedValue(withHeaders('alice@test.com', [
      { name: 'To', value: `"Doe,Jane <jane@test.com>, ${ACCOUNT}` },
      { name: 'Cc', value: '' },
    ]));

    await replyMail(ACCOUNT, { messageId: 'msg-1', body: 'hi', all: true });

    const cc = headerLine(sentMessage(), 'Cc');
    expect(cc).toContain('<jane@test.com>');
    expect(cc).not.toContain(ACCOUNT);
  });

  it('removes your own address on reply-all when your quoted name has a comma', async () => {
    mockCall.mockResolvedValue(withHeaders(ACCOUNT, [
      { name: 'To', value: `"Me, Myself" <${ACCOUNT}>` },
      { name: 'Cc', value: '' },
    ]));

    await expect(replyMail(ACCOUNT, { messageId: 'msg-1', body: 'hi', all: true })).rejects.toThrow(/no recipient/i);
    expect(mockUpload).not.toHaveBeenCalled();
  });

  it.each([
    ['a quote in a comment pairs with a quote in a later name',
      `a@test.com (said "hi), ${ACCOUNT}, Tom "Tommy <tom@test.com>`],
    ['a quote in a name pairs with a quote in a later comment',
      `Tom "Tommy <tom@test.com>, ${ACCOUNT}, a@test.com (said "hi)`],
    ['quotes in two comments pair up', `a@test.com (said "hi), ${ACCOUNT}, b@test.com (said "bye)`],
    ['unfinished quoted names pair up', `Bob "Bobby <bob@test.com>, ${ACCOUNT}, Tom "Tommy <tom@test.com>`],
    ['a quoted name holds a comma and an angle-bracket word before your address',
      `bob@test.com, "Me, <x>, Myself" <${ACCOUNT}>`],
  ])('removes your own address on reply-all when %s', async (_label, toLine) => {
    mockCall.mockResolvedValue(withHeaders('alice@test.com', [
      { name: 'To', value: toLine },
      { name: 'Cc', value: '' },
    ]));

    await replyMail(ACCOUNT, { messageId: 'msg-1', body: 'hi', all: true });

    const msg = sentMessage();
    expect(headerLine(msg, 'To')).toBe('alice@test.com');
    expect(headerLine(msg, 'Cc')).not.toContain(ACCOUNT);
  });

  it('an address in both To and Cc survives only in To', async () => {
    mockCall.mockResolvedValue(originalMessage());

    // alice is the sender (so she lands in To); adding her to --cc must not
    // duplicate her — she would receive the mail twice and appear on both lines.
    await replyMail(ACCOUNT, { messageId: 'msg-1', body: 'ack', all: true, cc: 'alice@test.com' });

    const msg = sentMessage();
    expect(headerLine(msg, 'To')).toBe('alice@test.com');
    expect(headerLine(msg, 'Cc')).not.toContain('alice@test.com');
  });

  it('an HTML reply quotes the original escaped, line by line, after the attribution', async () => {
    mockCall.mockResolvedValue(originalWithMarkup());

    await replyMail(ACCOUNT, { messageId: 'msg-1', body: '<p>ok</p>', html: true });

    expect(sentBody()).toBe(
      '<p>ok</p><br>On Mon, 6 Jul 2026 10:00:00 -0500, Alice &lt;alice@test.com&gt; wrote:<br>' +
      '<blockquote>Line one<br>Sam &lt;sam@test.com&gt; &amp; co</blockquote>',
    );
  });
});

describe('an unconfirmed send is not reported as a send', () => {
  // Sending is the one operation here that cannot be undone or checked
  // afterwards. A response with no id leaves nothing to look the message up by,
  // so "sent" would be a claim rather than a fact.
  it('throws when Gmail returns no message id', async () => {
    mockCall.mockResolvedValue(originalMessage());
    mockUpload.mockResolvedValue({});

    await expect(replyMail(ACCOUNT, { messageId: 'msg-1', body: 'ok' }))
      .rejects.toThrow(/no message id/);
  });

  it('throws when the id is present but empty', async () => {
    mockCall.mockResolvedValue(originalMessage());
    mockUpload.mockResolvedValue({ id: '' });

    await expect(replyMail(ACCOUNT, { messageId: 'msg-1', body: 'ok' }))
      .rejects.toThrow(/no message id/);
  });

  it('warns about double delivery, since the request may well have landed', async () => {
    mockCall.mockResolvedValue(originalMessage());
    mockUpload.mockResolvedValue({});

    await expect(replyMail(ACCOUNT, { messageId: 'msg-1', body: 'ok' }))
      .rejects.toThrow(/twice/);
  });

  it('says "draft" rather than "sent" when a draft could not be confirmed', async () => {
    mockCall.mockResolvedValue(originalMessage());
    mockUpload.mockResolvedValue({});

    await expect(replyMail(ACCOUNT, { messageId: 'msg-1', body: 'ok', draft: true }))
      .rejects.toThrow(/draft/);
  });

  it('returns the response untouched when an id is present', async () => {
    mockCall.mockResolvedValue(originalMessage());
    mockUpload.mockResolvedValue({ id: 'sent-1', threadId: ORIGINAL_THREAD });

    const data = await replyMail(ACCOUNT, { messageId: 'msg-1', body: 'ok' });
    expect(data.id).toBe('sent-1');
  });
});

describe('splitAddresses', () => {
  /** What the split was before it knew about quotes: every comma splits. */
  const plainSplit = (list: string): string[] => list.split(',').map((a) => a.trim()).filter(Boolean);

  // The pins for the quote-aware result: a split that always falls back to
  // splitting on every comma fails these.
  it.each([
    ['a quoted name with a comma', '"Doe, Jane" <jane@test.com>, bob@test.com',
      ['"Doe, Jane" <jane@test.com>', 'bob@test.com']],
    ['an address used as a quoted name, next to a quoted name with a comma',
      '"jane@test.com" <jane@test.com>, "Doe, Jane" <doe@test.com>',
      ['"jane@test.com" <jane@test.com>', '"Doe, Jane" <doe@test.com>']],
    ['a quoted name with a comma and no address', '"Doe, Jane", "Roe, Rick" <rick@test.com>',
      ['"Doe, Jane"', '"Roe, Rick" <rick@test.com>']],
  ])('keeps %s whole', (_label, list, pieces) => {
    expect(splitAddresses(list)).toEqual(pieces);
  });

  it('treats a quote inside a word as an ordinary character', () => {
    expect(splitAddresses('Jane O"Brien <jane@test.com>, "Doe, Jo" <jo@test.com>'))
      .toEqual(['Jane O"Brien <jane@test.com>', '"Doe, Jo" <jo@test.com>']);
  });

  it('drops empty pieces', () => {
    expect(splitAddresses('a@test.com, , b@test.com,')).toEqual(['a@test.com', 'b@test.com']);
  });

  it('splits only the quoted name that holds a second address', () => {
    expect(splitAddresses('"jane@test.com, Doe" <doe@test.com>, "Roe, Rick" <rick@test.com>'))
      .toEqual(['"jane@test.com', 'Doe" <doe@test.com>', '"Roe, Rick" <rick@test.com>']);
  });

  it('reads an escaped backslash before the closing quote as the end of the name', () => {
    expect(splitAddresses('"Roe,R\\\\" <r@test.com>, "Doe,Jane" <jane@test.com>'))
      .toEqual(['"Roe,R\\\\" <r@test.com>', '"Doe,Jane" <jane@test.com>']);
  });

  it('splits a quoted name on its commas when joined it would be read as a different address', () => {
    const list = '"Doe, <x>, Jane" <jane@test.com>';
    expect(splitAddresses(list)).toEqual(['"Doe', '<x>', 'Jane" <jane@test.com>']);
  });

  // Generated headers. Each token carries its own address, and the shapes include
  // the ones that pair quotes up across addresses.
  type Shape = { comment?: boolean; render: (addr: string) => string };
  const SHAPES: Shape[] = [
    { render: (a) => a },
    { render: (a) => `Name <${a}>` },
    { render: (a) => `"${a}" <${a}>` },
    { render: (a) => `"Doe, Jane" <${a}>` },
    { render: (a) => `"Doe,Jane" <${a}>` },
    { render: (a) => `"Roe \\"JR, Rick" <${a}>` },
    { render: (a) => `"Doe, <jd>, Jane" <${a}>` },
    { render: (a) => `Jane O"Brien <${a}>` },
    { render: (a) => `Bob "Bobby <${a}>` },
    { render: (a) => `"Doe\\" <${a}>` },
    { render: (a) => `Doe\\ <${a}>` },
    { comment: true, render: (a) => `${a} (said "hi)` },
    { comment: true, render: (a) => `${a} (5" disk, old)` },
    // Text after a bare address leaves it without a clean key, as a comment does.
    { comment: true, render: (a) => `${a} "Doe\\` },
  ];
  const SEPARATORS = [',', ', ', ',\t'];

  /** mulberry32: a small seeded generator, so every run sees the same headers. */
  function seeded(seed: number): () => number {
    let t = seed;
    return () => {
      t = (t + 0x6d2b79f5) | 0;
      let r = Math.imul(t ^ (t >>> 15), 1 | t);
      r = (r + Math.imul(r ^ (r >>> 7), 61 | r)) ^ r;
      return ((r ^ (r >>> 14)) >>> 0) / 4294967296;
    };
  }

  /** 1 to 5 tokens. One token that is not a comment carries the account's address. */
  function generateHeaders(count: number) {
    const random = seeded(274);
    const pick = <T>(items: T[]): T => items[Math.floor(random() * items.length)];
    const plainShapes = SHAPES.filter((s) => !s.comment);
    return Array.from({ length: count }, () => {
      const size = 1 + Math.floor(random() * 5);
      const own = Math.floor(random() * size);
      let header = '';
      const tokens: Array<{ addr: string; comment: boolean }> = [];
      for (let i = 0; i < size; i++) {
        const addr = i === own ? ACCOUNT : `u${i}@test.com`;
        const shape = i === own ? pick(plainShapes) : pick(SHAPES);
        if (i > 0) header += pick(SEPARATORS);
        header += shape.render(addr);
        tokens.push({ addr, comment: Boolean(shape.comment) });
      }
      return { header, tokens };
    });
  }

  const CASES = generateHeaders(4000);

  it('gives every address in a generated header its own piece', () => {
    for (const { header, tokens } of CASES) {
      const pieces = splitAddresses(header);
      for (const piece of pieces) {
        const held = tokens.filter((t) => piece.includes(t.addr));
        expect(held.length, `${header} -> ${JSON.stringify(pieces)}`).toBeLessThanOrEqual(1);
      }
      // emailOf does not read comments, so a token with a comment has no clean key.
      for (const { addr } of tokens.filter((t) => !t.comment)) {
        const owners = pieces.filter((piece) => emailOf(piece) === addr);
        expect(owners.length, `${addr} in ${header} -> ${JSON.stringify(pieces)}`).toBe(1);
      }
    }
  });

  it('keeps the same address keys as splitting on every comma, for every generated header', () => {
    const keys = (pieces: string[]) => pieces.filter((p) => p.includes('@')).map(emailOf).sort();
    for (const { header } of CASES) {
      expect(keys(splitAddresses(header)), header).toEqual(keys(plainSplit(header)));
    }
  });

  it('joins quoted names in some generated headers and not in others', () => {
    const differs = CASES.filter(({ header }) => splitAddresses(header).length !== plainSplit(header).length);
    expect(differs.length).toBeGreaterThan(400);
    expect(CASES.length - differs.length).toBeGreaterThan(400);
  });

  it('never leaves your own address in a reply-all to a generated header', async () => {
    /** A header's whole value, with folded lines joined. */
    const unfolded = (msg: string, name: string): string => {
      const lines = msg.split('\r\n\r\n')[0].split('\r\n');
      const start = lines.findIndex((l) => l.toLowerCase().startsWith(`${name.toLowerCase()}:`));
      if (start < 0) return '';
      let value = lines[start];
      for (let i = start + 1; i < lines.length && /^[ \t]/.test(lines[i]); i++) value += lines[i];
      return value;
    };

    for (const { header } of CASES) {
      const original = originalMessage('alice@test.com');
      original.payload.headers = original.payload.headers
        .filter((h) => h.name !== 'To' && h.name !== 'Cc')
        .concat([{ name: 'To', value: header }]);
      mockCall.mockResolvedValue(original);
      mockUpload.mockClear();

      await replyMail(ACCOUNT, { messageId: 'msg-1', body: 'hi', all: true });

      const msg = sentMessage();
      expect(unfolded(msg, 'To'), header).not.toContain(ACCOUNT);
      expect(unfolded(msg, 'Cc'), header).not.toContain(ACCOUNT);
    }
  });
});
