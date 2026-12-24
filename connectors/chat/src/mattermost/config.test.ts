import { describe, expect, it } from 'vitest';

import { parseConfig } from './config.js';
import { CHAT, config, MIRO } from './test-helpers.js';

const base = { backend: 'mattermost', url: 'https://chat.example.org', token: 't', chat_id: CHAT };

describe('mattermost config', () => {
  it('fills in the defaults and keeps a subpath', () => {
    const c = parseConfig({ ...base, url: 'https://example.org/chat/', approvers: [MIRO] });
    expect(c).toMatchObject({
      url: 'https://example.org/chat',
      allowed_chat_ids: [],
      initial: 'none',
      ask_options: ['Approve', 'Reject'],
      emit_sent: false,
    });
    expect(config().timeout).toBe(30_000);
  });

  it.each([
    [{ chat_id: 'town-square' }, /chat_id: must be a Mattermost channel id/],
    [{ allowed_chat_ids: ['x'] }, /allowed_chat_ids\.0: must be a Mattermost channel id/],
    [{ approvers: ['@miro'] }, /approvers\.0: must be a Mattermost user id/],
    [{ approvers: [] }, /approvers/],
    [{ url: 'chat.example.org' }, /url/],
    [{ url: 'ftp://chat.example.org' }, /url/],
    [{ url: 'https://chat.example.org/?a=1' }, /url: must be the plain server address/],
    [{ token: ' ' }, /token/],
    [{ ask_options: Array.from({ length: 11 }, String) }, /ask_options/],
    [{ poll_timeout: 3 }, /poll_timeout/],
  ])('refuses %j', (bad, message) => {
    expect(() => parseConfig({ ...base, ...bad })).toThrow(message);
  });
});
