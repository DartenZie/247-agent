import { describe, expect, it } from 'vitest';

import type { ChatAnswerPort } from '../bus/chat-answer.js';
import { answering } from './chat-answer.js';
import type { ChatActionConfig } from './chat.js';
import type { ChatTurn } from './chat-extension.js';
import { ChatToolError, type ChatToolContext } from './chat-tools.js';
import { OutcomeUnknownError, type ActionContext } from './types.js';

const silent = { info: () => undefined, warn: () => undefined } as unknown as ActionContext['log'];

/** `answer_question` with a port whose op never replies, on attempt `attempt` of `attempts`. */
async function noReply(attempt: number, attempts: number): Promise<unknown> {
  const port: ChatAnswerPort = {
    openQuestions: () => Promise.resolve([]),
    answer: () => Promise.reject(new OutcomeUnknownError('connector "chat" did not answer')),
  };
  const action = {
    chatAnswer: port,
    run: { attempt },
    attempts,
    signal: new AbortController().signal,
    log: silent,
  } as unknown as ActionContext;
  const turn = { kind: 'user' } as unknown as ChatTurn;
  const [tool] = answering.tools?.(turn, {} as ChatActionConfig, action) ?? [];
  const ctx = { action, turn, callId: 'c1', dedupKey: 'chat:run_1:c1', repeat: false };
  return tool
    ?.execute({ message_id: 1, option: 'Publish' }, ctx as unknown as ChatToolContext)
    .catch((e: unknown) => e);
}

describe('answer_question without a reply from the connector', () => {
  it('fails the attempt for a repeat by ref while one is left', async () => {
    const err = await noReply(1, 2);
    expect(err).not.toBeInstanceOf(ChatToolError);
    expect(String(err)).toMatch(/repeated with its ref/);
  });

  it('on the last attempt tells the model that the outcome is not known', async () => {
    const err = await noReply(2, 2);
    expect(err).toBeInstanceOf(ChatToolError);
    expect(String(err)).toMatch(/not known whether the answer was recorded/);
    expect(String(err)).not.toMatch(/repeat/);
  });
});
