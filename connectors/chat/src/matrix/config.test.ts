import { describe, expect, it } from 'vitest';

import { parseConfig } from './config.js';

describe('parseConfig, matrix', () => {
  const base = { backend: 'matrix', homeserver: 'https://matrix.example.org/', token: 'syt_x' };

  it('fills defaults and accepts room ids and aliases', () => {
    const c = parseConfig({
      ...base,
      chat_id: '!abc:example.org',
      allowed_chat_ids: ['#ops:example.org'],
    });
    expect(c).toEqual({
      backend: 'matrix',
      homeserver: 'https://matrix.example.org',
      token: 'syt_x',
      chat_id: '!abc:example.org',
      allowed_chat_ids: ['#ops:example.org'],
      poll_timeout: 30,
      initial: 'none',
      ask_options: ['Approve', 'Reject'],
      pending_limit: 200,
      timeout: 30_000,
      emit_sent: false,
    });
  });

  it('takes approvers as Matrix user ids (#97)', () => {
    const c = parseConfig({ ...base, chat_id: '!a:b', approvers: ['@miro:example.org'] });
    expect(c.approvers).toEqual(['@miro:example.org']);
    expect(() => parseConfig({ ...base, chat_id: '!a:b', approvers: ['miro'] })).toThrow(
      /approvers\.0: must be a Matrix user id/,
    );
  });

  it('refuses Telegram-style ids, more than 10 options and a missing homeserver', () => {
    expect(() => parseConfig({ ...base, chat_id: 42 })).toThrow(/chat_id: /);
    expect(() => parseConfig({ ...base, chat_id: 'ops' })).toThrow(/room id/);
    expect(() =>
      parseConfig({
        ...base,
        chat_id: '!a:b',
        ask_options: Array.from({ length: 11 }, (_, i) => String(i)),
      }),
    ).toThrow(/ask_options/);
    expect(() => parseConfig({ backend: 'matrix', token: 't', chat_id: '!a:b' })).toThrow(
      /homeserver/,
    );
  });
});
