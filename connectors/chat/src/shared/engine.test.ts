import { CoreApiError } from '@247-agent/connector-sdk';
import { describe, expect, it } from 'vitest';

import {
  ChatEngine,
  tapNotice,
  type ChatDriver,
  type ClosedQuestion,
  type EngineConfig,
  type IncomingMessage,
  type PostMessage,
  type PostQuestion,
} from './engine.js';
import { STATE_PENDING } from './state.js';
import { FakeCore } from './testing.js';

const FROM = { id: 'u:7', name: 'Miro', username: 'miro' };

function setup(config: Partial<EngineConfig> = {}, driver: Partial<ChatDriver> = {}) {
  const core = new FakeCore();
  const posts: PostMessage[] = [];
  const asked: PostQuestion[] = [];
  const closed: ClosedQuestion[] = [];
  const lines: string[] = [];
  let n = 0;
  const engine = new ChatEngine({
    config: {
      chat_id: 'c:1',
      allowed_chat_ids: ['c:2'],
      ask_options: ['Approve', 'Reject'],
      pending_limit: 200,
      emit_sent: false,
      ...config,
    },
    driver: {
      textLimit: 10,
      measure: (t) => t.length,
      maxOptions: 3,
      taps: true,
      numbered: true,
      idName: 'a test id (m:…)',
      messageId: (id) => (String(id).startsWith('m:') ? String(id) : undefined),
      post: (m) => {
        posts.push(m);
        return Promise.resolve(`m:${String(++n)}`);
      },
      postQuestion: (q) => {
        asked.push(q);
        return Promise.resolve(`m:${String(++n)}`);
      },
      typing: () => Promise.resolve(),
      closeQuestion: (q) => {
        closed.push(q);
        return Promise.resolve();
      },
      rateLimitMs: () => undefined,
      ...driver,
    },
    core,
    log: (l) => lines.push(l),
    sleep: () => Promise.resolve(),
  });
  return { core, posts, asked, closed, lines, engine };
}

function incoming(text: string, more: Partial<IncomingMessage> = {}): IncomingMessage {
  return {
    chat_id: 'c:1',
    message_id: 'm:900',
    text,
    from: FROM,
    date: '2026-01-01T00:00:00.000Z',
    reply_to: null,
    forwarded: false,
    ...more,
  };
}

describe('ids with a colon in them', () => {
  it('come back from a question as the service gave them', async () => {
    const { engine, core } = setup();
    const q = await engine.ask({ text: 'Go?', chat_id: 'c:2' });
    expect((await engine.questions({ chat_id: 'c:2' })).questions[0]?.message_id).toBe('m:1');
    await engine.message(incoming('approve', { chat_id: 'c:2', reply_to: q.message_id }));
    expect(core.ofType('chat.reply')[0]).toMatchObject({
      dedup_key: 'chat:reply:c:2:m:1',
      payload: { message_id: 'm:1', chat_id: 'c:2', choice: 'Approve' },
    });
  });
});

describe('what the driver is given', () => {
  it('gets one idempotency key per part, the same on a repeat, and quotes with the first', async () => {
    const { engine, posts } = setup();
    await engine.send({ text: 'aaaa bbbb cccc', ref: 'r', reply_to: 'm:5' });
    expect(posts.map((p) => [p.idempotency_key, p.reply_to])).toEqual([
      ['r#0', 'm:5'],
      ['r#1', undefined],
    ]);
    await engine.send({ text: 'x' });
    expect(posts[2]?.idempotency_key).toBeUndefined();
  });

  it('refuses a foreign reply_to, too many options, and tap_only without taps, posting nothing', async () => {
    const { engine, posts, asked } = setup({}, { taps: false });
    await expect(engine.send({ text: 'x', reply_to: 7 })).rejects.toThrow('a test id (m:…)');
    await expect(engine.ask({ text: 'x', options: ['a', 'b', 'c', 'd'] })).rejects.toThrow(
      /at most 3/,
    );
    await expect(engine.ask({ text: 'x', tap_only: true })).rejects.toThrow(/tap_only/);
    expect([posts, asked]).toEqual([[], []]);
  });
});

describe('answers', () => {
  it('take a tap without a message id by its nonce, and only in its own chat', async () => {
    const { engine, asked, closed } = setup();
    await engine.ask({ text: 'Go?' });
    const nonce = asked[0]?.nonce ?? '';
    const tap = { nonce, index: 1, from: FROM };
    expect(await engine.tap({ ...tap, chat_id: 'c:2' })).toEqual({ status: 'closed' });
    expect(await engine.tap({ ...tap, chat_id: 'c:9' })).toEqual({ status: 'ignored' });
    expect(await engine.tap({ ...tap, chat_id: 'c:1' })).toEqual({
      status: 'recorded',
      choice: 'Reject',
    });
    expect(closed).toMatchObject([{ message_id: 'm:1', text: 'Go?', choice: 'Reject' }]);
    expect(await engine.tap({ ...tap, chat_id: 'c:1' })).toEqual({ status: 'closed' });
  });

  it('match the buttons of the first post when an ask with a ref is made again', async () => {
    const { engine, asked } = setup(
      {},
      {
        postQuestion: (q) => {
          asked.push(q);
          // The first post got through, but its answer was lost.
          return asked.length === 1
            ? Promise.reject(new Error('connection reset'))
            : Promise.resolve('m:1');
        },
      },
    );
    await expect(engine.ask({ text: 'Go?', ref: 'r1' })).rejects.toThrow('connection reset');
    await engine.ask({ text: 'Go?', ref: 'r1' });
    await engine.ask({ text: 'Go?', ref: 'r2' });
    const [first, again, other] = asked.map((q) => q.nonce);
    expect(again).toBe(first);
    expect(other).not.toBe(first);
  });

  it('come after a question that waited out a rate limit', async () => {
    let tries = 0;
    const { engine } = setup(
      {},
      {
        postQuestion: () =>
          ++tries === 1 ? Promise.reject(new Error('429')) : Promise.resolve('m:1'),
        rateLimitMs: () => 1,
      },
    );
    expect(await engine.ask({ text: 'Go?' })).toMatchObject({ message_id: 'm:1' });
    expect(tries).toBe(2);
  });

  it('are not relayed as a message when the service hands them in again', async () => {
    const { engine, core } = setup();
    await engine.ask({ text: 'Go?' });
    const answer = incoming('Approve', { reply_to: 'm:1' });
    await engine.message(answer);
    await engine.message(answer);
    expect(core.ofType('chat.reply')).toHaveLength(1);
    expect(core.ofType('chat.message')).toEqual([]);
  });

  it('take a number where the options are numbered', async () => {
    const { engine, core } = setup();
    await engine.ask({ text: 'Go?' });
    await engine.message(incoming('2', { reply_to: 'm:1' }));
    expect(core.ofType('chat.reply')[0]?.payload).toMatchObject({ choice: 'Reject', text: '2' });
  });

  it('leave the question open for a user who is not an approver', async () => {
    const { engine, asked, core } = setup({ approvers: ['boss'] });
    await engine.ask({ text: 'Go?' });
    const tap = { chat_id: 'c:1', nonce: asked[0]?.nonce ?? '', index: 0 };
    const refused = await engine.tap({ ...tap, from: FROM });
    expect(tapNotice(refused)).toBe('You may not answer this question.');
    expect(core.ofType('chat.reply')).toEqual([]);
    expect(await engine.tap({ ...tap, from: { ...FROM, id: 'boss' } })).toMatchObject({
      status: 'recorded',
    });
  });
});

describe('a question posted to several chats', () => {
  /** Two connectors on one core, as the daemon runs them, each with its own state. */
  async function two() {
    const a = setup();
    const b = setup();
    b.core.emitEvent = (e) => a.core.emitEvent(e);
    await a.engine.ask({ text: 'Go?', question_id: 'q1', correlation_id: 'cor' });
    await b.engine.ask({ text: 'Go?', question_id: 'q1', correlation_id: 'cor' });
    const tap = (s: typeof a, index: number) =>
      s.engine.tap({ chat_id: 'c:1', nonce: s.asked[0]?.nonce ?? '', index, from: FROM });
    return { a, b, tap };
  }

  it('is answered once: the later answer changes nothing and says so', async () => {
    const { a, b, tap } = await two();
    expect(await tap(a, 0)).toEqual({ status: 'recorded', choice: 'Approve' });
    const late = await tap(b, 1);
    expect(late).toEqual({ status: 'closed' });
    expect(tapNotice(late)).toMatch(/already been answered/);
    expect(b.closed).toMatchObject([{ choice: null }]);
    expect(a.core.ofType('chat.reply')).toHaveLength(1);
    expect(a.core.ofType('chat.reply')[0]).toMatchObject({
      dedup_key: 'chat:reply:question:q1',
      payload: { question_id: 'q1', approved: true },
    });
  });

  it('is closed in the other chat, once, with a word on why', async () => {
    const { b, tap } = await two();
    expect(await b.engine.close({ question_id: 'q1', text: 'Answered on slack: Approve' })).toEqual(
      {
        closed: 1,
      },
    );
    expect(b.posts).toMatchObject([{ reply_to: 'm:1', text: 'Answered on slack: Approve' }]);
    expect(b.closed).toMatchObject([{ message_id: 'm:1', choice: null }]);
    expect(b.core.state.get(STATE_PENDING)).toEqual({});
    expect(await b.engine.close({ question_id: 'q1', text: 'again' })).toEqual({ closed: 0 });
    expect(b.posts).toHaveLength(1);
    expect(await tap(b, 0)).toEqual({ status: 'closed' });
  });
});

describe('message', () => {
  it('throws when the core cannot take it, so the receive loop hands it in again', async () => {
    const { engine, core } = setup();
    core.emitEvent = () => Promise.reject(new CoreApiError(503, 'down'));
    await expect(engine.message(incoming('hi'))).rejects.toThrow('down');
  });
});

describe('an answer that is not the first', () => {
  const other = (core: FakeCore, choice: string) =>
    core.emitEvent({
      type: 'chat.reply',
      dedup_key: 'chat:reply:question:q1',
      payload: { chat_id: '9', message_id: 5, choice, from: { id: 1 }, question_id: 'q1' },
    });

  it('given in words closes the question without a choice and tells the person', async () => {
    const { engine, core, closed, posts } = setup({}, { textLimit: 100 });
    const q = await engine.ask({ text: 'Go?', question_id: 'q1' });
    await other(core, 'Reject');
    await engine.message(incoming('approve', { reply_to: q.message_id }));
    expect(closed).toMatchObject([{ choice: null }]);
    expect(posts.at(-1)).toMatchObject({
      reply_to: 'm:900',
      text: 'This question has already been answered.',
    });
    expect(core.ofType('chat.message')).toEqual([]);
  });

  it('given by the op is refused, again on a repeat, and the question is closed', async () => {
    const { engine, core, closed } = setup();
    const q = await engine.ask({ text: 'Go?', question_id: 'q1' });
    await other(core, 'Reject');
    const answer = () =>
      engine.answer({ message_id: q.message_id, option: 'Approve', from: FROM, ref: 'r' });
    await expect(answer()).rejects.toThrow('already answered');
    await expect(answer()).rejects.toThrow('was answered');
    expect(closed).toMatchObject([{ choice: null }]);
    expect((await engine.questions({})).questions).toEqual([]);
  });

  it('is still recorded when only storing it failed the first time', async () => {
    const { engine, core, asked } = setup();
    await engine.ask({ text: 'Go?', question_id: 'q1' });
    const tap = (index: number, from = FROM) =>
      engine.tap({ chat_id: 'c:1', nonce: asked[0]?.nonce ?? '', index, from });
    const put = core.putState.bind(core);
    core.putState = () => Promise.reject(new Error('core restarting'));
    await expect(tap(0)).rejects.toThrow('core restarting');
    // Another person's tap in between lost to the answer that is already in.
    await expect(tap(1, { ...FROM, id: 'u:8' })).rejects.toThrow('core restarting');
    core.putState = put;
    expect(await tap(0)).toEqual({ status: 'recorded', choice: 'Approve' });
    expect(core.ofType('chat.reply')).toHaveLength(1);
  });
});

it('takes an answer in words that is delivered twice at once only once', async () => {
  const { engine, core } = setup();
  const q = await engine.ask({ text: 'Go?' });
  const answer = incoming('approve', { reply_to: q.message_id });
  await Promise.all([engine.message(answer), engine.message(answer)]);
  expect(core.events.map((e) => e.type)).toEqual(['chat.reply']);
});
