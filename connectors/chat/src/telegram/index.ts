import { allowedChats } from '../shared/config.js';
import { defineBackend } from '../shared/backend.js';
import { ChatBot, whoAmI } from './bot.js';
import { schema } from './config.js';
import { createTelegramApi } from './telegram.js';

export const telegram = defineBackend({
  name: 'telegram',
  schema,
  start: async (config, rt) => {
    const api = createTelegramApi({
      token: config.token,
      apiBase: config.api_base,
      timeoutMs: config.timeout,
    });
    const me = await whoAmI(api);
    rt.log(
      `chat: telegram bot ${me}, long polling (${String(config.poll_timeout)}s), ${String(allowedChats(config).size)} chat(s) allowed`,
    );
    const bot = new ChatBot(config, api, rt.core, rt.log);
    void bot.start();
    return bot;
  },
});
