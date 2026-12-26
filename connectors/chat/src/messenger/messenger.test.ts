import { createHmac } from 'node:crypto';

import { isTransient } from '@247-agent/connector-sdk';
import { describe, expect, it } from 'vitest';

import { MessengerError } from './messenger.js';
import { APP_SECRET, apiFor, config, FakeGraph, PERSON, setup, TOKEN } from './test-helpers.js';

const PROOF = createHmac('sha256', APP_SECRET).update(TOKEN).digest('hex');

async function sendError(graph: FakeGraph): Promise<MessengerError> {
  const err = await apiFor(config(), graph)
    .sendMessage({ message: { text: 'x' } })
    .catch((e: unknown) => e);
  expect(err).toBeInstanceOf(MessengerError);
  return err as MessengerError;
}

describe('the Graph API client', () => {
  it('sends the token in a header only, and proves the app secret', async () => {
    const graph = new FakeGraph();
    await apiFor(config({ graph_version: 'v26.0' }), graph).whoAmI();
    const [call] = graph.calls;
    expect(call?.path).toBe('/v26.0/me');
    expect(call?.headers.authorization).toBe(`Bearer ${TOKEN}`);
    expect(call?.query.get('appsecret_proof')).toBe(PROOF);
    expect(call?.query.toString()).not.toContain(TOKEN);
  });

  it.each([
    [10, 2018278, 'This message is sent outside of allowed window.'],
    [10, undefined, '(#10) This message is sent outside the allowed window.'],
  ])('explains the 24-hour window (code %i, subcode %s)', async (code, subcode, message) => {
    const graph = new FakeGraph();
    graph.fail(code, message, subcode);
    const err = await sendError(graph);
    expect(err.message).toMatch(/within 24 hours.*they must write to the Page first/);
    expect(err.message).toContain(message);
    expect(isTransient(err)).toBe(false);
  });

  it.each([
    [190, undefined, 'Invalid OAuth access token.', /page_access_token is not valid/],
    [100, undefined, 'Invalid appsecret_proof provided in the API argument', /app_secret is not/],
    [100, 2018001, 'No matching user found', /PSID/],
    [200, 2018028, 'Cannot message users who are not admins', /Advanced Access/],
    [10, 2018300, 'The message failed to send', /another app controls/],
    [551, 1545041, "This person isn't available right now.", /cannot receive messages/],
  ])('explains code %i/%s', async (code, subcode, message, hint) => {
    const graph = new FakeGraph();
    graph.fail(code, message, subcode);
    const err = await sendError(graph);
    expect(err.message).toMatch(hint);
    expect(err.transient).toBe(false);
    expect(err.rateLimitMs).toBeUndefined();
  });

  it('takes a rate limit from its code, and the wait from the headers', async () => {
    const graph = new FakeGraph();
    const error = { code: 613, message: 'Calls to this api have exceeded the rate limit.' };
    const usage = JSON.stringify({
      '1': [{ type: 'messenger', estimated_time_to_regain_access: 19 }],
      '2': [{ type: 'pages', estimated_time_to_regain_access: 0 }],
    });
    graph.next({ status: 400, body: { error } });
    graph.next({
      status: 400,
      body: { error },
      headers: { 'x-business-use-case-usage': usage },
    });
    graph.next({ status: 429, body: { error }, headers: { 'retry-after': '7' } });
    const waits = [];
    for (let i = 0; i < 3; i++) {
      const err = await sendError(graph);
      expect(isTransient(err)).toBe(true);
      waits.push(err.rateLimitMs);
    }
    expect(waits).toEqual([5000, 19 * 60_000, 7000]);
  });

  it('never retries a post Meta may have taken, but a call that changes nothing', async () => {
    const refused = Object.assign(new TypeError('fetch failed'), {
      cause: Object.assign(new Error('connect ECONNREFUSED'), { code: 'ECONNREFUSED' }),
    });
    const reset = Object.assign(new TypeError('fetch failed'), {
      cause: Object.assign(new Error('read ECONNRESET'), { code: 'ECONNRESET' }),
    });
    const graph = new FakeGraph();
    const api = apiFor(config(), graph);
    const oops = { error: { code: 2, message: 'Please retry', is_transient: true } };

    graph.next(refused);
    expect((await sendError(graph)).transient).toBe(true);
    graph.next(reset);
    expect((await sendError(graph)).transient).toBe(false);
    graph.next({ status: 500, body: oops });
    expect((await sendError(graph)).transient).toBe(false);

    graph.next(reset);
    await expect(api.typing(PERSON)).rejects.toMatchObject({ transient: true });
    graph.next({ status: 400, body: oops });
    await expect(api.typing(PERSON)).rejects.toMatchObject({ transient: true });
  });

  it('keeps every credential out of its errors', async () => {
    const graph = new FakeGraph();
    graph.fail(190, `bad ${TOKEN} ${APP_SECRET} ${PROOF}`);
    graph.next(new Error(`cannot reach ?access_token=${TOKEN}&appsecret_proof=${PROOF}`));
    for (let i = 0; i < 2; i++) {
      const { message } = await sendError(graph);
      for (const secret of [TOKEN, APP_SECRET, PROOF]) {
        expect(message).not.toContain(secret);
      }
    }
  });
});

describe('send', () => {
  it('posts, quotes, and reports the message id', async () => {
    const { bot, graph } = setup();
    const sent = await bot.send({ text: 'hi', reply_to: 'm_earlier-0001' });
    expect(sent.message_id).toBe('m_sent-1000');
    expect(graph.calls[0]?.path).toBe('/v27.0/682498171943165/messages');
    expect(graph.sent).toEqual([
      {
        recipient: { id: PERSON },
        messaging_type: 'RESPONSE',
        message: { text: 'hi' },
        reply_to: { mid: 'm_earlier-0001' },
      },
    ]);
  });

  it("refuses another service's message id", async () => {
    const { bot, graph } = setup();
    for (const reply_to of [815, '815', '$evt:example.org', '1700000000.123456']) {
      await expect(bot.send({ text: 'x', reply_to })).rejects.toThrow(/Messenger message id/);
    }
    expect(graph.calls).toEqual([]);
  });

  it('turns HTML into plain text', async () => {
    const { bot, graph } = setup();
    await bot.send({ text: '<b>1 &lt; 2</b><br>ok', parse_mode: 'HTML' });
    expect(graph.sent[0]?.message).toEqual({ text: '1 < 2\nok' });
  });

  it('splits a long text, waits out a rate limit and quotes once', async () => {
    const { bot, graph, sleeps } = setup();
    graph.next({ status: 200, body: { message_id: 'm_first-00001' } });
    graph.fail(613, 'slow down');
    const out = await bot.send({ text: 'a'.repeat(2500), reply_to: 'm_earlier-0001' });
    expect(out.message_ids).toHaveLength(2);
    expect(sleeps).toEqual([5000]);
    expect(graph.sent.map((b) => (b.message as { text: string }).text.length)).toEqual([
      1999, 501, 501,
    ]);
    expect(graph.sent.map((b) => b.reply_to !== undefined)).toEqual([true, false, false]);
  });

  it('shows typing', async () => {
    const { bot, graph } = setup();
    await bot.typing({});
    expect(graph.calls[0]?.body).toEqual({
      recipient: { id: PERSON },
      sender_action: 'typing_on',
    });
  });
});
