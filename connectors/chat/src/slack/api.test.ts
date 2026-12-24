import { describe, expect, it } from 'vitest';

import { createSlackApi, SlackError } from './api.js';
import { parseConfig } from './config.js';
import { APP_TOKEN, BOT_TOKEN, config, FakeSlack } from './test-helpers.js';

async function failure(run: Promise<unknown>): Promise<SlackError> {
  const err = await run.catch((e: unknown) => e);
  expect(err).toBeInstanceOf(SlackError);
  return err as SlackError;
}

function apiWith(fetch: (url: string, init: RequestInit) => Promise<Response>) {
  return createSlackApi({
    botToken: BOT_TOKEN,
    appToken: APP_TOKEN,
    apiBase: 'https://slack.com/api',
    timeoutMs: 1000,
    fetch,
  });
}

describe('config', () => {
  it('has the shared defaults', () => {
    expect(config()).toMatchObject({
      allowed_chat_ids: [],
      ask_options: ['Approve', 'Reject'],
      api_base: 'https://slack.com/api',
      emit_sent: false,
    });
  });

  it('refuses swapped tokens, names for ids and unknown keys, quoting no token', () => {
    const parse = () =>
      parseConfig({
        backend: 'slack',
        bot_token: APP_TOKEN,
        app_token: BOT_TOKEN,
        chat_id: '#ops',
        approvers: ['@miro'],
        ask_options: Array.from({ length: 26 }, (_, i) => String(i)),
        token: 'x',
      });
    expect(parse).toThrow(/bot_token: must be a bot user OAuth token/);
    expect(parse).toThrow(/app_token: must be an app-level token/);
    expect(parse).toThrow(/chat_id: must be a Slack conversation id/);
    expect(parse).toThrow(/approvers\.0: must be a Slack member id/);
    expect(parse).toThrow(/ask_options/);
    expect(parse).toThrow(/token/);
    expect(parse).not.toThrow(/secret/);
    expect(() => config({ approvers: [] })).toThrow(/approvers/);
  });
});

describe('api', () => {
  it('reads an error out of an HTTP 200', async () => {
    const slack = new FakeSlack();
    slack.failNext('chat.postMessage', { error: 'not_in_channel' });
    const err = await failure(slack.api.call('chat.postMessage'));
    expect(err.message).toBe('chat.postMessage: not_in_channel (invite the bot to the channel)');
    expect(err).toMatchObject({ transient: false, tokenRefused: false });
    slack.failNext('users.info', { error: 'missing_scope', needed: 'users:read' });
    expect((await failure(slack.api.call('users.info'))).message).toBe(
      'users.info: missing_scope (needs users:read)',
    );
  });

  it('takes the wait of a rate limit from Retry-After', async () => {
    const slack = new FakeSlack();
    slack.failNext('chat.postMessage', { error: 'ratelimited', status: 429, retryAfter: 7 });
    slack.failNext('chat.postMessage', { error: 'ratelimited' });
    expect(await failure(slack.api.call('chat.postMessage'))).toMatchObject({
      retryAfter: 7,
      transient: true,
    });
    expect(await failure(slack.api.call('chat.postMessage'))).toMatchObject({
      retryAfter: 1,
      transient: true,
    });
  });

  it('retries a post only when it surely did not go out', async () => {
    const slack = new FakeSlack();
    slack.failNext('chat.postMessage', { error: 'internal_error' });
    slack.failNext('chat.postMessage', { error: 'service_unavailable' });
    slack.failNext('users.info', { error: 'internal_error' });
    expect((await failure(slack.api.call('chat.postMessage'))).transient).toBe(false);
    expect((await failure(slack.api.call('chat.postMessage'))).transient).toBe(true);
    expect((await failure(slack.api.call('users.info'))).transient).toBe(true);
    const timeout = apiWith(() => Promise.reject(new DOMException('late', 'TimeoutError')));
    expect((await failure(timeout.call('chat.postMessage'))).transient).toBe(false);
    expect((await failure(timeout.call('auth.test'))).transient).toBe(true);
  });

  it('keeps both tokens and the connection ticket out of every error', async () => {
    const leaky = apiWith((_, init) =>
      Promise.reject(new Error(`sent ${JSON.stringify(init.headers)}`)),
    );
    expect((await failure(leaky.call('auth.test'))).message).toContain('Bearer <token>');
    expect((await failure(leaky.openConnection())).message).toContain('Bearer <token>');
    const html = apiWith(() => Promise.resolve(new Response('<html>', { status: 502 })));
    expect((await failure(html.call('auth.test'))).message).toBe(
      'auth.test: unexpected response (HTTP 502)',
    );
    const slack = new FakeSlack();
    slack.socketUrl = 'nonsense ticket';
    expect((await failure(slack.api.openConnection())).message).not.toContain('ticket');
  });
});
