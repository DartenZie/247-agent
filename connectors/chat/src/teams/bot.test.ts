import { CoreApiError } from '@247-agent/connector-sdk';
import { afterEach, describe, expect, it } from 'vitest';

import type { Server } from 'node:http';

import { listen } from '../shared/http.js';
import type { FakeCore } from '../shared/testing.js';
import { TeamsError } from './api.js';
import { TEXT_LIMIT } from './bot.js';
import { messageBytes } from './format.js';
import { CARD_LIMIT, STATE_CARDS, STATE_CHATS } from './memory.js';
import {
  ACCESS_TOKEN,
  activity,
  APP_ID,
  cardOf,
  CHANNEL_ID,
  channelActivity,
  CHAT,
  GROUP,
  json,
  jwt,
  SECRET,
  SERVICE,
  setup,
  tap,
  TENANT,
  USER,
} from './test-helpers.js';

const caught = async (run: Promise<unknown>): Promise<unknown> => run.catch((e: unknown) => e);
const payloads = (core: FakeCore, type: string) =>
  core.ofType(type).map((e) => e.payload as Record<string, unknown>);
/** Lets what goes on after an answer (the buttons) finish. */
const settled = () => new Promise((resolve) => setTimeout(resolve, 5));

describe('send', () => {
  it('works before anyone wrote, over the default service URL', async () => {
    const { bot, teams } = setup();
    const sent = await bot.send({ text: 'hi' });
    expect(sent).toEqual({ message_id: '1000', chat_id: CHAT, message_ids: ['1000'] });
    expect(teams.calls[0]).toEqual({
      method: 'POST',
      url: 'https://smba.trafficmanager.net/teams/v3/conversations/a%3A1personal/activities',
      path: `${CHAT}/activities`,
      auth: `Bearer ${ACCESS_TOKEN}`,
      body: { type: 'message', text: 'hi', textFormat: 'plain' },
    });
    expect(Object.fromEntries(teams.tokenBodies[0] ?? [])).toEqual({
      grant_type: 'client_credentials',
      client_id: APP_ID,
      client_secret: SECRET,
      scope: 'https://api.botframework.com/.default',
    });
  });

  it("goes where the chat's activities came from, also after a restart", async () => {
    const first = setup();
    await first.deliver(activity());
    const second = setup({}, first.core);
    await second.bot.send({ text: 'hi' });
    expect(second.teams.calls[0]?.url).toBe(`${SERVICE}v3/conversations/a%3A1personal/activities`);
  });

  it('never trusts a service URL from state that is off the known hosts', async () => {
    const { bot, core, teams } = setup();
    core.state.set(STATE_CHATS, {
      [CHAT]: { service_url: 'https://evil.example', thread_id: null },
    });
    await bot.send({ text: 'hi' });
    expect(teams.calls[0]?.url).toMatch(/^https:\/\/smba\.trafficmanager\.net\/teams\//);
  });

  it('quotes in a chat', async () => {
    const { bot, teams } = setup();
    await bot.send({ text: 'a*b', reply_to: 1700 });
    expect(teams.calls[0]?.body).toEqual({
      type: 'message',
      text: '<quoted messageId="1700"/> a&#42;b',
      entities: [{ type: 'quotedReply', quotedReply: { messageId: '1700' } }],
    });
  });

  it('answers in the thread in a channel, and its id round-trips', async () => {
    const { bot, teams } = setup({ chat_id: CHANNEL_ID });
    const first = await bot.send({ text: 'a', reply_to: '1700' });
    expect(first.message_id).toBe('1700;1000');
    await bot.send({ text: 'b', reply_to: first.message_id });
    expect(teams.calls.map((c) => c.path)).toEqual([
      `${CHANNEL_ID}/replyChains/1700`,
      `${CHANNEL_ID}/replyChains/1700`,
    ]);
    expect(teams.calls[0]?.body).toEqual({ type: 'message', text: 'a', textFormat: 'plain' });
  });

  it("answers in a personal chat's thread by the chat's other id", async () => {
    const { bot, teams, deliver, core } = setup();
    await deliver(
      activity({
        id: '1702',
        channelData: {
          tenant: { id: TENANT },
          chat: { id: '19:u_b@unq.gbl.spaces' },
          replyChain: { id: '1700' },
        },
      }),
    );
    const [msg] = payloads(core, 'chat.message');
    expect(msg).toMatchObject({ chat_id: CHAT, message_id: '1700;1702', reply_to: '1700' });
    await bot.send({ text: 'x', reply_to: '1700;1702' });
    expect(teams.calls[0]?.path).toBe('19:u_b@unq.gbl.spaces/replyChains/1700');
  });

  it('refuses the id of another service', async () => {
    const { bot, teams } = setup();
    for (const bad of ['$evt:example.org', 'a b', '1;2;3', '"/>', '../x', '']) {
      await expect(bot.send({ text: 'x', reply_to: bad })).rejects.toThrow(/Teams message id/);
    }
    expect(teams.calls).toHaveLength(0);
  });

  it('splits a long text by what it takes up on the wire', async () => {
    const { bot, teams } = setup();
    const { message_ids } = await bot.send({
      text: `${'a'.repeat(20_000)}\n\n${'*'.repeat(9000)}`,
    });
    expect(message_ids).toHaveLength(3);
    for (const c of teams.calls) {
      expect(messageBytes(String(c.body.text))).toBeLessThanOrEqual(TEXT_LIMIT);
    }
  });

  it('shows typing', async () => {
    const { bot, teams } = setup();
    await bot.typing({});
    expect(teams.calls[0]).toMatchObject({ path: `${CHAT}/activities`, body: { type: 'typing' } });
  });
});

describe('errors', () => {
  it('waits as long as a 429 asks', async () => {
    const { bot, teams, sleeps } = setup();
    teams.next.push(json({}, 429, { 'retry-after': '3' }), json({}, 429));
    await bot.send({ text: 'x' });
    expect(sleeps).toEqual([3000, 2000]);
    expect(teams.calls).toHaveLength(3);
  });

  it.each([
    [412, true],
    [429, true],
    [503, true],
    [400, false],
    [403, false],
    [413, false],
    [502, false],
    [504, false],
  ])('a post that got a %i is transient: %s', async (status, transient) => {
    const { bot, teams } = setup();
    teams.next.push(
      json({ error: { code: 'Code', message: `m ${SECRET} ${ACCESS_TOKEN}` } }, status, {
        'retry-after': '600',
      }),
    );
    const err = (await caught(bot.send({ text: 'x' }))) as TeamsError;
    expect(err).toBeInstanceOf(TeamsError);
    expect(err.message).toBe(`post: Code: m <redacted> <redacted> (${String(status)})`);
    expect(err.transient).toBe(transient);
  });

  it('a post that timed out is final, a refused connection is not', async () => {
    const { bot, teams } = setup();
    teams.next.push(new DOMException('timed out', 'TimeoutError'));
    expect(((await caught(bot.send({ text: 'x' }))) as TeamsError).transient).toBe(false);
    teams.next.push(
      new TypeError('fetch failed', {
        cause: Object.assign(new Error('refused'), { code: 'ECONNREFUSED' }),
      }),
    );
    expect(((await caught(bot.send({ text: 'x' }))) as TeamsError).transient).toBe(true);
  });

  it('renews the access token before it expires, and once after a 401', async () => {
    const { bot, teams, clock } = setup();
    await bot.send({ text: 'x' });
    await bot.send({ text: 'x' });
    expect(teams.tokenBodies).toHaveLength(1);
    clock.now += 56 * 60_000;
    await bot.send({ text: 'x' });
    expect(teams.calls.at(-1)?.auth).toBe('Bearer access-token-2');
    teams.next.push(json({}, 401));
    await bot.send({ text: 'x' });
    expect(teams.calls.at(-1)?.auth).toBe('Bearer access-token-3');
    teams.next.push(json({}, 401), json({}, 401));
    await expect(bot.send({ text: 'x' })).rejects.toThrow('request failed (401)');
  });

  it('says why Entra refused the credentials, without the secret', async () => {
    const { api, teams } = setup();
    teams.tokenResponse = () =>
      json(
        {
          error: 'invalid_client',
          error_description: `AADSTS7000215: Invalid client secret ${SECRET}.\r\nTrace ID: 1`,
        },
        401,
      );
    const err = (await caught(api.accessToken())) as TeamsError;
    expect(err.message).toBe('sign-in: AADSTS7000215: Invalid client secret <redacted>. (401)');
    expect(err.transient).toBe(false);
    teams.tokenResponse = () => new Response('<html>', { status: 502 });
    expect(((await caught(api.accessToken())) as TeamsError).transient).toBe(true);
  });
});

describe('messages', () => {
  it('relays one with the Entra object id of its sender', async () => {
    const { deliver, core } = setup();
    await deliver(activity());
    await deliver(activity());
    expect(core.ofType('chat.message')).toHaveLength(1);
    expect(payloads(core, 'chat.message')[0]).toEqual({
      text: 'hello',
      from: { id: USER, name: 'Miro P', username: null },
      message_id: '1700000000001',
      chat_id: CHAT,
      date: '2026-01-01T00:00:00.123Z',
      reply_to: null,
      reply_to_question: null,
      forwarded: false,
    });
  });

  it("drops the bot's own mention and keeps the others as names", async () => {
    const { deliver, core } = setup({ chat_id: CHANNEL_ID });
    await deliver(
      channelActivity('1700000000001', {
        text: '<at>Ops</at>&nbsp;ask <at>Jane Smith</at> about it\r\n',
        entities: [
          { type: 'mention', text: '<at>Ops</at>', mentioned: { id: `28:${APP_ID}`, name: 'Ops' } },
          {
            type: 'mention',
            text: '<at>Jane Smith</at>',
            mentioned: { id: '29:jane', name: 'Jane Smith' },
          },
          { type: 'clientInfo' },
        ],
      }),
    );
    expect(payloads(core, 'chat.message')[0]).toMatchObject({
      text: 'ask Jane Smith about it',
      chat_id: CHANNEL_ID,
      message_id: '1700000000001',
      reply_to: null,
    });
  });

  it('reports the root of a thread, or the quoted message', async () => {
    const { deliver, core } = setup({ chat_id: CHANNEL_ID, allowed_chat_ids: [CHAT] });
    await deliver(channelActivity('1700', { id: '1701', replyToId: '3UP4UTkzUk1zzeyW' }));
    await deliver(
      activity({
        id: '1800',
        text: '<quoted messageId="1799"/> yes',
        entities: [{ type: 'quotedReply', quotedReply: { messageId: '1799' } }],
        channelData: { tenant: { id: TENANT }, replyChain: { id: '1800' } },
      }),
    );
    expect(payloads(core, 'chat.message')).toMatchObject([
      { message_id: '1700;1701', reply_to: '1700' },
      { message_id: '1800', reply_to: '1799', text: 'yes' },
    ]);
  });

  it.each([
    ['its own message', { from: { id: `28:${APP_ID}`, name: 'Ops' } }],
    ['another bot', { from: { id: '29:x', role: 'bot' } }],
    ['an edit', { type: 'messageUpdate' }],
    ['a join', { type: 'conversationUpdate', membersAdded: [{ id: '29:x' }] }],
    ['a reaction', { type: 'messageReaction' }],
    ['an attachment alone', { text: undefined, attachments: [{}] }],
    ['a mention alone', { text: ' &nbsp; ' }],
  ])('ignores %s', async (_what, change) => {
    const { deliver, core } = setup();
    expect(await deliver(activity(change))).toEqual({ status: 200 });
    expect(core.events).toHaveLength(0);
  });

  it('names a chat it ignores, also when the app is added to it', async () => {
    const { deliver, core, lines } = setup();
    const conversation = { id: GROUP, tenantId: TENANT };
    await deliver(activity({ type: 'installationUpdate', action: 'add', conversation }));
    await deliver(activity({ conversation }));
    expect(core.events).toHaveLength(0);
    expect(core.state.size).toBe(0);
    expect(lines).toEqual([expect.stringContaining(GROUP)]);
  });

  it('refuses an invoke it does not know', async () => {
    const { deliver } = setup();
    expect(await deliver(activity({ type: 'invoke', name: 'task/fetch' }))).toEqual({
      status: 501,
    });
  });
});

describe('ask', () => {
  it('shows buttons, answers a tap at once, and takes the buttons away', async () => {
    const { bot, teams, deliver, core } = setup();
    const asked = await bot.ask({ text: 'Deploy?', correlation_id: 'cor_1' });
    const posted = teams.calls[0];
    expect(cardOf(posted).actions).toMatchObject([
      { type: 'Action.Execute', title: 'Approve', fallback: { type: 'Action.Submit' } },
      { type: 'Action.Execute', title: 'Reject' },
    ]);
    expect(posted?.body.summary).toBe('Deploy?');
    expect(await deliver(tap(posted, 0))).toEqual({
      status: 200,
      body: {
        statusCode: 200,
        type: 'application/vnd.microsoft.activity.message',
        value: 'Recorded: Approve',
      },
    });
    expect(payloads(core, 'chat.reply')[0]).toMatchObject({
      correlation_id: 'cor_1',
      approved: true,
      choice: 'Approve',
      message_id: asked.message_id,
      from: { id: USER, name: 'Miro P' },
    });
    await settled();
    expect(teams.calls[1]).toMatchObject({ method: 'PUT', path: `${CHAT}/activities/1000` });
    expect(cardOf(teams.calls[1]).actions).toBeUndefined();
    expect(JSON.stringify(cardOf(teams.calls[1]).body)).toMatch(/Deploy\?.*Answered: Approve/);
    expect(await deliver(tap(posted, 1))).toMatchObject({
      body: { value: 'This question has already been answered.' },
    });
    expect(core.ofType('chat.reply')).toHaveLength(1);
  });

  it('answers a tap before the card is updated, however long that takes', async () => {
    const { bot, teams, deliver, lines } = setup();
    await bot.ask({ text: 'Deploy?' });
    teams.next.push(json({ error: { code: 'ServiceError' } }, 502));
    expect(await deliver(tap(teams.calls[0], 0))).toMatchObject({
      body: { value: 'Recorded: Approve' },
    });
    await settled();
    expect(lines.join()).toMatch(/could not remove the buttons: update: ServiceError \(502\)/);
  });

  it('takes the Action.Submit of an old client', async () => {
    const { bot, teams, deliver, core } = setup();
    await bot.ask({ text: 'Deploy?' });
    const value = cardOf(teams.calls[0]).actions?.[1]?.fallback.data;
    expect(await deliver(activity({ text: undefined, value }))).toEqual({ status: 200 });
    expect(payloads(core, 'chat.reply')[0]).toMatchObject({ choice: 'Reject', approved: false });
    expect(core.ofType('chat.message')).toHaveLength(0);
  });

  it('closes a card with its whole text, also after a restart', async () => {
    const first = setup();
    const long = `${'x'.repeat(600)} end`;
    await first.bot.ask({ text: long });
    const second = setup({}, first.core);
    await second.deliver(tap(first.teams.calls[0], 0));
    await settled();
    expect(JSON.stringify(cardOf(second.teams.calls[0]).body)).toContain('x end"');
    expect(second.core.state.get(STATE_CARDS)).toEqual({});
  });

  it('keeps a bounded number of cards', async () => {
    const { bot, core } = setup();
    for (let i = 0; i <= CARD_LIMIT; i++) {
      await bot.ask({ text: `**${String(i)}**`, parse_mode: 'Markdown' });
    }
    const cards = core.state.get(STATE_CARDS) as Record<string, unknown>;
    expect(Object.keys(cards)).toHaveLength(CARD_LIMIT);
    expect(JSON.stringify(cards)).not.toContain('**0**');
  });

  it('takes a reply in the thread that names an option', async () => {
    const { bot, teams, deliver, core } = setup({ chat_id: CHANNEL_ID });
    await bot.ask({ text: 'Deploy?', correlation_id: 'cor_1' });
    await deliver(channelActivity('1000', { id: '1001', text: 'not yet' }));
    expect(payloads(core, 'chat.message')[0]).toMatchObject({ reply_to_question: 'cor_1' });
    await deliver(channelActivity('1000', { id: '1002', text: ' approve ' }));
    expect(payloads(core, 'chat.reply')[0]).toMatchObject({
      choice: 'Approve',
      answer_message_id: '1000;1002',
    });
    expect(teams.calls.at(-1)).toMatchObject({
      method: 'PUT',
      path: `${CHANNEL_ID}/activities/1000`,
    });
  });

  it('takes only an approver, by Entra object id', async () => {
    const { bot, teams, deliver, core } = setup({ approvers: [USER] });
    await bot.ask({ text: 'Deploy?' });
    const stranger = { id: '29:other', name: 'Eve', aadObjectId: TENANT };
    for (const from of [stranger, { id: `29:${USER}`, name: USER }]) {
      expect(await deliver(tap(teams.calls[0], 0, { from }))).toMatchObject({
        body: { value: 'You may not answer this question.' },
      });
    }
    expect(core.ofType('chat.reply')).toHaveLength(0);
    const from = { id: '29:user', name: 'Miro', aadObjectId: USER.toUpperCase() };
    await deliver(tap(teams.calls[0], 0, { from }));
    expect(core.ofType('chat.reply')).toHaveLength(1);
  });

  it('ignores a tap from another chat and a made-up one', async () => {
    const { bot, teams, deliver, core } = setup();
    await bot.ask({ text: 'Deploy?' });
    const conversation = { id: GROUP, tenantId: TENANT };
    await deliver(tap(teams.calls[0], 0, { conversation }));
    await deliver(activity({ text: undefined, value: { oa: 'oa:00000000:0' } }));
    expect(core.ofType('chat.reply')).toHaveLength(0);
  });
});

describe('the core away', () => {
  const away = () => Object.assign(new Error('connect ENOENT'), { code: 'ENOENT' });

  it('waits for it within one delivery', async () => {
    const { deliver, core, sleeps } = setup();
    const emit = core.emitEvent.bind(core);
    let failures = 3;
    core.emitEvent = (input) => (failures-- > 0 ? Promise.reject(away()) : emit(input));
    expect(await deliver(activity())).toEqual({ status: 200 });
    expect(sleeps).toEqual([1000, 1000, 1000]);
    expect(core.ofType('chat.message')).toHaveLength(1);
  });

  let server: Server | undefined;
  afterEach(() => server?.close());

  it('answers 503 when it stays away, for a message and a tap, and takes the repeat', async () => {
    const { bot, teams, core, lines } = setup();
    await bot.ask({ text: 'Deploy?' });
    const up = await listen({
      listen: { host: '127.0.0.1', port: 0 },
      path: '/teams',
      handler: (req) => bot.handle(req),
      log: (l) => lines.push(l),
    });
    server = up.server;
    const post = async (body: unknown, token = jwt()): Promise<number> => {
      const res = await fetch(`http://127.0.0.1:${String(up.port)}/teams`, {
        method: 'POST',
        headers: { authorization: `Bearer ${token}` },
        body: JSON.stringify(body),
      });
      return res.status;
    };
    const emit = core.emitEvent.bind(core);
    core.emitEvent = () => Promise.reject(away());
    expect(await post(activity())).toBe(503);
    expect(await post(tap(teams.calls[0], 0))).toBe(503);
    core.emitEvent = () => Promise.reject(new CoreApiError(400, 'refused'));
    expect(await post(activity())).toBe(200);
    core.emitEvent = emit;
    expect(await post(activity())).toBe(200);
    expect(await post(tap(teams.calls[0], 0))).toBe(200);
    expect(core.ofType('chat.message')).toHaveLength(1);
    expect(core.ofType('chat.reply')).toHaveLength(1);
    expect(await post(activity(), 'forged')).toBe(401);
    expect(lines.join('\n')).not.toContain(jwt());
  });

  it('still takes a message when it cannot store where the chat is reached', async () => {
    const { deliver, core, lines, bot, teams } = setup();
    const put = core.putState.bind(core);
    core.putState = () => Promise.reject(away());
    expect(await deliver(activity())).toEqual({ status: 200 });
    expect(lines.join()).toMatch(/could not store where/);
    await bot.send({ text: 'x' });
    expect(teams.calls[0]?.url.startsWith(SERVICE)).toBe(true);
    core.putState = put;
    await deliver(activity({ id: '2' }));
    expect(core.state.has(STATE_CHATS)).toBe(true);
  });
});
