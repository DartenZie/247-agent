import { afterEach, describe, expect, it, vi } from 'vitest';

import { FakeCore } from '../shared/testing.js';
import { SlackBot } from './bot.js';
import { slack as backend } from './index.js';
import {
  APP_TOKEN,
  BOT_TOKEN,
  BOT_USER,
  CHAT,
  config,
  FakeSlack,
  FakeSocketMode,
  messageEnvelope,
  tapEnvelope,
} from './test-helpers.js';

const cleanups: (() => void)[] = [];
afterEach(() => {
  cleanups.splice(0).forEach((f) => {
    f();
  });
});

function setup(overrides: Record<string, unknown> = {}) {
  const cfg = config(overrides);
  const slack = new FakeSlack(cfg);
  const core = new FakeCore();
  const lines: string[] = [];
  const sleeps: number[] = [];
  const bot = new SlackBot(
    cfg,
    slack.api,
    { user_id: BOT_USER, user: 'ops' },
    core,
    (l) => lines.push(l),
    (ms) => {
      sleeps.push(ms);
      return new Promise((r) => setTimeout(r, 2));
    },
  );
  return { slack, core, lines, sleeps, bot };
}

/** The same, connected to a Socket Mode server. */
async function connected(overrides: Record<string, unknown> = {}) {
  const s = setup(overrides);
  const socket = await FakeSocketMode.listen();
  s.slack.socketUrl = socket.url;
  const done = s.bot.start();
  done.catch(() => undefined);
  cleanups.push(() => {
    s.bot.stop();
    socket.close();
  });
  await vi.waitFor(() => {
    expect(socket.connections).toHaveLength(1);
  });
  return { ...s, socket, done };
}

type Connected = Awaited<ReturnType<typeof connected>>;

async function deliver(s: Connected, envelope: Record<string, unknown>): Promise<void> {
  s.socket.send(envelope);
  await vi.waitFor(() => {
    expect(s.socket.acks).toContain(envelope.envelope_id);
  });
}

const unreachable = () => Object.assign(new Error('connect'), { code: 'ECONNREFUSED' });

describe('send', () => {
  it('posts to the configured channel, and in the thread of what it replies to', async () => {
    const { slack, bot } = setup();
    expect(await bot.send({ text: 'a <b>' })).toEqual({
      message_id: '1700000000.000001',
      message_ids: ['1700000000.000001'],
      chat_id: CHAT,
    });
    expect(slack.of('chat.postMessage')[0]).toEqual({
      channel: CHAT,
      text: 'a &lt;b&gt;',
      mrkdwn: false,
    });
    const reply = await bot.send({ text: 'x', reply_to: '1600000000.000100/1600000009.000200' });
    expect(reply.message_id).toBe('1600000000.000100/1700000000.000002');
    expect(slack.of('chat.postMessage')[1]).toMatchObject({ thread_ts: '1600000000.000100' });
    await expect(bot.send({ text: 'x', reply_to: 5 })).rejects.toThrow(/Slack message id/);
  });

  it('keeps every part of a split message in the thread', async () => {
    const { slack, bot } = setup();
    const text = `${'a'.repeat(3000)}\n\n${'&'.repeat(700)}`;
    const { message_ids } = await bot.send({ text, reply_to: '1600000000.000100' });
    expect(message_ids).toHaveLength(2);
    expect(slack.of('chat.postMessage').map((p) => p.thread_ts)).toEqual([
      '1600000000.000100',
      '1600000000.000100',
    ]);
    await bot.send({ text: 'later' });
    expect(slack.of('chat.postMessage')[2]).not.toHaveProperty('thread_ts');
  });

  it('waits out a rate limit', async () => {
    const { slack, bot, sleeps } = setup();
    slack.failNext('chat.postMessage', { error: 'ratelimited', status: 429, retryAfter: 3 });
    await bot.send({ text: 'x' });
    expect(sleeps).toEqual([3000]);
    expect(slack.of('chat.postMessage')).toHaveLength(2);
  });

  it('has no typing indicator, and says nothing about it', async () => {
    const { slack, bot } = setup();
    expect(await bot.typing({})).toEqual({ chat_id: CHAT });
    expect(slack.calls).toEqual([]);
  });
});

describe('messages', () => {
  it('relays a message with its sender, then acknowledges it', async () => {
    const s = await connected();
    await deliver(s, messageEnvelope('e1', 'see &lt;b&gt; <@U0BOT>'));
    expect(s.core.ofType('chat.message')).toMatchObject([
      {
        dedup_key: `chat:message:${CHAT}:1700000500.000100`,
        payload: {
          text: 'see <b> @ops',
          chat_id: CHAT,
          message_id: '1700000500.000100',
          from: { id: 'U1', name: 'Miro P', username: 'miro' },
          date: '2023-11-14T22:21:40.000Z',
          reply_to: null,
          forwarded: false,
        },
      },
    ]);
  });

  it('acknowledges and ignores bots, itself, edits, joins, empty text and other chats', async () => {
    const s = await connected();
    const cases: Record<string, unknown>[] = [
      { bot_id: 'B1' },
      { user: BOT_USER },
      { user: 'USLACKBOT' },
      { subtype: 'message_changed' },
      { subtype: 'channel_join' },
      { subtype: 'bot_message' },
      { text: ' ' },
      { channel: 'C0OTHER' },
      { type: 'app_mention' },
    ];
    for (const [i, event] of cases.entries()) {
      await deliver(s, messageEnvelope(`e${String(i)}`, 'hi', event));
    }
    await deliver(s, { type: 'slash_commands', envelope_id: 'cmd', payload: {} });
    expect(s.core.events).toEqual([]);
    expect(s.slack.of('users.info')).toEqual([]);
    expect(s.lines.filter((l) => l.includes('C0OTHER'))).toHaveLength(1);
  });

  it('takes a caption, a /me message and a reply also sent to the channel', async () => {
    const s = await connected();
    for (const [i, subtype] of ['file_share', 'me_message', 'thread_broadcast'].entries()) {
      const ts = `170000060${String(i)}.000100`;
      await deliver(s, messageEnvelope(`e${String(i)}`, 'hi', { subtype, ts }));
    }
    expect(s.core.ofType('chat.message')).toHaveLength(3);
  });

  it('uses the id as the name when names cannot be read, and asks once', async () => {
    const s = await connected();
    s.slack.failNext('users.info', { error: 'missing_scope', needed: 'users:read' });
    await deliver(s, messageEnvelope('e1', 'a'));
    await deliver(s, messageEnvelope('e2', 'b', { ts: '1700000501.000100' }));
    expect(s.core.events.map((e) => (e.payload as { from: unknown }).from)).toEqual([
      { id: 'U1', name: 'U1', username: null },
      { id: 'U1', name: 'U1', username: null },
    ]);
    expect(s.slack.of('users.info')).toHaveLength(1);
  });

  it('acknowledges only what the core took, and handles a redelivery once', async () => {
    const s = await connected();
    const emit = s.core.emitEvent.bind(s.core);
    let down = true;
    const spy = vi
      .spyOn(s.core, 'emitEvent')
      .mockImplementation((e) => (down ? Promise.reject(unreachable()) : emit(e)));
    s.socket.send(messageEnvelope('e1', 'hi'));
    s.socket.send(messageEnvelope('e1-again', 'hi'));
    // More failures than any attempt limit: an unreachable core never uses them up.
    await vi.waitFor(() => {
      expect(spy.mock.calls.length).toBeGreaterThan(5);
    });
    expect(s.socket.acks).toEqual([]);
    down = false;
    await vi.waitFor(() => {
      expect(s.socket.acks).toEqual(['e1', 'e1-again']);
    });
    expect(s.core.events).toHaveLength(1);
  });

  it('leaves a message the core refuses unacknowledged, for the next delivery', async () => {
    const s = await connected();
    const spy = vi.spyOn(s.core, 'emitEvent').mockRejectedValue(new Error('HTTP 500'));
    s.socket.send(messageEnvelope('e1', 'hi'));
    await vi.waitFor(() => {
      expect(s.lines.join('\n')).toContain('giving up on message');
    });
    spy.mockRestore();
    await deliver(s, messageEnvelope('e2', 'hi'));
    expect(s.socket.acks).toEqual(['e2']);
    expect(s.core.events).toHaveLength(1);
  });
});

describe('ask', () => {
  it('records a tap, takes the buttons away and keeps the text', async () => {
    const s = await connected();
    const q = await s.bot.ask({
      text: 'Deploy <b>now</b>?',
      parse_mode: 'HTML',
      correlation_id: 'cor_1',
    });
    const ts = String(q.message_id);
    expect(s.slack.buttons(ts).map((b) => b.text.text)).toEqual(['Approve', 'Reject']);
    const before = s.slack.posted.get(ts);
    await deliver(s, tapEnvelope('t1', s.slack.buttons(ts)[0]?.value ?? ''));
    await vi.waitFor(() => {
      expect(s.slack.of('chat.update')).toHaveLength(1);
    });
    expect(s.core.ofType('chat.reply')).toMatchObject([
      {
        correlation_id: 'cor_1',
        payload: { approved: true, choice: 'Approve', message_id: ts, from: { name: 'Miro P' } },
      },
    ]);
    const after = s.slack.posted.get(ts);
    expect(after?.text).toBe('Deploy now?');
    expect(after?.blocks).toEqual([
      before?.blocks[0],
      expect.objectContaining({ type: 'context' }),
    ]);
  });

  it('tells a late tapper that the question is answered', async () => {
    const s = await connected();
    const ts = String((await s.bot.ask({ text: 'Deploy?' })).message_id);
    const value = s.slack.buttons(ts)[1]?.value ?? '';
    await deliver(s, tapEnvelope('t1', value));
    await deliver(s, tapEnvelope('t2', value));
    await vi.waitFor(() => {
      expect(s.slack.of('chat.postEphemeral')).toMatchObject([
        { channel: CHAT, user: 'U1', text: 'This question has already been answered.' },
      ]);
    });
    expect(s.core.ofType('chat.reply')).toHaveLength(1);
  });

  it('refuses a tap of someone not in approvers, and one from another chat', async () => {
    const s = await connected({ approvers: ['U22'] });
    const ts = String((await s.bot.ask({ text: 'Deploy?' })).message_id);
    const value = s.slack.buttons(ts)[0]?.value ?? '';
    await deliver(s, tapEnvelope('t1', value, { channel: { id: 'C0OTHER' } }));
    await deliver(s, tapEnvelope('t2', 'someone else’s button'));
    await deliver(s, tapEnvelope('t3', value));
    await vi.waitFor(() => {
      expect(s.slack.of('chat.postEphemeral')).toMatchObject([
        { text: 'You may not answer this question.' },
      ]);
    });
    expect(s.core.events).toEqual([]);
    await deliver(s, tapEnvelope('t4', value, { user: { id: 'U22' } }));
    await vi.waitFor(() => {
      expect(s.core.ofType('chat.reply')).toHaveLength(1);
    });
  });

  it('keeps a tap until the core is back, though it is acknowledged at once', async () => {
    const s = await connected();
    const ts = String((await s.bot.ask({ text: 'Deploy?' })).message_id);
    vi.spyOn(s.core, 'emitEvent').mockRejectedValueOnce(unreachable());
    await deliver(s, tapEnvelope('t1', s.slack.buttons(ts)[0]?.value ?? ''));
    await vi.waitFor(() => {
      expect(s.core.ofType('chat.reply')).toHaveLength(1);
    });
  });

  it('takes a reply in the thread of the question as its answer', async () => {
    const s = await connected();
    const ts = String((await s.bot.ask({ text: 'Deploy?', correlation_id: 'c' })).message_id);
    await deliver(s, messageEnvelope('e1', 'not yet', { thread_ts: ts }));
    expect(s.core.ofType('chat.message')[0]?.payload).toMatchObject({
      message_id: `${ts}/1700000500.000100`,
      reply_to: ts,
      reply_to_question: 'c',
    });
    await deliver(s, messageEnvelope('e2', 'approve', { thread_ts: ts, ts: '1700000501.000100' }));
    expect(s.core.ofType('chat.reply')[0]?.payload).toMatchObject({
      choice: 'Approve',
      message_id: ts,
      answer_message_id: `${ts}/1700000501.000100`,
    });
    expect(s.slack.buttons(ts)).toEqual([]);
    // Delivered again after the answer: no second event.
    await deliver(s, messageEnvelope('e3', 'approve', { thread_ts: ts, ts: '1700000501.000100' }));
    expect(s.core.events).toHaveLength(2);
  });

  it('takes a thread reply as the answer to the newest question inside that thread', async () => {
    const s = await connected();
    const root = '1600000000.000100';
    await s.bot.ask({ text: 'One?', reply_to: root });
    const second = await s.bot.ask({ text: 'Two?', reply_to: root });
    await s.bot.ask({ text: 'Elsewhere?' });
    await deliver(s, messageEnvelope('e1', 'Reject', { thread_ts: root }));
    expect(s.core.ofType('chat.reply')[0]?.payload).toMatchObject({
      choice: 'Reject',
      message_id: second.message_id,
    });
    expect(s.slack.of('chat.update')).toMatchObject([{ ts: '1700000000.000002' }]);
    await deliver(
      s,
      messageEnvelope('e2', 'hm', { thread_ts: '1500000000.000100', ts: '1700000502.000100' }),
    );
    expect(s.core.ofType('chat.message')[0]?.payload).toMatchObject({
      reply_to: '1500000000.000100',
    });
  });

  it('logs buttons it cannot remove, and the answer still counts', async () => {
    const s = await connected();
    const ts = String((await s.bot.ask({ text: 'Deploy?' })).message_id);
    s.slack.failNext('chat.update', { error: 'edit_window_closed' });
    await deliver(s, tapEnvelope('t1', s.slack.buttons(ts)[0]?.value ?? ''));
    await vi.waitFor(() => {
      expect(s.lines.join('\n')).toContain('could not remove the buttons: chat.update');
    });
    expect(s.core.ofType('chat.reply')).toHaveLength(1);
  });
});

describe('connection', () => {
  it('does not start on a token Slack refuses, and says which call failed', async () => {
    const answers = [{ ok: false, error: 'invalid_auth' }];
    const again = [
      { ok: true, user_id: BOT_USER },
      { ok: false, error: 'invalid_auth' },
    ];
    const raw = { backend: 'slack', bot_token: BOT_TOKEN, app_token: APP_TOKEN, chat_id: CHAT };
    const rt = { core: new FakeCore(), log: () => undefined } as unknown as Parameters<
      typeof backend.start
    >[1];
    for (const [queue, message] of [
      [answers, 'auth.test: invalid_auth'],
      [again, 'apps.connections.open: invalid_auth'],
    ] as const) {
      const bodies = [...queue];
      vi.stubGlobal('fetch', () =>
        Promise.resolve(new Response(JSON.stringify(bodies.shift()), { status: 200 })),
      );
      await expect(backend.start(raw, rt)).rejects.toThrow(message);
    }
    vi.unstubAllGlobals();
  });

  it('moves to a new URL when Slack ends the connection, also while a message waits', async () => {
    const s = await connected();
    vi.spyOn(s.core, 'emitEvent').mockRejectedValue(unreachable());
    s.socket.send(messageEnvelope('e1', 'hi'));
    s.socket.send({ type: 'disconnect', reason: 'refresh_requested' });
    await vi.waitFor(() => {
      expect(s.socket.connections).toHaveLength(2);
    });
    expect(s.slack.of('apps.connections.open')).toHaveLength(2);
    vi.restoreAllMocks();
    // The old connection cannot be acknowledged on; Slack delivers again on the new one.
    await deliver(s, messageEnvelope('e2', 'hi'));
    expect(s.socket.acks).toEqual(['e2']);
    expect(s.core.events).toHaveLength(1);
  });

  it('starts on the URL it is given, and retries when Slack is away', async () => {
    const s = setup();
    const socket = await FakeSocketMode.listen();
    s.slack.socketUrl = socket.url;
    cleanups.push(() => {
      s.bot.stop();
      socket.close();
    });
    void s.bot.start(socket.url);
    await vi.waitFor(() => {
      expect(socket.connections).toHaveLength(1);
    });
    expect(s.slack.calls).toEqual([]);
    s.slack.failNext('apps.connections.open', { error: 'internal_error' });
    socket.connections[0]?.close();
    await vi.waitFor(() => {
      expect(socket.connections).toHaveLength(2);
    });
  });

  it('ends for good when the app token is refused', async () => {
    const s = await connected();
    s.slack.failNext('apps.connections.open', { error: 'token_revoked' });
    s.socket.connections[0]?.close();
    await expect(s.done).rejects.toThrow('apps.connections.open: token_revoked');
  });
});
