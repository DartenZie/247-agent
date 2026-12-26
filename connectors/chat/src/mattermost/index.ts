import { setTimeout as sleep } from 'node:timers/promises';

import { defineBackend } from '../shared/backend.js';
import { allowedChats } from '../shared/config.js';
import { errorText } from '../shared/state.js';
import { schema } from './config.js';
import { MattermostDriver, signIn } from './driver.js';
import { createMattermostApi } from './mattermost.js';
import { MattermostBot } from './mattermost-bot.js';

export const mattermost = defineBackend({
  name: 'mattermost',
  schema,
  start: async (config, rt) => {
    const api = createMattermostApi({
      url: config.url,
      token: config.token,
      timeoutMs: config.timeout,
    });
    const session = await signIn(api, config, rt.log);
    rt.log(
      `chat: mattermost bot @${session.me.username} on ${config.url}, ${String(allowedChats(config).size)} channel(s) allowed`,
    );
    const driver = new MattermostDriver(api, session, rt.log, (ms) => sleep(ms));
    const bot = new MattermostBot(config, api, session, driver, rt.core, rt.log);
    bot.start().catch((err: unknown) => {
      rt.log(`chat: stopped receiving: ${errorText(err)}`);
      process.exit(1);
    });
    return bot;
  },
});
