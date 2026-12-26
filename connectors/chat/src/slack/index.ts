import { defineBackend } from '../shared/backend.js';
import { allowedChats } from '../shared/config.js';
import { errorText } from '../shared/state.js';
import { createSlackApi } from './api.js';
import { SlackBot } from './bot.js';
import { schema } from './config.js';
import type { SlackIdentity } from './types.js';

export const slack = defineBackend({
  name: 'slack',
  schema,
  start: async (config, rt) => {
    const api = createSlackApi({
      botToken: config.bot_token,
      appToken: config.app_token,
      apiBase: config.api_base,
      timeoutMs: config.timeout,
    });
    const me = await api.call<SlackIdentity>('auth.test');
    // Checks the app token too; the URL is the first connection's.
    const url = await api.openConnection();
    rt.log(
      `chat: slack bot @${me.user ?? me.user_id} in ${me.team ?? 'an unnamed workspace'}, Socket Mode, ${String(allowedChats(config).size)} chat(s) allowed`,
    );
    const bot = new SlackBot(config, api, me, rt.core, rt.log);
    bot.start(url).catch((err: unknown) => {
      rt.log(`chat: slack receiving ended: ${errorText(err)}`);
      process.exit(1);
    });
    return bot;
  },
});
