import { describe, expect, it } from 'vitest';

import { HookRefused } from '../shared/http.js';
import { METADATA_URL } from './auth.js';
import {
  activity,
  APP_ID,
  jwk,
  jwt,
  KEY,
  NOW,
  OTHER_KEY,
  request,
  SERVICE,
  setup,
  TENANT,
} from './test-helpers.js';

async function status(run: Promise<{ status: number }>): Promise<number> {
  try {
    return (await run).status;
  } catch (err) {
    if (err instanceof HookRefused) {
      return err.status;
    }
    throw err;
  }
}

const at = NOW / 1000;

describe('the token', () => {
  it('lets a valid request through', async () => {
    const { deliver, core } = setup();
    expect(await deliver(activity())).toEqual({ status: 200 });
    expect(core.ofType('chat.message')).toHaveLength(1);
  });

  it.each([
    ['another issuer', jwt({ claims: { iss: 'https://sts.windows.net/x/' } })],
    ['another audience', jwt({ claims: { aud: TENANT } })],
    ['a list of audiences', jwt({ claims: { aud: [APP_ID] } })],
    ['an expired token', jwt({ claims: { exp: at - 301 } })],
    ['no expiry', jwt({ claims: { exp: undefined } })],
    ['a token of the future', jwt({ claims: { nbf: at + 301 } })],
    ['another service URL', jwt({ claims: { serviceurl: 'https://evil.example/' } })],
    ['no service URL', jwt({ claims: { serviceurl: undefined } })],
    ['another key under a known kid', jwt({ key: OTHER_KEY.privateKey })],
    ['an unknown kid', jwt({ header: { kid: 'k9' } })],
    ['no kid', jwt({ header: { kid: undefined } })],
    ['alg none', jwt({ header: { alg: 'none' } })],
    ['alg HS256', jwt({ header: { alg: 'HS256' } })],
    ['alg PS256', jwt({ header: { alg: 'PS256' } })],
    ['a critical extension', jwt({ header: { crit: ['x'] } })],
    ['an empty signature', `${jwt().split('.').slice(0, 2).join('.')}.`],
    ['no JWT', 'secret'],
    ['a malformed JWT', 'e30.!!.x'],
    ['a JWT of no objects', 'W10.W10.W10'],
  ])('refuses %s', async (_what, token) => {
    const { deliver, core, teams } = setup();
    expect(await status(deliver(activity(), token))).toBe(401);
    expect(core.events).toHaveLength(0);
    expect(core.state.size).toBe(0);
    expect(teams.calls).toHaveLength(0);
  });

  it('refuses tampered claims, a missing header and a GET', async () => {
    const { bot, deliver } = setup();
    const [head = '', , signature = ''] = jwt().split('.');
    const [, forged = ''] = jwt({ claims: { exp: at + 99_999 } }).split('.');
    expect(await status(deliver(activity(), `${head}.${forged}.${signature}`))).toBe(401);
    expect(await status(bot.handle(request(activity())))).toBe(401);
    expect(await status(bot.handle(request(activity(), jwt(), 'GET')))).toBe(405);
  });

  it('allows five minutes of skew', async () => {
    const { deliver } = setup();
    const token = jwt({ claims: { exp: at - 299, nbf: at + 299 } });
    expect(await status(deliver(activity(), token))).toBe(200);
  });

  it('checks the token before it parses the body', async () => {
    const { bot } = setup();
    expect(await status(bot.handle(request('not json', 'x')))).toBe(401);
    expect(await status(bot.handle(request('not json', jwt())))).toBe(400);
  });

  it('refuses a key that is not endorsed for Teams, and another channel', async () => {
    const { deliver, teams } = setup();
    expect(await status(deliver(activity({ channelId: 'webchat' })))).toBe(403);
    const other = setup();
    other.teams.keys = [jwk('k1', KEY.publicKey, ['webchat'])];
    expect(await status(other.deliver(activity()))).toBe(403);
    expect(teams.calls).toHaveLength(0);
  });

  it('refuses another tenant, wherever it is named, and none at all', async () => {
    const { deliver, core } = setup();
    const foreign = '99999999-9999-4999-8999-999999999999';
    for (const bad of [
      activity({ channelData: { tenant: { id: foreign } } }),
      activity({ conversation: { id: 'a:1personal', tenantId: foreign } }),
      activity({ conversation: { id: 'a:1personal' }, channelData: {} }),
    ]) {
      expect(await status(deliver(bad))).toBe(403);
    }
    expect(core.events).toHaveLength(0);
  });

  it('refuses a service URL off the known hosts even when the token names it', async () => {
    const { deliver, core } = setup();
    const url = 'https://evil.example/';
    const token = jwt({ claims: { serviceurl: url } });
    expect(await status(deliver(activity({ serviceUrl: url }), token))).toBe(403);
    expect(core.state.size).toBe(0);
  });
});

describe('the signing keys', () => {
  it('are fetched once, also for requests at the same time', async () => {
    const { deliver, teams } = setup();
    await Promise.all([deliver(activity()), deliver(activity({ id: '2' }))]);
    await deliver(activity({ id: '3' }));
    expect(teams.count(METADATA_URL)).toBe(1);
  });

  it('are fetched again for an unknown kid, at most once a minute', async () => {
    const { deliver, teams, clock } = setup();
    await deliver(activity());
    teams.keys.push(jwk('k2', OTHER_KEY.publicKey));
    const token = jwt({ header: { kid: 'k2' }, key: OTHER_KEY.privateKey });
    expect(await status(deliver(activity({ id: '2' }), token))).toBe(401);
    expect(teams.count(METADATA_URL)).toBe(1);
    clock.now += 60_000;
    expect(await status(deliver(activity({ id: '2' }), token))).toBe(200);
    expect(teams.count(METADATA_URL)).toBe(2);
  });

  it('are refreshed daily, and drop a key Microsoft withdrew', async () => {
    const { deliver, teams, clock } = setup();
    await deliver(activity());
    teams.keys = [jwk('k2', OTHER_KEY.publicKey)];
    clock.now += 25 * 3600_000;
    const late = clock.now / 1000;
    const token = jwt({ claims: { nbf: late, exp: late + 60 } });
    expect(await status(deliver(activity({ id: '2' }), token))).toBe(401);
  });

  it('answer 503 when none can be fetched, so nothing passes unchecked', async () => {
    const { deliver, teams, lines, clock } = setup();
    teams.keysDown = true;
    expect(await status(deliver(activity()))).toBe(503);
    expect(lines.join()).toMatch(/could not fetch the Bot Framework's signing keys/);
    teams.keysDown = false;
    clock.now += 5000;
    expect(await status(deliver(activity()))).toBe(200);
  });

  it('come over https only, from metadata of the right issuer', async () => {
    for (const metadata of [
      { issuer: 'https://api.botframework.com', jwks_uri: 'http://login.botframework.com/keys' },
      { issuer: 'https://evil.example', jwks_uri: 'https://login.botframework.com/keys' },
    ]) {
      const { deliver, teams } = setup();
      teams.metadata = metadata;
      expect(await status(deliver(activity()))).toBe(503);
      expect(teams.urls).toEqual([METADATA_URL]);
    }
  });
});

it('compares service URLs whatever the case and the last slash', async () => {
  const { deliver } = setup();
  const token = jwt({ claims: { serviceurl: SERVICE.slice(0, -1).toUpperCase() } });
  expect(await status(deliver(activity(), token))).toBe(200);
});
