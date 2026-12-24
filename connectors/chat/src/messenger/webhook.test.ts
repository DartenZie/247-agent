import { CoreApiError } from '@247-agent/connector-sdk';
import { afterEach, describe, expect, it, vi } from 'vitest';

import { TITLE_LIMIT } from './driver.js';
import { Profiles, UNKNOWN_NAME } from './profiles.js';
import { startMessenger } from './start.js';
import {
  config,
  delivery,
  FakeGraph,
  PAGE,
  PERSON,
  post,
  postback,
  setup,
  sign,
  text,
  TOKEN,
  VERIFY_TOKEN,
} from './test-helpers.js';
import { FakeCore } from '../shared/testing.js';

const LONG = ['Deploy to production now', 'Deploy to production tomorrow', 'No'];

/** The texts of the messages posted after the first `skip`. */
function texts(graph: FakeGraph, skip = 0): unknown[] {
  return graph.sent.slice(skip).map((b) => (b.message as { text?: string }).text);
}

describe('the signature', () => {
  it('is checked over the raw bytes before the body is read', async () => {
    const { webhook, core } = setup();
    const raw = JSON.stringify(delivery([text('ahoj')])).replace('ahoj', '\\u00e1hoj');
    await expect(webhook.handle(post(raw))).resolves.toMatchObject({ status: 200 });
    expect(core.ofType('chat.message')[0]?.payload).toMatchObject({ text: 'áhoj' });
    for (const signature of [
      null,
      '',
      'sha256=',
      'sha256=abcd',
      sign(raw, 'another secret'),
      sign(raw).replace('sha256=', 'sha1='),
      sign(`${raw} `),
    ]) {
      await expect(webhook.handle(post(raw, signature))).rejects.toMatchObject({ status: 401 });
    }
    await expect(webhook.handle(post('not json', null))).rejects.toMatchObject({ status: 401 });
    await expect(webhook.handle(post('not json'))).rejects.toMatchObject({ status: 400 });
    expect(core.events).toHaveLength(1);
  });

  it('answers the verification request only with the right token', async () => {
    const { webhook } = setup();
    const ask = (query: Record<string, string>) =>
      webhook.handle({
        method: 'GET',
        query: new URLSearchParams(query),
        headers: {},
        raw: Buffer.alloc(0),
      });
    const good = {
      'hub.mode': 'subscribe',
      'hub.verify_token': VERIFY_TOKEN,
      'hub.challenge': '1158201444',
    };
    await expect(ask(good)).resolves.toEqual({ status: 200, body: '1158201444' });
    for (const bad of [
      { ...good, 'hub.verify_token': 'wrong' },
      { ...good, 'hub.mode': 'other' },
      { 'hub.mode': 'subscribe', 'hub.challenge': '1' },
      {},
    ]) {
      await expect(ask(bad)).rejects.toMatchObject({ status: 403 });
    }
  });
});

describe('messages', () => {
  it('become chat.message, with the name and what they reply to', async () => {
    const { deliver, core } = setup();
    await deliver(text('hello', { mid: 'm_abc-000001', reply_to: { mid: 'm_old-000001' } }));
    expect(core.events).toEqual([
      {
        type: 'chat.message',
        dedup_key: `chat:message:${PERSON}:m_abc-000001`,
        payload: {
          text: 'hello',
          from: { id: PERSON, name: 'Miro P', username: null },
          message_id: 'm_abc-000001',
          chat_id: PERSON,
          date: '2026-06-01T08:00:00.000Z',
          reply_to: 'm_old-000001',
          reply_to_question: null,
          forwarded: false,
        },
      },
    ]);
  });

  it('ignores echoes, receipts, edits, empty texts, strangers and other pages', async () => {
    const { deliver, webhook, core, graph, lines } = setup();
    const of = (more: object) => ({ sender: { id: PERSON }, recipient: { id: PAGE }, ...more });
    await deliver(
      text('mine', { is_echo: true }, PAGE),
      text('mine', { is_echo: true }),
      text('mine', {}, PAGE),
      text('', { attachments: [{ type: 'image' }] }),
      text('stranger', {}, '999'),
      of({ message: { admin_text: 'a handoff' } }),
      of({ delivery: { mids: ['m_1'], watermark: 1 } }),
      of({ read: { watermark: 1 } }),
      of({ message_edit: { mid: 'm_1', text: 'edited', num_edit: 1 } }),
      of({ reaction: { mid: 'm_1', emoji: 'x' } }),
      { ...text('elsewhere'), recipient: { id: '1' } },
    );
    await webhook.handle(post(delivery([text('other page')], '777')));
    await webhook.handle(post({ object: 'instagram', entry: [] }));
    await webhook.handle(
      post({ object: 'page', entry: [{ id: PAGE, standby: [text('handed over')] }] }),
    );
    expect(core.events).toEqual([]);
    expect(graph.calls).toEqual([]);
    expect(lines.join('\n')).toMatch(/chat 999[^]*other than page_id[^]*instagram[^]*standby/);
  });

  it('makes Meta repeat a delivery the core did not take, and drops the repeat of one it did', async () => {
    const { deliver, core } = setup();
    const emit = core.emitEvent.bind(core);
    const [one, two] = [text('one'), text('two')];
    core.emitEvent = () =>
      Promise.reject(Object.assign(new Error('connect ENOENT'), { code: 'ENOENT' }));
    await expect(deliver(one, two)).rejects.toThrow(/ENOENT/);
    core.emitEvent = emit;
    await deliver(one, two);
    await deliver(one, two);
    expect(core.events.map((e) => (e.payload as { text: string }).text)).toEqual(['one', 'two']);
  });

  it('does not lose the rest of a batch to one event the core refuses', async () => {
    const { deliver, core, lines } = setup();
    const emit = core.emitEvent.bind(core);
    core.emitEvent = (e) =>
      (e.payload as { text: string }).text === 'bad'
        ? Promise.reject(new CoreApiError(400, 'bad event'))
        : emit(e);
    await expect(deliver(text('bad'), text('good'))).resolves.toMatchObject({ status: 200 });
    expect(core.events).toHaveLength(1);
    expect(lines.join()).toContain('bad event');
  });
});

describe('names', () => {
  it('are read once, and a failure costs only the name', async () => {
    const { deliver, graph, core, lines } = setup();
    graph.profile = () =>
      Promise.resolve({ status: 400, body: { error: { code: 100, message: 'no permission' } } });
    await deliver(text('a'), text('b'));
    expect(graph.calls.map((c) => c.path)).toEqual([`/v27.0/${PERSON}`]);
    expect(core.events.map((e) => (e.payload as { from: unknown }).from)).toEqual([
      { id: PERSON, name: UNKNOWN_NAME, username: null },
      { id: PERSON, name: UNKNOWN_NAME, username: null },
    ]);
    expect(lines.join()).toContain('no permission');
  });

  it('do not hold an event up, and serve the next one', async () => {
    let answer: (name: string) => void = () => undefined;
    const profiles = new Profiles(
      { profileName: () => new Promise((resolve) => (answer = resolve)) },
      () => undefined,
      5,
    );
    expect(await profiles.name(PERSON)).toBe(UNKNOWN_NAME);
    answer('Miro P');
    expect(await profiles.name(PERSON)).toBe('Miro P');
  });

  afterEach(() => {
    vi.useRealTimers();
  });

  it('are asked for again after an hour when Meta gave none', async () => {
    vi.useFakeTimers();
    const profileName = vi
      .fn<() => Promise<string | undefined>>()
      .mockResolvedValueOnce(undefined)
      .mockResolvedValue('Miro P');
    const profiles = new Profiles({ profileName }, () => undefined);
    expect(await profiles.name(PERSON)).toBe(UNKNOWN_NAME);
    expect(await profiles.name(PERSON)).toBe(UNKNOWN_NAME);
    vi.advanceTimersByTime(3_600_001);
    expect(await profiles.name(PERSON)).toBe('Miro P');
    expect(profileName).toHaveBeenCalledTimes(2);
  });
});

describe('ask', () => {
  it('uses a button template, whose postback answers once and gets a word back', async () => {
    const { bot, graph, core, deliver } = setup();
    const { message_id } = await bot.ask({ text: 'Deploy?', correlation_id: 'cor_1' });
    expect(graph.sent[0]?.message).toEqual({
      attachment: {
        type: 'template',
        payload: {
          template_type: 'button',
          text: 'Deploy?',
          buttons: [
            { type: 'postback', title: 'Approve', payload: graph.button(0) },
            { type: 'postback', title: 'Reject', payload: graph.button(1) },
          ],
        },
      },
    });
    const [approve, reject] = [postback(graph.button(0)), postback(graph.button(1))];
    await deliver(approve);
    expect(core.ofType('chat.reply')).toMatchObject([
      {
        correlation_id: 'cor_1',
        payload: { choice: 'Approve', approved: true, message_id, from: { name: 'Miro P' } },
      },
    ]);
    // Meta repeats the delivery: nothing happens, not even a notice.
    await deliver(approve);
    // The buttons stay in the chat, so a late tap must be told.
    await deliver(reject);
    expect(core.ofType('chat.reply')).toHaveLength(1);
    expect(texts(graph, 1)).toEqual([
      'Recorded: Approve',
      'This question has already been answered.',
    ]);
  });

  it('uses quick replies for more options, and a tap on one is no chat.message', async () => {
    const { bot, graph, core, deliver } = setup();
    const options = ['Mon', 'Tue', 'Wed', 'Thu'];
    await bot.ask({ text: 'When?', options });
    expect(graph.sent[0]?.message).toEqual({
      text: 'When?',
      quick_replies: options.map((title, i) => ({
        content_type: 'text',
        title,
        payload: graph.button(i),
      })),
    });
    await deliver(text('Wed', { quick_reply: { payload: graph.button(2) } }));
    expect(core.events).toMatchObject([{ type: 'chat.reply', payload: { choice: 'Wed' } }]);
    expect(graph.sent).toHaveLength(1);
  });

  it('uses quick replies under a text too long for the template', async () => {
    const { bot, graph } = setup();
    await bot.ask({ text: 'x'.repeat(641) });
    expect(graph.sent[0]?.message).toHaveProperty('quick_replies');
  });

  it('lists options too long for a button, which a number then names', async () => {
    const { bot, graph, core, deliver } = setup();
    const { message_id } = await bot.ask({ text: 'Which?', options: LONG });
    const { payload } = (
      graph.sent[0]?.message as {
        attachment: { payload: { text: string; buttons: { title: string }[] } };
      }
    ).attachment;
    expect(payload.text).toBe(
      'Which?\n\n1. Deploy to production now\n2. Deploy to production tomorrow\n3. No',
    );
    const titles = payload.buttons.map((b) => b.title);
    expect(titles).toEqual(['1. Deploy to produc…', '2. Deploy to produc…', '3. No']);
    expect(titles.every((t) => t.length <= TITLE_LIMIT)).toBe(true);
    await deliver(text(' 2 ', { reply_to: { mid: message_id } }));
    expect(core.ofType('chat.reply')[0]?.payload).toMatchObject({ choice: LONG[1] });
  });

  it('takes a reply with the option, and a number only where the options are listed', async () => {
    const { bot, core, deliver } = setup();
    const { message_id } = await bot.ask({ text: 'Deploy?', correlation_id: 'cor_1' });
    await deliver(text('1', { reply_to: { mid: message_id } }));
    expect(core.events).toMatchObject([
      { type: 'chat.message', payload: { text: '1', reply_to_question: 'cor_1' } },
    ]);
    await deliver(text('reject', { reply_to: { mid: message_id } }));
    expect(core.ofType('chat.reply')[0]?.payload).toMatchObject({
      choice: 'Reject',
      approved: false,
    });
  });

  it('refuses the tap of someone who may not answer, and keeps the question open', async () => {
    const { bot, graph, core, deliver } = setup({ approvers: ['5'], allowed_chat_ids: ['5'] });
    await bot.ask({ text: 'Deploy?' });
    await deliver(postback(graph.button(0)));
    expect(core.events).toEqual([]);
    expect(texts(graph, 1)).toEqual(['You may not answer this question.']);
    expect((await bot.questions({})).questions).toHaveLength(1);
  });

  it('runs a tap again when the core could not take it', async () => {
    const { bot, graph, core, deliver } = setup();
    await bot.ask({ text: 'Deploy?' });
    const tap = postback(graph.button(0));
    const emit = core.emitEvent.bind(core);
    core.emitEvent = () => Promise.reject(new Error('down'));
    await expect(deliver(tap)).rejects.toThrow('down');
    core.emitEvent = emit;
    await deliver(tap);
    expect(core.ofType('chat.reply')).toHaveLength(1);
    expect(texts(graph, 1)).toEqual(['Recorded: Approve']);
  });

  it("ignores a stranger's tap and postbacks that are not answers", async () => {
    const { bot, graph, core, deliver } = setup();
    await bot.ask({ text: 'Deploy?' });
    await deliver(postback(graph.button(0), '999'), postback('GET_STARTED'));
    expect(core.events).toEqual([]);
    expect(graph.sent).toHaveLength(1);
  });

  it('logs a notice it cannot post, and still takes the answer', async () => {
    const { bot, graph, core, deliver, lines } = setup();
    await bot.ask({ text: 'Deploy?' });
    const tap = postback(graph.button(0));
    graph.fail(551, 'gone');
    await deliver(tap);
    await vi.waitFor(() => {
      expect(lines.join()).toContain('could not say what a tap did');
    });
    expect(core.ofType('chat.reply')).toHaveLength(1);
  });
});

describe('startMessenger', () => {
  it('signs in, listens and serves Meta over HTTP', async () => {
    const [graph, core, lines] = [new FakeGraph(), new FakeCore(), [] as string[]];
    const rt = { core, log: (l: string) => void lines.push(l) };
    const { server, port } = await startMessenger(config(), rt, graph.fetch);
    try {
      const url = `http://127.0.0.1:${String(port)}/messenger`;
      const check = await fetch(
        `${url}?hub.mode=subscribe&hub.verify_token=${VERIFY_TOKEN}&hub.challenge=42`,
      );
      expect(await check.text()).toBe('42');
      const body = JSON.stringify(delivery([text('over http')]));
      const send = (signature: string) =>
        fetch(url, { method: 'POST', body, headers: { 'x-hub-signature-256': signature } });
      expect((await send(sign('tampered'))).status).toBe(401);
      core.getState = () => Promise.resolve(undefined);
      const emit = core.emitEvent.bind(core);
      core.emitEvent = () => Promise.reject(new Error('core away'));
      expect((await send(sign(body))).status).toBe(503);
      core.emitEvent = emit;
      expect((await send(sign(body))).status).toBe(200);
      expect(core.ofType('chat.message')).toHaveLength(1);
      expect(lines.join()).toContain('Ops Page');
      expect(lines.join()).not.toContain(TOKEN);
    } finally {
      server.closeAllConnections();
      server.close();
    }
  });

  it('refuses a bad token and the token of someone else', async () => {
    const rt = { core: new FakeCore(), log: () => undefined };
    const graph = new FakeGraph();
    graph.fail(190, 'Invalid OAuth access token.');
    await expect(startMessenger(config(), rt, graph.fetch)).rejects.toThrow(
      /sign-in: page_access_token is not valid/,
    );
    graph.me = { id: '1', name: 'Miro' };
    await expect(startMessenger(config(), rt, graph.fetch)).rejects.toThrow(/not to page_id/);
  });
});
