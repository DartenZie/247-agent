import { describe, expect, it } from 'vitest';

import { createDiscordApi, DiscordError } from './api.js';
import { whoAmI } from './bot.js';
import { snowflakeAt } from './messages.js';
import { CHANNEL, INTERACTION_TOKEN, json, newId, OTHER, rig, TOKEN } from './test-helpers.js';

describe('posting', () => {
  it('sends escaped text that pings nobody, quoting reply_to', async () => {
    const { bot, discord } = rig();
    const quoted = newId();
    const sent = await bot.send({ text: '@everyone *hi*', reply_to: quoted });
    const [call] = discord.of('POST /channels');
    expect(call?.path).toBe(`/channels/${CHANNEL}/messages`);
    expect(call?.body).toEqual({
      content: '@everyone \\*hi\\*',
      allowed_mentions: { parse: [] },
      message_reference: { message_id: quoted, fail_if_not_exists: false },
    });
    expect(call?.headers['user-agent']).toMatch(/^DiscordBot \(https:\/\/\S+, \S+\)/);
    expect(sent.message_id).toMatch(/^\d{17,20}$/);
  });

  it('refuses an id that is a number: it lost its last digits', async () => {
    const { bot, discord } = rig();
    await expect(bot.send({ text: 'x', reply_to: Number(CHANNEL) })).rejects.toThrow(
      /reply_to must be a Discord message id/,
    );
    expect(discord.calls).toEqual([]);
  });

  it('renders HTML and sends Markdown as typed', async () => {
    const { bot, discord } = rig();
    await bot.send({ text: '<b>Hi</b>', parse_mode: 'HTML' });
    await bot.send({ text: '**Hi**', parse_mode: 'Markdown' });
    expect(discord.of('POST').map((c) => c.body.content)).toEqual(['**Hi**', '**Hi**']);
  });

  it('splits so that each part fits with its escapes', async () => {
    const { bot, discord } = rig();
    const out = await bot.send({ text: '*'.repeat(1500), reply_to: newId() });
    const bodies = discord.of('POST').map((c) => c.body);
    expect(bodies.map((b) => String(b.content).length)).toEqual([2000, 1000]);
    expect(bodies.map((b) => 'message_reference' in b)).toEqual([true, false]);
    expect(out.message_ids).toHaveLength(2);
  });

  it('gives each part of a send with a ref its own short nonce', async () => {
    const { bot, discord } = rig();
    await bot.send({ text: 'a'.repeat(2500), ref: 'run_1' });
    const bodies = discord.of('POST').map((c) => c.body);
    expect(bodies.every((b) => b.enforce_nonce === true)).toBe(true);
    const nonces = bodies.map((b) => String(b.nonce));
    expect(new Set(nonces).size).toBe(2);
    expect(nonces.every((n) => n.length === 25)).toBe(true);
  });

  it('shows typing', async () => {
    const { bot, discord } = rig();
    await bot.typing({});
    expect(discord.of('POST')[0]?.path).toBe(`/channels/${CHANNEL}/typing`);
  });

  it('lays the options out as rows of five buttons with labels of at most 80 characters', async () => {
    const { bot, discord } = rig();
    await bot.ask({ text: 'Which?', options: ['x'.repeat(100), 'a', 'b', 'c', 'd', 'e', 'f'] });
    const rows = discord.of('POST')[0]?.body.components as {
      components: { label: string; style: number }[];
    }[];
    expect(rows.map((r) => r.components.length)).toEqual([5, 2]);
    expect(rows[0]?.components[0]?.label).toBe(`${'x'.repeat(79)}…`);
    expect(rows[0]?.components.map((b) => b.style)).toEqual([1, 2, 2, 2, 2]);
    await expect(
      bot.ask({ text: 'x', options: Array.from({ length: 26 }, String) }),
    ).rejects.toThrow(/at most 25 options/);
  });

  it('gets the first message for a question Discord already had, its buttons matching', async () => {
    const { bot, discord } = rig();
    const first = await bot.ask({ text: 'Deploy?', ref: 'r1' });
    // The connector died before the core stored the question.
    const again = await rig({}, discord).bot.ask({ text: 'Deploy?', ref: 'r1' });
    expect(again.message_id).toBe(first.message_id);
    const posted = discord.of('POST').map((c) => c.body.components);
    expect(posted[1]).toEqual(posted[0]);
  });
});

describe('failures', () => {
  it('waits out a rate limit, in seconds, from the body or the header', async () => {
    const { bot, discord, waits } = rig();
    discord.next('/messages', () => json(429, { message: 'slow', retry_after: 0.25 }));
    discord.next(
      '/messages',
      () => new Response('nope', { status: 429, headers: { 'retry-after': '2' } }),
    );
    await bot.send({ text: 'x' });
    expect(waits).toEqual([250, 2000]);
  });

  it('never calls a post that may have arrived safe to retry, with a ref or without', async () => {
    const { bot, discord } = rig();
    const fail = async (args: { text: string; ref?: string }, status: number) => {
      discord.next('/messages', () => json(status, { message: 'oops', code: 0 }));
      return bot.send(args).then(
        () => undefined,
        (e: unknown) => (e as DiscordError).transient,
      );
    };
    expect(await fail({ text: 'x' }, 500)).toBe(false);
    expect(await fail({ text: 'x', ref: 'r' }, 500)).toBe(false);
    expect(await fail({ text: 'x' }, 503)).toBe(true);
    expect(await fail({ text: 'x', ref: 'r2' }, 403)).toBe(false);
  });

  it("says what Discord says, form errors included, and which channel isn't allowed", async () => {
    const { bot, discord } = rig();
    discord.next('/messages', () =>
      json(400, {
        message: 'Invalid Form Body',
        code: 50035,
        errors: { content: { _errors: [{ code: 'X', message: 'Must be 2000 or fewer.' }] } },
      }),
    );
    await expect(bot.send({ text: 'x' })).rejects.toThrow(
      'create message: Invalid Form Body [50035]: content: Must be 2000 or fewer. (400)',
    );
    await expect(bot.send({ text: 'x', chat_id: OTHER })).rejects.toThrow(/allowed_chat_ids/);
  });

  it('never puts a credential in an error', async () => {
    const api = createDiscordApi({
      token: TOKEN,
      apiBase: 'https://discord.example',
      timeoutMs: 1000,
      fetch: (url) => Promise.reject(new Error(`cannot fetch ${url} with ${TOKEN}`)),
    });
    const err = await api
      .call({
        method: 'POST',
        path: `/x/${INTERACTION_TOKEN}`,
        what: 'answer tap',
        secret: INTERACTION_TOKEN,
      })
      .catch((e: unknown) => e as DiscordError);
    expect(err).toBeInstanceOf(DiscordError);
    const seen = JSON.stringify(err, Object.getOwnPropertyNames(err));
    expect(seen).toContain('answer tap: cannot fetch');
    expect(seen).not.toContain(TOKEN);
    expect(seen).not.toContain(INTERACTION_TOKEN);
  });

  it('refuses a bad token by name', async () => {
    const api = (status: number) =>
      createDiscordApi({
        token: TOKEN,
        apiBase: 'https://discord.example',
        timeoutMs: 1000,
        fetch: () => Promise.resolve(json(status, { message: 'no', username: 'ops' })),
      });
    await expect(whoAmI(api(401))).rejects.toThrow('Discord refused the bot token (401)');
    await expect(whoAmI(api(500))).rejects.toThrow('sign in: no (500)');
    expect(await whoAmI(api(200))).toBe('ops');
  });
});

it('makes a snowflake of a time as Discord does', () => {
  // The id and time of the example in Discord's reference.
  expect(snowflakeAt(1_462_015_105_796)).toBe(String((175928847299117063n >> 22n) << 22n));
});
