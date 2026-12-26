import { CoreApiError } from '@247-agent/connector-sdk';
import { describe, expect, it, vi } from 'vitest';

import { listen } from '../shared/http.js';
import { FakeCore } from '../shared/testing.js';
import { WhatsAppBot } from './bot.js';
import {
  BSUID,
  config,
  FakeWhatsApp,
  incoming,
  notification,
  NOW,
  PHONE,
  post,
  sign,
  tapOn,
} from './test-helpers.js';

const HOUR = 3_600_000;

function setup(overrides: Record<string, unknown> = {}, core = new FakeCore()) {
  const cfg = config(overrides);
  const wa = new FakeWhatsApp(cfg);
  const lines: string[] = [];
  const clock = { now: NOW * 1000 };
  const sleeps: number[] = [];
  const bot = new WhatsAppBot(cfg, wa.api, core, (l) => lines.push(l), {
    now: () => clock.now,
    sleep: (ms) => {
      sleeps.push(ms);
      return Promise.resolve();
    },
  });
  const receive = (...messages: unknown[]) => bot.webhook(post(notification({ messages })));
  return { wa, core, lines, clock, sleeps, bot, receive };
}

/** The ids the last question's buttons or rows carry. */
function optionIds(wa: FakeWhatsApp): string[] {
  const text = JSON.stringify(wa.bodies.filter((b) => b.type === 'interactive').at(-1));
  return [...text.matchAll(/"id":"(oa:[^"]+)"/g)].map((m) => String(m[1]));
}

describe('sending', () => {
  it('posts, quotes with context, and splits a long text', async () => {
    const { wa, bot } = setup();
    const sent = await bot.send({
      text: `${'a'.repeat(4000)}\n\n${'b'.repeat(200)}`,
      reply_to: 'wamid.X=',
    });
    expect(sent.message_ids).toEqual(['wamid.OUT1', 'wamid.OUT2']);
    expect(wa.bodies).toEqual([
      {
        messaging_product: 'whatsapp',
        recipient_type: 'individual',
        to: PHONE,
        type: 'text',
        text: { body: 'a'.repeat(4000) },
        context: { message_id: 'wamid.X=' },
      },
      expect.not.objectContaining({ context: expect.anything() as unknown }),
    ]);
    await expect(bot.send({ text: 'x', reply_to: 5 })).rejects.toThrow(/WhatsApp message id/);
  });

  it('waits out a pair rate limit', async () => {
    const { wa, bot, sleeps } = setup();
    wa.failNext(400, { message: 'Pair rate limit hit', code: 131056 });
    await bot.send({ text: 'x' });
    expect(sleeps).toEqual([6000]);
    expect(wa.calls).toHaveLength(2);
  });

  it('refuses to send outside the 24-hour window, also after a restart', async () => {
    const { core, receive, clock, bot, wa } = setup();
    await receive(incoming('hi'));
    clock.now += 23 * HOUR;
    await bot.send({ text: 'x' });
    const restarted = setup({}, core);
    restarted.clock.now = NOW * 1000 + 24 * HOUR;
    await expect(restarted.bot.send({ text: 'x' })).rejects.toThrow(/24-hour window is closed/);
    await expect(restarted.bot.ask({ text: 'x?' })).rejects.toThrow(/24-hour window is closed/);
    expect(restarted.wa.calls).toHaveLength(0);
    expect(wa.calls).toHaveLength(1);
  });

  it('sends the template outside the window, and takes the answer to a question in it', async () => {
    const { wa, core, bot, receive } = setup({ template: { name: 'agent_note', language: 'en' } });
    const asked = await bot.ask({ text: 'Publish\nnow?', correlation_id: 'c1' });
    expect(wa.bodies[0]).toMatchObject({
      type: 'template',
      template: {
        name: 'agent_note',
        language: { code: 'en' },
        components: [
          {
            type: 'body',
            parameters: [
              {
                type: 'text',
                text: 'Publish now? (reply to this message with: Approve / Reject)',
              },
            ],
          },
        ],
      },
    });
    await receive(incoming('approve', { context: { id: asked.message_id } }));
    expect(core.ofType('chat.reply')[0]).toMatchObject({
      correlation_id: 'c1',
      payload: { approved: true },
    });
    await bot.send({ text: 'x' });
    expect(wa.bodies.at(-1)).toMatchObject({ type: 'text' });
  });

  it('shows typing as an answer to the last message, and nothing without one', async () => {
    const { wa, bot, receive } = setup();
    await bot.typing({});
    expect(wa.calls).toHaveLength(0);
    const last = incoming('b');
    await receive(incoming('a', { timestamp: String(NOW - 5) }), last);
    await receive(incoming('older', { timestamp: String(NOW - 60) }));
    await bot.typing({});
    expect(wa.bodies).toEqual([
      {
        messaging_product: 'whatsapp',
        status: 'read',
        message_id: last.id,
        typing_indicator: { type: 'text' },
      },
    ]);
  });
});

describe('questions', () => {
  it.each([
    ['button_reply', ['Approve', 'Reject']],
    ['list_reply', ['a', 'b', 'c', 'd']],
  ])('takes a %s once', async (kind, options) => {
    const { wa, core, bot, receive } = setup();
    const asked = await bot.ask({ text: 'Go?', correlation_id: 'c1', options });
    const tap = tapOn(String(optionIds(wa)[1]), {}, kind);
    await receive(tap);
    expect(core.ofType('chat.reply')[0]).toMatchObject({
      correlation_id: 'c1',
      payload: {
        choice: options[1],
        approved: false,
        message_id: asked.message_id,
        from: { id: PHONE, name: 'Miro', username: 'miro', user_id: BSUID },
      },
    });
    // The same webhook again is silent; a second tap is told.
    await receive(tap);
    expect(wa.calls).toHaveLength(1);
    const second = tapOn(String(optionIds(wa)[0]), {}, kind);
    await receive(second);
    await vi.waitFor(() => {
      expect(wa.bodies[1]).toMatchObject({
        text: { body: 'This question has already been answered.' },
        context: { message_id: second.id },
      });
    });
    expect(core.ofType('chat.reply')).toHaveLength(1);
    expect(core.ofType('chat.message')).toHaveLength(0);
  });

  it('takes a quoted reply with the option as text', async () => {
    const { core, bot, receive } = setup();
    const asked = await bot.ask({ text: 'Go?', correlation_id: 'c1' });
    const context = { from: '15550783881', id: asked.message_id };
    await receive(incoming('why?', { context }), incoming('reject', { context }));
    expect(core.ofType('chat.message')[0]?.payload).toMatchObject({ reply_to_question: 'c1' });
    expect(core.ofType('chat.reply')[0]?.payload).toMatchObject({ choice: 'Reject' });
  });

  it('lets only approvers answer, by phone number or by user id', async () => {
    const other = { from: '420999', from_user_id: 'CZ.999' };
    const { wa, core, bot, receive } = setup({ approvers: [BSUID], allowed_chat_ids: ['420999'] });
    await bot.ask({ text: 'Go?', chat_id: '420999' });
    await receive(tapOn(String(optionIds(wa)[0]), other));
    await vi.waitFor(() => {
      expect(wa.bodies.at(-1)).toMatchObject({
        text: { body: 'You may not answer this question.' },
      });
    });
    expect(core.ofType('chat.reply')).toHaveLength(0);
    await bot.ask({ text: 'Go?' });
    await receive(tapOn(String(optionIds(wa)[0])));
    expect(core.ofType('chat.reply')[0]?.payload).toMatchObject({
      chat_id: PHONE,
      from: { id: BSUID },
    });
  });
});

describe('messages', () => {
  it('relays texts, captions and foreign buttons with the forward marks', async () => {
    const { core, receive } = setup();
    await receive(
      incoming('hello', { id: 'wamid.A' }),
      incoming('', {
        type: 'image',
        text: undefined,
        image: { id: '1', caption: 'a photo' },
        context: { frequently_forwarded: true },
      }),
      incoming('', { type: 'button', text: undefined, button: { text: 'Later', payload: 'p' } }),
      incoming('', { type: 'sticker', text: undefined, sticker: { id: '2' } }),
      incoming('  '),
    );
    const payloads = core.ofType('chat.message').map((e) => e.payload);
    expect(payloads).toHaveLength(3);
    expect(payloads[0]).toEqual({
      text: 'hello',
      from: { id: PHONE, name: 'Miro', username: 'miro', user_id: BSUID },
      message_id: 'wamid.A',
      chat_id: PHONE,
      date: new Date(NOW * 1000).toISOString(),
      reply_to: null,
      reply_to_question: null,
      forwarded: false,
    });
    expect(payloads[1]).toMatchObject({ text: 'a photo', forwarded: true });
    expect(payloads[2]).toMatchObject({ text: 'Later' });
  });

  it('keeps the configured id when a webhook carries both, or only the user id', async () => {
    const { core, receive } = setup({ chat_id: BSUID });
    await receive(incoming('both'), incoming('one', { from: undefined }));
    expect(
      core.ofType('chat.message').map((e) => (e.payload as { chat_id: string }).chat_id),
    ).toEqual([BSUID, BSUID]);
  });

  it('ignores strangers, groups, other numbers, other fields and system notices', async () => {
    const { core, bot, receive, lines } = setup();
    await receive(
      incoming('x', { from: '1555', from_user_id: 'US.1' }),
      incoming('x', { from: undefined, from_user_id: 'US.2' }),
      incoming('x', { group_id: 'GROUP' }),
      incoming('', { type: 'system', text: undefined, system: { type: 'user_changed_number' } }),
    );
    const messages = [incoming('x')];
    await bot.webhook(post(notification({ messages }, '999')));
    const echo = JSON.stringify(notification({ messages })).replace(
      '"field":"messages"',
      '"field":"smb_message_echoes"',
    );
    await bot.webhook(post(JSON.parse(echo)));
    await bot.webhook(post({ object: 'page', entry: 'x' }));
    expect(core.events).toEqual([]);
    expect(core.state.size).toBe(0);
    expect(lines).toEqual([
      expect.stringContaining('from chat 1555'),
      expect.stringContaining('from chat US.2'),
      expect.stringContaining('from chat GROUP'),
      expect.stringContaining('user_changed_number'),
    ]);
  });

  it('logs a failed delivery with its reason', async () => {
    const { bot, lines } = setup();
    const status = { timestamp: '1', recipient_id: PHONE };
    await bot.webhook(
      post(
        notification({
          statuses: [
            { ...status, id: 'wamid.1', status: 'delivered' },
            {
              ...status,
              id: 'wamid.2',
              status: 'failed',
              errors: [{ code: 131047, title: 'Re-engagement message' }],
            },
          ],
        }),
      ),
    );
    expect(lines).toHaveLength(1);
    expect(lines[0]).toMatch(
      /wamid\.2 to 420123456789 was not delivered: Re-eng.*\(131047\).*24 hours/,
    );
  });
});

describe('the webhook', () => {
  async function serve(core = new FakeCore()) {
    const s = setup({}, core);
    const { server, port } = await listen({
      listen: { host: '127.0.0.1', port: 0 },
      path: '/whatsapp',
      handler: (req) => s.bot.webhook(req),
      log: (l) => s.lines.push(l),
    });
    const url = `http://127.0.0.1:${String(port)}/whatsapp`;
    const deliver = async (body: string, signature?: string) =>
      (
        await fetch(url, {
          method: 'POST',
          body,
          headers: signature === undefined ? {} : { 'x-hub-signature-256': signature },
        })
      ).status;
    return { ...s, server, url, deliver };
  }

  it('answers the verification only with the right token', async () => {
    const { url, server } = await serve();
    const ask = async (query: string) => {
      const res = await fetch(`${url}?${query}`);
      return [res.status, await res.text()];
    };
    expect(await ask('hub.mode=subscribe&hub.challenge=115&hub.verify_token=verify-me')).toEqual([
      200,
      '115',
    ]);
    expect(await ask('hub.mode=subscribe&hub.challenge=115&hub.verify_token=nope')).toEqual([
      403,
      '',
    ]);
    expect(await ask('hub.challenge=115&hub.verify_token=verify-me')).toEqual([403, '']);
    expect(await ask('')).toEqual([403, '']);
    server.close();
  });

  it('takes only a body signed with the app secret', async () => {
    const { deliver, core, server } = await serve();
    const body = JSON.stringify(notification({ messages: [incoming('žluťoučký')] }));
    expect(await deliver(body)).toBe(401);
    expect(await deliver(body, 'sha256=00')).toBe(401);
    expect(await deliver(body, sign(body, 'other'))).toBe(401);
    expect(await deliver(`${body} `, sign(body))).toBe(401);
    expect(await deliver('not json')).toBe(401);
    expect(core.events).toHaveLength(0);
    expect(await deliver(body, sign(body))).toBe(200);
    expect(await deliver('[]', sign('[]'))).toBe(400);
    expect(core.events).toHaveLength(1);
    server.close();
  });

  it('asks for the webhook again while the core is away, and loses and doubles nothing', async () => {
    const core = new FakeCore();
    const { deliver, server } = await serve(core);
    const body = JSON.stringify(notification({ messages: [incoming('a'), incoming('b')] }));
    const emit = core.emitEvent.bind(core);
    let calls = 0;
    core.emitEvent = (e) =>
      ++calls === 2
        ? Promise.reject(Object.assign(new Error('connect'), { code: 'ENOENT' }))
        : emit(e);
    expect(await deliver(body, sign(body))).toBe(503);
    expect(await deliver(body, sign(body))).toBe(200);
    expect(core.events.map((e) => (e.payload as { text: string }).text)).toEqual(['a', 'b']);
    server.close();
  });

  it('confirms a repeat only once the first delivery is in', async () => {
    const { core, receive } = setup();
    const emit = core.emitEvent.bind(core);
    const message = incoming('hi');
    let fail: (e: Error) => void = () => undefined;
    core.emitEvent = () => new Promise((_, reject) => (fail = reject));
    const both = Promise.allSettled([receive(message), receive(message)]);
    await new Promise((r) => setTimeout(r, 20));
    fail(new Error('core restarting'));
    expect((await both).map((r) => r.status)).toEqual(['rejected', 'rejected']);
    core.emitEvent = emit;
    await receive(message);
    expect(core.ofType('chat.message')).toHaveLength(1);
  });

  it('skips a message the core refuses and takes the rest of the batch', async () => {
    const core = new FakeCore();
    const { deliver, server, lines } = await serve(core);
    const emit = core.emitEvent.bind(core);
    let calls = 0;
    core.emitEvent = (e) =>
      ++calls === 1 ? Promise.reject(new CoreApiError(400, 'bad event')) : emit(e);
    const body = JSON.stringify(notification({ messages: [incoming('a'), incoming('b')] }));
    expect(await deliver(body, sign(body))).toBe(200);
    expect(core.events).toHaveLength(1);
    expect(lines.join()).toContain('bad event');
    server.close();
  });
});
