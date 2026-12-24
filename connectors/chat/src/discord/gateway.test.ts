import { afterEach, describe, expect, it, vi } from 'vitest';

import { INTENTS } from './gateway.js';
import {
  buttonId,
  CHANNEL,
  INTERACTION_TOKEN,
  json,
  message,
  newId,
  OTHER,
  reply,
  rig,
  tap,
  TOKEN,
  USER,
  type FakeConnection,
  type Rig,
} from './test-helpers.js';

const open: Rig[] = [];
afterEach(() => {
  for (const r of open.splice(0)) {
    r.bot.stop();
    r.discord.close();
  }
});

/** Everything below happens over a real socket: wait for it. */
const until = <T>(fn: () => T): Promise<T> => vi.waitFor(fn, { timeout: 3000, interval: 5 });

/** The connection number `n`, once the bot has said who it is on it. */
async function connection(r: Rig, n: number): Promise<FakeConnection> {
  return until(() => {
    const c = r.discord.connections[n - 1];
    if (c === undefined || c.of(2).length + c.of(6).length === 0) {
      throw new Error(`no connection ${String(n)} yet`);
    }
    return c;
  });
}

async function connect(
  over: Record<string, unknown> = {},
  prepare: (r: Rig) => void = () => undefined,
): Promise<Rig & { c: FakeConnection; done: Promise<unknown> }> {
  const r = rig(over);
  open.push(r);
  prepare(r);
  await r.discord.listen();
  const done = r.bot.run().catch((e: unknown) => e);
  const c = await connection(r, 1);
  c.ready();
  await until(() => {
    expect(r.core.state.get('cursors')).toBeDefined();
  });
  return { ...r, c, done };
}

const texts = (r: Rig) =>
  r.core.ofType('chat.message').map((e) => (e.payload as { text: string }).text);

describe('messages', () => {
  it('identifies with the content intent and relays what people write', async () => {
    const r = await connect();
    expect(r.c.url).toBe('/?v=10&encoding=json');
    expect(r.c.of(2)[0]?.d).toMatchObject({ token: TOKEN, intents: 37376 });
    expect(INTENTS).toBe(37376);
    const m = message('hello', { member: { nick: 'Boss' } });
    const quoted = newId();
    r.c.dispatch('MESSAGE_CREATE', m);
    r.c.dispatch('MESSAGE_CREATE', reply('yes', quoted));
    r.c.dispatch(
      'MESSAGE_CREATE',
      message('', {
        message_reference: { type: 1, message_id: quoted },
        message_snapshots: [{ message: { content: 'their words' } }],
      }),
    );
    await until(() => {
      expect(texts(r)).toEqual(['hello', 'yes', 'their words']);
    });
    const events = r.core.ofType('chat.message');
    expect(events[0]).toMatchObject({
      dedup_key: `chat:message:${CHANNEL}:${m.id}`,
      payload: {
        message_id: m.id,
        chat_id: CHANNEL,
        from: { id: USER, name: 'Boss', username: 'miro' },
        date: '2026-06-01T08:00:00.000Z',
        reply_to: null,
        forwarded: false,
      },
    });
    expect(events[1]?.payload).toMatchObject({ reply_to: quoted });
    expect(events[2]?.payload).toMatchObject({ reply_to: null, forwarded: true });
  });

  it('ignores bots, webhooks, notices, empty text and other channels', async () => {
    const r = await connect();
    const author = { id: '1', username: 'ops', bot: true };
    for (const m of [
      message('own', { author }),
      message('hook', { webhook_id: '5' }),
      message('joined', { type: 7 }),
      message(' '),
      message('elsewhere', { channel_id: OTHER }),
      message('last'),
    ]) {
      r.c.dispatch('MESSAGE_CREATE', m);
    }
    r.c.dispatch('MESSAGE_UPDATE', message('edited'));
    await until(() => {
      expect(texts(r)).toEqual(['last']);
    });
    expect(r.lines.filter((l) => l.includes(OTHER))).toHaveLength(1);
  });

  it('keeps a message until the core is back, and heartbeats meanwhile', async () => {
    const r = await connect();
    const emit = r.core.emitEvent.bind(r.core);
    let down = true;
    r.core.emitEvent = (e) =>
      down ? Promise.reject(Object.assign(new Error('gone'), { code: 'ECONNREFUSED' })) : emit(e);
    r.c.dispatch('MESSAGE_CREATE', message('one'));
    r.c.dispatch('MESSAGE_CREATE', message('two'));
    await until(() => {
      expect(r.waits.length).toBeGreaterThan(5);
    });
    r.c.send({ op: 1 });
    await until(() => {
      expect(r.c.of(1)).toHaveLength(1);
    });
    down = false;
    await until(() => {
      expect(texts(r)).toEqual(['one', 'two']);
    });
  });
});

describe('answers', () => {
  it('acknowledges a tap at once, emits the answer, takes the buttons and says so', async () => {
    const r = await connect();
    const asked = await r.bot.ask({ text: 'Deploy?', correlation_id: 'cor_1' });
    const id = String(asked.message_id);
    const i = tap(buttonId(r.discord), id);
    r.c.dispatch('INTERACTION_CREATE', i);
    await until(() => {
      expect(r.discord.of('POST /webhooks')).toHaveLength(1);
    });
    expect(r.core.ofType('chat.reply')[0]?.payload).toMatchObject({
      correlation_id: 'cor_1',
      approved: true,
      message_id: id,
      from: { id: USER, name: 'Miro' },
    });
    const ack = r.discord.of('POST /interactions')[0];
    expect(ack?.path).toBe(`/interactions/${i.id}/${INTERACTION_TOKEN}/callback`);
    expect(ack?.body).toEqual({ type: 6 });
    expect(r.discord.of('PATCH')[0]).toMatchObject({
      path: `/channels/${CHANNEL}/messages/${id}`,
      body: { components: [] },
    });
    expect(r.discord.of('POST /webhooks')[0]?.body).toMatchObject({
      content: 'Recorded: Approve',
      flags: 64,
    });
    // A second tap finds it closed.
    r.c.dispatch('INTERACTION_CREATE', tap('oa:00000000:1', id));
    await until(() => {
      expect(r.discord.of('POST /webhooks')[1]?.body.content).toMatch(/already been answered/);
    });
    expect(r.core.ofType('chat.reply')).toHaveLength(1);
  });

  it('counts a tap whose acknowledgement failed, and acknowledges while the core is away', async () => {
    const r = await connect();
    const asked = await r.bot.ask({ text: 'Deploy?' });
    const emit = r.core.emitEvent.bind(r.core);
    let down = true;
    r.core.emitEvent = (e) =>
      down ? Promise.reject(Object.assign(new Error('gone'), { code: 'ENOENT' })) : emit(e);
    r.discord.next('/interactions/', () =>
      json(404, { message: 'Unknown interaction', code: 10062 }),
    );
    r.c.dispatch('INTERACTION_CREATE', tap(buttonId(r.discord, 1), String(asked.message_id)));
    await until(() => {
      expect(r.lines).toContain('chat: answer tap: Unknown interaction [10062] (404)');
    });
    down = false;
    await until(() => {
      expect(r.core.ofType('chat.reply')[0]?.payload).toMatchObject({ choice: 'Reject' });
    });
    expect(r.discord.of('POST /webhooks')).toHaveLength(0);
    expect(r.lines.join('\n')).not.toContain(INTERACTION_TOKEN);
  });

  it('takes an answer in a DM, where the user is not a member', async () => {
    const r = await connect();
    const asked = await r.bot.ask({ text: 'Deploy?' });
    const { member: _, ...dm } = tap(buttonId(r.discord), String(asked.message_id));
    r.c.dispatch('INTERACTION_CREATE', {
      ...dm,
      user: { id: USER, username: 'miro', global_name: 'Miro P' },
    });
    await until(() => {
      expect(r.core.ofType('chat.reply')[0]?.payload).toMatchObject({
        from: { id: USER, name: 'Miro P' },
      });
    });
  });

  it('takes a text reply naming an option', async () => {
    const r = await connect();
    const asked = await r.bot.ask({ text: 'Deploy?' });
    const answer = reply(' reject', String(asked.message_id));
    r.c.dispatch('MESSAGE_CREATE', answer);
    await until(() => {
      expect(r.discord.of('PATCH')).toHaveLength(1);
    });
    expect(r.core.ofType('chat.reply')[0]?.payload).toMatchObject({
      choice: 'Reject',
      answer_message_id: answer.id,
    });
    expect(texts(r)).toEqual([]);
  });

  it('refuses a user not in approvers, and a tap in another channel', async () => {
    const r = await connect({ approvers: ['200000000000000008'] });
    const asked = await r.bot.ask({ text: 'Deploy?' });
    const id = String(asked.message_id);
    r.c.dispatch('INTERACTION_CREATE', tap(buttonId(r.discord), id, { channel_id: OTHER }));
    r.c.dispatch('INTERACTION_CREATE', tap(buttonId(r.discord), id));
    await until(() => {
      expect(r.discord.of('POST /webhooks')[0]?.body.content).toBe(
        'You may not answer this question.',
      );
    });
    expect(r.discord.of('POST /interactions')).toHaveLength(1);
    expect(r.core.ofType('chat.reply')).toEqual([]);
  });
});

describe('the connection', () => {
  it('resumes on request, where Discord says, after the last event it saw', async () => {
    const r = await connect();
    r.c.dispatch('MESSAGE_CREATE', message('one'));
    await until(() => {
      expect(texts(r)).toHaveLength(1);
    });
    r.c.send({ op: 7 });
    const c2 = await connection(r, 2);
    expect(c2.url).toBe('/resume?v=10&encoding=json');
    expect(c2.of(6)[0]?.d).toEqual({ token: TOKEN, session_id: 'session-1', seq: 2 });
    expect(c2.of(2)).toEqual([]);
    c2.dispatch('MESSAGE_CREATE', message('missed'));
    c2.dispatch('RESUMED', {});
    await until(() => {
      expect(texts(r)).toEqual(['one', 'missed']);
    });
  });

  it.each([
    [
      'an invalid session',
      (c: FakeConnection) => {
        c.send({ op: 9, d: false });
      },
    ],
    [
      'a timed-out session',
      (c: FakeConnection) => {
        c.close(4009);
      },
    ],
  ])('starts anew after %s and reads back what it missed, once', async (_, end) => {
    const r = await connect();
    const seen = message('seen');
    r.c.dispatch('MESSAGE_CREATE', seen);
    await until(() => {
      expect(texts(r)).toEqual(['seen']);
    });
    const [a, b] = [message('missed a'), message('missed b')];
    r.discord.channels.set(CHANNEL, [message('old', { id: '100000000000000001' }), seen, a, b]);
    end(r.c);
    const c2 = await connection(r, 2);
    expect(c2.of(2)).toHaveLength(1);
    c2.ready('session-2');
    c2.dispatch('MESSAGE_CREATE', b);
    c2.dispatch('MESSAGE_CREATE', message('new'));
    await until(() => {
      expect(texts(r)).toEqual(['seen', 'missed a', 'missed b', 'new']);
    });
    expect(r.core.ofType('chat.message')).toHaveLength(4);
  });

  it('starts a new session after three resumes that failed', async () => {
    const r = await connect();
    r.c.close(4000);
    for (const n of [2, 3, 4]) {
      const c = await connection(r, n);
      expect(c.of(6)).toHaveLength(1);
      c.close(4000);
    }
    expect((await connection(r, 5)).of(2)).toHaveLength(1);
  });

  it('heartbeats with the last sequence number and reconnects when one goes unanswered', async () => {
    const r = await connect({}, ({ discord }) => {
      discord.heartbeatMs = 30;
    });
    await until(() => {
      expect(r.c.of(1).length).toBeGreaterThan(2);
    });
    expect(r.c.of(1).at(-1)?.d).toBe(1);
    expect(r.discord.connections).toHaveLength(1);
    r.discord.answerHeartbeats = false;
    expect((await connection(r, 2)).of(6)).toHaveLength(1);
    expect(r.lines).toContain('chat: Discord did not answer a heartbeat, reconnecting');
  });

  it.each([
    [4004, /refused the bot token/],
    [4014, /Message Content intent is not enabled/],
  ])('gives up on close code %i', async (code, reason) => {
    const r = await connect();
    r.c.close(code);
    expect(String(await r.done)).toMatch(reason);
  });

  it('gives up when the token is refused while it reconnects', async () => {
    const r = await connect();
    r.discord.next('/gateway/bot', () => json(401, { message: '401: Unauthorized', code: 0 }));
    r.c.close(4009);
    expect(String(await r.done)).toMatch(/refused the bot token/);
  });

  it('waits rather than use up the session starts, which would reset the token', async () => {
    const r = await connect({}, ({ discord }) => {
      discord.identifiesLeft = 3;
    });
    expect(r.waits[0]).toBe(5000);
    expect(r.lines[0]).toMatch(/only 3 Discord session starts left; waiting 5s/);
  });
});

describe('reading back', () => {
  it('relays nothing written before the first start', async () => {
    const newest = message('old');
    const r = await connect({}, ({ discord }) => {
      discord.channels.set(CHANNEL, [message('older'), newest]);
    });
    expect(r.core.state.get('cursors')).toEqual({ [CHANNEL]: newest.id });
    r.c.dispatch('MESSAGE_CREATE', message('new'));
    await until(() => {
      expect(texts(r)).toEqual(['new']);
    });
  });

  it('reads every page since the cursor in order, at most a day back, over a failing call', async () => {
    const hour = 3600 * 1000;
    const all = [message('too old', { id: newIdAt(-30 * hour) })];
    for (let i = 0; i < 150; i++) {
      all.push(message(`m${String(i)}`, { id: newIdAt(-hour + i * 1000) }));
    }
    const r = await connect({}, ({ discord, core }) => {
      core.state.set('cursors', { [CHANNEL]: newIdAt(-40 * hour) });
      discord.channels.set(CHANNEL, all);
      discord.next('GET /channels', () => json(502, 'bad gateway'));
    });
    await until(() => {
      expect(texts(r)).toHaveLength(150);
    });
    expect(texts(r)).toEqual(all.slice(1).map((m) => m.content));
    expect(r.core.state.get('cursors')).toEqual({ [CHANNEL]: all.at(-1)?.id });
  });

  it('goes on when a channel cannot be read', async () => {
    const r = await connect({ allowed_chat_ids: [OTHER] }, ({ discord }) => {
      discord.next(`GET /channels/${CHANNEL}`, () =>
        json(403, { message: 'Missing Access', code: 50001 }),
      );
    });
    expect(r.lines).toContain(
      `chat: cannot read channel ${CHANNEL}: get messages: Missing Access [50001] (403)`,
    );
    r.c.dispatch('MESSAGE_CREATE', message('hi', { channel_id: OTHER }));
    await until(() => {
      expect(texts(r)).toEqual(['hi']);
    });
  });
});

/** A snowflake `offset` ms from now. */
function newIdAt(offset: number): string {
  return String(BigInt(Date.now() + offset - 1_420_070_400_000) << 22n);
}
