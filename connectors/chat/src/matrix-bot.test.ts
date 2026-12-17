import { isTransient } from '@247-agent/connector-sdk';
import { describe, expect, it, vi } from 'vitest';

import { parseConfig, type MatrixConfig } from './config.js';
import { createMatrixApi, MatrixError } from './matrix.js';
import {
  matchAnswer,
  MATRIX_TEXT_LIMIT,
  MatrixBot,
  OPTION_KEYS,
  STATE_PENDING,
  STATE_SINCE,
  stripReplyFallback,
  type MxEvent,
  type MxSync,
} from './matrix-bot.js';
import { STATE_REFS } from './outbox.js';
import { FakeCore } from './test-helpers.js';

const TOKEN = 'syt_secret';
const ROOM = '!room:example.org';
const OTHER = '!other:example.org';
const ME = '@bot:example.org';

interface Call {
  method: string;
  path: string;
  query: Record<string, string>;
  body: Record<string, unknown> | undefined;
}

/** A fake homeserver behind the injected fetch: records calls, hands out scripted syncs. */
class FakeMatrix {
  readonly calls: Call[] = [];
  readonly syncs: (MxSync | { status: number; body: unknown })[] = [];
  /** Scripted `/rooms/{room}/messages` pages, handed out in order. */
  readonly pages: ({ chunk: MxEvent[]; end?: string } | { status: number; body: unknown })[] = [];
  /** Called on every /sync with the number of syncs so far. */
  onSync: (count: number) => void = () => undefined;
  /** Transaction id → event id, as a homeserver remembers them: a repeated PUT posts nothing. */
  readonly txns = new Map<string, string>();
  /** One entry per coming room message: `undefined` succeeds, else that status, posted or not. */
  failSends: ({ status: number; posted: boolean } | undefined)[] = [];
  /** Reactions to refuse with a 500 before they are posted, as if the bot died first. */
  failReactions = 0;
  private eventSeq = 0;
  private batch = 0;

  api(cfg: MatrixConfig) {
    return createMatrixApi({
      homeserver: cfg.homeserver,
      token: cfg.token,
      timeoutMs: cfg.timeout,
      fetch: (url, init) => Promise.resolve(this.handle(url, init)),
    });
  }

  of(method: string, prefix: string): Call[] {
    return this.calls.filter((c) => c.method === method && c.path.startsWith(prefix));
  }

  /** Room messages the bot sent, in order. */
  sentMessages(): Call[] {
    return this.of('PUT', `/rooms/${encodeURIComponent(ROOM)}/send/m.room.message/`);
  }

  private handle(url: string, init: RequestInit): Response {
    const u = new URL(url);
    const headers = init.headers as Record<string, string>;
    if (headers.authorization !== `Bearer ${TOKEN}`) {
      return Response.json({ errcode: 'M_UNKNOWN_TOKEN', error: 'Invalid token' }, { status: 401 });
    }
    const path = u.pathname.replace('/_matrix/client/v3', '');
    const call: Call = {
      method: init.method ?? 'GET',
      path,
      query: Object.fromEntries(u.searchParams),
      body:
        typeof init.body === 'string'
          ? (JSON.parse(init.body) as Record<string, unknown>)
          : undefined,
    };
    this.calls.push(call);
    if (path === '/account/whoami') {
      return Response.json({ user_id: ME });
    }
    if (path.startsWith('/join/')) {
      const target = decodeURIComponent(path.slice('/join/'.length));
      return Response.json({ room_id: target.startsWith('#') ? OTHER : target });
    }
    if (path.startsWith('/profile/')) {
      return path.includes('%40ghost')
        ? Response.json({ errcode: 'M_NOT_FOUND' }, { status: 404 })
        : Response.json({ displayname: 'Miro P' });
    }
    if (path.endsWith('/messages')) {
      const page = this.pages.shift() ?? { chunk: [] };
      return 'status' in page
        ? Response.json(page.body, { status: page.status })
        : Response.json({ start: call.query.from, ...page });
    }
    if (path.includes('/send/')) {
      const known = this.txns.get(path);
      if (known !== undefined) {
        return Response.json({ event_id: known });
      }
      if (path.includes('/send/m.reaction/') && this.failReactions > 0) {
        this.failReactions -= 1;
        return Response.json({ errcode: 'M_UNKNOWN' }, { status: 500 });
      }
      const failure = path.includes('/send/m.room.message/') ? this.failSends.shift() : undefined;
      if (failure === undefined || failure.posted) {
        this.eventSeq += 1;
        this.txns.set(path, `$sent${String(this.eventSeq)}`);
      }
      if (failure !== undefined) {
        return Response.json({ errcode: 'M_UNKNOWN' }, { status: failure.status });
      }
      return Response.json({ event_id: `$sent${String(this.eventSeq)}` });
    }
    if (path.includes('/typing/')) {
      return Response.json({});
    }
    if (path === '/sync') {
      this.onSync(this.of('GET', '/sync').length);
      const next = this.syncs.shift();
      if (next !== undefined && 'status' in next) {
        return Response.json(next.body, { status: next.status });
      }
      this.batch += 1;
      return Response.json(next ?? { next_batch: `b${String(this.batch)}` });
    }
    return Response.json({ errcode: 'M_UNRECOGNIZED' }, { status: 404 });
  }
}

function config(overrides: Record<string, unknown> = {}): MatrixConfig {
  const c = parseConfig({
    backend: 'matrix',
    homeserver: 'https://matrix.example.org',
    token: TOKEN,
    chat_id: ROOM,
    allowed_chat_ids: ['#ops:example.org'],
    poll_timeout: 0,
    ...overrides,
  });
  if (c.backend !== 'matrix') {
    throw new Error('not a matrix config');
  }
  return c;
}

async function setup(overrides: Record<string, unknown> = {}) {
  const cfg = config(overrides);
  const mx = new FakeMatrix();
  const core = new FakeCore();
  const logs: string[] = [];
  const sleeps: number[] = [];
  const bot = new MatrixBot(
    cfg,
    mx.api(cfg),
    core,
    (l) => logs.push(l),
    (ms) => {
      sleeps.push(ms);
      return Promise.resolve();
    },
  );
  await bot.init();
  return { bot, mx, core, logs, sleeps };
}

let seq = 0;
function msg(
  body: string,
  extra: Record<string, unknown> = {},
  sender = '@miro:example.org',
): MxEvent {
  seq += 1;
  return {
    type: 'm.room.message',
    event_id: `$in${String(seq)}`,
    sender,
    origin_server_ts: 1_790_000_000_000,
    content: { msgtype: 'm.text', body, ...extra },
  };
}

function reaction(target: string, key: string, sender = '@miro:example.org'): MxEvent {
  seq += 1;
  return {
    type: 'm.reaction',
    event_id: `$r${String(seq)}`,
    sender,
    origin_server_ts: 1_790_000_000_000,
    content: { 'm.relates_to': { rel_type: 'm.annotation', event_id: target, key } },
  };
}

function batch(next: string, events: MxEvent[], room = ROOM): MxSync {
  return { next_batch: next, rooms: { join: { [room]: { timeline: { events } } } } };
}

describe('init', () => {
  it('learns who it is and joins every room, resolving aliases', async () => {
    const { mx } = await setup();
    expect(mx.of('POST', '/join/').map((c) => decodeURIComponent(c.path))).toEqual([
      `/join/${ROOM}`,
      '/join/#ops:example.org',
    ]);
  });

  it('fails on a bad token without leaking it', async () => {
    const cfg = config({ token: 'wrong' });
    const bot = new MatrixBot(cfg, new FakeMatrix().api(cfg), new FakeCore(), () => undefined);
    const err = await bot.init().catch((e: unknown) => e);
    expect(err).toBeInstanceOf(MatrixError);
    expect((err as MatrixError).errcode).toBe('M_UNKNOWN_TOKEN');
    expect((err as Error).message).toBe('GET /account/whoami: Invalid token (401)');
    expect((err as MatrixError).transient).toBe(false);
  });

  it('keeps the token out of an error body and a transport failure', async () => {
    const answers = [
      Response.json({ errcode: 'M_FORBIDDEN', error: `token ${TOKEN} may not` }, { status: 403 }),
    ];
    const api = createMatrixApi({
      homeserver: 'https://matrix.example.org',
      token: TOKEN,
      timeoutMs: 1000,
      fetch: () => {
        const next = answers.shift();
        return next === undefined
          ? Promise.reject(new TypeError('fetch failed', { cause: new Error(`bad ${TOKEN}`) }))
          : Promise.resolve(next);
      },
    });
    const body = await api.call('GET', '/account/whoami?x=1').catch((e: unknown) => e);
    expect((body as Error).message).toBe('GET /account/whoami: token <token> may not (403)');
    const transport = await api.call('GET', '/account/whoami').catch((e: unknown) => e);
    expect(transport).toBeInstanceOf(MatrixError);
    expect((transport as Error).message).toBe('GET /account/whoami: bad <token>');
  });

  it('marks a rate limit, a failed read and a refused connection transient (#32)', async () => {
    const refused = new TypeError('fetch failed', {
      cause: Object.assign(new Error('connect'), { code: 'ECONNREFUSED' }),
    });
    const answers = [
      Response.json({ errcode: 'M_LIMIT_EXCEEDED', retry_after_ms: 10 }, { status: 429 }),
      new Response('<html>bad gateway</html>', { status: 502 }),
    ];
    const api = createMatrixApi({
      homeserver: 'https://matrix.example.org',
      token: 'tok',
      timeoutMs: 1000,
      fetch: () => {
        const next = answers.shift();
        return next === undefined ? Promise.reject(refused) : Promise.resolve(next);
      },
    });
    for (let i = 0; i < 3; i++) {
      const err = await api.call('GET', '/account/whoami').catch((e: unknown) => e);
      expect(err).toBeInstanceOf(MatrixError);
      expect((err as MatrixError).transient).toBe(true);
    }
    // A send behind a 502 may have reached the room; its transaction id is new each call.
    expect(new MatrixError('PUT', '/rooms/x/send', 502, 'bad gateway').transient).toBe(false);
  });
});

describe('send', () => {
  it('posts to the room, as HTML when asked, quoting reply_to', async () => {
    const { bot, mx } = await setup();
    expect(await bot.send({ text: 'Hello' })).toEqual({
      message_id: '$sent1',
      chat_id: ROOM,
      message_ids: ['$sent1'],
    });
    await bot.send({ text: '<b>Hi</b> &amp; bye', parse_mode: 'HTML', reply_to: '$q' });
    const [plain, html] = mx.sentMessages();
    expect(plain?.body).toEqual({ msgtype: 'm.text', body: 'Hello' });
    expect(html?.body).toEqual({
      msgtype: 'm.text',
      body: 'Hi & bye',
      format: 'org.matrix.custom.html',
      formatted_body: '<b>Hi</b> &amp; bye',
      'm.relates_to': { 'm.in_reply_to': { event_id: '$q' } },
    });
  });

  it('targets allowed rooms by id or alias only, and refuses Telegram ids for reply_to', async () => {
    const { bot } = await setup();
    expect((await bot.send({ text: 'x', chat_id: '#ops:example.org' })).chat_id).toBe(OTHER);
    await expect(bot.send({ text: 'x', chat_id: '!evil:x' })).rejects.toThrow(/not the configured/);
    await expect(bot.send({ text: 'x', reply_to: 12 })).rejects.toThrow(/Matrix event id/);
  });
});

describe('ask → chat.reply', () => {
  it('lists the options, reacts with keycaps and stores the question', async () => {
    const { bot, mx, core } = await setup();
    const asked = await bot.ask({ text: 'Deploy?', correlation_id: 'cor_1' });
    expect(asked).toEqual({ message_id: '$sent1', chat_id: ROOM, options: ['Approve', 'Reject'] });
    expect(mx.sentMessages()[0]?.body).toEqual({
      msgtype: 'm.text',
      body: 'Deploy?\n\n1️⃣ Approve\n2️⃣ Reject\nReact with an option, or reply with its text.',
    });
    const reactions = mx.of('PUT', `/rooms/${encodeURIComponent(ROOM)}/send/m.reaction/`);
    expect(reactions.map((r) => r.body)).toEqual(
      ['1️⃣', '2️⃣'].map((key) => ({
        'm.relates_to': { rel_type: 'm.annotation', event_id: '$sent1', key },
      })),
    );
    expect(core.state.get(STATE_PENDING)).toMatchObject({
      $sent1: { correlation_id: 'cor_1', options: ['Approve', 'Reject'], chat_id: ROOM },
    });
    await expect(
      bot.ask({ text: 'x', options: Array.from({ length: 11 }, (_, i) => `o${String(i)}`) }),
    ).rejects.toThrow(/at most 10/);
  });

  it('turns a keycap reaction into chat.reply once, ignoring its own reactions', async () => {
    const { bot, mx, core } = await setup();
    await bot.ask({ text: 'Deploy?', correlation_id: 'cor_1' });
    await bot.handleEvent(ROOM, reaction('$sent1', '1️⃣', ME));
    expect(core.ofType('chat.reply')).toHaveLength(0);
    await bot.handleEvent(ROOM, reaction('$sent1', '2⃣')); // no variation selector
    const [reply] = core.ofType('chat.reply');
    expect(reply).toEqual({
      type: 'chat.reply',
      correlation_id: 'cor_1',
      dedup_key: `chat:reply:${ROOM}:$sent1`,
      payload: {
        correlation_id: 'cor_1',
        approved: false,
        choice: 'Reject',
        text: 'Reject',
        from: { id: '@miro:example.org', name: 'Miro P', username: '@miro:example.org' },
        message_id: '$sent1',
        chat_id: ROOM,
        answer_message_id: null,
        ref: null,
      },
    });
    expect(core.state.get(STATE_PENDING)).toEqual({});
    const notice = mx.sentMessages().at(-1)?.body;
    expect(notice).toEqual({
      msgtype: 'm.notice',
      body: 'Recorded: Reject',
      'm.relates_to': { 'm.in_reply_to': { event_id: '$sent1' } },
    });
    await bot.handleEvent(ROOM, reaction('$sent1', '1️⃣'));
    expect(core.ofType('chat.reply')).toHaveLength(1);
  });

  it('accepts a reply naming the option by text, number or keycap', async () => {
    const { bot, core } = await setup();
    for (const answer of ['approve', '2', '1️⃣']) {
      const { message_id } = await bot.ask({ text: 'Q', correlation_id: `cor_${answer}` });
      await bot.handleEvent(
        ROOM,
        msg(`> <@bot:example.org> Q\n\n${answer}`, {
          'm.relates_to': { 'm.in_reply_to': { event_id: message_id } },
        }),
      );
    }
    expect(core.ofType('chat.reply').map((e) => (e.payload as { choice: string }).choice)).toEqual([
      'Approve',
      'Reject',
      'Approve',
    ]);
    expect(core.ofType('chat.message')).toHaveLength(0);
  });

  it('lets only approvers answer when approvers is set (#97)', async () => {
    const { bot, core, logs } = await setup({ approvers: ['@miro:example.org'] });
    const message_id = String(
      (await bot.ask({ text: 'Deploy?', correlation_id: 'cor_a' })).message_id,
    );
    await bot.handleEvent(ROOM, reaction(message_id, '1️⃣', '@eve:example.org'));
    await bot.handleEvent(
      ROOM,
      msg(
        'approve',
        { 'm.relates_to': { 'm.in_reply_to': { event_id: message_id } } },
        '@eve:example.org',
      ),
    );
    expect(core.ofType('chat.reply')).toHaveLength(0);
    expect(core.ofType('chat.message')[0]?.payload).toMatchObject({
      text: 'approve',
      reply_to: message_id,
      reply_to_question: null,
    });
    expect(Object.keys(core.state.get(STATE_PENDING) as object)).toEqual([message_id]);
    const ignored = `chat: ignoring an answer to question ${message_id} from user @eve:example.org (not in approvers)`;
    expect(logs.filter((l) => l.includes('ignoring an answer'))).toEqual([ignored, ignored]);

    await bot.handleEvent(ROOM, reaction(message_id, '1️⃣'));
    expect(core.ofType('chat.reply')[0]?.payload).toMatchObject({
      approved: true,
      from: { id: '@miro:example.org' },
    });
  });

  it('relays a reply naming no option as a message, with the question still open', async () => {
    const { bot, core } = await setup();
    const { message_id } = await bot.ask({ text: 'Q', correlation_id: 'cor_f' });
    await bot.handleEvent(
      ROOM,
      msg('not yet, change X', { 'm.relates_to': { 'm.in_reply_to': { event_id: message_id } } }),
    );
    expect(core.ofType('chat.message')[0]?.payload).toMatchObject({
      text: 'not yet, change X',
      reply_to: message_id,
      reply_to_question: 'cor_f',
    });
    expect(core.ofType('chat.reply')).toHaveLength(0);
    expect(Object.keys(core.state.get(STATE_PENDING) as object)).toEqual([message_id]);
  });

  it('treats a thread reply to the question like a reply', async () => {
    const { bot, core } = await setup();
    await bot.ask({ text: 'Q', correlation_id: 'cor_t' });
    await bot.handleEvent(
      ROOM,
      msg('Reject', { 'm.relates_to': { rel_type: 'm.thread', event_id: '$sent1' } }),
    );
    expect(core.ofType('chat.reply')[0]?.payload).toMatchObject({ choice: 'Reject' });
  });

  it('answers from later in the thread, where the reply fallback points elsewhere', async () => {
    const { bot, core } = await setup();
    await bot.ask({ text: 'Q', correlation_id: 'cor_t2' });
    await bot.handleEvent(
      ROOM,
      msg('Approve', {
        'm.relates_to': {
          rel_type: 'm.thread',
          event_id: '$sent1',
          is_falling_back: true,
          'm.in_reply_to': { event_id: '$earlier-in-thread' },
        },
      }),
    );
    expect(core.ofType('chat.reply')[0]?.payload).toMatchObject({ choice: 'Approve' });
    expect(core.ofType('chat.message')).toHaveLength(0);
  });

  it('keeps both a concurrent ask and an answer in pending', async () => {
    const { bot, core } = await setup();
    const first = await bot.ask({ text: 'Q1', correlation_id: 'cor_a' });
    // A slow core that, like the real one, hands out copies of state: the answer is still
    // being emitted while the second ask stores its question.
    core.getState = (key) => Promise.resolve(structuredClone(core.state.get(key)));
    const emit = core.emitEvent.bind(core);
    core.emitEvent = async (input) => {
      await new Promise((resolve) => setTimeout(resolve, 20));
      return emit(input);
    };
    const [, second] = await Promise.all([
      bot.handleEvent(ROOM, {
        ...msg(''),
        type: 'm.reaction',
        content: {
          'm.relates_to': { rel_type: 'm.annotation', event_id: first.message_id, key: '1️⃣' },
        },
      }),
      bot.ask({ text: 'Q2', correlation_id: 'cor_b' }),
    ]);
    expect(core.ofType('chat.reply')).toHaveLength(1);
    expect(Object.keys(core.state.get(STATE_PENDING) as object)).toEqual([second.message_id]);
  });
});

describe('messages', () => {
  it('emits chat.message for text in an allowed room', async () => {
    const { bot, core } = await setup();
    const event = msg('/status', { 'm.relates_to': { 'm.in_reply_to': { event_id: '$old' } } });
    await bot.handleEvent(ROOM, event);
    expect(core.ofType('chat.message')).toEqual([
      {
        type: 'chat.message',
        dedup_key: `chat:message:${ROOM}:${event.event_id}`,
        payload: {
          text: '/status',
          from: { id: '@miro:example.org', name: 'Miro P', username: '@miro:example.org' },
          message_id: event.event_id,
          chat_id: ROOM,
          date: new Date(1_790_000_000_000).toISOString(),
          reply_to: '$old',
          reply_to_question: null,
          forwarded: false,
        },
      },
    ]);
  });

  it('ignores edits, notices, its own messages, other rooms, and warns once about encryption', async () => {
    const { bot, core, logs } = await setup();
    await bot.handleEvent(
      ROOM,
      msg('* fixed', { 'm.relates_to': { rel_type: 'm.replace', event_id: '$x' } }),
    );
    await bot.handleEvent(ROOM, msg('beep', { msgtype: 'm.notice' }));
    await bot.handleEvent(ROOM, msg('mine', {}, ME));
    await bot.handleEvent('!stranger:x', msg('hi'));
    const encrypted: MxEvent = { ...msg('x'), type: 'm.room.encrypted', content: {} };
    await bot.handleEvent(ROOM, encrypted);
    await bot.handleEvent(ROOM, { ...encrypted, event_id: '$e2' });
    expect(core.events).toHaveLength(0);
    expect(logs.filter((l) => l.includes('is encrypted'))).toHaveLength(1);
  });

  it('falls back to the localpart when the profile is unavailable', async () => {
    const { bot, core } = await setup();
    await bot.handleEvent(ROOM, msg('hi', {}, '@ghost:example.org'));
    expect((core.events[0]?.payload as { from: unknown }).from).toEqual({
      id: '@ghost:example.org',
      name: 'ghost',
      username: '@ghost:example.org',
    });
  });
});

describe('sync loop', () => {
  it('skips the history on first start, then persists since after each batch', async () => {
    const { bot, mx, core } = await setup();
    mx.syncs.push({
      next_batch: 's0',
      rooms: { join: { [ROOM]: { timeline: { events: [msg('old')] } } } },
    });
    mx.syncs.push(batch('s1', [msg('new')]));
    expect(await bot.pollOnce()).toBe(1);
    const [skip, first] = mx.of('GET', '/sync');
    expect(skip?.query).toMatchObject({ timeout: '0' });
    expect(skip?.query.since).toBeUndefined();
    expect(first?.query.since).toBe('s0');
    expect(JSON.parse(first?.query.filter ?? '{}')).toMatchObject({
      room: {
        rooms: [ROOM, OTHER],
        timeline: { types: ['m.room.message', 'm.reaction', 'm.room.encrypted'] },
      },
    });
    expect(core.state.get(STATE_SINCE)).toBe('s1');
    expect(core.ofType('chat.message').map((e) => (e.payload as { text: string }).text)).toEqual([
      'new',
    ]);
  });

  it('delivers the history with initial: all', async () => {
    const { bot, mx, core } = await setup({ initial: 'all' });
    mx.syncs.push(batch('s1', [msg('old')]));
    await bot.pollOnce();
    expect(mx.of('GET', '/sync')[0]?.query.since).toBeUndefined();
    expect(core.ofType('chat.message')).toHaveLength(1);
  });

  it('retries a failing batch without handling an event twice, then gives up on it', async () => {
    const { bot, mx, core, logs } = await setup();
    core.state.set(STATE_SINCE, 's0');
    const good = msg('good');
    const bad = msg('bad');
    const failing = core.emitEvent.bind(core);
    core.emitEvent = (input) =>
      (input.payload as { text?: string }).text === 'bad'
        ? Promise.reject(new Error('core down'))
        : failing(input);
    for (let i = 0; i < 3; i++) {
      mx.syncs.push(batch('s1', [good, bad]));
    }
    await expect(bot.pollOnce()).rejects.toThrow(/attempt 1/);
    await expect(bot.pollOnce()).rejects.toThrow(/attempt 2/);
    expect(core.state.get(STATE_SINCE)).toBe('s0');
    await bot.pollOnce();
    expect(core.state.get(STATE_SINCE)).toBe('s1');
    expect(core.ofType('chat.message')).toHaveLength(1);
    expect(logs.some((l) => l.includes(`giving up on event ${bad.event_id}`))).toBe(true);
  });

  it('keeps a batch while the core socket is unreachable, however long', async () => {
    const { bot, mx, core, logs } = await setup();
    core.state.set(STATE_SINCE, 's0');
    const tap = msg('approve');
    const emit = core.emitEvent.bind(core);
    core.emitEvent = () =>
      Promise.reject(Object.assign(new Error('connect ENOENT /run/core.sock'), { code: 'ENOENT' }));
    for (let i = 0; i < 6; i++) {
      mx.syncs.push(batch('s1', [tap]));
    }
    for (let i = 0; i < 5; i++) {
      await expect(bot.pollOnce()).rejects.toThrow(/core unreachable/);
    }
    expect(core.state.get(STATE_SINCE)).toBe('s0');
    expect(logs.some((l) => l.includes('giving up'))).toBe(false);

    core.emitEvent = emit;
    await bot.pollOnce();
    expect(core.ofType('chat.message')).toHaveLength(1);
    expect(core.state.get(STATE_SINCE)).toBe('s1');
  });

  it('fetches the events a limited timeline left out, oldest first, before the rest', async () => {
    const { bot, mx, core, logs } = await setup();
    core.state.set(STATE_SINCE, 's0');
    const [a, b, c, d] = [msg('a'), msg('b'), msg('c'), msg('d')];
    mx.syncs.push({
      next_batch: 's1',
      rooms: { join: { [ROOM]: { timeline: { events: [d], limited: true, prev_batch: 'p0' } } } },
    });
    // /messages with dir=b returns the newest first.
    mx.pages.push({ chunk: [c, b], end: 'p1' }, { chunk: [a], end: 'p2' }, { chunk: [] });
    expect(await bot.pollOnce()).toBe(4);
    const pages = mx.of('GET', `/rooms/${encodeURIComponent(ROOM)}/messages`);
    expect(pages.map((p) => [p.query.from, p.query.to, p.query.dir])).toEqual([
      ['p0', 's0', 'b'],
      ['p1', 's0', 'b'],
      ['p2', 's0', 'b'],
    ]);
    expect(JSON.parse(pages[0]?.query.filter ?? '{}')).toMatchObject({
      types: ['m.room.message', 'm.reaction', 'm.room.encrypted'],
    });
    expect(core.ofType('chat.message').map((e) => (e.payload as { text: string }).text)).toEqual([
      'a',
      'b',
      'c',
      'd',
    ]);
    expect(core.state.get(STATE_SINCE)).toBe('s1');
    expect(logs.some((l) => l.includes('skipped'))).toBe(false);
  });

  it('delivers a reply from the gap of a limited timeline as chat.reply', async () => {
    const { bot, mx, core } = await setup();
    core.state.set(STATE_SINCE, 's0');
    const q = await bot.ask({ text: 'Deploy?', correlation_id: 'cor_1' });
    const answer = msg('Approve', {
      'm.relates_to': { 'm.in_reply_to': { event_id: q.message_id } },
    });
    mx.syncs.push({
      next_batch: 's1',
      rooms: {
        join: { [ROOM]: { timeline: { events: [msg('later')], limited: true, prev_batch: 'p0' } } },
      },
    });
    mx.pages.push({ chunk: [answer] });
    await bot.pollOnce();
    expect(core.ofType('chat.reply')).toHaveLength(1);
    expect(core.ofType('chat.reply')[0]?.correlation_id).toBe('cor_1');
  });

  it('keeps since when fetching the gap fails, so the next round fetches it again', async () => {
    const { bot, mx, core } = await setup();
    core.state.set(STATE_SINCE, 's0');
    const limited: MxSync = {
      next_batch: 's1',
      rooms: {
        join: { [ROOM]: { timeline: { events: [msg('d')], limited: true, prev_batch: 'p0' } } },
      },
    };
    mx.syncs.push(limited, limited);
    mx.pages.push({ status: 502, body: {} }, { chunk: [msg('c')] });
    await expect(bot.pollOnce()).rejects.toThrow(/502/);
    expect(core.state.get(STATE_SINCE)).toBe('s0');
    expect(core.ofType('chat.message')).toHaveLength(0);
    await bot.pollOnce();
    expect(core.ofType('chat.message').map((e) => (e.payload as { text: string }).text)).toEqual([
      'c',
      'd',
    ]);
    expect(core.state.get(STATE_SINCE)).toBe('s1');
  });

  it('logs the gap as skipped when the homeserver refuses to page through it', async () => {
    const { bot, mx, core, logs } = await setup();
    core.state.set(STATE_SINCE, 's0');
    mx.syncs.push({
      next_batch: 's1',
      rooms: {
        join: { [ROOM]: { timeline: { events: [msg('d')], limited: true, prev_batch: 'p0' } } },
      },
    });
    mx.pages.push({ status: 403, body: { errcode: 'M_FORBIDDEN', error: 'No access' } });
    await bot.pollOnce();
    expect(core.ofType('chat.message')).toHaveLength(1);
    expect(core.state.get(STATE_SINCE)).toBe('s1');
    expect(logs.some((l) => l.includes('No access') && l.includes('skipped'))).toBe(true);
  });

  it('discards a since token the homeserver rejects and starts syncing again', async () => {
    const { bot, mx, core, logs } = await setup();
    core.state.set(STATE_SINCE, 'stale');
    mx.syncs.push({ status: 400, body: { errcode: 'M_UNKNOWN_POS', error: 'Unknown position' } });
    await expect(bot.pollOnce()).rejects.toThrow(/Unknown position/);
    expect(core.state.get(STATE_SINCE)).toBeNull();
    expect(logs.some((l) => l.includes('rejected the sync token'))).toBe(true);

    mx.syncs.push({ next_batch: 'n0' }, batch('n1', [msg('new')]));
    await bot.pollOnce();
    const syncs = mx.of('GET', '/sync');
    // The 400, a probe without the token, then the first-start skip and the next sync.
    expect(syncs.slice(1).map((c) => c.query.since)).toEqual([undefined, undefined, 'n0']);
    expect(core.state.get(STATE_SINCE)).toBe('n1');
    expect(core.ofType('chat.message')).toHaveLength(1);
  });

  it('keeps since on a 400 that a sync without the token gets too', async () => {
    const { bot, mx, core, logs } = await setup();
    core.state.set(STATE_SINCE, 's0');
    const bad = { status: 400, body: { errcode: 'M_INVALID_PARAM', error: 'Bad filter' } };
    mx.syncs.push(bad, bad);
    await expect(bot.pollOnce()).rejects.toThrow(/Bad filter/);
    expect(core.state.get(STATE_SINCE)).toBe('s0');
    expect(logs.some((l) => l.includes('rejected the sync token'))).toBe(false);
    mx.syncs.push(batch('s1', []));
    await bot.pollOnce();
    expect(mx.of('GET', '/sync').at(-1)?.query.since).toBe('s0');
  });

  it('skips a gap that keeps failing, so the other rooms are not held up', async () => {
    const { bot, mx, core, logs } = await setup();
    core.state.set(STATE_SINCE, 's0');
    const limited: MxSync = {
      next_batch: 's1',
      rooms: {
        join: {
          [ROOM]: { timeline: { events: [msg('d')], limited: true, prev_batch: 'p0' } },
          [OTHER]: { timeline: { events: [msg('other')] } },
        },
      },
    };
    mx.syncs.push(limited, limited, limited);
    mx.pages.push({ status: 502, body: {} }, { status: 502, body: {} }, { status: 502, body: {} });
    await expect(bot.pollOnce()).rejects.toThrow(/502/);
    await expect(bot.pollOnce()).rejects.toThrow(/502/);
    expect(core.state.get(STATE_SINCE)).toBe('s0');
    await bot.pollOnce();
    expect(core.state.get(STATE_SINCE)).toBe('s1');
    expect(core.ofType('chat.message').map((e) => (e.payload as { text: string }).text)).toEqual([
      'd',
      'other',
    ]);
    expect(logs.some((l) => l.includes('after 3 attempts') && l.includes('skipped'))).toBe(true);
  });

  it('pages on past an empty chunk that still has an end', async () => {
    const { bot, mx, core } = await setup();
    core.state.set(STATE_SINCE, 's0');
    mx.syncs.push({
      next_batch: 's1',
      rooms: {
        join: { [ROOM]: { timeline: { events: [msg('d')], limited: true, prev_batch: 'p0' } } },
      },
    });
    mx.pages.push({ chunk: [], end: 'p1' }, { chunk: [msg('a')] });
    await bot.pollOnce();
    expect(core.ofType('chat.message').map((e) => (e.payload as { text: string }).text)).toEqual([
      'a',
      'd',
    ]);
  });

  it('keeps since on other sync failures', async () => {
    const { bot, mx, core } = await setup();
    core.state.set(STATE_SINCE, 's0');
    mx.syncs.push({ status: 502, body: {} }, { status: 403, body: { errcode: 'M_FORBIDDEN' } });
    await expect(bot.pollOnce()).rejects.toThrow(/502/);
    await expect(bot.pollOnce()).rejects.toThrow(/403/);
    mx.syncs.push(batch('s1', []));
    await bot.pollOnce();
    expect(mx.of('GET', '/sync').map((c) => c.query.since)).toEqual(['s0', 's0', 's0']);
  });

  it('waits for the rate limit before syncing again', async () => {
    const { bot, mx, sleeps, logs } = await setup();
    mx.syncs.push({ next_batch: 's0' });
    mx.syncs.push({
      status: 429,
      body: { errcode: 'M_LIMIT_EXCEEDED', error: 'Too many', retry_after_ms: 2500 },
    });
    mx.syncs.push({ status: 502, body: {} });
    mx.syncs.push({ next_batch: 's1' });
    mx.onSync = (n) => {
      if (n >= 4) {
        bot.stop();
      }
    };
    await bot.start();
    expect(sleeps.slice(0, 2)).toEqual([2500, 2000]);
    expect(logs.some((l) => l.includes('Too many (429)'))).toBe(true);
  });
});

describe('helpers', () => {
  it('strips the reply fallback', () => {
    expect(stripReplyFallback('> <@a:b> question\n> more\n\nApprove')).toBe('Approve');
    expect(stripReplyFallback('> not a fallback')).toBe('> not a fallback');
  });

  it('matches answers by text, number and keycap', () => {
    const options = ['Deploy now', 'Tomorrow', 'Cancel'];
    expect(matchAnswer(' deploy NOW ', options)).toBe('Deploy now');
    expect(matchAnswer('3', options)).toBe('Cancel');
    expect(matchAnswer('4', options)).toBeUndefined();
    expect(matchAnswer(OPTION_KEYS[1] ?? '', options)).toBe('Tomorrow');
    expect(matchAnswer('maybe', options)).toBeUndefined();
  });
});

describe('chat.sent, ref, splitting and typing', () => {
  const sentTxns = (mx: FakeMatrix) => mx.sentMessages().map((c) => c.path.split('/').at(-1));

  it('reports what send and ask post, with emit_sent on', async () => {
    const { bot, core } = await setup({ emit_sent: true });
    await bot.send({ text: 'Hello', ref: 'r1', correlation_id: 'cor_1' });
    await bot.ask({ text: 'Deploy?', correlation_id: 'cor_q', tap_only: true });
    expect(core.ofType('chat.sent').map((e) => [e.dedup_key, e.correlation_id, e.payload])).toEqual(
      [
        [
          `chat:sent:${ROOM}:$sent1`,
          'cor_1',
          {
            kind: 'message',
            text: 'Hello',
            message_id: '$sent1',
            chat_id: ROOM,
            options: null,
            tap_only: false,
            correlation_id: 'cor_1',
            ref: 'r1',
            reply_to: null,
            part: 1,
            parts: 1,
            date: expect.any(String) as string,
          },
        ],
        [
          `chat:sent:${ROOM}:$sent2`,
          'cor_q',
          expect.objectContaining({
            kind: 'question',
            text: 'Deploy?',
            options: ['Approve', 'Reject'],
            tap_only: true,
          }),
        ],
      ],
    );
    expect(core.state.get(STATE_PENDING)).toMatchObject({ $sent2: { tap_only: true } });
  });

  it('derives the transaction id from the ref, so the homeserver drops a repeat', async () => {
    const { bot, mx, core } = await setup();
    const first = await bot.send({ text: 'Hello', ref: 'r1' });
    await bot.send({ text: 'Hello', ref: 'r2' });
    await bot.send({ text: 'Hello' });
    const [t1, t2, t3] = sentTxns(mx);
    expect(t1).toMatch(/^oaref[0-9a-f]{32}p0$/);
    expect(t2).not.toBe(t1);
    expect(t3).not.toMatch(/^oaref/);

    // The process died after posting, before the ref reached the core: a restart forgets it.
    core.state.delete(STATE_REFS);
    const cfg = config();
    const restarted = new MatrixBot(cfg, mx.api(cfg), core, () => undefined);
    await restarted.init();
    expect(await restarted.send({ text: 'Hello', ref: 'r1' })).toEqual(first);
    expect(sentTxns(mx).at(-1)).toBe(t1);
    expect(mx.sentMessages()).toHaveLength(4); // the repeat reached the homeserver, which posted nothing
  });

  it('marks a failed send with a ref transient, one without not', async () => {
    const { bot, mx } = await setup();
    mx.failSends.push({ status: 502, posted: true }, { status: 502, posted: true });
    const withRef = await bot.send({ text: 'x', ref: 'r1' }).catch((e: unknown) => e);
    expect(isTransient(withRef)).toBe(true);
    const without = await bot.send({ text: 'x' }).catch((e: unknown) => e);
    expect(isTransient(without)).toBe(false);
    // The retry with the ref gets the event the failed attempt posted.
    expect(await bot.send({ text: 'x', ref: 'r1' })).toMatchObject({ message_id: '$sent1' });
  });

  it('uses ref-derived transaction ids for a question and its reactions', async () => {
    const { bot, mx, core } = await setup();
    const asked = await bot.ask({ text: 'Deploy?', ref: 'q1' });
    core.state.delete(STATE_REFS);
    const cfg = config();
    const restarted = new MatrixBot(cfg, mx.api(cfg), core, () => undefined);
    await restarted.init();
    expect(await restarted.ask({ text: 'Deploy?', ref: 'q1' })).toEqual(asked);
    const reactions = mx.of('PUT', `/rooms/${encodeURIComponent(ROOM)}/send/m.reaction/`);
    const txns = reactions.map((c) => c.path.split('/').at(-1));
    expect(txns.slice(0, 2)).toEqual(txns.slice(2));
    expect(new Set(mx.txns.values()).size).toBe(3); // one question, two reactions
  });

  it('splits plain text over the size limit, resuming after a failed part', async () => {
    const { bot, mx, core } = await setup({ emit_sent: true });
    // Two bytes per "é": each paragraph fits, two of them do not.
    const para = 'é'.repeat(MATRIX_TEXT_LIMIT / 2 - 10);
    const text = `${para}\n\n${para}\n\n${para}`;
    // The second part times out after the homeserver posted it.
    mx.failSends.push(undefined, { status: 504, posted: true });
    const err = await bot.send({ text, ref: 'long', reply_to: '$q' }).catch((e: unknown) => e);
    expect(isTransient(err)).toBe(true);
    const sent = await bot.send({ text, ref: 'long', reply_to: '$q' });
    expect(sent).toEqual({
      message_id: '$sent1',
      chat_id: ROOM,
      message_ids: ['$sent1', '$sent2', '$sent3'],
    });
    const calls = mx.sentMessages();
    expect(calls.map((c) => c.body?.body)).toEqual([para, para, para, para]);
    expect(sentTxns(mx)).toEqual([
      expect.stringMatching(/p0$/) as string,
      expect.stringMatching(/p1$/) as string,
      expect.stringMatching(/p1$/) as string,
      expect.stringMatching(/p2$/) as string,
    ]);
    expect(calls[0]?.body?.['m.relates_to']).toEqual({ 'm.in_reply_to': { event_id: '$q' } });
    expect(calls[3]?.body).not.toHaveProperty('m.relates_to');
    expect(
      core.ofType('chat.sent').map((e) => (e.payload as { part: number; parts: number }).part),
    ).toEqual([1, 2, 3]);
  });

  it('shows typing for five seconds, and clears it with the next message', async () => {
    const { bot, mx } = await setup();
    expect(await bot.typing({ chat_id: '#ops:example.org' })).toEqual({ chat_id: OTHER });
    await bot.typing({});
    await bot.send({ text: 'done' });
    await bot.send({ text: 'and again' });
    const typing = mx.of('PUT', '/rooms/').filter((c) => c.path.includes('/typing/'));
    expect(typing.map((c) => [decodeURIComponent(c.path), c.body])).toEqual([
      [`/rooms/${OTHER}/typing/${ME}`, { typing: true, timeout: 5000 }],
      [`/rooms/${ROOM}/typing/${ME}`, { typing: true, timeout: 5000 }],
      [`/rooms/${ROOM}/typing/${ME}`, { typing: false }],
    ]);
    await expect(bot.typing({ chat_id: '!evil:x' })).rejects.toThrow(/not the configured/);
  });
});

describe('review fixes', () => {
  const reactionsTo = (mx: FakeMatrix, eventId: string) =>
    [...mx.txns.entries()].filter(
      ([path, id]) => path.includes('/send/m.reaction/') && id !== eventId,
    ).length;

  it('measures the text as JSON against the event limit, escapes included', async () => {
    expect(MATRIX_TEXT_LIMIT).toBe(65_536 - 4096 - 256);
    const { bot, mx } = await setup();
    // The JSON string adds its two quotes.
    expect((await bot.send({ text: 'x'.repeat(MATRIX_TEXT_LIMIT - 2) })).message_ids).toHaveLength(
      1,
    );
    expect((await bot.send({ text: 'x'.repeat(MATRIX_TEXT_LIMIT - 1) })).message_ids).toHaveLength(
      2,
    );
    // A quote is two bytes as JSON.
    const quotes = (MATRIX_TEXT_LIMIT - 2) / 2;
    expect((await bot.send({ text: '"'.repeat(quotes) })).message_ids).toHaveLength(1);
    expect((await bot.send({ text: '"'.repeat(quotes + 1) })).message_ids).toHaveLength(2);
    // What went out as 32,001 to 61,182 bytes before is one message now.
    expect((await bot.send({ text: 'é'.repeat(25_000) })).message_ids).toHaveLength(1);
    for (const call of mx.sentMessages()) {
      expect(Buffer.byteLength(JSON.stringify(call.body))).toBeLessThan(65_536 - 4096);
    }
  });

  it('posts a rate-limited part again after the wait, without a ref too', async () => {
    const { bot, mx, sleeps } = await setup();
    const para = 'é'.repeat(MATRIX_TEXT_LIMIT / 2 - 10);
    mx.failSends.push(undefined, { status: 429, posted: false });
    const sent = await bot.send({ text: `${para}\n\n${para}\n\n${para}` });
    expect(sent.message_ids).toEqual(['$sent1', '$sent2', '$sent3']);
    expect(sleeps).toEqual([5000]);
  });

  it('holds an answer to a question until the chat.sent of the question is out', async () => {
    const { bot, core } = await setup({ emit_sent: true });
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
    const asking = bot.ask({ text: 'Deploy?', correlation_id: 'cor_1' });
    await vi.waitFor(() => {
      expect(core.state.get(STATE_PENDING)).toHaveProperty(['$sent1']);
    });
    const tapping = bot.handleEvent(ROOM, reaction('$sent1', '1️⃣'));
    await new Promise((resolve) => setTimeout(resolve, 20));
    release();
    await Promise.all([asking, tapping]);
    expect(core.events.map((e) => e.type)).toEqual(['chat.sent', 'chat.reply']);
  });

  it('adds the keycaps a crash left out when the question is asked again', async () => {
    const { bot, mx } = await setup();
    mx.failReactions = 2;
    const asked = await bot.ask({ text: 'Deploy?', ref: 'q1' });
    expect(reactionsTo(mx, asked.message_id as string)).toBe(0);
    expect(await bot.ask({ text: 'Deploy?', ref: 'q1' })).toEqual(asked);
    expect(reactionsTo(mx, asked.message_id as string)).toBe(2);
    // Once they are there, a repeat reuses their transaction ids: nothing new.
    await bot.ask({ text: 'Deploy?', ref: 'q1' });
    expect(reactionsTo(mx, asked.message_id as string)).toBe(2);
    expect(mx.sentMessages()).toHaveLength(1);
  });

  it('returns the first question for another one under its ref, posting nothing', async () => {
    const { bot, mx, core } = await setup({ emit_sent: true });
    const asked = await bot.ask({ text: 'Deploy?', ref: 'q1' });
    const events = core.events.length;
    expect(await bot.ask({ text: 'Publish?', ref: 'q1', options: ['Yes', 'No'] })).toEqual(asked);
    expect(mx.sentMessages()).toHaveLength(1);
    expect(core.events).toHaveLength(events);
  });
});

describe('answer and questions (#321)', () => {
  const miro = { id: '@miro:example.org', name: 'Miro P', username: '@miro:example.org' };

  it('answers an open question exactly as a reaction does, and confirms it in the room', async () => {
    const { bot, mx, core } = await setup();
    await bot.ask({ text: 'Deploy?', correlation_id: 'cor_1', options: ['Deploy now', 'Cancel'] });
    expect((await bot.questions({})).questions).toEqual([
      {
        message_id: '$sent1',
        chat_id: ROOM,
        text: 'Deploy?',
        options: ['Deploy now', 'Cancel'],
        tap_only: false,
        correlation_id: 'cor_1',
        asked_at: expect.any(String) as string,
      },
    ]);
    const out = await bot.answer({
      message_id: '$sent1',
      option: 'Deploy now',
      from: miro,
      answer_message_id: '$in99',
      ref: 'chat:run_1:call_1',
    });
    expect(out).toEqual({
      message_id: '$sent1',
      chat_id: ROOM,
      choice: 'Deploy now',
      approved: true,
      correlation_id: 'cor_1',
      from: miro,
    });
    expect(core.ofType('chat.reply')).toEqual([
      {
        type: 'chat.reply',
        correlation_id: 'cor_1',
        dedup_key: `chat:reply:${ROOM}:$sent1`,
        payload: {
          correlation_id: 'cor_1',
          approved: true,
          choice: 'Deploy now',
          text: 'Deploy now',
          from: miro,
          message_id: '$sent1',
          chat_id: ROOM,
          answer_message_id: '$in99',
          ref: 'chat:run_1:call_1',
        },
      },
    ]);
    expect(mx.sentMessages().at(-1)?.body).toEqual({
      msgtype: 'm.notice',
      body: "Recorded Miro P (@miro:example.org)'s answer: Deploy now",
      'm.relates_to': { 'm.in_reply_to': { event_id: '$sent1' } },
    });
    expect((await bot.questions({})).questions).toEqual([]);
    // A reaction afterwards does nothing; a repeat returns the first outcome and posts nothing.
    await bot.handleEvent(ROOM, reaction('$sent1', '2️⃣'));
    const posted = mx.sentMessages().length;
    expect(
      await bot.answer({
        message_id: '$sent1',
        option: 'Cancel',
        from: miro,
        ref: 'chat:run_1:call_1',
      }),
    ).toEqual(out);
    expect(core.ofType('chat.reply')).toHaveLength(1);
    expect(mx.sentMessages()).toHaveLength(posted);
  });

  it('refuses another room, tap_only, an approximate option and a user not in approvers', async () => {
    const { bot, core } = await setup({ approvers: ['@miro:example.org'] });
    await bot.ask({ text: 'Main?', correlation_id: 'cor_1' }); // $sent1 (+2 reactions)
    await bot.ask({ text: 'Tap?', tap_only: true }); // $sent4
    await bot.ask({ text: 'Side?', chat_id: '#ops:example.org' }); // $sent7, in OTHER
    const before = structuredClone(core.state.get(STATE_PENDING));
    const cases: [Parameters<typeof bot.answer>[0], RegExp][] = [
      [{ message_id: '$sent7', option: 'Approve', from: miro }, /not open in this chat/],
      [
        { message_id: '$sent1', option: 'Approve', from: miro, chat_id: '#ops:example.org' },
        /not open in this chat/,
      ],
      [{ message_id: '$sent4', option: 'Approve', from: miro }, /tap-only/],
      [{ message_id: '$sent1', option: '1', from: miro }, /not an option/],
      [{ message_id: '$sent1', option: '1️⃣', from: miro }, /not an option/],
      [{ message_id: '$sent1', option: 'approve', from: miro }, /not an option/],
      [
        { message_id: '$sent1', option: 'Approve', from: { ...miro, id: '@eve:example.org' } },
        /may not answer/,
      ],
      [{ message_id: '$nope', option: 'Approve', from: miro }, /not open in this chat/],
    ];
    for (const [args, why] of cases) {
      await expect(bot.answer(args)).rejects.toThrow(why);
    }
    expect(core.ofType('chat.reply')).toHaveLength(0);
    expect(core.state.get(STATE_PENDING)).toEqual(before);
    expect((await bot.questions({ chat_id: '#ops:example.org' })).questions).toEqual([
      expect.objectContaining({ message_id: '$sent7', chat_id: OTHER, text: 'Side?' }),
    ]);
  });

  it('lets exactly one of a reaction and an answer at the same moment win', async () => {
    const { bot, core } = await setup();
    await bot.ask({ text: 'Deploy?', correlation_id: 'cor_1' });
    const [, out] = await Promise.all([
      bot.handleEvent(ROOM, reaction('$sent1', '2️⃣')),
      bot.answer({ message_id: '$sent1', option: 'Approve', from: miro }).catch((e: unknown) => e),
    ]);
    expect(out).toBeInstanceOf(Error);
    expect(core.ofType('chat.reply').map((e) => e.payload)).toEqual([
      expect.objectContaining({ choice: 'Reject' }),
    ]);
  });

  it('finishes an answer a crash cut short when the next reaction comes', async () => {
    const { bot, core, mx } = await setup();
    await bot.ask({ text: 'Deploy?', correlation_id: 'cor_1' });
    const emit = core.emitEvent.bind(core);
    core.emitEvent = () => Promise.reject(new Error('core went away'));
    const err = await bot
      .answer({ message_id: '$sent1', option: 'Reject', from: miro, ref: 'r1' })
      .catch((e: unknown) => e);
    expect(isTransient(err)).toBe(true);
    core.emitEvent = emit;
    await bot.handleEvent(ROOM, reaction('$sent1', '1️⃣'));
    expect(core.ofType('chat.reply').map((e) => e.payload)).toEqual([
      expect.objectContaining({ choice: 'Reject', from: miro, ref: 'r1' }),
    ]);
    // The reaction also posted the confirmation the stop left out, and a repeat adds none.
    const notices = (): string[] =>
      mx
        .sentMessages()
        .map((m) => String((m.body as { body?: string } | undefined)?.body))
        .filter((b) => b.startsWith('Recorded'));
    expect(notices()).toEqual(["Recorded Miro P (@miro:example.org)'s answer: Reject"]);
    await bot.answer({ message_id: '$sent1', option: 'Reject', from: miro, ref: 'r1' });
    expect(notices()).toHaveLength(1);
  });
});
