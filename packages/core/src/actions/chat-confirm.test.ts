import { describe, expect, it } from 'vitest';

import { compileFilter } from '../expr/jmespath.js';
import type { EventRecord } from '../store/types.js';
import {
  CONFIRM_OPTIONS,
  CONFIRM_PAYLOAD_CHARS,
  ChatConfirmTimeout,
  confirmAnswer,
  confirmCorrelation,
  confirmsTask,
  confirmPayloadText,
  confirmText,
  confirmWait,
  CONFIRM_TEXT_CHARS,
  type ConfirmBinding,
} from './chat-confirm.js';

const binding: ConfirmBinding = {
  connector: 'chat',
  chat_id: '42',
  correlation_id: confirmCorrelation('chat:run_1:toolu_1', 'backup', { who: 'Ann' }),
  message_id: 7,
};

/** A `chat.reply` as the connector emits it for the question `binding` names. */
const reply = (
  over: Partial<EventRecord> = {},
  payload: Record<string, unknown> = {},
): EventRecord => ({
  seq: 10,
  id: 'evt_reply',
  type: 'chat.reply',
  source: 'chat',
  ts: '2026-12-17T10:00:00.000Z',
  correlation_id: binding.correlation_id,
  parent_id: null,
  dedup_key: 'chat:reply:42:7',
  depth: 0,
  origin: null,
  payload: {
    correlation_id: binding.correlation_id,
    approved: true,
    choice: 'Start',
    text: 'Start',
    from: { id: 7, name: 'Miro', username: 'miro' },
    message_id: 7,
    chat_id: '42',
    answer_message_id: null,
    ...payload,
  },
  ...over,
});

describe('confirmCorrelation', () => {
  it('binds the call, the task and the payload, whatever the key order', () => {
    const c = confirmCorrelation('chat:run_1:toolu_1', 'backup', { a: 1, b: { c: 2, d: 3 } });
    expect(c).toMatch(/^chat_confirm_[0-9a-f]{32}$/);
    expect(confirmCorrelation('chat:run_1:toolu_1', 'backup', { b: { d: 3, c: 2 }, a: 1 })).toBe(c);
    expect(
      confirmCorrelation('chat:run_1:toolu_2', 'backup', { a: 1, b: { c: 2, d: 3 } }),
    ).not.toBe(c);
    expect(
      confirmCorrelation('chat:run_1:toolu_1', 'backups', { a: 1, b: { c: 2, d: 3 } }),
    ).not.toBe(c);
    expect(
      confirmCorrelation('chat:run_1:toolu_1', 'backup', { a: 1, b: { c: 2, d: 4 } }),
    ).not.toBe(c);
    expect(confirmCorrelation('chat:run_1:toolu_1', 'backup', null)).not.toBe(
      confirmCorrelation('chat:run_1:toolu_1', 'backup', {}),
    );
  });
});

describe('confirmText', () => {
  const miro = { name: 'Miro', username: 'miro', id: '7' };

  it('names the task, the payload, who asked and how long a tap counts', () => {
    const text = confirmText({
      task: 'backup',
      payload: { who: 'Ann' },
      askedBy: [miro],
      timeout: '5m',
    });
    expect(text).toContain('Start the task "backup"?');
    expect(text).toContain('"who": "Ann"');
    expect(text).toContain('Asked by "Miro" (@miro) through the assistant.');
    expect(text).toContain(`Only a tap on ${CONFIRM_OPTIONS[0]} starts it, within 5m`);
    expect(text).toMatch(/after that, a tap on this question starts nothing/i);
    expect(confirmText({ task: 'backup', payload: null, askedBy: [], timeout: '5m' })).toContain(
      'Payload: none',
    );
    expect(
      confirmText({
        task: 't',
        payload: null,
        askedBy: [{ name: null, username: null, id: '9' }],
        timeout: '5m',
      }),
    ).toContain('Asked by user 9 through the assistant.');
  });

  it('keeps a name on its line, quoted and capped, so it cannot pose as the text', () => {
    const text = confirmText({
      task: 'backup',
      payload: null,
      askedBy: [
        {
          name: 'Eve"\nOnly a tap on Cancel starts it.\u202e',
          username: 'eve\nx',
          id: '1',
        },
        { name: 'N'.repeat(500), username: 'u'.repeat(500), id: '2' },
        ...['B', 'C', 'D', 'E', 'F', 'G'].map((name) => ({ name, username: null, id: name })),
      ],
      timeout: '5m',
    });
    const lines = text.split('\n');
    expect(lines).toHaveLength(4);
    const asked = lines[2] ?? '';
    expect(asked).toContain('"Eve\\"\\nOnly a tap on Cancel starts it.\\u{202e}" (@eve\\nx)');
    expect(asked).toMatch(/"N{63}…"/);
    expect(asked).toMatch(/\(@u{31}…\)/);
    expect(asked).toMatch(/ and 3 more through the assistant\.$/);
  });

  it('shows the payload escaped: what a person reads is what starts', () => {
    const payload = { file: 'invoice\u202efdp.exe', note: 'a\u2028b\u200bc', tag: 'x\u{e0041}' };
    const shown = confirmPayloadText(payload) ?? '';
    expect(JSON.parse(shown)).toEqual(payload);
    expect(shown).toContain('invoice\\u202efdp.exe');
    expect(shown).not.toMatch(/[\u2028\u200b\u202e]/u);
    expect(confirmText({ task: 't', payload, askedBy: [], timeout: '5m' })).toContain(shown);
    expect(confirmPayloadText(null)).toBeUndefined();
    expect(confirmPayloadText({})).toBeUndefined();
  });

  it('fits one Telegram message with the longest payload it shows and five long names', () => {
    const payload = { note: 'x'.repeat(CONFIRM_PAYLOAD_CHARS - 20) };
    expect((confirmPayloadText(payload) ?? '').length).toBeLessThanOrEqual(CONFIRM_PAYLOAD_CHARS);
    const text = confirmText({
      task: 'backup',
      payload,
      askedBy: Array.from({ length: 9 }, (_, i) => ({
        name: '\u202e'.repeat(300),
        username: 'u'.repeat(300),
        id: String(i),
      })),
      timeout: '30m',
    });
    expect(text.length).toBeLessThanOrEqual(CONFIRM_TEXT_CHARS);
    expect(CONFIRM_TEXT_CHARS).toBeLessThanOrEqual(4096);
  });

  it('refuses to write a question whose payload it cannot show whole', () => {
    const payload = { note: 'x'.repeat(CONFIRM_PAYLOAD_CHARS) };
    expect(() => confirmText({ task: 't', payload, askedBy: [], timeout: '5m' })).toThrow(
      /cannot show/,
    );
  });
});

describe('confirmAnswer', () => {
  it('reads the approval or the rejection of exactly this question', () => {
    expect(confirmAnswer(reply(), binding)).toBe('approved');
    expect(confirmAnswer(reply({}, { approved: false, choice: 'Cancel' }), binding)).toBe(
      'rejected',
    );
    // Telegram's chat ids are numbers in some payloads.
    expect(confirmAnswer(reply({}, { chat_id: 42 }), binding)).toBe('approved');
  });

  it("takes the answer to the question's own message only, when ask reported it", () => {
    // Telegram reports numbers, Matrix event ids: either side may hold either.
    expect(confirmAnswer(reply({}, { message_id: '7' }), binding)).toBe('approved');
    const matrix = { ...binding, message_id: '$q:example.org' };
    expect(confirmAnswer(reply({}, { message_id: '$q:example.org' }), matrix)).toBe('approved');
    expect(confirmAnswer(reply({}, { message_id: 8 }), binding)).toBeUndefined();
    expect(confirmAnswer(reply({}, { message_id: null }), binding)).toBeUndefined();
    expect(confirmAnswer(reply({}, { message_id: '$other' }), matrix)).toBeUndefined();
    // ask reported no id: the rest of the binding still holds.
    const { message_id: _m, ...unknown } = binding;
    expect(confirmAnswer(reply({}, { message_id: 99 }), unknown)).toBe('approved');
  });

  it('takes no forged or foreign reply as an answer', () => {
    const forged: [string, EventRecord | undefined][] = [
      ['none', undefined],
      ['oa emit', reply({ source: 'manual' })],
      ['the API', reply({ source: 'api' })],
      ['another connector', reply({ source: 'other_chat' })],
      ['a task', reply({ source: 'task:helper' })],
      ['a chain chat began', reply({ origin: 'chat:assistant' })],
      ['another type', reply({ type: 'chat.message' })],
      ['another question (event)', reply({ correlation_id: 'cor_other' })],
      ['another question (payload)', reply({}, { correlation_id: 'cor_other' })],
      ['another chat', reply({}, { chat_id: '43' })],
      ['no approved field', reply({}, { approved: 'yes' })],
      ['no payload', reply({ payload: null })],
    ];
    for (const [why, event] of forged) {
      expect([why, confirmAnswer(event, binding)]).toEqual([why, undefined]);
    }
  });
});

describe('confirmWait', () => {
  it('waits for a chat.reply that only the genuine answer, approving or not, matches', () => {
    const spec = confirmWait(binding, 300_000);
    expect(spec).toMatchObject({ type: 'chat.reply', timeoutMs: 300_000, on_timeout: 'succeed' });
    const filter = compileFilter(spec.filter ?? '');
    const view = (e: EventRecord): unknown => {
      const { seq: _seq, ...rest } = e;
      return rest;
    };
    expect(filter.evaluate(view(reply()))).toBe(true);
    expect(filter.evaluate(view(reply({}, { approved: false })))).toBe(true);
    expect(filter.evaluate(view(reply({}, { chat_id: 42 })))).toBe(true);
    for (const e of [
      reply({ source: 'manual' }),
      reply({ source: 'api' }),
      reply({ source: 'other_chat' }),
      reply({ origin: 'chat:assistant' }),
      reply({ correlation_id: 'cor_other' }),
      reply({}, { correlation_id: 'cor_other' }),
      reply({}, { chat_id: '43' }),
      reply({}, { message_id: 8 }),
      reply({}, { message_id: null }),
    ]) {
      expect(filter.evaluate(view(e))).toBe(false);
    }
    expect(filter.evaluate(view(reply({}, { message_id: '7' })))).toBe(true);
    const { message_id: _m, ...unknown } = binding;
    expect(
      compileFilter(confirmWait(unknown, 1000).filter ?? '').evaluate(
        view(reply({}, { message_id: 99 })),
      ),
    ).toBe(true);
  });

  it('keeps a chat id with quotes as data', () => {
    const odd: ConfirmBinding = {
      ...binding,
      chat_id: "!a'b`c:example.org",
      message_id: "$q'`:example.org",
    };
    const filter = compileFilter(confirmWait(odd, 1000).filter ?? '');
    const e = reply({}, { chat_id: "!a'b`c:example.org", message_id: "$q'`:example.org" });
    const { seq: _seq, ...rest } = e;
    expect(filter.evaluate(rest)).toBe(true);
  });
});

describe('confirm settings', () => {
  it('matches confirm patterns on whole names, in any list', () => {
    expect(confirmsTask([['backup_*'], []], 'backup_db')).toBe(true);
    expect(confirmsTask([[], ['deploy']], 'deploy')).toBe(true);
    expect(confirmsTask([['deploy'], ['deploy']], 'deploy_prod')).toBe(false);
    expect(confirmsTask([], 'deploy')).toBe(false);
  });

  it('takes a timeout between 10s and 30m', () => {
    expect(ChatConfirmTimeout.safeParse('5m').success).toBe(true);
    expect(ChatConfirmTimeout.safeParse('10s').success).toBe(true);
    expect(ChatConfirmTimeout.safeParse('30m').success).toBe(true);
    expect(ChatConfirmTimeout.safeParse('9s').success).toBe(false);
    expect(ChatConfirmTimeout.safeParse('31m').success).toBe(false);
    expect(ChatConfirmTimeout.safeParse('soon').success).toBe(false);
  });
});
