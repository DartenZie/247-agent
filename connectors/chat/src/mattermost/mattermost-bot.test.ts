import { afterEach, describe, expect, it, vi } from 'vitest';

import { FakeCore } from '../shared/testing.js';
import { PAGE_SIZE, PAGES_MAX, STATE_CURSORS, type MattermostBot } from './mattermost-bot.js';
import { CHAT, EVE, FakeMattermost, id, ME, MIRO, ROBOT, setUp, TOKEN } from './test-helpers.js';

const running: { bot: MattermostBot; server: FakeMattermost }[] = [];
afterEach(() => {
  for (const { bot, server } of running.splice(0)) {
    bot.stop();
    server.close();
  }
});

/** A bot that is connected and has caught up. */
async function connected(
  overrides: Record<string, unknown> = {},
  server = new FakeMattermost(),
  core = new FakeCore(),
) {
  const s = await setUp({ url: await server.listen(), ...overrides }, server, core);
  running.push(s);
  const done = s.bot.start();
  done.catch(() => undefined);
  await caughtUp(server, 1);
  return { ...s, done };
}

/** Until the `n`th connection has read the channel, and what it holds was handled. */
async function caughtUp(server: FakeMattermost, n: number): Promise<void> {
  await vi.waitFor(() => {
    expect(server.offered.length).toBeGreaterThanOrEqual(n);
    expect(server.of('GET', /^\/channels\/[a-z0-9]+\/posts/).length).toBeGreaterThanOrEqual(n);
  });
}

const texts = (core: FakeCore) =>
  core.ofType('chat.message').map((e) => (e.payload as { text: string }).text);
const eventually = (check: () => void) => vi.waitFor(check, { timeout: 3000 });

describe('sign-in', () => {
  it('fails on a bad token without showing it', async () => {
    const server = new FakeMattermost();
    server.intercept = () => ({ status: 401, message: `no session ${TOKEN}` });
    await expect(setUp({}, server)).rejects.toThrow('sign in: no session <token> (401)');
  });

  it('fails when the bot is not in chat_id, and only warns about another channel', async () => {
    await expect(setUp({ chat_id: id('other') })).rejects.toThrow(
      /bot @agent is not a member of the channel chat_id/,
    );
    const { lines } = await setUp({ allowed_chat_ids: [id('other')] });
    expect(lines.join()).toMatch(/no messages from channel other0+, add the bot/);
  });

  it('says so when the address is no Mattermost server', async () => {
    const server = new FakeMattermost();
    server.intercept = () => ({ status: 200 });
    await expect(setUp({}, server)).rejects.toThrow('the answer is not JSON; check `url`');
  });
});

describe('posting', () => {
  it('escapes plain text and quotes the thread, not the reply', async () => {
    const { bot, server } = await setUp();
    const root = server.write(MIRO, 'hi');
    const reply = server.write(MIRO, 'more', { root_id: root.id });
    const sent = await bot.send({ text: '*a* @all', reply_to: reply.id, ref: 'r1' });
    const [post] = server.of('POST', /^\/posts$/);
    expect(post?.body).toMatchObject({
      channel_id: CHAT,
      message: '\\*a\\* @\u200ball',
      root_id: root.id,
    });
    expect(post?.body.pending_post_id).toMatch(new RegExp(`^${ME}:[0-9a-f]{32}$`));
    expect(server.posts.get(String(sent.message_id))?.user_id).toBe(ME);
    await expect(bot.send({ text: 'x', reply_to: 12 })).rejects.toThrow(/Mattermost post id/);
  });

  it("splits by the server's limit, escapes counted", async () => {
    const server = new FakeMattermost();
    server.maxPostSize = '10';
    const { bot } = await setUp({}, server);
    await bot.send({ text: '***** aaaa' });
    expect(server.of('POST', /^\/posts$/).map((c) => c.body.message)).toEqual([
      '\\*\\*\\*\\*\\*',
      'aaaa',
    ]);
  });

  it('keeps every part of a split reply in the thread', async () => {
    const server = new FakeMattermost();
    server.maxPostSize = '10';
    const { bot } = await setUp({}, server);
    const root = await bot.send({ text: 'root' });
    await bot.send({ text: 'aaaaaaaa bbbbbbbb', reply_to: root.message_id });
    const roots = server.of('POST', /^\/posts$/).map((x) => x.body.root_id);
    expect(roots.slice(1)).toEqual([root.message_id, root.message_id]);
  });

  it('falls back to 4000 characters when the limit cannot be read', async () => {
    const server = new FakeMattermost();
    server.intercept = (c) => (c.path.startsWith('/config') ? { status: 500 } : undefined);
    const { bot, lines } = await setUp({}, server);
    await bot.send({ text: 'a'.repeat(4001) });
    expect(server.of('POST', /^\/posts$/)).toHaveLength(2);
    expect(lines.join()).toMatch(/using 4000/);
  });

  it('waits as long as a rate limit asks', async () => {
    const { bot, server, waits } = await setUp();
    let first = true;
    server.intercept = (c) => {
      if (c.method === 'POST' && first) {
        first = false;
        return { status: 429, headers: { 'retry-after': '2' } };
      }
      return undefined;
    };
    await bot.send({ text: 'x' });
    expect(waits).toEqual([2000]);
  });

  it.each([
    [{ status: 503 }, true],
    [{ status: 500 }, false],
    [{ status: 403, message: 'no' }, false],
    [Object.assign(new Error(`refused ${TOKEN}`), { code: 'ECONNREFUSED' }), true],
    [Object.assign(new Error('reset'), { code: 'ECONNRESET' }), false],
  ])('marks a post that failed with %j transient: %s', async (failure, transient) => {
    const { bot, server } = await setUp();
    server.intercept = () => failure;
    const err: unknown = await bot.send({ text: 'x', ref: 'r' }).catch((e: unknown) => e);
    expect(err).toMatchObject({ name: 'MattermostError', transient });
    expect(String(err)).not.toContain(TOKEN);
  });

  it('shows typing', async () => {
    const { bot, server } = await setUp();
    await bot.typing({});
    expect(server.of('POST', /typing$/)).toEqual([
      { method: 'POST', path: `/users/${ME}/typing`, body: { channel_id: CHAT } },
    ]);
  });
});

describe('questions', () => {
  it('is answered by a tap on a keycap, and takes its own keycaps away', async () => {
    const { bot, server, core } = await connected();
    const asked = await bot.ask({ text: 'Go?', correlation_id: 'cor_1' });
    const q = String(asked.message_id);
    expect(server.posts.get(q)?.message).toMatch(/^Go\?\n\n:one: Approve\n:two: Reject\n/);
    expect(server.of('POST', /^\/reactions$/).map((c) => c.body)).toEqual([
      { user_id: ME, post_id: q, emoji_name: 'one' },
      { user_id: ME, post_id: q, emoji_name: 'two' },
    ]);
    server.react(ME, q, 'two');
    server.react(ROBOT, q, 'two');
    server.react(MIRO, q, 'tada');
    server.react(MIRO, q, 'three');
    server.react(MIRO, q, 'two');
    await eventually(() => {
      expect(server.of('DELETE', /reactions/).map((c) => c.path)).toEqual([
        `/users/${ME}/posts/${q}/reactions/one`,
        `/users/${ME}/posts/${q}/reactions/two`,
      ]);
    });
    expect(core.ofType('chat.reply').map((e) => e.payload)).toEqual([
      expect.objectContaining({
        choice: 'Reject',
        approved: false,
        correlation_id: 'cor_1',
        message_id: q,
        from: { id: MIRO, name: 'Miro P', username: 'miro' },
      }),
    ]);
  });

  it('is answered by a reply in the thread, only by an approver', async () => {
    const { bot, server, core, lines } = await connected({ approvers: [MIRO] });
    const q = String((await bot.ask({ text: 'Go?', correlation_id: 'c' })).message_id);
    server.react(EVE, q, 'one');
    server.write(EVE, 'approve', { root_id: q });
    server.write(MIRO, 'which site?', { root_id: q });
    server.write(MIRO, '1', { root_id: q });
    await eventually(() => {
      expect(core.ofType('chat.reply')).toHaveLength(1);
    });
    expect(core.ofType('chat.reply')[0]?.payload).toMatchObject({ choice: 'Approve', text: '1' });
    expect(core.ofType('chat.message').map((e) => e.payload)).toMatchObject([
      { text: 'approve', from: { name: 'eve' }, reply_to: q, reply_to_question: null },
      { text: 'which site?', reply_to: q, reply_to_question: 'c' },
    ]);
    expect(lines.filter((l) => l.includes('not in approvers'))).toHaveLength(2);
  });

  it('finds the one open question asked inside a thread, but never guesses among several', async () => {
    const { bot, server, core } = await connected();
    const root = server.write(MIRO, 'topic');
    const first = await bot.ask({ text: 'A?', reply_to: root.id, correlation_id: 'a' });
    server.write(MIRO, 'approve', { root_id: root.id });
    await eventually(() => {
      expect(core.ofType('chat.reply')).toHaveLength(1);
    });
    expect(core.ofType('chat.reply')[0]?.payload).toMatchObject({ message_id: first.message_id });
    const top = await bot.ask({ text: 'B?' });
    await bot.ask({ text: 'C?', reply_to: top.message_id });
    server.write(MIRO, 'approve', { root_id: String(top.message_id) });
    await eventually(() => {
      expect(texts(core)).toEqual(['topic', 'approve']);
    });
    expect(core.ofType('chat.reply')).toHaveLength(1);
    expect(core.ofType('chat.message')[1]?.payload).toMatchObject({ reply_to: null });
  });

  it('stays answerable when the keycaps fail, and a repeat adds them', async () => {
    const { bot, server, lines } = await setUp();
    server.intercept = (c) =>
      c.path === '/reactions' ? { status: 403, message: 'no' } : undefined;
    const asked = await bot.ask({ text: 'Go?', ref: 'r' });
    expect(server.of('POST', /^\/reactions$/)).toHaveLength(1);
    expect(lines.join()).toMatch(/could not add the reactions/);
    server.intercept = () => undefined;
    expect(await bot.ask({ text: 'Go?', ref: 'r' })).toEqual(asked);
    expect(server.of('POST', /^\/posts$/)).toHaveLength(1);
    expect(server.reactions.map((r) => r.emoji_name)).toEqual(['one', 'two']);
  });

  it('takes back a keycap that was added while the question was answered', async () => {
    const { bot, server } = await setUp();
    let asked = '';
    const answered: Promise<unknown>[] = [];
    server.intercept = (c) => {
      if (c.path === '/reactions' && answered.length === 0) {
        asked = String(c.body.post_id);
        const from = { id: MIRO, name: 'M', username: null };
        answered.push(bot.answer({ message_id: asked, option: 'Approve', from }));
      }
      return undefined;
    };
    await bot.ask({ text: 'Go?', options: ['Approve', 'B', 'C', 'D', 'E', 'F', 'G', 'H'] });
    await Promise.all(answered);
    const count = (m: string, p: RegExp) => server.of(m, p).length;
    expect(count('DELETE', /reactions/)).toBeGreaterThanOrEqual(count('POST', /^\/reactions$/));
  });
});

describe('receiving', () => {
  it('relays what people write and nothing else', async () => {
    const { server, core, lines } = await connected();
    server.write(ME, 'own');
    server.write(ROBOT, 'robot');
    server.write(MIRO, 'hook', { props: { from_webhook: 'true' } });
    server.write(MIRO, 'bot', { props: { from_bot: 'true' } });
    server.write(MIRO, 'joined', { type: 'system_join_channel' });
    server.write(MIRO, 'plugin', { type: 'custom_poll' });
    server.write(MIRO, '  ');
    server.write(MIRO, 'elsewhere', { channel_id: id('other') });
    const post = server.write(MIRO, 'hello');
    server.event('posted', { post: 'not json' }, CHAT);
    server.event('post_edited', { post: JSON.stringify({ ...post, message: 'edit' }) }, CHAT);
    server.write(MIRO, 'last');
    await eventually(() => {
      expect(texts(core)).toEqual(['hello', 'last']);
    });
    expect(core.events[0]).toEqual({
      type: 'chat.message',
      dedup_key: `chat:message:${CHAT}:${post.id}`,
      payload: {
        text: 'hello',
        from: { id: MIRO, name: 'Miro P', username: 'miro' },
        message_id: post.id,
        chat_id: CHAT,
        date: new Date(post.create_at).toISOString(),
        reply_to: null,
        reply_to_question: null,
        forwarded: false,
      },
    });
    expect(lines.filter((l) => l.includes('ignoring message from chat other'))).toHaveLength(1);
  });

  it('skips the backlog on the first start, or delivers it with `initial: all`', async () => {
    for (const [initial, expected] of [
      ['none', ['new']],
      ['all', ['old', 'new']],
    ] as const) {
      const server = new FakeMattermost();
      server.write(MIRO, 'old');
      const { core } = await connected({ initial }, server);
      await eventually(() => {
        expect(core.state.has(STATE_CURSORS)).toBe(true);
      });
      server.write(MIRO, 'new');
      await eventually(() => {
        expect(texts(core)).toEqual(expected);
      });
    }
  });

  it('fetches what was missed while disconnected: each post once and in order, and taps', async () => {
    const { bot, server, core } = await connected();
    const q = String((await bot.ask({ text: 'Go?' })).message_id);
    server.write(MIRO, 'one');
    await eventually(() => {
      expect(texts(core)).toEqual(['one']);
    });
    server.drop();
    const two = server.write(MIRO, 'two');
    // The same millisecond, and one from just before that the socket never brought.
    server.write(MIRO, 'three', { create_at: two.create_at });
    server.write(MIRO, 'late', { create_at: two.create_at - 1500 });
    server.react(MIRO, q, 'one');
    await eventually(() => {
      expect(core.ofType('chat.reply')).toHaveLength(1);
    });
    expect(texts(core)).toEqual(['one', 'late', 'two', 'three']);
    expect(server.offered).toEqual([TOKEN, TOKEN]);
    server.write(MIRO, 'four');
    await eventually(() => {
      expect(texts(core)).toEqual(['one', 'late', 'two', 'three', 'four']);
    });
  });

  it('resumes from the stored cursor after a restart, over more than a page', async () => {
    const first = await connected();
    first.server.write(MIRO, 'before');
    await eventually(() => {
      expect(texts(first.core)).toEqual(['before']);
    });
    first.bot.stop();
    first.server.drop();
    for (let i = 0; i < PAGE_SIZE + 5; i += 1) {
      first.server.write(MIRO, String(i));
    }
    const second = await setUp({ url: await first.server.listen() }, first.server, first.core);
    running.push(second);
    void second.bot.start();
    await eventually(() => {
      expect(texts(first.core)).toHaveLength(PAGE_SIZE + 6);
    });
    expect(texts(first.core).slice(0, 3)).toEqual(['before', '0', '1']);
  });

  it('says so when a gap is too long to fetch', async () => {
    const server = new FakeMattermost();
    for (let i = 0; i < PAGE_SIZE * PAGES_MAX + 1; i += 1) {
      server.write(ME, 'x');
    }
    const { lines } = await connected({ initial: 'all' }, server);
    await eventually(() => {
      expect(lines.join()).toMatch(/more than 2000 new posts; skipping the older/);
    });
  });

  it('keeps the cursor and connects again when the gap cannot be fetched', async () => {
    const server = new FakeMattermost();
    const { core } = await connected({}, server);
    await eventually(() => {
      expect(core.state.has(STATE_CURSORS)).toBe(true);
    });
    let failures = 2;
    server.intercept = (c) =>
      /^\/channels\/.*posts/.test(c.path) && failures-- > 0 ? { status: 502 } : undefined;
    server.drop();
    server.write(MIRO, 'missed');
    await eventually(() => {
      expect(texts(core)).toEqual(['missed']);
    });
    expect(server.offered.length).toBe(4);
  });

  it('reconnects when the server skipped an event', async () => {
    const { server, core } = await connected();
    server.write(MIRO, 'a');
    server.skipSeq();
    server.write(MIRO, 'b');
    await eventually(() => {
      expect(texts(core)).toEqual(['a', 'b']);
    });
    expect(server.offered).toHaveLength(2);
  });

  it('holds a message until the core is back', async () => {
    const core = new FakeCore();
    const { server, waits } = await connected({}, new FakeMattermost(), core);
    let down = 5;
    const emit = core.emitEvent.bind(core);
    core.emitEvent = (e) =>
      down-- > 0
        ? Promise.reject(Object.assign(new Error('down'), { code: 'ECONNREFUSED' }))
        : emit(e);
    server.write(MIRO, 'a');
    server.write(MIRO, 'b');
    await eventually(() => {
      expect(texts(core)).toEqual(['a', 'b']);
    });
    expect(waits.slice(0, 5)).toEqual([500, 1000, 2000, 4000, 8000]);
  });

  it('gives up when the token is revoked', async () => {
    const { server, done } = await connected();
    server.intercept = () => ({ status: 401, message: `expired ${TOKEN}` });
    server.drop();
    await expect(done).rejects.toThrow('sign in: expired <token> (401)');
  });
});
