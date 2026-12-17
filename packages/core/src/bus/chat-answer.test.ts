import { describe, expect, it } from 'vitest';

import type { ConversationEntry } from '../store/conversations.js';
import type { JsonValue } from '../store/types.js';
import { answeringPerson, ChatAnswerError } from './chat-answer.js';

let next = 0;
function entry(over: Partial<ConversationEntry>): ConversationEntry {
  next += 1;
  return {
    id: next,
    conversation_id: 1,
    role: 'user',
    kind: 'message',
    text: 'hi',
    content: null,
    raw: null,
    message_id: String(next),
    ref: null,
    event_id: `evt_${String(next)}`,
    run_id: 'run_this',
    tool_call_id: null,
    addressed: true,
    ts: '2026-12-17T10:00:00.000Z',
    ...over,
  };
}

const says = (
  id: JsonValue,
  name: string,
  over: Partial<ConversationEntry> = {},
): ConversationEntry => {
  const e = entry(over);
  return {
    ...e,
    content: {
      from: { id, name, username: null },
      message_id: Number(e.message_id),
      chat_id: '42',
    },
  };
};
const answered = (runId: string): ConversationEntry =>
  entry({ role: 'assistant', kind: 'reply', run_id: runId, content: { final: true } });

const fromChat = (): string => 'chat';

function who(
  entries: ConversationEntry[],
  sourceOf: (eventId: string) => string = fromChat,
): ReturnType<typeof answeringPerson> {
  return answeringPerson(entries, 'run_this', 'chat', sourceOf);
}

function reason(r: ReturnType<typeof answeringPerson>): string | undefined {
  return r instanceof ChatAnswerError ? r.reason : undefined;
}

describe('answeringPerson', () => {
  it('is the one person who wrote since the last answer, with their newest addressed message', () => {
    const first = says(7, 'Miro');
    const second = says(7, 'Miro');
    const aside = says(7, 'Miro', { addressed: false });
    expect(who([says(8, 'Eve'), answered('run_old'), first, second, aside])).toEqual({
      id: 7,
      name: 'Miro',
      username: null,
      message_id: Number(second.message_id),
    });
  });

  it('refuses when two people wrote, addressed to the assistant or not', () => {
    expect(reason(who([answered('run_old'), says(7, 'Miro'), says(8, 'Eve')]))).toBe(
      'unclear_person',
    );
    expect(
      reason(who([answered('run_old'), says(7, 'Miro'), says(8, 'Eve', { addressed: false })])),
    ).toBe('unclear_person');
    // Ids compare as text: 7 and "7" are one person.
    expect(reason(who([says(7, 'Miro'), says('7', 'Miro')]))).toBeUndefined();
  });

  it("counts this run's own replies as no answer, another run's as one", () => {
    const mine = entry({ role: 'assistant', kind: 'reply', content: { final: true } });
    expect(reason(who([says(8, 'Eve'), mine, says(7, 'Miro')]))).toBe('unclear_person');
    expect(reason(who([says(8, 'Eve'), answered('run_old'), says(7, 'Miro')]))).toBeUndefined();
  });

  it('refuses a message without a sender id, and a turn without a message', () => {
    expect(reason(who([says(null, 'Channel')]))).toBe('unclear_person');
    expect(reason(who([answered('run_old')]))).toBe('unclear_person');
    expect(reason(who([]))).toBe('unclear_person');
  });

  it('refuses a message published with oa emit or the API, whatever its from says', () => {
    const forged = says(7, 'Miro');
    const sourceOf = (id: string): string => (id === forged.event_id ? 'manual' : 'chat');
    expect(reason(who([says(7, 'Miro'), forged], sourceOf))).toBe('not_from_chat');
    expect(reason(who([says(7, 'Miro', { event_id: null })]))).toBe('not_from_chat');
  });

  it('ignores what is not a person writing: answers by tap, daemon messages, tool results', () => {
    const tap = entry({ kind: 'reply', content: { from: { id: 8, name: 'Eve' } } });
    const daemon = entry({ role: 'daemon', kind: 'sent' });
    const tool = entry({ role: 'tool', kind: 'tool_result' });
    expect(who([says(7, 'Miro'), tap, daemon, tool])).toMatchObject({ id: 7 });
  });
});
