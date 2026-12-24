import { afterEach, expect, it, vi } from 'vitest';

import type { ConnectorRuntime } from '@247-agent/connector-sdk';

import { FakeCore } from '../shared/testing.js';
import { whatsapp } from './index.js';
import { config, TOKEN } from './test-helpers.js';

afterEach(() => {
  vi.unstubAllGlobals();
});

it('refuses to start on a bad token, without showing it', async () => {
  vi.stubGlobal('fetch', () =>
    Promise.resolve(
      Response.json({ error: { message: `Invalid token ${TOKEN}`, code: 190 } }, { status: 401 }),
    ),
  );
  const rt = { core: new FakeCore(), log: vi.fn() } as unknown as ConnectorRuntime;
  await expect(whatsapp.start(config(), rt)).rejects.toThrow(
    'phone number: Invalid token <token> (190)',
  );
});
