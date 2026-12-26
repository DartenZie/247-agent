import { defineBackend } from '../shared/backend.js';
import { allowedChats } from '../shared/config.js';
import { closeOnExit, listen } from '../shared/http.js';
import { createLineApi } from './api.js';
import { LineBot } from './bot.js';
import { schema } from './config.js';

export const line = defineBackend({
  name: 'line',
  schema,
  start: async (config, rt) => {
    const api = createLineApi({
      token: config.channel_access_token,
      secret: config.channel_secret,
      apiBase: config.api_base,
      timeoutMs: config.timeout,
    });
    const me = await api.botInfo();
    const bot = new LineBot({ config, api, core: rt.core, log: rt.log });
    const { server, port } = await listen({
      listen: config.listen,
      path: config.path,
      handler: (req) => bot.webhook(req),
      log: rt.log,
    });
    closeOnExit(server);
    rt.log(
      `chat: line bot ${me.displayName} (${me.basicId}), listening on ${config.listen.host}:${String(port)}${config.path}, ${String(allowedChats(config).size)} chat(s) allowed`,
    );
    return bot;
  },
});
