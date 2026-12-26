import { CoreApiError } from '@247-agent/connector-sdk';
import { describe, expect, it, vi } from 'vitest';

import { HookRefused } from '../shared/http.js';
import type { FakeCore } from '../shared/testing.js';
import {
  buttons,
  deliver,
  EVA,
  FakeLine,
  GROUP,
  id,
  MIRO,
  request,
  rig,
  sign,
  tapEvent,
  textEvent,
} from './test-helpers.js';

const PUSH = '/v2/bot/message/push';
const REPLY = '/v2/bot/message/reply';

const replies = (line: FakeLine) => line.of(REPLY).map((c) => FakeLine.message(c));

/** Fails the next `n` events with `err`. */
function failing(core: FakeCore, err: Error, n = 1): void {
  const emit = core.emitEvent.bind(core);
  let left = n;
  core.emitEvent = (input) => (left-- > 0 ? Promise.reject(err) : emit(input));
}

const unreachable = () => Object.assign(new Error('connect ENOENT'), { code: 'ENOENT' });

describe('send', () => {
  it('pushes text and quotes with the token of an incoming message', async () => {
    const { bot, line } = rig();
    const asked = textEvent('what is up?');
    await deliver(bot, asked);
    const out = await bot.send({ text: '@all $ <b>', reply_to: asked.message?.id });
    expect(line.pushes[0]?.body).toEqual({
      to: MIRO,
      messages: [{ type: 'text', text: '@all $ <b>', quoteToken: asked.message?.quoteToken }],
    });
    expect(out).toMatchObject({ chat_id: MIRO, message_ids: [out.message_id] });
    expect(out.message_id).toMatch(/^\d{18}$/);
  });

  it('quotes its own messages, and sends without a quote when the token is unknown', async () => {
    const { bot, line, lines } = rig();
    const first = await bot.send({ text: 'one' });
    await bot.send({ text: 'two', reply_to: first.message_id });
    await bot.send({ text: 'three', reply_to: '123' });
    expect(FakeLine.message(line.pushes[1]).quoteToken).toBe(`quote-${String(first.message_id)}`);
    expect(FakeLine.message(line.pushes[2])).toEqual({ type: 'text', text: 'three' });
    expect(lines.join('\n')).toContain('no quote token for message 123');
  });

  it("refuses another service's id, and a number that lost digits", async () => {
    const { bot, line } = rig();
    await expect(bot.send({ text: 'x', reply_to: '$event' })).rejects.toThrow(/LINE message id/);
    await expect(bot.send({ text: 'x', reply_to: 2 ** 60 })).rejects.toThrow(/LINE message id/);
    expect(line.pushes).toHaveLength(0);
  });

  it('splits at 5000 UTF-16 units, each part under its own retry key', async () => {
    const { bot, line } = rig();
    const out = await bot.send({ text: '🍎'.repeat(2501), ref: 'r' });
    expect(line.pushes.map((c) => (FakeLine.message(c).text as string).length)).toEqual([5000, 2]);
    expect(new Set(line.pushes.map((c) => c.headers['x-line-retry-key'])).size).toBe(2);
    expect(out.message_ids).toHaveLength(2);
  });

  it('sends HTML as plain text and Markdown as typed', async () => {
    const { bot, line } = rig();
    await bot.send({ text: '<b>1 &lt; 2</b>', parse_mode: 'HTML' });
    await bot.send({ text: '*x*', parse_mode: 'Markdown' });
    expect(line.pushes.map((c) => FakeLine.message(c).text)).toEqual(['1 < 2', '*x*']);
  });

  it('waits out a rate limit and gives up at once on the monthly quota', async () => {
    const { bot, line, waits } = rig();
    line.next(PUSH, { status: 429, body: { message: 'The API rate limit has been exceeded.' } });
    await bot.send({ text: 'x' });
    expect(waits).toEqual([1000]);
    line.next(PUSH, { status: 429, body: { message: 'You have reached your monthly limit.' } });
    await expect(bot.send({ text: 'y' })).rejects.toThrow(/monthly limit/);
    expect(line.pushes).toHaveLength(3);
  });
});

describe('typing', () => {
  it('shows the loading animation in a one-to-one chat only', async () => {
    const { bot, line } = rig({ allowed_chat_ids: [GROUP] });
    await bot.typing({});
    await bot.typing({ chat_id: GROUP });
    expect(line.of('/v2/bot/chat/loading/start').map((c) => c.body)).toEqual([
      { chatId: MIRO, loadingSeconds: 5 },
    ]);
  });
});

describe('ask', () => {
  it('shows a Flex Message with a button per option, long ones in a box that wraps', async () => {
    const { bot, line } = rig();
    const long = 'Reject it and tell the author what is missing from the change';
    await bot.ask({ text: 'Deploy?', options: ['Approve', long] });
    const m = FakeLine.message(line.pushes[0]);
    expect(m).toMatchObject({
      type: 'flex',
      altText: 'Deploy?',
      contents: {
        type: 'bubble',
        body: { contents: [{ type: 'text', text: 'Deploy?', wrap: true }] },
        footer: {
          contents: [
            { type: 'button', style: 'primary', action: { label: 'Approve' } },
            {
              type: 'box',
              contents: [{ type: 'text', text: long, wrap: true }],
              action: { label: long.slice(0, 40), displayText: long },
            },
          ],
        },
      },
    });
  });

  it('keeps to the limits of LINE for a long question', async () => {
    const { bot, line } = rig();
    await bot.ask({ text: `x${'🍎'.repeat(1000)}`, options: ['y'.repeat(400)] });
    const alt = FakeLine.message(line.pushes[0]).altText as string;
    expect(alt).toBe(`x${'🍎'.repeat(749)}`);
    expect(buttons(line.pushes[0])[0]?.displayText).toHaveLength(300);
  });

  it('turns a tap into a chat.reply and says so in a free reply that quotes it', async () => {
    const { bot, line, core } = rig();
    const q = await bot.ask({ text: 'Deploy?', correlation_id: 'cor_1' });
    const data = buttons(line.pushes[0])[1]?.data ?? '';
    expect(await deliver(bot, tapEvent(data))).toEqual({ status: 200 });
    expect(core.ofType('chat.reply')[0]).toMatchObject({
      correlation_id: 'cor_1',
      payload: {
        choice: 'Reject',
        approved: false,
        message_id: q.message_id,
        from: { id: MIRO, name: 'Miro', username: null },
        answer_message_id: null,
      },
    });
    await vi.waitFor(() => {
      expect(replies(line)).toEqual([
        {
          type: 'text',
          text: 'Recorded: Reject',
          quoteToken: `quote-${String(q.message_id)}`,
        },
      ]);
    });
    // The buttons cannot be removed: a second tap changes nothing and is told so.
    await deliver(bot, tapEvent(data));
    expect(core.ofType('chat.reply')).toHaveLength(1);
    await vi.waitFor(() => {
      expect(replies(line)[1]?.text).toMatch(/already been answered/);
    });
    expect(line.pushes).toHaveLength(1);
  });

  it('takes a reply that quotes the question', async () => {
    const { bot, core } = rig();
    const q = await bot.ask({ text: 'Deploy?' });
    const answer = textEvent('approve', { quoted: q.message_id });
    await deliver(bot, answer);
    expect(core.ofType('chat.reply')[0]?.payload).toMatchObject({
      choice: 'Approve',
      answer_message_id: answer.message?.id,
    });
    expect(core.ofType('chat.message')).toHaveLength(0);
  });

  it('keeps the buttons of a question alive when its response was lost', async () => {
    const { bot, line, core } = rig();
    line.loseNextPush();
    await expect(bot.ask({ text: 'Deploy?', ref: 'r1' })).rejects.toMatchObject({
      transient: true,
    });
    const q = await bot.ask({ text: 'Deploy?', ref: 'r1' });
    // The person sees the first message, with the buttons of the first call.
    await deliver(bot, tapEvent(buttons(line.pushes[0])[0]?.data ?? ''));
    expect(core.ofType('chat.reply')[0]?.payload).toMatchObject({
      choice: 'Approve',
      message_id: q.message_id,
    });
  });

  it('answers and quotes a question after a restart', async () => {
    const before = rig();
    const q = await before.bot.ask({ text: 'Deploy?', ref: 'r1' });
    const { bot, line, core } = rig({}, { core: before.core, line: before.line });
    await bot.answer({
      message_id: q.message_id,
      option: 'Approve',
      from: { id: MIRO, name: 'Miro', username: null },
    });
    expect(FakeLine.message(line.pushes[1])).toMatchObject({
      quoteToken: `quote-${String(q.message_id)}`,
    });
    expect(core.ofType('chat.reply')).toHaveLength(1);
  });

  it('lets only approvers answer, and explains a tap without a user', async () => {
    const { bot, line, core } = rig({ chat_id: GROUP, approvers: [EVA] });
    await bot.ask({ text: 'Deploy?' });
    const data = buttons(line.pushes[0])[0]?.data ?? '';
    await deliver(bot, tapEvent(data, { from: MIRO, chat: GROUP }));
    await deliver(bot, tapEvent(data, { from: null, chat: GROUP }));
    expect(core.ofType('chat.reply')).toHaveLength(0);
    await vi.waitFor(() => {
      expect(replies(line).map((r) => r.text)).toEqual([
        'You may not answer this question.',
        expect.stringContaining('LINE did not say who tapped') as string,
      ]);
    });
    await deliver(bot, tapEvent(data, { from: EVA, chat: GROUP }));
    expect(core.ofType('chat.reply')).toHaveLength(1);
  });

  it('ignores postbacks of others, and taps in a foreign chat', async () => {
    const { bot, line, core } = rig();
    await bot.ask({ text: 'Deploy?' });
    const data = buttons(line.pushes[0])[0]?.data ?? '';
    await deliver(bot, tapEvent('action=menu'), tapEvent(data, { chat: GROUP }));
    expect(core.events).toHaveLength(0);
    expect(line.of(REPLY)).toHaveLength(0);
  });
});

describe('messages', () => {
  it('relays text with the name, looked up once', async () => {
    const { bot, line, core } = rig({ chat_id: GROUP });
    const e = textEvent('hello', { chat: GROUP, quoted: '99' });
    await deliver(bot, e, textEvent('again', { chat: GROUP }));
    expect(core.events[0]?.payload).toEqual({
      text: 'hello',
      from: { id: MIRO, name: 'Miro', username: null },
      message_id: e.message?.id,
      chat_id: GROUP,
      date: '2023-11-14T22:13:20.000Z',
      reply_to: '99',
      reply_to_question: null,
      forwarded: false,
    });
    expect(core.events).toHaveLength(2);
    expect(line.of(`/v2/bot/group/${GROUP}/member/${MIRO}`)).toHaveLength(1);
  });

  it('uses the id when LINE gives no name', async () => {
    const { bot, core } = rig({ chat_id: GROUP });
    await deliver(bot, textEvent('x', { from: id('U', '9'), chat: GROUP }));
    expect(core.events[0]?.payload).toMatchObject({
      from: { id: id('U', '9'), name: id('U', '9') },
    });
  });

  it('ignores standby events, edits, stickers, blank text and foreign chats', async () => {
    const { bot, core, lines, line } = rig();
    await deliver(
      bot,
      { ...textEvent('x'), mode: 'standby' },
      { ...textEvent('x'), type: 'messageEdited' },
      { ...textEvent('x'), message: { type: 'sticker', id: '1' } },
      { ...textEvent('x'), type: 'join' },
      textEvent('  '),
      textEvent('x', { chat: GROUP }),
    );
    expect(core.events).toHaveLength(0);
    expect(lines).toEqual([expect.stringContaining(`ignoring message from chat ${GROUP}`)]);
    expect(line.calls).toHaveLength(0);
  });
});

describe('the webhook', () => {
  it('answers 200 to the console, whose request has no events', async () => {
    const { bot } = rig();
    expect(await deliver(bot)).toEqual({ status: 200 });
  });

  it('refuses a missing, wrong or tampered signature before parsing', async () => {
    const { bot, core } = rig();
    const good = request([textEvent('x')]);
    const body = good.raw.toString();
    const cases = [
      { ...good, headers: {} },
      request([textEvent('x')], sign(good.raw, 'other secret')),
      request([textEvent('x')], 'short'),
      { ...good, raw: Buffer.from(body.replace('"x"', '"y"')) },
      { ...good, raw: Buffer.from('not json') },
    ];
    for (const req of cases) {
      await expect(bot.webhook(req)).rejects.toMatchObject(
        new HookRefused(401, 'the X-Line-Signature is missing or wrong; check channel_secret'),
      );
    }
    expect(core.events).toHaveLength(0);
    expect(await bot.webhook({ ...good, method: 'GET' })).toEqual({ status: 405 });
  });

  it('fails while the core is away, still takes the other events, and takes a redelivery', async () => {
    const { bot, core } = rig();
    failing(core, unreachable());
    const events = [textEvent('one'), textEvent('two')];
    await expect(deliver(bot, ...events)).rejects.toThrow(/ENOENT/);
    const again = events.map((e) => ({ ...e, deliveryContext: { isRedelivery: true } }));
    expect(await deliver(bot, ...again)).toEqual({ status: 200 });
    expect(core.events.map((e) => (e.payload as { text: string }).text)).toEqual(['two', 'one']);
  });

  it('does not let an event the core refuses hide one that a redelivery can mend', async () => {
    const { bot, core } = rig();
    const errors = [new CoreApiError(422, 'refused'), unreachable(), new CoreApiError(422, 'no')];
    core.emitEvent = () => Promise.reject(errors.shift() ?? new Error('more'));
    await expect(deliver(bot, textEvent('1'), textEvent('2'), textEvent('3'))).rejects.toThrow(
      /ENOENT/,
    );
  });

  it('handles a repeated delivery once, also while the first one runs', async () => {
    const { bot, line, core } = rig();
    const q = await bot.ask({ text: 'Deploy?' });
    const answer = textEvent('approve', { quoted: q.message_id });
    const tap = tapEvent(buttons(line.pushes[0])[0]?.data ?? '');
    await Promise.all([deliver(bot, answer), deliver(bot, answer)]);
    await deliver(bot, answer);
    // Without the check, the repeat would find no question and relay "approve" as a message.
    expect(core.events.map((e) => e.type)).toEqual(['chat.reply']);
    // A tap recorded before a restart is not told it came too late.
    await deliver(bot, { ...tap, deliveryContext: { isRedelivery: true } });
    expect(line.of(REPLY)).toHaveLength(0);
  });
});
