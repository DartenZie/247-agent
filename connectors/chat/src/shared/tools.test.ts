import { readFileSync } from 'node:fs';

import { EXPLICIT_GRANT_META_KEY } from '@247-agent/connector-sdk';
import { listTools } from '@247-agent/connector-sdk/testing';
import { describe, expect, it } from 'vitest';
import { parse } from 'yaml';

import { chatTools } from './tools.js';
import type { Bot } from './types.js';

const example = parse(
  readFileSync(
    new URL('../../../../docs/examples/connectors.d/chat.yaml', import.meta.url),
    'utf8',
  ),
) as { ops: string[] };

describe('chat tool registrations', () => {
  it('lists the example manifest ops over MCP', async () => {
    const tools = await listTools(chatTools({} as Bot));
    expect(tools.map((t) => t.name).sort()).toEqual([...example.ops].sort());
    for (const tool of tools) {
      expect(tool.description, tool.name).toBeTruthy();
      expect(tool.inputSchema.type, tool.name).toBe('object');
    }
  });
});

describe('explicit grants', () => {
  it('marks answer and close, and nothing else, as ops an agent gets only by naming them', async () => {
    const tools = await listTools(chatTools({} as Bot));
    expect(
      tools.filter((t) => t._meta?.[EXPLICIT_GRANT_META_KEY] === true).map((t) => t.name),
    ).toEqual(['answer', 'close']);
  });
});

describe('chat tool inputs', () => {
  it('take ref on send and ask, correlation_id on send, tap_only on ask, chat_id on typing', async () => {
    const tools = await listTools(chatTools({} as Bot));
    const props = (name: string) =>
      Object.keys(tools.find((t) => t.name === name)?.inputSchema.properties ?? {}).sort();
    expect(props('send')).toEqual(
      ['chat_id', 'correlation_id', 'parse_mode', 'ref', 'reply_to', 'text'].sort(),
    );
    expect(props('ask')).toEqual(
      [
        'chat_id',
        'correlation_id',
        'options',
        'parse_mode',
        'question_id',
        'ref',
        'reply_to',
        'tap_only',
        'text',
      ].sort(),
    );
    expect(props('typing')).toEqual(['chat_id']);
    expect(props('questions')).toEqual(['chat_id']);
    expect(props('close')).toEqual(['question_id', 'text']);
    expect(props('answer')).toEqual(
      ['answer_message_id', 'chat_id', 'from', 'message_id', 'option', 'ref'].sort(),
    );
  });
});
