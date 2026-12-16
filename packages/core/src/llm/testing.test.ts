import { describe, expect, it } from 'vitest';

import { fakeConverseResponse, fakeLlmPort } from './testing.js';
import type { ConverseCall, LlmCallContext } from './types.js';

describe('fakeLlmPort.converse', () => {
  const ctx = { task: 'chat', signal: new AbortController().signal } as LlmCallContext;
  const req = (): ConverseCall => ({
    provider: 'fake',
    model: 'claude-sonnet-5',
    system: [{ text: 'sys', cache: true }],
    messages: [{ role: 'user', content: [{ type: 'text', text: 'hi' }] }],
    tools: [],
    maxTokens: 100,
  });

  it('answers in script order and keeps each request as it was at the call', async () => {
    const call = { id: 't1', name: 'list_runs', input: {} };
    const port = fakeLlmPort({
      respondConverse: [fakeConverseResponse({ toolCalls: [call] }), fakeConverseResponse()],
    });
    const r = req();
    const first = await port.converse(r, ctx);
    expect(first).toMatchObject({ toolCalls: [call], stopReason: 'tool_use', usd: 0.001 });
    const { text, toolCalls, raw } = first;
    r.messages.push({ role: 'assistant', text, toolCalls, raw, inLoop: true });
    r.messages.push({
      role: 'user',
      content: [{ type: 'tool_result', toolCallId: 't1', content: '[]' }],
    });
    const second = await port.converse(r, ctx);
    expect(second).toMatchObject({ text: 'ok', toolCalls: [], stopReason: 'end' });
    expect(port.converses.map((c) => c.req.messages.length)).toEqual([1, 3]);
    await expect(port.converse(r, ctx)).rejects.toThrow(/no scripted response for call 3/);
  });
});
