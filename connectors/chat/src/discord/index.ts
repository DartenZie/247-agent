import { defineBackend } from '../shared/backend.js';
import { allowedChats } from '../shared/config.js';
import { errorText } from '../shared/state.js';
import { createDiscordApi } from './api.js';
import { DiscordBot, whoAmI } from './bot.js';
import { schema } from './config.js';

export const discord = defineBackend({
  name: 'discord',
  schema,
  start: async (config, rt) => {
    const api = createDiscordApi({
      token: config.token,
      apiBase: config.api_base,
      timeoutMs: config.timeout,
    });
    const me = await whoAmI(api);
    rt.log(`chat: discord bot ${me}, ${String(allowedChats(config).size)} chat(s) allowed`);
    const bot = new DiscordBot(config, api, rt.core, rt.log);
    bot.run().catch((err: unknown) => {
      rt.log(`chat: discord: ${errorText(err)}`);
      process.exit(1);
    });
    return bot;
  },
});
