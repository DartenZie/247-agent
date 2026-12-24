import { CoreApiError } from '@247-agent/connector-sdk';
import { afterEach, describe, expect, it, vi } from 'vitest';

import { FakeCore } from '../shared/testing.js';
import { TEXT_LIMIT } from './bot.js';
import { GoogleError } from './google.js';
import { googleChat } from './index.js';
import {
  buttonValue,
  chatMessage,
  clickEvent,
  KEY,
  messageEvent,
  setup,
  SPACE,
  SUBSCRIPTION,
  USER,
} from './test-helpers.js';

const down = () => Promise.reject(Object.assign(new Error('no socket'), { code: 'ECONNREFUSED' }));

afterEach(() => {
  vi.unstubAllGlobals();
});

describe('sending', () => {
  it('posts escaped text and names the markup syntax', async () => {
    const { google, bot } = setup();
    const sent = await bot.send({ text: 'a *b* <users/all>' });
    const [call] = google.of('POST messages');
    expect(call?.url.pathname).toBe(`/v1/${SPACE}/messages`);
    expect(call?.url.search).toBe('');
    expect(call?.body).toEqual({
      text: 'a \\*b\\* \\<\u200busers/all\\>',
      markupSyntax: 'MARKUP_SYNTAX_MARKDOWN',
    });
    expect(sent.message_id).toMatch(/^spaces\/AAA\/messages\//);
  });

  it('maps HTML and leaves Markdown as typed', async () => {
    const { google, bot } = setup();
    await bot.send({ text: '<b>x</b>', parse_mode: 'HTML' });
    await bot.send({ text: '**x**', parse_mode: 'Markdown' });
    expect(google.of('POST messages').map((c) => c.body.text)).toEqual(['**x**', '**x**']);
  });

  it('quotes in the thread of the quoted message', async () => {
    const { google, bot } = setup();
    const first = await bot.send({ text: 'one' });
    await bot.send({ text: 'two', reply_to: first.message_id });
    const call = google.of('POST messages')[1];
    expect(call?.url.searchParams.get('messageReplyOption')).toBe(
      'REPLY_MESSAGE_FALLBACK_TO_NEW_THREAD',
    );
    expect(call?.body).toMatchObject({
      thread: google.messages.get(String(first.message_id))?.thread,
      quotedMessageMetadata: {
        name: first.message_id,
        lastUpdateTime: '2026-06-01T08:00:00.123456Z',
      },
    });
  });

  it('quotes a message it may not read from what its event said', async () => {
    const { google, bot, log } = setup();
    const message = chatMessage('hello');
    google.publish(messageEvent(message));
    await bot.pullOnce();
    await bot.send({ text: 'hi', reply_to: message.name });
    expect(google.of('POST messages')[0]?.body).toMatchObject({
      thread: message.thread,
      quotedMessageMetadata: { name: message.name, lastUpdateTime: message.createTime },
    });
    await bot.send({ text: 'hi', reply_to: `${SPACE}/messages/gone` });
    expect(google.of('POST messages')[1]?.body).not.toHaveProperty('quotedMessageMetadata');
    expect(log.join('\n')).toContain('without a quote');
  });

  it('keeps the thread when Google refuses the quote', async () => {
    const { google, bot } = setup();
    const first = await bot.send({ text: 'one' });
    google.failNext('POST messages', { status: 400, message: 'last_update_time mismatch' });
    await bot.send({ text: 'two', reply_to: first.message_id });
    const last = google.of('POST messages')[2]?.body;
    expect(last).toHaveProperty('thread');
    expect(last).not.toHaveProperty('quotedMessageMetadata');
  });

  it('refuses an id that is not its own', async () => {
    const { bot } = setup({ allowed_chat_ids: ['spaces/BBB'] });
    await expect(bot.send({ text: 'x', reply_to: 5 })).rejects.toThrow(/Google Chat message name/);
    await expect(
      bot.send({ text: 'x', reply_to: `${SPACE}/messages/a.a`, chat_id: 'spaces/BBB' }),
    ).rejects.toThrow(/another space/);
  });

  it('splits by the bytes of the escaped text, one post a second', async () => {
    const { google, bot } = setup();
    const line = `${'*'.repeat(99)}\n`;
    const { message_ids } = await bot.send({ text: line.repeat(400) });
    expect(message_ids).toHaveLength(3);
    for (const call of google.of('POST messages')) {
      expect(Buffer.byteLength(String(call.body.text))).toBeLessThanOrEqual(TEXT_LIMIT);
    }
    expect(google.slept).toEqual([1000, 1000]);
  });

  it('keeps every part of a split reply in the thread', async () => {
    const { google, bot } = setup();
    const first = await bot.send({ text: 'one' });
    await bot.send({ text: 'x'.repeat(TEXT_LIMIT + 1), reply_to: first.message_id });
    const thread = google.messages.get(String(first.message_id))?.thread;
    expect(google.of('POST messages').map((c) => c.body.thread)).toEqual([
      undefined,
      thread,
      thread,
    ]);
  });

  it('sends a repeat of one message under one requestId, another text under another', async () => {
    const { google, bot, core, restart } = setup();
    google.failNext('POST messages', new DOMException('slow', 'TimeoutError'));
    await expect(bot.send({ text: 'x', ref: 'r' })).rejects.toMatchObject({ transient: true });
    await bot.send({ text: 'x', ref: 'r' });
    core.state.clear();
    await restart().send({ text: 'other', ref: 'r' });
    const ids = google.of('POST messages').map((c) => c.url.searchParams.get('requestId'));
    expect(ids[0]).toMatch(/^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-8[0-9a-f]{3}-[0-9a-f]{12}$/);
    expect(ids[1]).toBe(ids[0]);
    expect(ids[2]).not.toBe(ids[0]);
  });

  it('waits out a rate limit, with or without a retry-after', async () => {
    const { google, bot } = setup();
    google.failNext('POST messages', { status: 429, message: 'quota' });
    google.failNext('POST messages', {
      status: 429,
      message: 'quota',
      headers: { 'retry-after': '2' },
    });
    await bot.send({ text: 'x' });
    expect(google.slept).toEqual([5000, 2000]);
  });

  it('has no typing indicator to show', async () => {
    const { google, bot } = setup();
    await expect(bot.typing({})).resolves.toEqual({ chat_id: SPACE });
    expect(google.calls).toEqual([]);
  });
});

describe('questions', () => {
  it('asks with buttons, takes a tap and replaces the buttons', async () => {
    const { google, bot, core } = setup();
    const asked = await bot.ask({ text: 'Deploy?', correlation_id: 'cor_1', ref: 'q' });
    const id = String(asked.message_id);
    google.publish(clickEvent(id, buttonValue(google, id, 1)));
    await bot.pullOnce();
    expect(core.ofType('chat.reply')[0]).toMatchObject({
      correlation_id: 'cor_1',
      payload: { choice: 'Reject', approved: false, message_id: id, from: { id: USER } },
    });
    const [patch] = google.of('PATCH messages');
    expect(patch?.url.pathname).toBe(`/v1/${id}`);
    expect(patch?.url.searchParams.get('updateMask')).toBe('cardsV2');
    const card = JSON.stringify(google.messages.get(id)?.cardsV2);
    expect(card).toContain('Recorded: <b>Reject</b>');
    expect(card).not.toContain('buttonList');
    expect(google.acked).toHaveLength(1);
  });

  it('takes a tap on a question whose first post got no answer', async () => {
    const { google, bot, core } = setup();
    const failing = vi.spyOn(google.api, 'request').mockImplementationOnce(async (what, req) => {
      failing.mockRestore();
      await google.api.request(what, req);
      throw new GoogleError(what, 0, 'timed out', { idempotent: req.idempotent });
    });
    await expect(bot.ask({ text: 'Deploy?', ref: 'q' })).rejects.toThrow('timed out');
    const id = String((await bot.ask({ text: 'Deploy?', ref: 'q' })).message_id);
    expect(google.messages.size).toBe(1);
    google.publish(clickEvent(id, buttonValue(google, id, 0)));
    await bot.pullOnce();
    expect(core.ofType('chat.reply')).toHaveLength(1);
  });

  it.each([
    ['quoting it', (id: string) => ({ quotedMessageMetadata: { name: id } })],
    ['in its thread', (_: string, thread: unknown) => ({ threadReply: true, thread })],
  ])('takes the text of an option %s, also after a restart', async (_, reply) => {
    const { google, bot, core, restart } = setup();
    const id = String((await bot.ask({ text: 'Deploy?', correlation_id: 'c' })).message_id);
    google.publish(
      messageEvent(chatMessage('approve', reply(id, google.messages.get(id)?.thread))),
    );
    await restart().pullOnce();
    expect(core.ofType('chat.reply')[0]?.payload).toMatchObject({
      approved: true,
      text: 'approve',
    });
    expect(core.ofType('chat.message')).toEqual([]);
  });

  it('lets only approvers answer', async () => {
    const { google, bot, core } = setup({ approvers: [USER] });
    const id = String((await bot.ask({ text: 'Deploy?' })).message_id);
    google.publish(clickEvent(id, buttonValue(google, id, 0), 'users/2'));
    await bot.pullOnce();
    expect(core.ofType('chat.reply')).toEqual([]);
    expect(google.of('PATCH messages')).toEqual([]);
    google.publish(clickEvent(id, buttonValue(google, id, 0)));
    await bot.pullOnce();
    expect(core.ofType('chat.reply')).toHaveLength(1);
  });

  it('shows more than three options in a column, and escapes the choice', async () => {
    const { google, bot } = setup();
    const options = ['a<b', 'c', 'd', 'e'];
    const id = String((await bot.ask({ text: '?', options })).message_id);
    expect(JSON.stringify(google.messages.get(id)?.cardsV2).match(/buttonList/g)).toHaveLength(4);
    google.publish(clickEvent(id, buttonValue(google, id, 0)));
    await bot.pullOnce();
    expect(JSON.stringify(google.messages.get(id)?.cardsV2)).toContain('<b>a&lt;b</b>');
  });
});

describe('receiving', () => {
  it('relays the messages of its spaces in the order they were published', async () => {
    const { google, bot, core, log } = setup();
    google.publish(messageEvent(chatMessage('second')), '2026-06-01T08:00:02Z');
    google.publish(messageEvent(chatMessage('first')), '2026-06-01T08:00:01Z');
    google.publish(messageEvent(chatMessage('foreign'), 'spaces/ZZZ'));
    google.publish('not json');
    expect(await bot.pullOnce()).toBe(4);
    expect(core.events.map((e) => (e.payload as { text: string }).text)).toEqual([
      'first',
      'second',
    ]);
    expect(google.acked).toHaveLength(4);
    expect(log.join('\n')).toContain('spaces/ZZZ');
  });

  it('gives events back while the core is away, however long, and loses none', async () => {
    const { google, bot, core } = setup();
    google.publish(messageEvent(chatMessage('one')));
    google.publish(messageEvent(chatMessage('two')));
    const emit = vi.spyOn(core, 'emitEvent').mockImplementation(down);
    for (let i = 0; i < 5; i += 1) {
      await expect(bot.pullOnce()).rejects.toThrow(/core unreachable/);
    }
    expect(google.acked).toEqual([]);
    emit.mockRestore();
    await bot.pullOnce();
    expect(core.ofType('chat.message')).toHaveLength(2);
    expect(google.acked).toHaveLength(2);
  });

  it('gives up on an event that keeps failing, without holding up the others', async () => {
    const { google, bot, core, log } = setup();
    const bad = google.publish(messageEvent(chatMessage('bad')));
    const good = google.publish(messageEvent(chatMessage('good')));
    const emit = core.emitEvent.bind(core);
    vi.spyOn(core, 'emitEvent').mockImplementation((e) =>
      (e.payload as { text: string }).text === 'bad'
        ? Promise.reject(new CoreApiError(400, 'refused'))
        : emit(e),
    );
    await expect(bot.pullOnce()).rejects.toThrow(/attempt 1/);
    expect(google.acked).toEqual([good]);
    await expect(bot.pullOnce()).rejects.toThrow(/attempt 2/);
    await bot.pullOnce();
    expect(google.acked).toEqual([good, bad]);
    expect(log.join('\n')).toContain(`giving up on event ${bad}`);
  });

  it('does not handle an answer twice when its acknowledgement failed', async () => {
    const { google, bot, core } = setup();
    const id = String((await bot.ask({ text: 'Deploy?' })).message_id);
    google.publish(messageEvent(chatMessage('approve', { quotedMessageMetadata: { name: id } })));
    const again = google.queue[0];
    google.failNext('POST acknowledge', { status: 503, message: 'later' });
    await bot.pullOnce();
    if (again !== undefined) {
      google.queue.push(again);
    }
    await bot.pullOnce();
    expect(core.events.map((e) => e.type)).toEqual(['chat.reply']);
    expect(google.acked).toHaveLength(1);
  });

  it('does not spin on empty pulls, and takes a timed-out pull for an empty one', async () => {
    const { google, bot } = setup();
    expect(await bot.pullOnce()).toBe(0);
    expect(google.slept).toEqual([1000]);
    expect(google.of('POST pull')[0]?.body).toEqual({ maxMessages: 10 });
    google.failNext('POST pull', new DOMException('quiet', 'TimeoutError'));
    expect(await bot.pullOnce()).toBe(0);
  });

  it('backs off on failures and goes on', async () => {
    const { google, bot, log } = setup();
    for (let i = 0; i < 3; i += 1) {
      google.failNext('POST pull', { status: 500, message: 'oops' });
    }
    google.publish(messageEvent(chatMessage('at last')));
    const message = vi.spyOn(bot, 'message').mockImplementation(() => {
      bot.stop();
      return Promise.resolve();
    });
    await bot.start();
    expect(google.slept).toEqual([1000, 2000, 4000]);
    expect(log).toHaveLength(3);
    expect(message).toHaveBeenCalledOnce();
  });
});

describe('starting', () => {
  it('checks the space and the subscription', async () => {
    const { google, bot } = setup();
    await expect(bot.verify()).resolves.toBe('Ops');
    google.permissions = [];
    await expect(bot.verify()).rejects.toThrow(/Pub\/Sub Subscriber role/);
    google.failNext('GET space', { status: 403, message: 'not a member of the space' });
    await expect(bot.verify()).rejects.toThrow(
      'chat_id spaces/AAA: not a member of the space (403)',
    );
  });

  it('fails to start on a refused key', async () => {
    vi.stubGlobal('fetch', () =>
      Promise.resolve(new Response('{"error":"invalid_grant"}', { status: 400 })),
    );
    const raw = {
      backend: 'google-chat',
      credentials: JSON.stringify(KEY),
      subscription: SUBSCRIPTION,
      chat_id: SPACE,
    };
    const rt = { core: new FakeCore(), log: () => undefined };
    await expect(googleChat.start(raw, rt as never)).rejects.toThrow(
      'sign in to Google: invalid_grant (400)',
    );
  });
});
