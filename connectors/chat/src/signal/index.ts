import { defineBackend } from '../shared/backend.js';
import { allowedChats } from '../shared/config.js';
import { errorText } from '../shared/state.js';
import { schema } from './config.js';
import { findAccount, SignalBot } from './signal-bot.js';
import { createSignalApi } from './signal.js';

export const signal = defineBackend({
  name: 'signal',
  schema,
  start: async (config, rt) => {
    const api = createSignalApi({
      url: config.url,
      account: config.account,
      timeoutMs: config.timeout,
    });
    const self = await findAccount(api, config.account);
    rt.log(
      `chat: signal account ${self.aci} on ${config.url}, ${String(allowedChats(config).size)} chat(s) allowed`,
    );
    const bot = new SignalBot(config, api, self, rt.core, rt.log);
    bot.start().catch((err: unknown) => {
      rt.log(`chat: the signal event loop failed: ${errorText(err)}`);
      process.exit(1);
    });
    return bot;
  },
});
