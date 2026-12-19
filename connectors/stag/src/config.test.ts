import { describe, expect, it } from 'vitest';

import { authorization, credentials, parseConfig } from './config.js';

const base = { base_url: 'https://stag-ws.zcu.cz/ws/services/rest2' };

describe('stag config', () => {
  it('fills the defaults', () => {
    expect(parseConfig({ ...base, username: 'student', password: 'pw' })).toEqual({
      base_url: 'https://stag-ws.zcu.cz/ws/services/rest2',
      username: 'student',
      password: 'pw',
      lang: 'cs',
      timeout: 30_000,
    });
  });

  it('completes the REST root from the host or the /ws path', () => {
    for (const url of [
      'https://stag-ws.zcu.cz',
      'https://stag-ws.zcu.cz/',
      'https://stag-ws.zcu.cz/ws',
      'https://stag-ws.zcu.cz/ws/services/rest2/',
    ]) {
      expect(parseConfig({ base_url: url, ticket: 't' }).base_url, url).toBe(
        'https://stag-ws.zcu.cz/ws/services/rest2',
      );
    }
  });

  it('rejects a missing base_url with the connector prefix', () => {
    expect(() => parseConfig({ username: 'a', password: 'b' })).toThrow(
      /^invalid stag connector config:\n {2}base_url:/,
    );
  });

  it('wants exactly one way to log in', () => {
    expect(() => parseConfig(base)).toThrow(/set exactly one of: username \+ password, or ticket/);
    expect(() => parseConfig({ ...base, username: 'a', password: 'b', ticket: 't' })).toThrow(
      /set exactly one of/,
    );
    expect(() => parseConfig({ ...base, username: 'a' })).toThrow(
      /password: username and password go together/,
    );
  });

  it('says an empty secret is probably unset', () => {
    expect(() => parseConfig({ ...base, username: 'a', password: '' })).toThrow(
      /password: empty \(is the secret set in the backend\?\)/,
    );
  });

  it('refuses unknown keys and a language other than cs or en', () => {
    expect(() => parseConfig({ ...base, ticket: 't', projects: ['X'] })).toThrow(/projects/);
    expect(() => parseConfig({ ...base, ticket: 't', lang: 'de' })).toThrow(/lang/);
  });

  it('builds Basic auth from the password, or from the ticket with an empty password', () => {
    const pw = parseConfig({ ...base, username: 'student', password: 'pa:ss' });
    expect(authorization(pw)).toBe(`Basic ${Buffer.from('student:pa:ss').toString('base64')}`);
    expect(credentials(pw)).toEqual(['pa:ss', Buffer.from('student:pa:ss').toString('base64')]);
    const ticket = parseConfig({ ...base, ticket: 'abc123' });
    expect(authorization(ticket)).toBe(`Basic ${Buffer.from('abc123:').toString('base64')}`);
    expect(credentials(ticket)).toContain('abc123');
  });
});
