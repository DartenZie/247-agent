import { describe, expect, it } from 'vitest';
import { z } from 'zod';

import type { JsonValue } from '../store/types.js';
import { testContext } from './testing.js';
import {
  capText,
  ChatToolError,
  defineChatTool,
  runToolCall,
  toolDefinition,
  type ChatToolContext,
} from './chat-tools.js';

const lookup = defineChatTool({
  name: 'lookup',
  description: 'Finds a thing.',
  input: z.strictObject({
    q: z.string().describe('What to find'),
    limit: z.number().int().default(5),
  }),
  maxResultChars: 30,
  execute: (input) => {
    if (input.q === 'refuse') {
      throw new ChatToolError('not here');
    }
    if (input.q === 'crash') {
      throw new Error('disk full');
    }
    return Promise.resolve(
      input.q === 'long' ? 'y'.repeat(50) : { found: input.q, limit: input.limit },
    );
  },
});

const ctx = (): ChatToolContext => ({
  action: testContext(),
  turn: {
    kind: 'user',
    conversation: { id: 1, connector: 'chat', chat_id: '42' },
    trigger: testContext().event,
    people: () => [],
  },
  callId: 'toolu_1',
  dedupKey: 'chat:run_1:toolu_1',
  repeat: false,
  resumed: undefined,
  park: () => Promise.reject(new Error('no park in this test')),
});

const tools = new Map([[lookup.name, lookup]]);
const call = (input: Record<string, JsonValue>, name = 'lookup') => ({
  id: 'toolu_1',
  name,
  input,
});

describe('chat tools', () => {
  it('describes a tool by its input schema', () => {
    expect(toolDefinition(lookup)).toEqual({
      name: 'lookup',
      description: 'Finds a thing.',
      inputSchema: {
        type: 'object',
        properties: {
          q: { type: 'string', description: 'What to find' },
          limit: {
            type: 'integer',
            default: 5,
            minimum: expect.any(Number) as number,
            maximum: expect.any(Number) as number,
          },
        },
        required: ['q'],
        additionalProperties: false,
      },
    });
    expect(() =>
      defineChatTool({
        ...lookup,
        name: 'has space',
        execute: (input) => lookup.execute(input, ctx()),
      }),
    ).toThrow();
  });

  it('runs a call with parsed input and caps its result', async () => {
    expect(await runToolCall(tools, call({ q: 'a' }), ctx())).toEqual({
      content: '{"found":"a","limit":5}',
      isError: false,
      kind: 'ok',
    });
    expect(await runToolCall(tools, call({ q: 'long' }), ctx())).toEqual({
      content: `${'y'.repeat(30)}\n[cut: 20 more characters]`,
      isError: false,
      kind: 'ok',
    });
  });

  it('returns an unknown tool, invalid input and a refusal to the model with their kind; other errors throw', async () => {
    expect(await runToolCall(tools, call({}, 'nope'), ctx())).toEqual({
      content: 'unknown tool "nope": it is not available in this turn',
      isError: true,
      kind: 'unknown',
    });
    expect(await runToolCall(tools, call({ q: 1 }), ctx())).toMatchObject({
      content: expect.stringMatching(/^invalid input: q:/) as string,
      isError: true,
      kind: 'invalid',
    });
    expect(await runToolCall(tools, call({ q: 'refuse' }), ctx())).toEqual({
      content: 'not here',
      isError: true,
      kind: 'refused',
    });
    await expect(runToolCall(tools, call({ q: 'crash' }), ctx())).rejects.toThrow('disk full');
  });

  it('cuts text with a note of how much is gone', () => {
    expect(capText('abc', 5)).toBe('abc');
    expect(capText('abcdef', 2)).toBe('ab\n[cut: 4 more characters]');
  });
});
