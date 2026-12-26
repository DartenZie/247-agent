import { describe, expect, it } from 'vitest';

import { htmlToPlain } from '../shared/markup.js';
import { OPTION_KEYS, readEnvelope } from './events.js';
import { htmlToStyled } from './format.js';
import { formatMessageId, parseMessageId } from './ids.js';
import { SseParser } from './sse.js';
import {
  ACI,
  data,
  GROUP_ID,
  MIRO,
  MIRO_NUMBER,
  NUMBER,
  reaction,
  SELF,
  text,
} from './test-helpers.js';

describe('message ids', () => {
  it('round-trip and are normalised', () => {
    const id = `1700000000000:${MIRO}`;
    const ref = parseMessageId(id.toUpperCase());
    expect(ref).toEqual({ timestamp: 1_700_000_000_000, author: MIRO });
    expect(ref && formatMessageId(ref)).toBe(id);
    expect(parseMessageId('1700000000000:+420600000002')?.author).toBe('+420600000002');
  });

  it.each([1_700_000_000_000, '1700000000000', '$abc:example.org', `x:${MIRO}`, '1:miro', ''])(
    'refuse %j',
    (id) => {
      expect(parseMessageId(id)).toBeUndefined();
    },
  );
});

describe('htmlToStyled', () => {
  it('turns tags into ranges in UTF-16 code units', () => {
    const html = '🙂 <b>a &lt; <i>b</i></b><br><code>x</code> <a href="https://e.org">link</a>';
    const out = htmlToStyled(html);
    expect(out).toEqual({
      text: '🙂 a < b\nx link',
      styles: ['7:1:ITALIC', '3:5:BOLD', '9:1:MONOSPACE'],
    });
    expect(out.text).toBe(htmlToPlain(html));
  });

  it('leaves out empty, unclosed and unopened tags', () => {
    expect(htmlToStyled('<b></b>a</i> <i>b')).toEqual({ text: 'a b', styles: [] });
  });
});

describe('SseParser', () => {
  it('reads events whatever way the stream is cut', () => {
    const stream = ':\nid:7\nevent:receive\ndata:{"a":1}\n\n:\n\r\ndata: x\r\ndata\r\n\r\nid:8\n\n';
    const whole = new SseParser().push(stream);
    expect(whole).toEqual([
      { id: '7', event: 'receive', data: '{"a":1}' },
      { id: '7', event: 'message', data: 'x\n' },
    ]);
    const parser = new SseParser();
    expect(Array.from(stream).flatMap((c) => parser.push(c))).toEqual(whole);
  });
});

describe('readEnvelope', () => {
  it('reads a direct message, preferring the account id', () => {
    const envelope = text(' hello ', { number: MIRO_NUMBER });
    expect(readEnvelope(envelope, SELF)).toEqual({
      kind: 'message',
      chats: [MIRO, MIRO_NUMBER],
      from: { id: MIRO, name: 'Miro', username: null },
      message_id: `${String(envelope.timestamp)}:${MIRO}`,
      text: 'hello',
      date: new Date(envelope.timestamp ?? 0).toISOString(),
      reply_to: null,
    });
  });

  it('names a group by its id and a quote of the bot by its account id', () => {
    const envelope = data(
      { message: 'ok', quote: { id: 5, authorNumber: NUMBER, authorUuid: null } },
      { group: GROUP_ID },
    );
    expect(readEnvelope(envelope, SELF)).toMatchObject({
      chats: [`group:${GROUP_ID}`],
      reply_to: `5:${ACI}`,
    });
  });

  it('writes mentions out and drops the one of the bot', () => {
    const envelope = data({
      message: '\uFFFC ask \uFFFC now',
      mentions: [
        { uuid: ACI, number: NUMBER, start: 0, length: 1 },
        { uuid: MIRO, number: MIRO_NUMBER, start: 6, length: 1 },
      ],
    });
    expect(readEnvelope(envelope, SELF)).toMatchObject({ text: `ask @${MIRO_NUMBER} now` });
  });

  it('reads a keycap with or without the variation selector', () => {
    for (const emoji of [OPTION_KEYS[1] ?? '', '2\u20E3']) {
      expect(readEnvelope(reaction(emoji, `5:${ACI}`), SELF)).toMatchObject({
        kind: 'reaction',
        message_id: `5:${ACI}`,
        index: 1,
      });
    }
  });

  it.each([
    ['a receipt', { sourceUuid: MIRO, receiptMessage: { isRead: true } }],
    ['typing', { sourceUuid: MIRO, typingMessage: { action: 'STARTED' } }],
    ['an edit', { sourceUuid: MIRO, editMessage: { dataMessage: { message: 'x' } } }],
    ['a story', { sourceUuid: MIRO, storyMessage: {} }],
    ['a sync message', { sourceUuid: ACI, syncMessage: { sentMessage: { message: 'x' } } }],
    ['its own message', text('x', { from: ACI })],
    ['its own message by number', text('x', { from: MIRO, number: NUMBER })],
    ['a reply to a story', data({ message: 'x', storyContext: {} })],
    ['a timer change', data({ message: null, isExpirationUpdate: true })],
    ['an attachment without a caption', data({ message: '', attachments: [{}] })],
    ['a removed reaction', reaction('1️⃣', `5:${ACI}`, { isRemove: true })],
    ['another emoji', reaction('👍', `5:${ACI}`)],
    ["a keycap on a person's message", reaction('1️⃣', `5:${MIRO}`)],
  ])('ignores %s', (_, envelope) => {
    expect(readEnvelope(envelope, SELF)).toBeUndefined();
  });
});
