import type { ConnectorRuntime } from '@247-agent/connector-sdk';
import { afterEach, describe, expect, it, vi } from 'vitest';

import { FakeCore } from '../shared/testing.js';
import { teams } from './index.js';
import { APP_ID, CHAT, FakeTeams, json, TENANT } from './test-helpers.js';

const raw = {
  backend: 'teams',
  app_id: APP_ID,
  app_secret: 'hush',
  tenant_id: TENANT,
  chat_id: CHAT,
  listen: { port: 0 },
};

function runtime() {
  const lines: string[] = [];
  const rt = { core: new FakeCore(), log: (l: string) => lines.push(l) };
  return { lines, rt: rt as unknown as ConnectorRuntime };
}

describe('start', () => {
  afterEach(() => {
    vi.unstubAllGlobals();
  });

  it('signs in, then listens', async () => {
    const fake = new FakeTeams();
    vi.stubGlobal('fetch', fake.fetch);
    const once = vi.spyOn(process, 'once').mockReturnValue(process);
    const { rt, lines } = runtime();
    const bot = await teams.start(raw, rt);
    expect(lines.at(-1)).toMatch(
      new RegExp(`^chat: teams bot ${APP_ID}, listening on 127\\.0\\.0\\.1:\\d+/teams, 1 chat`),
    );
    expect(once).toHaveBeenCalledWith('SIGTERM', expect.any(Function));
    expect(await bot.send({ text: 'hi' })).toMatchObject({ message_id: '1000' });
    once.mockRestore();
  });

  it('fails on credentials Entra refuses', async () => {
    const fake = new FakeTeams();
    fake.tokenResponse = () => json({ error_description: 'AADSTS7000215: Invalid' }, 401);
    vi.stubGlobal('fetch', fake.fetch);
    const { rt } = runtime();
    await expect(teams.start(raw, rt)).rejects.toThrow('sign-in: AADSTS7000215: Invalid (401)');
  });
});
