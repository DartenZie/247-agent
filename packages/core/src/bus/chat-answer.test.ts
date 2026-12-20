import { setTimeout as sleep } from 'node:timers/promises';

import { describe, expect, it } from 'vitest';

import { processLost, type ConnectorClients } from '../actions/types.js';
import type { TaskConfig } from '../config/schema.js';
import { ConnectorDownError } from '../connectors/supervisor.js';
import type { ConversationEntry } from '../store/conversations.js';
import type { Store } from '../store/store.js';
import type { JsonValue, RunRecord } from '../store/types.js';
import type { EventBus } from './bus.js';
import {
  answeringPerson,
  bindChatAnswer,
  ChatAnswerError,
  type ChatAnswerPort,
} from './chat-answer.js';
import type { ChatControlPort } from './chat-control.js';
import type { CompiledConfig } from './matcher.js';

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

/**
 * The port of a run of the chat task `assistant` on connector `chat`, in a turn that Miro's
 * message opened, with `connectors` as the supervisor. Only what `answer` reads before and
 * at its first op is real; the rest is never reached.
 */
function port(connectors: ConnectorClients): ChatAnswerPort {
  const message = says(7, 'Miro');
  const store = {
    conversations: { find: () => ({ id: 1 }), entries: () => [message] },
    events: { getById: () => ({ source: 'chat' }) },
    runs: { config: () => undefined },
  } as unknown as Store;
  const control = {
    actRefusal: () => undefined,
    trigger: () => ({ payload: { chat_id: '42' } }),
  } as unknown as ChatControlPort;
  const task = {
    name: 'assistant',
    action: { kind: 'chat', connector: 'chat' },
  } as unknown as TaskConfig;
  return bindChatAnswer(
    {
      store,
      bus: {} as EventBus,
      config: () => ({ byName: new Map() }) as unknown as CompiledConfig,
      connectors,
    },
    { id: 'run_this' } as RunRecord,
    task,
    control,
  );
}

/** Connector clients whose `call` answers from `script` in order, counting the calls. */
function scripted(script: (() => Promise<JsonValue>)[]): ConnectorClients & { calls: number } {
  const clients = {
    calls: 0,
    names: () => ['chat'],
    call: () => {
      const next = script[clients.calls] ?? script.at(-1);
      clients.calls++;
      return next === undefined ? Promise.resolve(null) : next();
    },
  };
  return clients;
}

describe('answer, while the chat connector is down', () => {
  const answer = (p: ChatAnswerPort, signal: AbortSignal): Promise<unknown> =>
    p.answer(5, 'yes', { dedupKey: 'ref_1', repeat: false, signal }).then(
      () => 'answered',
      (e: unknown) => e,
    );

  it('waits for it to come back up, as while it restarts', async () => {
    const clients = scripted([
      () => Promise.reject(new ConnectorDownError('chat')),
      () => Promise.resolve({ questions: [] }),
    ]);
    const err = await answer(port(clients), new AbortController().signal);
    // It listed the questions once the connector was back: question 5 is not among them.
    expect(err).toMatchObject({ reason: 'unknown_question' });
    expect(clients.calls).toBe(2);
  });

  it('ends at once when the supervisor is stopping', async () => {
    const clients = scripted([
      () => Promise.reject(new ConnectorDownError('chat', { stopping: true })),
    ]);
    const controller = new AbortController();
    const err = await Promise.race([
      answer(port(clients), controller.signal),
      sleep(1000).then(() => 'still waiting'),
    ]);
    controller.abort(); // ends a poll that went on, so a failing run does not leave it behind
    expect(err).toBeInstanceOf(ConnectorDownError);
    expect(processLost(err)).toBe('connector "chat" is not running');
    expect(clients.calls).toBe(1);
  });
});
