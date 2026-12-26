import { isTransient } from '@247-agent/connector-sdk';
import { describe, expect, it, vi } from 'vitest';

import {
  RATE_LIMIT_ATTEMPTS,
  RATE_LIMIT_BUDGET_MS,
  REF_LIMIT,
  STATE_REFS,
} from '../shared/outbox.js';
import { STATE_PENDING } from '../shared/state.js';
import { FakeCore } from '../shared/testing.js';
import { ChatBot, STATE_OFFSET, TELEGRAM_TEXT_LIMIT, whoAmI } from './bot.js';
import { createTelegramApi, TelegramError } from './telegram.js';
import {
  buttonData,
  callbackUpdate,
  config,
  FakeTelegram,
  messageUpdate,
  TOKEN,
} from './test-helpers.js';
import type { TgUpdate } from './types.js';

function setup(overrides: Record<string, unknown> = {}) {
  const cfg = config(overrides);
  const tg = new FakeTelegram(cfg);
  const core = new FakeCore();
  const lines: string[] = [];
  const sleeps: number[] = [];
  const bot = new ChatBot(
    cfg,
    tg.api,
    core,
    (l) => lines.push(l),
    (ms) => {
      sleeps.push(ms);
      return Promise.resolve();
    },
  );
  return { cfg, tg, core, lines, sleeps, bot };
}

/** A core that, like the real one, reads state when asked and answers 10 ms later with a copy. */
function slowCore(core: FakeCore): void {
  core.getState = async (key) => {
    const value = structuredClone(core.state.get(key));
    await new Promise((resolve) => setTimeout(resolve, 10));
    return value;
  };
}

function firstButton(params: Record<string, unknown>): string | undefined {
  const markup = params.reply_markup as { inline_keyboard: { callback_data: string }[][] };
  return markup.inline_keyboard.flat()[0]?.callback_data;
}

describe('send', () => {
  it('posts to the configured chat and returns the message id', async () => {
    const { tg, bot } = setup();
    const sent = await bot.send({ text: 'hi', parse_mode: 'HTML', reply_to: 3 });
    expect(sent).toEqual({ message_id: 100, chat_id: '42', message_ids: [100] });
    expect(tg.of('sendMessage')[0]?.params).toEqual({
      chat_id: '42',
      text: 'hi',
      parse_mode: 'HTML',
      reply_parameters: { message_id: 3 },
    });
  });

  it('takes reply_to as a number or a numeric string, and refuses anything else', async () => {
    const { tg, bot } = setup();
    await bot.send({ text: 'x', reply_to: '7' });
    expect(tg.of('sendMessage')[0]?.params).toMatchObject({ reply_parameters: { message_id: 7 } });
    for (const bad of ['$evt:example.org', ' ', '0x10', '1e3']) {
      await expect(bot.send({ text: 'x', reply_to: bad })).rejects.toThrow(/Telegram message id/);
    }
  });

  it('accepts an allowed chat id and refuses any other', async () => {
    const { tg, bot } = setup({ allowed_chat_ids: [43] });
    await bot.send({ text: 'x', chat_id: 43 });
    expect(tg.of('sendMessage')[0]?.params.chat_id).toBe('43');
    await expect(bot.send({ text: 'x', chat_id: 44 })).rejects.toThrow(/not the configured/);
  });

  it('surfaces Telegram errors without the token', async () => {
    const { tg, bot } = setup();
    tg.failNext('sendMessage', 400, 'Bad Request: chat not found');
    const err = await bot.send({ text: 'x' }).catch((e: unknown) => e);
    expect(err).toBeInstanceOf(TelegramError);
    expect((err as TelegramError).code).toBe(400);
    expect((err as Error).message).toBe('sendMessage: Bad Request: chat not found (400)');
    expect((err as Error).message).not.toContain(TOKEN);
    expect((err as TelegramError).transient).toBe(false);
  });

  it('keeps the token out of a transport failure, though it is in the URL', async () => {
    const api = createTelegramApi({
      token: TOKEN,
      apiBase: 'https://api.telegram.org',
      timeoutMs: 1000,
      fetch: (url) =>
        Promise.reject(new TypeError('fetch failed', { cause: new Error(`connect to ${url}`) })),
    });
    const err = await api.call('getMe').catch((e: unknown) => e);
    expect(err).toBeInstanceOf(TelegramError);
    expect((err as Error).message).toBe(
      'getMe: connect to https://api.telegram.org/bot<token>/getMe',
    );
  });

  it('marks a rate limit transient, a send that may have gone out not (#32)', async () => {
    const { tg, bot } = setup();
    tg.failNext('sendMessage', 429, 'Too Many Requests: retry after 3');
    const limited = await bot.send({ text: 'x' }).catch((e: unknown) => e);
    expect((limited as TelegramError).transient).toBe(true);
    tg.failNext('sendMessage', 400, 'Bad Request: message to reply not found');
    const down = await bot.send({ text: 'x' }).catch((e: unknown) => e);
    expect((down as TelegramError).transient).toBe(false);
    const timedOut = new DOMException('The operation timed out.', 'TimeoutError');
    expect(new TelegramError('sendMessage', 0, 'timed out', undefined, timedOut).transient).toBe(
      false,
    );
    expect(new TelegramError('getMe', 0, 'timed out', undefined, timedOut).transient).toBe(true);
    const refused = Object.assign(new Error('connect'), { code: 'ECONNREFUSED' });
    expect(new TelegramError('sendMessage', 0, 'refused', undefined, refused).transient).toBe(true);
  });
});

describe('ask and reply', () => {
  it('sends the default buttons and remembers the question in state', async () => {
    const { tg, core, bot } = setup();
    const asked = await bot.ask({ text: 'Deploy?', correlation_id: 'cor_1' });
    expect(asked).toEqual({ message_id: 100, chat_id: '42', options: ['Approve', 'Reject'] });
    const params = tg.of('sendMessage')[0]?.params as {
      reply_markup: { inline_keyboard: { text: string; callback_data: string }[][] };
    };
    const [row] = params.reply_markup.inline_keyboard;
    expect(row?.map((b) => b.text)).toEqual(['Approve', 'Reject']);
    expect(row?.[0]?.callback_data).toMatch(/^oa:[0-9a-f]{8}:0$/);
    expect(core.state.get(STATE_PENDING)).toEqual({
      '42:100': {
        correlation_id: 'cor_1',
        options: ['Approve', 'Reject'],
        nonce: expect.stringMatching(/^[0-9a-f]{8}$/) as string,
        chat_id: '42',
        tap_only: false,
        asked_at: expect.any(String) as string,
        text: 'Deploy?',
      },
    });
  });

  it('emits chat.reply with the correlation id when a button is tapped, once', async () => {
    const { tg, core, bot } = setup();
    const asked = await bot.ask({ text: 'Deploy?', correlation_id: 'cor_1' });
    const data = buttonData(tg);

    await bot.handleUpdate(callbackUpdate(data, { message_id: asked.message_id, query_id: 'q1' }));
    expect(core.events).toEqual([
      {
        type: 'chat.reply',
        correlation_id: 'cor_1',
        dedup_key: 'chat:reply:42:100',
        payload: {
          correlation_id: 'cor_1',
          approved: true,
          choice: 'Approve',
          text: 'Approve',
          from: { id: 7, name: 'Miro', username: 'miro' },
          message_id: 100,
          chat_id: '42',
          answer_message_id: null,
          ref: null,
        },
      },
    ]);
    expect(core.state.get(STATE_PENDING)).toEqual({});
    expect(tg.of('answerCallbackQuery')[0]?.params).toEqual({
      callback_query_id: 'q1',
      text: 'Recorded: Approve',
    });
    expect(tg.of('editMessageReplyMarkup')[0]?.params).toMatchObject({
      chat_id: '42',
      message_id: 100,
      reply_markup: { inline_keyboard: [] },
    });

    // A second tap on the same (now answered) question only gets an acknowledgement.
    await bot.handleUpdate(callbackUpdate(data, { message_id: asked.message_id, query_id: 'q2' }));
    expect(core.events).toHaveLength(1);
    expect(tg.of('answerCallbackQuery')[1]?.params).toMatchObject({
      callback_query_id: 'q2',
      text: expect.stringContaining('already') as string,
    });
  });

  it('treats any option but the first as not approved and honours custom options', async () => {
    const { tg, core, bot } = setup();
    const asked = await bot.ask({
      text: 'Which?',
      correlation_id: 'cor_2',
      options: ['Now', 'Later', 'Never'],
    });
    await bot.handleUpdate(callbackUpdate(buttonData(tg, 2), { message_id: asked.message_id }));
    expect(core.events[0]?.payload).toMatchObject({
      approved: false,
      choice: 'Never',
      correlation_id: 'cor_2',
    });
  });

  it('accepts a text reply naming an option, and relays other replies as messages', async () => {
    const { core, bot } = setup();
    const asked = await bot.ask({ text: 'Deploy?', correlation_id: 'cor_3' });
    await bot.handleUpdate(messageUpdate('why?', { message_id: 200, reply_to: asked.message_id }));
    expect(core.ofType('chat.message')).toHaveLength(1);
    expect(core.ofType('chat.message')[0]?.payload).toMatchObject({
      text: 'why?',
      reply_to: 100,
      reply_to_question: 'cor_3',
    });
    expect(core.ofType('chat.reply')).toHaveLength(0);

    await bot.handleUpdate(
      messageUpdate(' reject ', { message_id: 201, reply_to: asked.message_id }),
    );
    expect(core.ofType('chat.reply')[0]).toMatchObject({
      correlation_id: 'cor_3',
      dedup_key: 'chat:reply:42:100',
      payload: {
        approved: false,
        choice: 'Reject',
        text: ' reject ',
        message_id: 100,
        answer_message_id: 201,
      },
    });
    expect(core.state.get(STATE_PENDING)).toEqual({});
  });

  it('lets only approvers answer when approvers is set (#97)', async () => {
    const { tg, core, lines, bot } = setup({ approvers: [7, '8'] });
    const asked = await bot.ask({ text: 'Deploy?', correlation_id: 'cor_a' });
    const data = buttonData(tg);

    // A tap from someone else: no chat.reply, the question and its buttons stay.
    await bot.handleUpdate(
      callbackUpdate(data, { message_id: asked.message_id, query_id: 'q1', from: 99 }),
    );
    expect(core.ofType('chat.reply')).toHaveLength(0);
    expect(tg.of('answerCallbackQuery')[0]?.params).toEqual({
      callback_query_id: 'q1',
      text: 'You may not answer this question.',
    });
    expect(tg.of('editMessageReplyMarkup')).toHaveLength(0);

    // A text reply naming an option from someone else is a plain message, not an answer
    // and not feedback on the question.
    await bot.handleUpdate(
      messageUpdate('approve', { message_id: 201, reply_to: asked.message_id, from: 99 }),
    );
    expect(core.ofType('chat.reply')).toHaveLength(0);
    expect(core.ofType('chat.message')[0]?.payload).toMatchObject({
      text: 'approve',
      reply_to: 100,
      reply_to_question: null,
    });
    expect(Object.keys(core.state.get(STATE_PENDING) as object)).toEqual(['42:100']);
    expect(lines).toEqual([
      'chat: ignoring an answer to question 100 from user 99 (not in approvers)',
      'chat: ignoring an answer to question 100 from user 99 (not in approvers)',
    ]);

    // An approver's tap answers it.
    await bot.handleUpdate(
      callbackUpdate(data, { message_id: asked.message_id, query_id: 'q2', from: 8 }),
    );
    expect(core.ofType('chat.reply')).toHaveLength(1);
    expect(core.ofType('chat.reply')[0]?.payload).toMatchObject({
      approved: true,
      from: { id: 8 },
    });
  });

  it('rejects a forged callback whose nonce does not match', async () => {
    const { tg, core, bot } = setup();
    const asked = await bot.ask({ text: 'Deploy?', correlation_id: 'cor_4' });
    await bot.handleUpdate(callbackUpdate('oa:00000000:0', { message_id: asked.message_id }));
    expect(core.events).toHaveLength(0);
    expect(tg.of('answerCallbackQuery')).toHaveLength(1);
  });

  it('keeps only the newest pending_limit questions', async () => {
    const { core, bot } = setup({ pending_limit: 2 });
    await bot.ask({ text: 'a' });
    await bot.ask({ text: 'b' });
    await bot.ask({ text: 'c' });
    expect(Object.keys(core.state.get(STATE_PENDING) as object)).toEqual(['42:101', '42:102']);
  });

  it('omits the event correlation id when ask had none', async () => {
    const { tg, core, bot } = setup();
    const asked = await bot.ask({ text: 'Deploy?' });
    await bot.handleUpdate(callbackUpdate(buttonData(tg), { message_id: asked.message_id }));
    expect(core.events[0]).not.toHaveProperty('correlation_id');
    expect(core.events[0]?.payload).toMatchObject({ correlation_id: null, approved: true });
  });

  it('keeps both of two concurrent asks, and each tap answers its own', async () => {
    const { tg, core, bot } = setup();
    slowCore(core);
    const [a, b] = await Promise.all([
      bot.ask({ text: 'A?', correlation_id: 'cor_a' }),
      bot.ask({ text: 'B?', correlation_id: 'cor_b' }),
    ]);
    expect(Object.keys(core.state.get(STATE_PENDING) as object).sort()).toEqual([
      '42:100',
      '42:101',
    ]);
    const [dataA, dataB] = tg.of('sendMessage').map((c) => firstButton(c.params));
    await bot.handleUpdate(callbackUpdate(dataA ?? '', { message_id: a.message_id }));
    await bot.handleUpdate(callbackUpdate(dataB ?? '', { message_id: b.message_id }));
    expect(core.ofType('chat.reply').map((e) => e.correlation_id)).toEqual(['cor_a', 'cor_b']);
    expect(core.state.get(STATE_PENDING)).toEqual({});
  });

  it('keeps an ask that lands while a tap is being answered', async () => {
    const { tg, core, bot } = setup();
    const first = await bot.ask({ text: 'A?', correlation_id: 'cor_a' });
    const data = buttonData(tg);
    slowCore(core);
    const [, second] = await Promise.all([
      bot.handleUpdate(callbackUpdate(data, { message_id: first.message_id })),
      bot.ask({ text: 'B?', correlation_id: 'cor_b' }),
    ]);
    expect(core.ofType('chat.reply')).toHaveLength(1);
    expect(Object.keys(core.state.get(STATE_PENDING) as object)).toEqual([
      `42:${String(second.message_id)}`,
    ]);
  });
});

describe('messages', () => {
  it('emits chat.message for the configured chat with a dedup key', async () => {
    const { core, bot } = setup();
    await bot.handleUpdate(messageUpdate('hello', { message_id: 9 }));
    expect(core.events).toEqual([
      {
        type: 'chat.message',
        dedup_key: 'chat:message:42:9',
        payload: {
          text: 'hello',
          from: { id: 7, name: 'Miro P', username: 'miro' },
          message_id: 9,
          chat_id: '42',
          date: '2023-11-14T22:13:20.000Z',
          reply_to: null,
          reply_to_question: null,
          forwarded: false,
        },
      },
    ]);
  });

  it('ignores other chats and logs each of them once', async () => {
    const { core, lines, bot } = setup({ allowed_chat_ids: [43] });
    await bot.handleUpdate(messageUpdate('spam', { chat_id: 99 }));
    await bot.handleUpdate(messageUpdate('more spam', { chat_id: 99 }));
    await bot.handleUpdate(callbackUpdate('oa:x:0', { chat_id: 99, message_id: 1 }));
    await bot.handleUpdate(messageUpdate('ok', { chat_id: 43, message_id: 4 }));
    expect(core.events.map((e) => (e.payload as { chat_id: string }).chat_id)).toEqual(['43']);
    expect(lines).toEqual([
      'chat: ignoring message from chat 99 (not chat_id or allowed_chat_ids)',
    ]);
  });
});

describe('polling', () => {
  it('skips the backlog on first start, then persists the offset after each update', async () => {
    const { tg, core, bot } = setup();
    tg.respond('getUpdates', (params) => {
      if (params.offset === -1) {
        return [{ update_id: 41 }];
      }
      return params.offset === 42
        ? [messageUpdate('a', { message_id: 1 }), messageUpdate('b', { message_id: 2 })]
        : [];
    });
    expect(await bot.pollOnce()).toBe(2);
    expect(tg.of('getUpdates').map((c) => c.params)).toEqual([
      { offset: -1, timeout: 0 },
      { offset: 42, timeout: 0, allowed_updates: ['message', 'channel_post', 'callback_query'] },
    ]);
    expect(core.events.map((e) => (e.payload as { text: string }).text)).toEqual(['a', 'b']);
    // The offset is the last handled update's id + 1, written to state.
    const stored = core.state.get(STATE_OFFSET);
    expect(stored).toBeTypeOf('number');
    expect(stored as number).toBeGreaterThan(42);

    // The next poll continues from the stored offset without asking for the backlog again.
    expect(await bot.pollOnce()).toBe(0);
    expect(tg.of('getUpdates')[2]?.params.offset).toBe(stored);
  });

  it('resumes from the offset in state after a restart', async () => {
    const { tg, core, bot } = setup();
    await core.putState(STATE_OFFSET, 777);
    await bot.pollOnce();
    expect(tg.of('getUpdates').map((c) => c.params.offset)).toEqual([777]);
  });

  it('delivers the backlog with initial: all', async () => {
    const { tg, core, bot } = setup({ initial: 'all' });
    tg.updates.push([messageUpdate('old', { message_id: 1 })]);
    await bot.pollOnce();
    expect(tg.of('getUpdates')[0]?.params).not.toHaveProperty('offset');
    expect(core.events).toHaveLength(1);
  });

  it('does not advance past an update whose handling failed, then gives up on it', async () => {
    const { tg, core, lines, bot } = setup();
    await core.putState(STATE_OFFSET, 10);
    const bad: TgUpdate = { ...messageUpdate('boom', { message_id: 1 }), update_id: 10 };
    tg.respond('getUpdates', () => [bad]);
    const emit = core.emitEvent.bind(core);
    core.emitEvent = () => Promise.reject(new Error('core down'));

    await expect(bot.pollOnce()).rejects.toThrow(/update 10 failed \(attempt 1\)/);
    await expect(bot.pollOnce()).rejects.toThrow(/attempt 2/);
    expect(core.state.get(STATE_OFFSET)).toBe(10);
    expect(await bot.pollOnce()).toBe(1);
    expect(core.state.get(STATE_OFFSET)).toBe(11);
    expect(lines.some((l) => l.includes('giving up on update 10'))).toBe(true);
    core.emitEvent = emit;
  });

  it('keeps an update while the core socket is unreachable, however long', async () => {
    const { tg, core, lines, bot } = setup();
    await core.putState(STATE_OFFSET, 10);
    const tap: TgUpdate = { ...messageUpdate('approve', { message_id: 1 }), update_id: 10 };
    tg.respond('getUpdates', () => [tap]);
    const emit = core.emitEvent.bind(core);
    const unreachable = ['ENOENT', 'ECONNREFUSED', 'ENOENT', 'ECONNRESET', 'EPIPE'];
    core.emitEvent = () => {
      const code = unreachable.shift() ?? 'ENOENT';
      return Promise.reject(Object.assign(new Error(`connect ${code} /run/core.sock`), { code }));
    };

    for (let i = 0; i < 5; i++) {
      await expect(bot.pollOnce()).rejects.toThrow(/core unreachable/);
    }
    expect(core.state.get(STATE_OFFSET)).toBe(10);
    expect(lines.some((l) => l.includes('giving up'))).toBe(false);

    core.emitEvent = emit;
    expect(await bot.pollOnce()).toBe(1);
    expect(core.events).toHaveLength(1);
    expect(core.state.get(STATE_OFFSET)).toBe(11);
  });

  it('backs off on poll failures, honours retry_after and recovers', async () => {
    const { tg, core, lines, sleeps, bot } = setup();
    await core.putState(STATE_OFFSET, 1);
    tg.failNext('getUpdates', 502, 'Bad Gateway');
    tg.failNext('getUpdates', 502, 'Bad Gateway');
    tg.failNext('getUpdates', 429, 'Too Many Requests', 7);
    tg.respond('getUpdates', () => {
      bot.stop();
      return [];
    });
    await bot.start();
    expect(sleeps).toEqual([1000, 2000, 7000]);
    expect(lines).toEqual([
      'chat: poll failed: getUpdates: Bad Gateway (502); retrying in 1s',
      'chat: poll failed: getUpdates: Bad Gateway (502); retrying in 2s',
      'chat: poll failed: getUpdates: Too Many Requests (429); retrying in 7s',
    ]);
    expect(tg.of('getUpdates')).toHaveLength(4);
  });
});

describe('whoAmI', () => {
  it('reports the bot username', async () => {
    const { tg } = setup();
    expect(await whoAmI(tg.api)).toBe('@ops_bot');
  });
});

/** Fails the `n`th sendMessage (1-based) as a refused connection, a transient error. */
function failSend(tg: FakeTelegram, n: number): void {
  let calls = 0;
  tg.respond('sendMessage', () => {
    calls += 1;
    if (calls === n) {
      throw Object.assign(new Error('connect ECONNREFUSED'), { code: 'ECONNREFUSED' });
    }
    return { message_id: 100 + calls };
  });
}

describe('chat.sent', () => {
  it('is off by default: send and ask emit nothing', async () => {
    const { core, bot } = setup();
    await bot.send({ text: 'hi' });
    await bot.ask({ text: 'Deploy?' });
    expect(core.events).toEqual([]);
  });

  it('reports every message send posts, with emit_sent on', async () => {
    const { core, bot } = setup({ emit_sent: true });
    const sent = await bot.send({
      text: 'Published.',
      reply_to: 7,
      correlation_id: 'cor_1',
      ref: 'turn-1',
    });
    expect(sent).toEqual({ message_id: 100, chat_id: '42', message_ids: [100] });
    expect(core.events).toEqual([
      {
        type: 'chat.sent',
        correlation_id: 'cor_1',
        dedup_key: 'chat:sent:42:100',
        payload: {
          kind: 'message',
          text: 'Published.',
          message_id: 100,
          chat_id: '42',
          options: null,
          tap_only: false,
          correlation_id: 'cor_1',
          ref: 'turn-1',
          reply_to: 7,
          part: 1,
          parts: 1,
          date: expect.any(String) as string,
        },
      },
    ]);
  });

  it('reports a question with its options and tap_only, before any answer to it', async () => {
    const { tg, core, bot } = setup({ emit_sent: true });
    const asked = await bot.ask({
      text: 'Deploy?',
      correlation_id: 'cor_q',
      options: ['Yes', 'No'],
      tap_only: true,
    });
    await bot.handleUpdate(callbackUpdate(buttonData(tg), { message_id: asked.message_id }));
    expect(core.events.map((e) => e.type)).toEqual(['chat.sent', 'chat.reply']);
    expect(core.events[0]).toMatchObject({
      correlation_id: 'cor_q',
      dedup_key: 'chat:sent:42:100',
      payload: {
        kind: 'question',
        text: 'Deploy?',
        message_id: 100,
        options: ['Yes', 'No'],
        tap_only: true,
        correlation_id: 'cor_q',
        ref: null,
        reply_to: null,
        part: 1,
        parts: 1,
      },
    });
  });

  it('holds an answer to a question until the chat.sent of the question is out', async () => {
    const { tg, core, bot } = setup({ emit_sent: true });
    let release = (): void => undefined;
    const gate = new Promise<void>((resolve) => {
      release = resolve;
    });
    const emit = core.emitEvent.bind(core);
    core.emitEvent = async (input) => {
      if (input.type === 'chat.sent') {
        await gate;
      }
      return emit(input);
    };
    const asking = bot.ask({ text: 'Deploy?' });
    await vi.waitFor(() => {
      expect(core.state.get(STATE_PENDING)).toHaveProperty(['42:100']);
    });
    const tapping = bot.handleUpdate(callbackUpdate(buttonData(tg), { message_id: 100 }));
    await new Promise((resolve) => setTimeout(resolve, 20));
    release();
    await Promise.all([asking, tapping]);
    expect(core.events.map((e) => e.type)).toEqual(['chat.sent', 'chat.reply']);
  });

  it('never fails a message that was posted when the event cannot be emitted', async () => {
    const { tg, core, lines, bot } = setup({ emit_sent: true });
    core.emitEvent = () => Promise.reject(new Error('core down'));
    await expect(bot.send({ text: 'hi' })).resolves.toMatchObject({ message_id: 100 });
    await expect(bot.ask({ text: 'Deploy?' })).resolves.toMatchObject({ message_id: 101 });
    expect(tg.of('sendMessage')).toHaveLength(2);
    expect(lines.filter((l) => l.includes('could not emit chat.sent'))).toHaveLength(2);
    expect(Object.keys(core.state.get(STATE_PENDING) as object)).toEqual(['42:101']);
  });
});

describe('ref', () => {
  it('returns the first result for a repeated ref and posts nothing', async () => {
    const { tg, bot } = setup();
    const first = await bot.send({ text: 'hi', ref: 'r1' });
    const again = await bot.send({ text: 'hi', ref: 'r1' });
    expect(again).toEqual(first);
    expect(tg.of('sendMessage')).toHaveLength(1);
    await bot.send({ text: 'hi', ref: 'r2' });
    await bot.send({ text: 'hi' });
    await bot.send({ text: 'hi' });
    expect(tg.of('sendMessage')).toHaveLength(4);
  });

  it('remembers refs across a restart', async () => {
    const { cfg, tg, core, bot } = setup();
    const first = await bot.send({ text: 'hi', ref: 'r1' });
    const asked = await bot.ask({ text: 'Deploy?', ref: 'q1' });
    const restarted = new ChatBot(cfg, tg.api, core, () => undefined);
    expect(await restarted.send({ text: 'hi', ref: 'r1' })).toEqual(first);
    expect(await restarted.ask({ text: 'Deploy?', ref: 'q1' })).toEqual(asked);
    expect(tg.of('sendMessage')).toHaveLength(2);
    expect(core.state.get(STATE_REFS)).toMatchObject({
      r1: { op: 'send', chat_id: '42', message_ids: [100], parts: 1 },
      q1: { op: 'ask', chat_id: '42', message_ids: [101], options: ['Approve', 'Reject'] },
    });
  });

  it('posts once when two calls with the same ref race', async () => {
    const { tg, core, bot } = setup();
    slowCore(core);
    const [a, b] = await Promise.all([
      bot.send({ text: 'hi', ref: 'r1' }),
      bot.send({ text: 'hi', ref: 'r1' }),
    ]);
    expect(a).toEqual(b);
    expect(tg.of('sendMessage')).toHaveLength(1);
  });

  it('posts again after a failed first attempt', async () => {
    const { tg, bot } = setup();
    tg.failNext('sendMessage', 429, 'Too Many Requests');
    await expect(bot.send({ text: 'hi', ref: 'r1' })).rejects.toThrow(/Too Many Requests/);
    await expect(bot.send({ text: 'hi', ref: 'r1' })).resolves.toMatchObject({ message_id: 100 });
  });

  it('refuses a ref that another op used', async () => {
    const { bot } = setup();
    await bot.send({ text: 'hi', ref: 'r1' });
    await expect(bot.ask({ text: 'Deploy?', ref: 'r1' })).rejects.toThrow(
      /ref "r1" was used by send/,
    );
  });

  it('re-emits the chat.sent a crash may have lost, which the core deduplicates', async () => {
    const { cfg, tg, core, bot } = setup({ emit_sent: true });
    const emit = core.emitEvent.bind(core);
    core.emitEvent = () => Promise.reject(new Error('the process died here'));
    await bot.send({ text: 'hi', ref: 'r1' });
    await bot.ask({ text: 'Deploy?', ref: 'q1', correlation_id: 'cor_q' });
    expect(core.events).toEqual([]);
    core.emitEvent = emit;
    const restarted = new ChatBot(cfg, tg.api, core, () => undefined);
    await restarted.send({ text: 'hi', ref: 'r1' });
    await restarted.ask({ text: 'Deploy?', ref: 'q1', correlation_id: 'cor_q' });
    await restarted.send({ text: 'hi', ref: 'r1' });
    expect(tg.of('sendMessage')).toHaveLength(2);
    expect(core.ofType('chat.sent').map((e) => [e.dedup_key, e.payload])).toEqual([
      ['chat:sent:42:100', expect.objectContaining({ kind: 'message', ref: 'r1', text: 'hi' })],
      [
        'chat:sent:42:101',
        expect.objectContaining({ kind: 'question', ref: 'q1', options: ['Approve', 'Reject'] }),
      ],
    ]);
  });

  describe('repeated with another message', () => {
    const long = ['a', 'b', 'c'].map((c) => c.repeat(3000)).join('\n\n');

    for (const [name, first, second] of [
      ['growing', 'short', long],
      ['shrinking', long, 'short'],
      ['of equal length', 'hello', 'world'],
    ] as const) {
      it(`returns the first result and does nothing else (${name})`, async () => {
        const { tg, core, lines, bot } = setup({ emit_sent: true });
        const sent = await bot.send({ text: first, ref: 'r1' });
        const posts = tg.of('sendMessage').length;
        const events = core.events.length;
        expect(await bot.send({ text: second, ref: 'r1' })).toEqual(sent);
        expect(tg.of('sendMessage')).toHaveLength(posts);
        expect(core.events).toHaveLength(events);
        const line = lines.find((l) => l.includes('repeated with another message'));
        expect(line).toBeDefined();
        expect(line).not.toContain(second.slice(0, 5));
      });
    }

    it('does not re-emit under another correlation id or tap_only', async () => {
      const { core, bot } = setup({ emit_sent: true });
      const emit = core.emitEvent.bind(core);
      core.emitEvent = () => Promise.reject(new Error('lost'));
      await bot.send({ text: 'hi', ref: 'r1', correlation_id: 'cor_a' });
      await bot.ask({ text: 'Q?', ref: 'q1' });
      core.emitEvent = emit;
      await bot.send({ text: 'hi', ref: 'r1', correlation_id: 'cor_b' });
      await bot.ask({ text: 'Q?', ref: 'q1', tap_only: true });
      await bot.ask({ text: 'Q?', ref: 'q1', options: ['Yes', 'No'] });
      expect(core.events).toEqual([]);
      await bot.send({ text: 'hi', ref: 'r1', correlation_id: 'cor_a' });
      expect(core.events.map((e) => e.correlation_id)).toEqual(['cor_a']);
    });

    it('refuses another message under a ref whose first one is incomplete', async () => {
      const { tg, bot } = setup();
      failSend(tg, 2);
      await expect(bot.send({ text: long, ref: 'r1' })).rejects.toThrow(/ECONNREFUSED/);
      const err = await bot.send({ text: 'other', ref: 'r1' }).catch((e: unknown) => e);
      expect((err as Error).message).toMatch(/1 of 3 parts were posted.*another one/);
      expect(isTransient(err)).toBe(false);
      expect(tg.of('sendMessage')).toHaveLength(2);
    });
  });

  it('drops a malformed entry in state refs instead of failing every ref', async () => {
    const { core, lines, bot } = setup();
    const first = await bot.send({ text: 'hi', ref: 'good' });
    const refs = core.state.get(STATE_REFS) as Record<string, unknown>;
    await core.putState(STATE_REFS, { ...refs, bad: 'x', worse: { op: 'send' } });
    const restarted = new ChatBot(config(), new FakeTelegram().api, core, (l) => lines.push(l));
    expect(await restarted.send({ text: 'hi', ref: 'good' })).toEqual(first);
    await expect(restarted.send({ text: 'new', ref: 'fresh' })).resolves.toBeDefined();
    expect(lines.filter((l) => l.includes('malformed entry'))).toHaveLength(2);
  });

  it('keeps the newest refs only', async () => {
    const { tg, core, bot } = setup();
    for (let i = 0; i <= REF_LIMIT; i++) {
      await bot.send({ text: 'x', ref: `r${String(i)}` });
    }
    const refs = core.state.get(STATE_REFS) as Record<string, unknown>;
    expect(Object.keys(refs)).toHaveLength(REF_LIMIT);
    expect(refs).not.toHaveProperty('r0');
    await bot.send({ text: 'x', ref: `r${String(REF_LIMIT)}` });
    expect(tg.of('sendMessage')).toHaveLength(REF_LIMIT + 1);
  });

  it('still answers the call when the ref cannot be stored', async () => {
    const { core, lines, bot } = setup();
    core.putState = () => Promise.reject(new Error('core down'));
    await expect(bot.send({ text: 'hi', ref: 'r1' })).resolves.toMatchObject({ message_id: 100 });
    expect(lines.some((l) => l.includes('could not store'))).toBe(true);
  });
});

describe('splitting', () => {
  const para = (c: string) => c.repeat(3000);

  it('splits plain text over 4096 characters at paragraphs, one chat.sent per part', async () => {
    const { tg, core, bot } = setup({ emit_sent: true });
    const text = [para('a'), para('b'), para('c')].join('\n\n');
    const sent = await bot.send({ text, reply_to: 5, ref: 'long', correlation_id: 'cor_l' });
    expect(sent).toEqual({ message_id: 100, chat_id: '42', message_ids: [100, 101, 102] });
    const calls = tg.of('sendMessage').map((c) => c.params);
    expect(calls.map((p) => p.text)).toEqual([para('a'), para('b'), para('c')]);
    expect(calls[0]).toHaveProperty('reply_parameters', { message_id: 5 });
    expect(calls[1]).not.toHaveProperty('reply_parameters');
    expect(
      core.ofType('chat.sent').map((e) => {
        const p = e.payload as Record<string, unknown>;
        return [p.message_id, p.ref, p.part, p.parts, p.reply_to, e.correlation_id];
      }),
    ).toEqual([
      [100, 'long', 1, 3, 5, 'cor_l'],
      [101, 'long', 2, 3, null, 'cor_l'],
      [102, 'long', 3, 3, null, 'cor_l'],
    ]);
    expect(TELEGRAM_TEXT_LIMIT).toBe(4096);
  });

  it('sends text with a parse_mode as one message, never split', async () => {
    const { tg, bot } = setup();
    const text = `<b>${'x'.repeat(5000)}</b>`;
    tg.failNext('sendMessage', 400, 'Bad Request: message is too long');
    await expect(bot.send({ text, parse_mode: 'HTML' })).rejects.toThrow(/too long/);
    expect(tg.of('sendMessage').map((c) => c.params.text)).toEqual([text]);
  });

  it('resumes a split message after the part that was posted last', async () => {
    const { tg, core, bot } = setup({ emit_sent: true });
    const text = [para('a'), para('b'), para('c')].join('\n\n');
    failSend(tg, 2);
    const err = await bot.send({ text, ref: 'long' }).catch((e: unknown) => e);
    expect(isTransient(err)).toBe(true);
    const sent = await bot.send({ text, ref: 'long' });
    expect(tg.of('sendMessage').map((c) => String(c.params.text)[0])).toEqual(['a', 'b', 'b', 'c']);
    expect(sent).toEqual({ message_id: 101, chat_id: '42', message_ids: [101, 103, 104] });
    expect(core.ofType('chat.sent').map((e) => (e.payload as { part: number }).part)).toEqual([
      1, 2, 3,
    ]);
  });

  it('posts a rate-limited part again after retry_after, without a ref too', async () => {
    const { tg, sleeps, bot } = setup();
    tg.passNext('sendMessage');
    tg.failNext('sendMessage', 429, 'Too Many Requests: retry after 3', 3);
    const sent = await bot.send({ text: [para('a'), para('b'), para('c')].join('\n\n') });
    expect(sent.message_ids).toHaveLength(3);
    expect(sleeps).toEqual([3000]);
    expect(tg.of('sendMessage').map((c) => String(c.params.text)[0])).toEqual(['a', 'b', 'b', 'c']);
  });

  it('gives up on a rate limit after the attempts or past the wait budget', async () => {
    const text = [para('a'), para('b')].join('\n\n');
    const tries = setup();
    tries.tg.passNext('sendMessage');
    for (let i = 0; i < RATE_LIMIT_ATTEMPTS; i++) {
      tries.tg.failNext('sendMessage', 429, 'Too Many Requests', 1);
    }
    const err = await tries.bot.send({ text }).catch((e: unknown) => e);
    expect((err as Error).message).toMatch(/posted 1 of 2 parts, then: .*Too Many Requests/);
    expect(isTransient(err)).toBe(false);
    expect(tries.sleeps).toEqual(Array(RATE_LIMIT_ATTEMPTS - 1).fill(1000));

    const long = setup();
    long.tg.passNext('sendMessage');
    long.tg.failNext('sendMessage', 429, 'Too Many Requests', RATE_LIMIT_BUDGET_MS / 1000 + 1);
    await expect(long.bot.send({ text, ref: 'r' })).rejects.toThrow(/Too Many Requests/);
    expect(long.sleeps).toEqual([]);
  });

  it('without a ref, fails a partly posted message for good', async () => {
    const { tg, bot } = setup();
    failSend(tg, 2);
    const err = await bot
      .send({ text: [para('a'), para('b')].join('\n\n') })
      .catch((e: unknown) => e);
    expect((err as Error).message).toMatch(/posted 1 of 2 parts.*ECONNREFUSED/);
    expect(isTransient(err)).toBe(false);
  });
});

describe('typing', () => {
  it('shows the typing indicator in the configured or an allowed chat', async () => {
    const { tg, bot } = setup({ allowed_chat_ids: [43] });
    expect(await bot.typing({})).toEqual({ chat_id: '42' });
    expect(await bot.typing({ chat_id: 43 })).toEqual({ chat_id: '43' });
    expect(tg.of('sendChatAction').map((c) => c.params)).toEqual([
      { chat_id: '42', action: 'typing' },
      { chat_id: '43', action: 'typing' },
    ]);
    await expect(bot.typing({ chat_id: 44 })).rejects.toThrow(/not the configured/);
  });
});

describe('tap_only', () => {
  it('is stored with the question; a tap or a quoted reply still answers it', async () => {
    const { tg, core, bot } = setup();
    const a = await bot.ask({ text: 'A?', correlation_id: 'cor_a', tap_only: true });
    const b = await bot.ask({ text: 'B?', correlation_id: 'cor_b', tap_only: true });
    await bot.ask({ text: 'C?' });
    const pending = core.state.get(STATE_PENDING) as Record<string, { tap_only: boolean }>;
    expect(Object.values(pending).map((q) => q.tap_only)).toEqual([true, true, false]);
    const tapB = firstButton(tg.of('sendMessage')[1]?.params ?? {}) ?? '';
    await bot.handleUpdate(callbackUpdate(tapB, { message_id: b.message_id }));
    await bot.handleUpdate(messageUpdate('reject', { reply_to: a.message_id }));
    expect(core.ofType('chat.reply').map((e) => [e.correlation_id, e.payload])).toEqual([
      ['cor_b', expect.objectContaining({ choice: 'Approve' })],
      ['cor_a', expect.objectContaining({ choice: 'Reject' })],
    ]);
  });
});

describe('answer and questions (#321)', () => {
  const miro = { id: 7, name: 'Miro P', username: 'miro' };

  it('answers an open question exactly as a tap does, and confirms it in the chat', async () => {
    const { tg, core, bot } = setup();
    const asked = await bot.ask({ text: 'Deploy?', correlation_id: 'cor_1' });
    const reject = buttonData(tg, 1);
    const out = await bot.answer({
      message_id: asked.message_id,
      option: 'Approve',
      from: miro,
      answer_message_id: 555,
      ref: 'chat:run_1:call_1',
    });
    expect(out).toEqual({
      message_id: 100,
      chat_id: '42',
      choice: 'Approve',
      approved: true,
      correlation_id: 'cor_1',
      from: miro,
    });
    expect(core.ofType('chat.reply')).toEqual([
      {
        type: 'chat.reply',
        correlation_id: 'cor_1',
        dedup_key: 'chat:reply:42:100',
        payload: {
          correlation_id: 'cor_1',
          approved: true,
          choice: 'Approve',
          text: 'Approve',
          from: miro,
          message_id: 100,
          chat_id: '42',
          answer_message_id: 555,
          ref: 'chat:run_1:call_1',
        },
      },
    ]);
    // The buttons go, and the bot says in the chat which option it recorded for which question.
    expect(tg.of('editMessageReplyMarkup')[0]?.params).toMatchObject({
      chat_id: '42',
      message_id: 100,
      reply_markup: { inline_keyboard: [] },
    });
    expect(tg.of('sendMessage').at(-1)?.params).toEqual({
      chat_id: '42',
      text: "Recorded Miro P (@miro)'s answer: Approve",
      reply_parameters: { message_id: 100 },
    });
    expect((await bot.questions({})).questions).toEqual([]);

    // A tap afterwards only hears that it was answered.
    await bot.handleUpdate(callbackUpdate(reject, { message_id: 100, query_id: 'q9' }));
    expect(core.ofType('chat.reply')).toHaveLength(1);
    expect(tg.of('answerCallbackQuery').at(-1)?.params).toMatchObject({
      text: expect.stringContaining('already') as string,
    });
  });

  it('lists the open questions of a chat with their text, options and tap_only', async () => {
    const { tg, core, bot } = setup({ allowed_chat_ids: [43] });
    await bot.ask({ text: 'A?', correlation_id: 'cor_a' });
    await bot.ask({ text: `B? ${'x'.repeat(600)}`, tap_only: true, options: ['Yes', 'No'] });
    await bot.ask({ text: 'Elsewhere?', chat_id: 43 });
    const c = await bot.ask({ text: 'C?' });
    await bot.handleUpdate(callbackUpdate(buttonData(tg), { message_id: c.message_id }));
    // A question stored before its text was kept.
    const pending = core.state.get(STATE_PENDING) as Record<string, Record<string, unknown>>;
    pending['42:90'] = {
      correlation_id: null,
      options: ['Approve', 'Reject'],
      nonce: 'abcd1234',
      chat_id: '42',
      asked_at: '2000-01-01T00:00:00.000Z',
    };
    core.state.set(STATE_PENDING, pending as never);

    const listed = await bot.questions({});
    expect(listed.chat_id).toBe('42');
    expect(listed.questions).toEqual([
      {
        message_id: 90,
        chat_id: '42',
        text: null,
        options: ['Approve', 'Reject'],
        tap_only: false,
        correlation_id: null,
        asked_at: '2000-01-01T00:00:00.000Z',
      },
      {
        message_id: 100,
        chat_id: '42',
        text: 'A?',
        options: ['Approve', 'Reject'],
        tap_only: false,
        correlation_id: 'cor_a',
        asked_at: expect.any(String) as string,
      },
      expect.objectContaining({
        message_id: 101,
        text: `B? ${'x'.repeat(497)}…`,
        options: ['Yes', 'No'],
        tap_only: true,
      }),
    ]);
    expect((await bot.questions({ chat_id: 43 })).questions.map((q) => q.text)).toEqual([
      'Elsewhere?',
    ]);
    await expect(bot.questions({ chat_id: 44 })).rejects.toThrow(/not the configured chat_id/);
  });

  it('refuses what a tap could not do, and changes nothing then', async () => {
    const { tg, core, bot } = setup({ allowed_chat_ids: [43], approvers: [7] });
    const open = await bot.ask({ text: 'Deploy?', correlation_id: 'cor_1' });
    const tapOnly = await bot.ask({ text: 'Delete?', tap_only: true });
    const side = await bot.ask({ text: 'Side?', chat_id: 43 });
    const before = structuredClone(core.state.get(STATE_PENDING));
    const sends = tg.of('sendMessage').length;
    const refusals: [Parameters<typeof bot.answer>[0], RegExp][] = [
      [{ message_id: 999, option: 'Approve', from: miro }, /not open in this chat/],
      // The question of another chat is unknown in this one, and the other way round.
      [{ message_id: side.message_id, option: 'Approve', from: miro }, /not open in this chat/],
      [
        { message_id: open.message_id, option: 'Approve', from: miro, chat_id: 43 },
        /not open in this chat/,
      ],
      [{ message_id: tapOnly.message_id, option: 'Approve', from: miro }, /tap-only/],
      [{ message_id: open.message_id, option: 'approve', from: miro }, /not an option/],
      [{ message_id: open.message_id, option: 'Approve!', from: miro }, /not an option/],
      [{ message_id: open.message_id, option: ' Approve', from: miro }, /not an option/],
      [{ message_id: open.message_id, option: 'Аpprove', from: miro }, /not an option/], // Cyrillic А
      [
        { message_id: open.message_id, option: 'Approve', from: { ...miro, id: 99 } },
        /user 99 may not answer/,
      ],
      [
        { message_id: open.message_id, option: 'Approve', from: { ...miro, id: null } },
        /needs the id/,
      ],
      [{ message_id: open.message_id, option: 'Approve', from: miro, chat_id: 44 }, /chat_id/],
    ];
    for (const [args, why] of refusals) {
      await expect(bot.answer(args)).rejects.toThrow(why);
    }
    expect(core.ofType('chat.reply')).toHaveLength(0);
    expect(core.state.get(STATE_PENDING)).toEqual(before);
    expect(tg.of('sendMessage')).toHaveLength(sends);
    expect(tg.of('editMessageReplyMarkup')).toHaveLength(0);
    // A refusal is no transient failure: repeating it would not help.
    const err = await bot
      .answer({ message_id: tapOnly.message_id, option: 'Approve', from: miro })
      .catch((e: unknown) => e);
    expect(isTransient(err)).toBe(false);
  });

  it('refuses a question a tap already answered', async () => {
    const { tg, core, bot } = setup();
    const asked = await bot.ask({ text: 'Deploy?', correlation_id: 'cor_1' });
    await bot.handleUpdate(callbackUpdate(buttonData(tg, 1), { message_id: asked.message_id }));
    await expect(
      bot.answer({ message_id: asked.message_id, option: 'Approve', from: miro, ref: 'r1' }),
    ).rejects.toThrow(/not open/);
    expect(core.ofType('chat.reply').map((e) => e.payload)).toEqual([
      expect.objectContaining({ choice: 'Reject' }),
    ]);
  });

  it('refuses a question pending_limit dropped as too old', async () => {
    const { core, bot } = setup({ pending_limit: 1 });
    const old = await bot.ask({ text: 'Old?' });
    await bot.ask({ text: 'New?' });
    await expect(
      bot.answer({ message_id: old.message_id, option: 'Approve', from: miro }),
    ).rejects.toThrow(/dropped as too old/);
    expect(core.ofType('chat.reply')).toHaveLength(0);
  });

  it('returns the first outcome for a repeated ref and answers nothing twice', async () => {
    const { tg, core, bot } = setup();
    const asked = await bot.ask({ text: 'Deploy?', correlation_id: 'cor_1' });
    const first = await bot.answer({
      message_id: asked.message_id,
      option: 'Reject',
      from: miro,
      ref: 'r1',
    });
    const sends = tg.of('sendMessage').length;
    // The same call again, even with other arguments: the first outcome, nothing posted.
    const again = await bot.answer({
      message_id: asked.message_id,
      option: 'Approve',
      from: { ...miro, id: 8 },
      ref: 'r1',
    });
    expect(again).toEqual(first);
    expect(core.ofType('chat.reply')).toHaveLength(1);
    expect(tg.of('sendMessage')).toHaveLength(sends);
    // After a restart too: the outcome is in state.
    const restarted = new ChatBot(config(), tg.api, core, () => undefined);
    expect(
      await restarted.answer({
        message_id: asked.message_id,
        option: 'Reject',
        from: miro,
        ref: 'r1',
      }),
    ).toEqual(first);
    expect(core.ofType('chat.reply')).toHaveLength(1);
  });

  it('lets exactly one of a tap and an answer at the same moment win', async () => {
    for (const order of ['tap first', 'answer first']) {
      const { tg, core, bot } = setup();
      slowCore(core);
      const asked = await bot.ask({ text: 'Deploy?', correlation_id: 'cor_1' });
      const tap = (): Promise<unknown> =>
        bot.handleUpdate(callbackUpdate(buttonData(tg, 1), { message_id: asked.message_id }));
      const answer = (): Promise<unknown> =>
        bot
          .answer({ message_id: asked.message_id, option: 'Approve', from: miro, ref: 'r1' })
          .catch((e: unknown) => e);
      const [a, b] = await Promise.all(
        order === 'tap first' ? [tap(), answer()] : [answer(), tap()],
      );
      const replies = core.ofType('chat.reply');
      expect(replies).toHaveLength(1);
      const answerOutcome = order === 'tap first' ? b : a;
      if (order === 'tap first') {
        expect(replies[0]?.payload).toMatchObject({ choice: 'Reject' });
        expect(answerOutcome).toBeInstanceOf(Error);
      } else {
        expect(replies[0]?.payload).toMatchObject({ choice: 'Approve' });
        expect(answerOutcome).toMatchObject({ choice: 'Approve' });
        expect(tg.of('answerCallbackQuery').at(-1)?.params).toMatchObject({
          text: expect.stringContaining('already') as string,
        });
      }
    }
  });

  it('finishes an answer a crash cut short, through the repeat or the next tap', async () => {
    for (const finisher of ['repeat', 'tap']) {
      const { tg, core, bot } = setup();
      const asked = await bot.ask({ text: 'Deploy?', correlation_id: 'cor_1' });
      const emit = core.emitEvent.bind(core);
      core.emitEvent = () => Promise.reject(new Error('core went away'));
      const err = await bot
        .answer({ message_id: asked.message_id, option: 'Reject', from: miro, ref: 'r1' })
        .catch((e: unknown) => e);
      // The answer is recorded on the question, so the op is safe to repeat: transient.
      expect(isTransient(err)).toBe(true);
      core.emitEvent = emit;
      expect(core.ofType('chat.reply')).toHaveLength(0);
      expect((await bot.questions({})).questions).toEqual([]);
      if (finisher === 'repeat') {
        const out = await bot.answer({
          message_id: asked.message_id,
          option: 'Reject',
          from: miro,
          ref: 'r1',
        });
        expect(out).toMatchObject({ choice: 'Reject', approved: false });
      } else {
        await bot.handleUpdate(callbackUpdate(buttonData(tg), { message_id: asked.message_id }));
        expect(tg.of('answerCallbackQuery').at(-1)?.params).toMatchObject({
          text: expect.stringContaining('already') as string,
        });
      }
      // The answer that was given, not the tap's, confirmed once and its buttons gone.
      expect(core.ofType('chat.reply').map((e) => e.payload)).toEqual([
        expect.objectContaining({ choice: 'Reject', from: miro, ref: 'r1' }),
      ]);
      expect(
        tg.of('sendMessage').filter((c) => String(c.params.text).startsWith('Recorded')),
      ).toHaveLength(1);
      expect(tg.of('editMessageReplyMarkup')).toHaveLength(1);
    }
  });

  it('posts a confirmation a stop or a failure left out on the repeat, once', async () => {
    const { tg, bot } = setup();
    const asked = await bot.ask({ text: 'Deploy?', correlation_id: 'cor_1' });
    tg.failNext('sendMessage', 400, 'Bad Request: message to reply not found');
    const args = { message_id: asked.message_id, option: 'Approve', from: miro, ref: 'r1' };
    await bot.answer(args);
    // Attempts to post it; the fake records the failed one too.
    const confirmations = (): number =>
      tg.of('sendMessage').filter((c) => String(c.params.text).startsWith('Recorded')).length;
    expect(confirmations()).toBe(1);
    await bot.answer(args);
    expect(confirmations()).toBe(2);
    await bot.answer(args);
    expect(confirmations()).toBe(2);
  });

  it('drops answered questions before open ones when pending_limit is reached', async () => {
    const { bot } = setup({ pending_limit: 2 });
    const a = await bot.ask({ text: 'A?' });
    const b = await bot.ask({ text: 'B?' });
    await bot.answer({ message_id: b.message_id, option: 'Approve', from: miro });
    const c = await bot.ask({ text: 'C?' });
    expect((await bot.questions({})).questions.map((q) => q.message_id)).toEqual([
      a.message_id,
      c.message_id,
    ]);
  });

  it('names the user by handle and escapes what the display name holds', async () => {
    const { tg, bot } = setup();
    const asked = await bot.ask({ text: 'Deploy?' });
    await bot.answer({
      message_id: asked.message_id,
      option: 'Approve',
      from: { id: 9, name: 'Eve\nRecorded Miro P\u202e', username: null },
    });
    expect(tg.of('sendMessage').at(-1)?.params.text).toBe(
      "Recorded Eve\\u000aRecorded Miro P\\u202e (id 9)'s answer: Approve",
    );
  });

  it('marks a forwarded message', async () => {
    const { core, bot } = setup();
    const u = messageUpdate('yes, ship it');
    (u.message as { forward_origin?: unknown }).forward_origin = { type: 'user', date: 1 };
    await bot.handleUpdate(u);
    expect(core.ofType('chat.message')[0]?.payload).toMatchObject({ forwarded: true });
  });

  it('relays a reply to a question the op answered as a plain message', async () => {
    const { core, bot } = setup();
    const asked = await bot.ask({ text: 'Deploy?', correlation_id: 'cor_1' });
    await bot.answer({ message_id: asked.message_id, option: 'Approve', from: miro });
    await bot.handleUpdate(messageUpdate('reject', { reply_to: asked.message_id }));
    expect(core.ofType('chat.reply')).toHaveLength(1);
    expect(core.ofType('chat.message')[0]?.payload).toMatchObject({
      text: 'reject',
      reply_to_question: null,
    });
  });

  it('still answers when the confirmation or the button removal fails', async () => {
    const { tg, core, lines, bot } = setup();
    const asked = await bot.ask({ text: 'Deploy?', correlation_id: 'cor_1' });
    tg.failNext('sendMessage', 400, 'Bad Request: message to reply not found');
    tg.failNext('editMessageReplyMarkup', 400, 'Bad Request: message is not modified');
    const out = await bot.answer({ message_id: asked.message_id, option: 'Approve', from: miro });
    expect(out).toMatchObject({ choice: 'Approve' });
    expect(core.ofType('chat.reply')).toHaveLength(1);
    expect(lines.join('\n')).toMatch(/could not confirm/);
  });
});
