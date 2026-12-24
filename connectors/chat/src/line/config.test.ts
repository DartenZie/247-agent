import { describe, expect, it } from 'vitest';

import { config, EVA, GROUP, MIRO } from './test-helpers.js';

describe('the LINE config', () => {
  it('fills defaults', () => {
    expect(config({ listen: { port: 8090 } })).toMatchObject({
      chat_id: MIRO,
      allowed_chat_ids: [],
      ask_options: ['Approve', 'Reject'],
      listen: { host: '127.0.0.1', port: 8090 },
      path: '/line',
      api_base: 'https://api.line.me',
      emit_sent: false,
    });
  });

  it('takes user, group and room ids as chats, and only user ids as approvers', () => {
    const c = config({
      chat_id: GROUP,
      allowed_chat_ids: [MIRO, `R${'0'.repeat(32)}`],
      approvers: [EVA],
    });
    expect([c.chat_id, c.approvers]).toEqual([GROUP, [EVA]]);
    expect(() => config({ chat_id: '@247ops' })).toThrow(/chat_id: must be a LINE user id/);
    expect(() => config({ approvers: [GROUP] })).toThrow(/approvers\.0: must be a LINE user id/);
    expect(() => config({ approvers: ['Miro'] })).toThrow(/approvers\.0/);
    expect(() => config({ approvers: [] })).toThrow(/approvers/);
  });

  it('refuses missing credentials, a bad path and unknown keys', () => {
    expect(() => config({ channel_access_token: '', channel_secret: ' ' })).toThrow(
      /channel_access_token: [^]*channel_secret: /,
    );
    expect(() => config({ listen: undefined })).toThrow(/listen/);
    expect(() => config({ path: 'line' })).toThrow(/path/);
    expect(() => config({ path: '/healthz' })).toThrow(/path/);
    expect(() => config({ verify_signature: false })).toThrow(/verify_signature/);
  });
});
