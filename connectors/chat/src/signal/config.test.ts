import { describe, expect, it } from 'vitest';

import { parseWith } from '../shared/config.js';
import { schema } from './config.js';
import { ACI, config, GROUP_ID, MIRO, NUMBER } from './test-helpers.js';

const parse = (raw: Record<string, unknown>) => () =>
  parseWith(schema, 'chat', { backend: 'signal', account: NUMBER, chat_id: MIRO, ...raw });

describe('the signal config', () => {
  it('has defaults for everything but the account and the chat', () => {
    expect(config()).toMatchObject({
      url: 'http://127.0.0.1:8080',
      initial: 'none',
      allowed_chat_ids: [],
      ask_options: ['Approve', 'Reject'],
    });
  });

  it('takes people by account id or number, groups by id, and keeps the case of a group id', () => {
    const c = config({
      account: ACI.toUpperCase(),
      chat_id: `group:${GROUP_ID}`,
      allowed_chat_ids: [MIRO.toUpperCase(), '+420600000002'],
      approvers: [MIRO.toUpperCase()],
      url: 'http://signal:8080/',
    });
    expect(c.account).toBe(ACI);
    expect(c.chat_id).toBe(`group:${GROUP_ID}`);
    expect(c.allowed_chat_ids).toEqual([MIRO, '+420600000002']);
    expect(c.approvers).toEqual([MIRO]);
    expect(c.url).toBe('http://signal:8080');
  });

  it.each([
    [{ chat_id: 'miro' }, /chat_id: must be an account id/],
    [{ chat_id: 'group:abc' }, /chat_id: must be an account id/],
    [{ chat_id: 420600000002 }, /chat_id: must be a string: quote it in YAML/],
    [{ account: '600000001' }, /account: must be a phone number/],
    [{ approvers: ['+420600000002'] }, /approvers.0: must be a Signal account id/],
    [{ approvers: [] }, /approvers/],
    [{ url: 'ftp://x' }, /url: must be an http/],
    [{ url: 'http://u:pw@x' }, /url: must not carry/],
    [{ ask_options: Array.from({ length: 11 }, (_, i) => `o${String(i)}`) }, /ask_options/],
    [{ token: 'x' }, /token/],
  ])('refuses %j', (raw, message) => {
    expect(parse(raw)).toThrow(message);
  });
});
