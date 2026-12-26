import { setTimeout as sleep } from 'node:timers/promises';

import { defineBackend } from '../shared/backend.js';
import { allowedChats } from '../shared/config.js';
import { GoogleChatBot } from './bot.js';
import { schema } from './config.js';
import { createGoogleApi } from './google.js';

export const googleChat = defineBackend({
  name: 'google-chat',
  schema,
  start: async (config, rt) => {
    const api = createGoogleApi({ credentials: config.credentials, timeoutMs: config.timeout });
    const bot = new GoogleChatBot(config, {
      api,
      core: rt.core,
      log: rt.log,
      sleep: (ms) => sleep(ms),
    });
    const space = await bot.verify();
    rt.log(
      `chat: google-chat as ${config.credentials.client_email} in ${space}, pulling ${config.subscription}, ${String(allowedChats(config).size)} chat(s) allowed`,
    );
    void bot.start();
    return bot;
  },
});
