import { generateKeyPairSync } from 'node:crypto';

import { describe, expect, it } from 'vitest';

import { config, KEY, PRIVATE_KEY, USER } from './test-helpers.js';

function errorOf(overrides: Record<string, unknown>): string {
  try {
    config(overrides);
  } catch (err) {
    return (err as Error).message;
  }
  throw new Error('the config passed');
}

describe('the google-chat config', () => {
  it('takes the key file as text or as an object', () => {
    const expected = {
      client_email: KEY.client_email,
      private_key: PRIVATE_KEY,
      private_key_id: 'kid1',
    };
    expect(config({ credentials: JSON.stringify(KEY) }).credentials).toEqual(expected);
    expect(config().credentials).toEqual(expected);
    expect(config().ask_options).toEqual(['Approve', 'Reject']);
  });

  it.each([
    ['text that is no JSON', `${PRIVATE_KEY} oops`, /must be the JSON/],
    ['a truncated file', JSON.stringify(KEY).slice(0, -5), /must be the JSON/],
    ['a key of another kind', { client_id: 'x' }, /client_email and private_key/],
    ['nothing', undefined, /client_email and private_key/],
    ['a damaged PEM', { ...KEY, private_key: PRIVATE_KEY.slice(0, 300) }, /not a readable PEM key/],
    [
      'a key that is not RSA',
      {
        ...KEY,
        private_key: generateKeyPairSync('ed25519').privateKey.export({
          type: 'pkcs8',
          format: 'pem',
        }),
      },
      /must be an RSA key/,
    ],
  ])('refuses %s without quoting it', (_, credentials, message) => {
    const said = errorOf({ credentials });
    expect(said).toMatch(message);
    expect(said).not.toContain(PRIVATE_KEY.split('\n')[1]);
  });

  it('checks the ids', () => {
    expect(errorOf({ chat_id: 'AAA' })).toContain('chat_id: must be a space name');
    expect(errorOf({ allowed_chat_ids: ['spaces/../x'] })).toContain('allowed_chat_ids.0');
    expect(errorOf({ subscription: 'chat-events' })).toContain('subscription: must be projects/');
    expect(errorOf({ token: 'x' })).toContain('token');
    expect(errorOf({ ask_options: [] })).toContain('ask_options');
  });

  it('takes approvers as user ids, never as addresses or rounded numbers', () => {
    expect(config({ approvers: ['123456789012345678901'] }).approvers).toEqual([USER]);
    expect(config({ approvers: [USER] }).approvers).toEqual([USER]);
    expect(errorOf({ approvers: ['users/miro@example.org'] })).toContain('approvers.0');
    expect(errorOf({ approvers: [123456789012345680000] })).toContain('quoted');
    expect(errorOf({ approvers: [] })).toContain('approvers');
  });
});
