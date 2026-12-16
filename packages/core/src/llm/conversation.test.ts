import { describe, expect, it } from 'vitest';

import { toolLoopStart } from './conversation.js';
import type { ConverseMessage } from './types.js';

const user = (text: string): ConverseMessage => ({
  role: 'user',
  content: [{ type: 'text', text }],
});
const results: ConverseMessage = {
  role: 'user',
  content: [{ type: 'tool_result', toolCallId: 't', content: 'ok' }],
};
const reply: ConverseMessage = { role: 'assistant', text: 'done', toolCalls: [] };
const calling: ConverseMessage = {
  role: 'assistant',
  text: '',
  toolCalls: [{ id: 't', name: 'list_runs', input: {} }],
};

describe('toolLoopStart', () => {
  it('is the last user message that answers no tool call', () => {
    expect(toolLoopStart([])).toBe(-1);
    expect(toolLoopStart([user('a')])).toBe(0);
    expect(toolLoopStart([user('a'), reply, user('b')])).toBe(2);
    expect(toolLoopStart([user('a'), calling, results])).toBe(0);
    expect(toolLoopStart([user('a'), calling, results, calling, results])).toBe(0);
    expect(toolLoopStart([user('a'), calling, results, reply, user('b'), calling])).toBe(4);
  });

  it('continues the loop through a user message that comes with or after the results', () => {
    expect(toolLoopStart([user('a'), calling, user('b')])).toBe(0);
    expect(toolLoopStart([user('a'), calling, results, user('b')])).toBe(0);
  });
});
