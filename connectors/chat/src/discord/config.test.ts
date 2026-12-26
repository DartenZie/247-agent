import { describe, expect, it } from 'vitest';

import { parseConfig } from './config.js';

const base = { backend: 'discord', token: 't', chat_id: '100000000000000042' };

describe('discord config', () => {
  it('fills defaults', () => {
    expect(parseConfig(base)).toEqual({
      ...base,
      allowed_chat_ids: [],
      ask_options: ['Approve', 'Reject'],
      pending_limit: 200,
      timeout: 30_000,
      emit_sent: false,
      api_base: 'https://discord.com/api/v10',
    });
  });

  it('refuses an id YAML read as a number, a name and a token with its prefix', () => {
    const bad = (over: Record<string, unknown>) => () => parseConfig({ ...base, ...over });
    expect(bad({ chat_id: Number(base.chat_id) })).toThrow(/chat_id: .*in quotes/);
    expect(bad({ chat_id: '#ops' })).toThrow(/chat_id: must be a Discord channel id/);
    expect(bad({ approvers: ['miro'] })).toThrow(/approvers\.0: must be a Discord user id/);
    expect(bad({ approvers: [] })).toThrow(/approvers/);
    expect(bad({ token: 'Bot abc' })).toThrow(/bare bot token/);
    expect(bad({ ask_options: Array.from({ length: 26 }, String) })).toThrow(/ask_options/);
    expect(bad({ poll_timeout: 3 })).toThrow(/poll_timeout/);
  });
});
