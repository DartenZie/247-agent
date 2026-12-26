import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { isTransient } from '@247-agent/connector-sdk';

import { FakeCore } from '../shared/testing.js';
import { findAccount, STATE_CURSOR, type SignalBot } from './signal-bot.js';
import { createSignalApi } from './signal.js';
import {
  ACI,
  EVE,
  FakeSignalCli,
  GROUP_ID,
  MIRO,
  MIRO_NUMBER,
  NUMBER,
  reaction,
  rig,
  text,
} from './test-helpers.js';

let cli: FakeSignalCli;
const running: { bot: SignalBot; done: Promise<void> }[] = [];

/** Starts the loop and waits until it reads the stream. */
async function start(bot: SignalBot): Promise<void> {
  const before = cli.connections.length;
  running.push({ bot, done: bot.start() });
  await vi.waitFor(() => {
    expect(cli.connections.length).toBeGreaterThan(before);
  });
}

async function stopAll(): Promise<void> {
  for (const { bot, done } of running.splice(0)) {
    bot.stop();
    await done;
  }
}

beforeEach(async () => {
  cli = new FakeSignalCli();
  await cli.listen();
});

afterEach(async () => {
  await stopAll();
  await cli.close();
});

const api = (account = NUMBER) => createSignalApi({ url: cli.url, account, timeoutMs: 1000 });

describe('findAccount', () => {
  it('finds the account by number and by account id', async () => {
    expect(await findAccount(api(), NUMBER)).toEqual({ aci: ACI, number: NUMBER });
    expect(await findAccount(api(ACI), ACI)).toEqual({ aci: ACI, number: NUMBER });
  });

  it('explains an unknown account, a single-account daemon and an old signal-cli', async () => {
    await expect(findAccount(api(), '+420600000009')).rejects.toThrow(/no account \+420600000009/);
    cli.respondOnce('listAccounts', () => ({
      error: { code: -32601, message: 'Method not implemented' },
    }));
    await expect(findAccount(api(), NUMBER)).rejects.toThrow(/start its daemon without -a/);
    cli.respondOnce('listAccounts', () => [{ number: NUMBER }]);
    await expect(findAccount(api(), NUMBER)).rejects.toThrow(/0\.14\.9 or later/);
  });

  it('says why the daemon refuses its host name', async () => {
    // fetch repeats a request answered 421 once, on a new connection.
    cli.respondOnce('listAccounts', () => ({ status: 421 }));
    cli.respondOnce('listAccounts', () => ({ status: 421 }));
    await expect(findAccount(api(), NUMBER)).rejects.toThrow(/HTTP 421: it answers only/);
  });
});

describe('send', () => {
  it('posts to a person and quotes by timestamp and author', async () => {
    const { bot } = rig(cli);
    const sent = await bot.send({ text: 'hi', reply_to: `5:${MIRO}` });
    expect(sent.message_id).toBe(`1700000000001:${ACI}`);
    expect(cli.of('send')[0]?.params).toEqual({
      account: NUMBER,
      recipient: [MIRO],
      message: 'hi',
      quoteTimestamp: 5,
      quoteAuthor: MIRO,
    });
  });

  it('posts to a group, with HTML as style ranges and Markdown as typed', async () => {
    const { bot } = rig(cli, { chat_id: `group:${GROUP_ID}` });
    await bot.send({ text: 'a <b>b</b>', parse_mode: 'HTML' });
    await bot.send({ text: '*b*', parse_mode: 'Markdown' });
    expect(cli.of('send').map((c) => c.params)).toEqual([
      { account: NUMBER, groupId: GROUP_ID, message: 'a b', textStyle: ['2:1:BOLD'] },
      { account: NUMBER, groupId: GROUP_ID, message: '*b*' },
    ]);
  });

  it('splits at 2000 bytes, only the first part quoting', async () => {
    const { bot } = rig(cli);
    const line = 'ž'.repeat(900);
    const sent = await bot.send({ text: `${line}\n${line}`, reply_to: `5:${MIRO}` });
    expect(sent.message_ids).toHaveLength(2);
    expect(cli.of('send').map((c) => [c.params.message, c.params.quoteTimestamp])).toEqual([
      [line, 5],
      [line, undefined],
    ]);
  });

  it("refuses another service's message id", async () => {
    const { bot } = rig(cli);
    await expect(bot.send({ text: 'x', reply_to: 42 })).rejects.toThrow(/a Signal message id/);
    expect(cli.calls).toEqual([]);
  });

  it('logs the members of a group it did not reach', async () => {
    const { bot, logs } = rig(cli);
    cli.respondOnce('send', () => ({
      timestamp: 9,
      results: [{ type: 'SUCCESS' }, { type: 'UNREGISTERED_FAILURE' }],
    }));
    await bot.send({ text: 'x' });
    expect(logs.join()).toMatch(/did not reach 1 recipient\(s\): UNREGISTERED_FAILURE/);
  });

  it('waits out a rate limit and posts again', async () => {
    const { bot, waits } = rig(cli);
    cli.respondOnce('send', () => ({
      error: {
        code: -5,
        message: 'Failed to send message due to rate limiting',
        data: { response: { results: [{ type: 'RATE_LIMIT_FAILURE', retryAfterSeconds: 7 }] } },
      },
    }));
    await bot.send({ text: 'x' });
    expect(waits).toEqual([7000]);
    expect(cli.of('send')).toHaveLength(2);
  });

  it('tells how to lift a limit with a captcha', async () => {
    const { bot } = rig(cli);
    cli.respondOnce('send', () => ({
      error: {
        code: -5,
        message: 'limited',
        data: { response: { results: [{ token: 'chal-1', retryAfterSeconds: 86_400 }] } },
      },
    }));
    const err = await bot.send({ text: 'x' }).catch((e: unknown) => e);
    expect(String(err)).toMatch(/submitRateLimitChallenge --challenge chal-1/);
    expect(isTransient(err)).toBe(true);
  });

  it.each([
    [{ error: { code: -1, message: 'Failed to send message' } }, false],
    [{ error: { code: -4, message: 'untrusted' } }, false],
    [{ error: { code: -32603, message: 'boom' } }, false],
    [{ status: 500 }, false],
    [{ status: 503 }, true],
  ])('fails on %j, transient: %s', async (answer, transient) => {
    const { bot } = rig(cli);
    cli.respondOnce('send', () => answer);
    const err = await bot.send({ text: 'x' }).catch((e: unknown) => e);
    expect(String(err)).toMatch(/signal-cli send:/);
    expect(isTransient(err)).toBe(transient);
  });

  it('is transient while signal-cli is down', async () => {
    const gone = new FakeSignalCli();
    await gone.listen();
    await gone.close();
    const { bot } = rig(gone);
    const err = await bot.send({ text: 'x' }).catch((e: unknown) => e);
    expect(isTransient(err)).toBe(true);
  });
});

it('shows the typing indicator', async () => {
  const { bot } = rig(cli);
  await bot.typing({});
  expect(cli.of('sendTyping')[0]?.params).toEqual({ account: NUMBER, recipient: [MIRO] });
});

describe('ask', () => {
  it('lists keycaps, takes a reaction as the answer and marks the question', async () => {
    const { bot, core } = rig(cli);
    await start(bot);
    const q = await bot.ask({ text: 'Go?', correlation_id: 'cor_1', tap_only: true });
    expect(cli.of('send')[0]?.params.message).toBe('Go?\n\n1️⃣ Approve\n2️⃣ Reject');
    cli.envelope(reaction('2️⃣', String(q.message_id)));
    await vi.waitFor(() => {
      expect(cli.of('sendReaction')).toHaveLength(1);
    });
    expect(core.ofType('chat.reply')[0]?.payload).toMatchObject({
      correlation_id: 'cor_1',
      choice: 'Reject',
      approved: false,
      from: { id: MIRO },
      message_id: q.message_id,
      answer_message_id: null,
    });
    expect(cli.of('sendReaction')[0]?.params).toEqual({
      account: NUMBER,
      recipient: [MIRO],
      emoji: '✅',
      targetAuthor: ACI,
      targetTimestamp: 1_700_000_000_001,
    });
    // The question is closed: another reaction changes nothing.
    cli.envelope(reaction('1️⃣', String(q.message_id)));
    cli.envelope(text('after'));
    await vi.waitFor(() => {
      expect(core.ofType('chat.message')).toHaveLength(1);
    });
    expect(core.ofType('chat.reply')).toHaveLength(1);
  });

  it.each(['1', 'approve'])('takes the quoted reply %j', async (answer) => {
    const { bot, core } = rig(cli);
    await start(bot);
    const q = await bot.ask({ text: 'Go?' });
    cli.envelope(text(answer, { quote: String(q.message_id) }));
    await vi.waitFor(() => {
      expect(core.ofType('chat.reply')[0]?.payload).toMatchObject({ choice: 'Approve' });
    });
    expect(core.ofType('chat.message')).toEqual([]);
  });

  it('takes answers of approvers only', async () => {
    const { bot, core, logs } = rig(cli, {
      chat_id: `group:${GROUP_ID}`,
      approvers: [MIRO],
    });
    await start(bot);
    const q = await bot.ask({ text: 'Go?' });
    cli.envelope(reaction('1️⃣', String(q.message_id), { from: EVE, group: GROUP_ID }));
    cli.envelope(reaction('2️⃣', String(q.message_id), { from: MIRO, group: GROUP_ID }));
    await vi.waitFor(() => {
      expect(core.ofType('chat.reply')).toHaveLength(1);
    });
    expect(core.ofType('chat.reply')[0]?.payload).toMatchObject({ choice: 'Reject' });
    expect(logs.join()).toMatch(new RegExp(`from user ${EVE} \\(not in approvers\\)`));
  });
});

describe('the event stream', () => {
  it('relays messages in order and ignores other chats', async () => {
    const { bot, core, logs } = rig(cli);
    await start(bot);
    cli.envelope(text('one'));
    cli.envelope(text('no', { from: EVE }));
    cli.envelope(text('no', { group: GROUP_ID }));
    cli.envelope(text('two'));
    await vi.waitFor(() => {
      expect(core.events.map((e) => (e.payload as { text: string }).text)).toEqual(['one', 'two']);
    });
    expect(core.events[0]?.payload).toMatchObject({ chat_id: MIRO, from: { id: MIRO } });
    expect(logs.join('\n')).toMatch(new RegExp(`ignoring message from chat ${EVE}`));
  });

  it('knows a person configured by number', async () => {
    const { bot, core } = rig(cli, { chat_id: MIRO_NUMBER });
    await start(bot);
    cli.envelope(text('hi', { number: MIRO_NUMBER }));
    await vi.waitFor(() => {
      expect(core.events[0]?.payload).toMatchObject({ chat_id: MIRO_NUMBER, from: { id: MIRO } });
    });
  });

  it('resumes after the last event, in the process and after a restart', async () => {
    const { bot, core, again } = rig(cli);
    await start(bot);
    cli.envelope(text('one'));
    await vi.waitFor(() => {
      expect(core.state.get(STATE_CURSOR)).toMatchObject({ last_event: 'run-1' });
    });
    cli.drop();
    cli.envelope(text('two'));
    await vi.waitFor(() => {
      expect(core.events).toHaveLength(2);
    });
    await stopAll();
    cli.envelope(text('three'));
    await start(again());
    await vi.waitFor(() => {
      expect(core.events).toHaveLength(3);
    });
    expect(cli.connections).toEqual(['0', 'run-1', 'run-2']);
  });

  it.each([
    ['none', []],
    ['all', ['old']],
  ])('handles the backlog of the first start with initial: %s', async (initial, texts) => {
    const { bot, core } = rig(cli, { initial });
    cli.envelope({ ...text('old'), serverReceivedTimestamp: Date.now() - 60_000 });
    await start(bot);
    cli.envelope(text('new'));
    await vi.waitFor(() => {
      expect(core.events.map((e) => (e.payload as { text: string }).text)).toEqual([
        ...texts,
        'new',
      ]);
    });
  });

  it('holds a message while the core is unreachable', async () => {
    const core = new FakeCore();
    const { bot } = rig(cli, {}, { core });
    await start(bot);
    let down = 5;
    const emit = core.emitEvent.bind(core);
    core.emitEvent = (input) =>
      down-- > 0
        ? Promise.reject(Object.assign(new Error('no core'), { code: 'ECONNREFUSED' }))
        : emit(input);
    cli.envelope(text('one'));
    cli.envelope(text('two'));
    await vi.waitFor(() => {
      expect(core.events.map((e) => (e.payload as { text: string }).text)).toEqual(['one', 'two']);
    });
  });

  it('gives a silent connection up and connects again', async () => {
    const { bot, logs } = rig(cli, {}, { idleMs: 50 });
    await start(bot);
    await vi.waitFor(() => {
      expect(cli.connections.length).toBeGreaterThan(1);
    });
    expect(logs.join()).toMatch(/nothing received for 0.05s; reconnecting in 1s/);
  });

  it('logs a message signal-cli could not decrypt, and a bad event', async () => {
    const { bot, core, logs } = rig(cli);
    await start(bot);
    cli.receive({
      account: NUMBER,
      exception: { type: 'UntrustedIdentityException', message: 'untrusted' },
      envelope: { sourceUuid: MIRO, timestamp: Date.now() },
    });
    cli.receive(null);
    cli.envelope(text('one'));
    await vi.waitFor(() => {
      expect(core.events).toHaveLength(1);
    });
    expect(logs.join()).toContain(`could not read a message from ${MIRO}: UntrustedIdentity`);
  });
});
