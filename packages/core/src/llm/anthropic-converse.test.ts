import { describe, expect, it } from 'vitest';

import { NonRetryableError } from '../actions/types.js';
import type { JsonValue } from '../store/types.js';
import { createAnthropicProvider } from './anthropic.js';
import { recordingFetch, type CapturedRequest } from './testing.js';
import type {
  ConverseMessage,
  ConverseRequest,
  ConverseResponse,
  ResolvedProvider,
  ToolDefinition,
} from './types.js';

const provider: ResolvedProvider = {
  name: 'anthropic',
  type: 'anthropic',
  apiKey: 'sk-ant-api03-very-secret',
  headers: {},
};

const LIST_RUNS: ToolDefinition = {
  name: 'list_runs',
  description: 'Lists recent runs of a task.',
  inputSchema: {
    type: 'object',
    properties: { task: { type: 'string' } },
    required: ['task'],
    additionalProperties: false,
  },
};

/** What the Messages API returned for a turn that called a tool after thinking. */
const TOOL_TURN = [
  { type: 'thinking', thinking: '', signature: 'sig-1' },
  { type: 'text', text: 'Let me look.', citations: null },
  { type: 'tool_use', id: 'toolu_01', name: 'list_runs', input: { task: 'backup' } },
];

function message(over: Record<string, unknown> = {}): Record<string, unknown> {
  return {
    id: 'msg_01',
    type: 'message',
    role: 'assistant',
    model: 'claude-sonnet-5',
    content: [{ type: 'text', text: 'All good.', citations: null }],
    stop_reason: 'end_turn',
    stop_sequence: null,
    usage: {
      input_tokens: 50,
      output_tokens: 20,
      cache_read_input_tokens: 4000,
      cache_creation_input_tokens: 300,
    },
    ...over,
  };
}

function request(over: Partial<ConverseRequest> = {}): ConverseRequest {
  return {
    model: 'claude-sonnet-5',
    system: [{ text: 'You are the operator assistant.', cache: true }],
    messages: [{ role: 'user', content: [{ type: 'text', text: 'Did the backup run?' }] }],
    tools: [LIST_RUNS],
    maxTokens: 2048,
    signal: new AbortController().signal,
    ...over,
  };
}

async function converse(
  reply: unknown,
  over: Partial<ConverseRequest> = {},
): Promise<{ res: ConverseResponse; calls: CapturedRequest[] }> {
  const t = recordingFetch(reply);
  const adapter = createAnthropicProvider({ fetch: t.fetch })(provider);
  if (adapter.converse === undefined) {
    throw new Error('the anthropic adapter has no converse');
  }
  const res = await adapter.converse(request(over));
  return { res, calls: t.calls };
}

/** A conversation one tool call into the current loop, with an earlier turn before it. */
function history(): ConverseMessage[] {
  return [
    { role: 'user', content: [{ type: 'text', text: '[09:00 Mira] Hi' }] },
    {
      role: 'assistant',
      text: 'Hello.',
      toolCalls: [],
      raw: {
        format: 'anthropic',
        content: [
          { type: 'thinking', thinking: '', signature: 'sig-0' },
          { type: 'redacted_thinking', data: 'enc-0' },
          { type: 'text', text: 'Hello.', citations: null },
        ],
      },
      cache: true,
    },
    { role: 'user', content: [{ type: 'text', text: '[09:05 Mira] Did the backup run?' }] },
    {
      role: 'assistant',
      text: 'Let me look.',
      toolCalls: [{ id: 'toolu_01', name: 'list_runs', input: { task: 'backup' } }],
      raw: { format: 'anthropic', content: TOOL_TURN },
      inLoop: true,
    },
    {
      role: 'user',
      content: [{ type: 'tool_result', toolCallId: 'toolu_01', content: '[{"status":"ok"}]' }],
      cache: true,
    },
  ];
}

describe('anthropic adapter: converse request', () => {
  it('sends the tools, the system blocks, the messages, thinking and effort, and no tool_choice', async () => {
    const { calls } = await converse(message(), {
      system: [
        { text: 'You are the operator assistant.' },
        { text: 'Tasks: backup, digest.', cache: true },
      ],
      effort: 'low',
    });
    expect(calls).toHaveLength(1);
    expect(calls[0]?.url).toBe('https://api.anthropic.com/v1/messages');
    expect(calls[0]?.body).toEqual({
      model: 'claude-sonnet-5',
      max_tokens: 2048,
      tools: [
        {
          name: 'list_runs',
          description: 'Lists recent runs of a task.',
          input_schema: LIST_RUNS.inputSchema,
        },
      ],
      system: [
        { type: 'text', text: 'You are the operator assistant.' },
        {
          type: 'text',
          text: 'Tasks: backup, digest.',
          cache_control: { type: 'ephemeral' },
        },
      ],
      messages: [{ role: 'user', content: [{ type: 'text', text: 'Did the backup run?' }] }],
      thinking: { type: 'adaptive' },
      output_config: { effort: 'low' },
    });
  });

  it('replays the loop turn unchanged, drops thinking from earlier turns, sends tool results first', async () => {
    const messages = history();
    messages.push({
      role: 'user',
      content: [
        { type: 'text', text: '[09:06 Mira] and the digest?' },
        { type: 'tool_result', toolCallId: 'toolu_02', content: 'no such task', isError: true },
      ],
    });
    const { calls } = await converse(message(), { messages });
    expect(calls[0]?.body.messages).toEqual([
      { role: 'user', content: [{ type: 'text', text: '[09:00 Mira] Hi' }] },
      {
        role: 'assistant',
        content: [
          {
            type: 'text',
            text: 'Hello.',
            citations: null,
            cache_control: { type: 'ephemeral' },
          },
        ],
      },
      { role: 'user', content: [{ type: 'text', text: '[09:05 Mira] Did the backup run?' }] },
      { role: 'assistant', content: TOOL_TURN },
      {
        role: 'user',
        content: [
          {
            type: 'tool_result',
            tool_use_id: 'toolu_01',
            content: '[{"status":"ok"}]',
            cache_control: { type: 'ephemeral' },
          },
        ],
      },
      {
        role: 'user',
        content: [
          { type: 'tool_result', tool_use_id: 'toolu_02', content: 'no such task', is_error: true },
          { type: 'text', text: '[09:06 Mira] and the digest?' },
        ],
      },
    ]);
  });

  it('rebuilds a turn without raw content from its text and tool calls, and skips an empty one', async () => {
    const { calls } = await converse(message(), {
      messages: [
        { role: 'user', content: [{ type: 'text', text: 'hi' }] },
        {
          role: 'assistant',
          text: 'Checking.',
          toolCalls: [{ id: 'call_9', name: 'list_runs', input: { task: 'backup' } }],
          raw: { format: 'openai', content: [{ type: 'function_call' }] },
        },
        {
          role: 'user',
          content: [{ type: 'tool_result', toolCallId: 'call_9', content: 'none' }],
        },
        {
          role: 'assistant',
          text: '',
          toolCalls: [],
          raw: {
            format: 'anthropic',
            content: [{ type: 'thinking', thinking: '', signature: 's' }],
          },
        },
        { role: 'user', content: [{ type: 'text', text: 'thanks' }] },
      ],
    });
    expect(calls[0]?.body.messages).toEqual([
      { role: 'user', content: [{ type: 'text', text: 'hi' }] },
      {
        role: 'assistant',
        content: [
          { type: 'text', text: 'Checking.' },
          { type: 'tool_use', id: 'call_9', name: 'list_runs', input: { task: 'backup' } },
        ],
      },
      { role: 'user', content: [{ type: 'tool_result', tool_use_id: 'call_9', content: 'none' }] },
      { role: 'user', content: [{ type: 'text', text: 'thanks' }] },
    ]);
  });

  it('keeps at most 4 cache breakpoints: the first mark and the last three', async () => {
    const turn = (text: string): ConverseMessage => ({
      role: 'user',
      content: [{ type: 'text', text }],
      cache: true,
    });
    const reply = (text: string): ConverseMessage => ({ role: 'assistant', text, toolCalls: [] });
    const { calls } = await converse(message(), {
      system: [{ text: 'static', cache: true }],
      messages: [turn('a'), reply('A'), turn('b'), reply('B'), turn('c'), reply('C'), turn('d')],
    });
    const body = calls[0]?.body ?? {};
    const marked = JSON.stringify(body).split('cache_control').length - 1;
    expect(marked).toBe(4);
    expect(body.system).toEqual([
      { type: 'text', text: 'static', cache_control: { type: 'ephemeral' } },
    ]);
    const msgs = body.messages as { content: Record<string, unknown>[] }[];
    expect(msgs.map((m) => m.content[0]?.cache_control !== undefined)).toEqual([
      false,
      false,
      true,
      false,
      true,
      false,
      true,
    ]);
  });

  it('puts a mark on the last block that can carry one and never edits the caller raw content', async () => {
    const raw = {
      format: 'anthropic',
      content: [
        { type: 'text', text: 'Done.', citations: null },
        { type: 'thinking', thinking: '', signature: 'late' },
      ] as JsonValue,
    };
    const before = JSON.stringify(raw);
    const { calls } = await converse(message(), {
      messages: [
        { role: 'user', content: [{ type: 'text', text: 'go' }] },
        { role: 'assistant', text: 'Done.', toolCalls: [], raw, inLoop: true, cache: true },
        { role: 'user', content: [{ type: 'text', text: 'ok' }] },
      ],
    });
    const msgs = calls[0]?.body.messages as { content: unknown[] }[];
    expect(msgs[1]?.content).toEqual([
      { type: 'text', text: 'Done.', citations: null, cache_control: { type: 'ephemeral' } },
      { type: 'thinking', thinking: '', signature: 'late' },
    ]);
    expect(JSON.stringify(raw)).toBe(before);
  });

  it('sends neither thinking nor effort on Haiku 4.5', async () => {
    const { calls } = await converse(message(), { model: 'claude-haiku-4-5', effort: 'high' });
    expect(calls[0]?.body.thinking).toBeUndefined();
    expect(calls[0]?.body.output_config).toBeUndefined();
  });

  it('refuses a conversation that does not end with a user turn without contacting the API', async () => {
    const t = recordingFetch(message());
    const adapter = createAnthropicProvider({ fetch: t.fetch })(provider);
    const msgs = history().slice(0, 4);
    await expect(adapter.converse?.(request({ messages: msgs }))).rejects.toBeInstanceOf(
      NonRetryableError,
    );
    await expect(adapter.converse?.(request({ messages: [] }))).rejects.toThrow(/user turn/);
    // A trailing user turn with nothing in it leaves the assistant turn last.
    const empty: ConverseMessage = { role: 'user', content: [] };
    await expect(adapter.converse?.(request({ messages: [...msgs, empty] }))).rejects.toThrow(
      /user turn/,
    );
    expect(t.calls).toHaveLength(0);
  });
});

describe('anthropic adapter: converse response', () => {
  it('returns the tool calls, a tool_use stop, the usage and the raw content as plain JSON', async () => {
    const { res } = await converse(message({ content: TOOL_TURN, stop_reason: 'tool_use' }));
    expect(res).toEqual({
      text: 'Let me look.',
      toolCalls: [{ id: 'toolu_01', name: 'list_runs', input: { task: 'backup' } }],
      raw: { format: 'anthropic', content: TOOL_TURN },
      usage: { input: 50, output: 20, cacheRead: 4000, cacheWrite: 300 },
      stopReason: 'tool_use',
    });
  });

  it.each([
    ['end_turn', 'end'],
    ['max_tokens', 'max_tokens'],
    ['model_context_window_exceeded', 'context_window'],
    ['refusal', 'refusal'],
    ['pause_turn', 'other'],
  ])('maps stop reason %s to %s', async (stop, want) => {
    const { res } = await converse(message({ stop_reason: stop }));
    expect(res.stopReason).toBe(want);
  });

  it('sends the same request for a conversation rebuilt from stored JSON', async () => {
    const first = await converse(message({ content: TOOL_TURN, stop_reason: 'tool_use' }));
    const messages: ConverseMessage[] = [
      ...request().messages,
      {
        role: 'assistant',
        text: first.res.text,
        toolCalls: first.res.toolCalls,
        raw: first.res.raw,
        inLoop: true,
      },
      {
        role: 'user',
        content: [{ type: 'tool_result', toolCallId: 'toolu_01', content: 'ok' }],
        cache: true,
      },
    ];
    const live = await converse(message(), { messages });
    const stored = await converse(message(), {
      messages: JSON.parse(JSON.stringify(messages)) as ConverseMessage[],
    });
    expect(stored.calls[0]?.raw).toBe(live.calls[0]?.raw);
    expect((live.calls[0]?.body.messages as unknown[])[1]).toEqual({
      role: 'assistant',
      content: TOOL_TURN,
    });
  });
});
