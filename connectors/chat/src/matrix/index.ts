import { defineBackend } from '../shared/backend.js';
import { allowedChats } from '../shared/config.js';
import { schema } from './config.js';
import { createMatrixApi } from './matrix.js';
import { MatrixBot } from './matrix-bot.js';

export const matrix = defineBackend({
  name: 'matrix',
  schema,
  start: async (config, rt) => {
    const api = createMatrixApi({
      homeserver: config.homeserver,
      token: config.token,
      timeoutMs: config.timeout,
    });
    const bot = new MatrixBot(config, api, rt.core, rt.log);
    const me = await bot.init();
    rt.log(
      `chat: matrix user ${me} on ${config.homeserver}, syncing (${String(config.poll_timeout)}s), ${String(allowedChats(config).size)} chat(s) allowed`,
    );
    void bot.start();
    return bot;
  },
});
