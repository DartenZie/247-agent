import { defineBackend } from '../shared/backend.js';
import { allowedChats } from '../shared/config.js';
import { closeOnExit, listen } from '../shared/http.js';
import { TeamsApi } from './api.js';
import { TeamsBot } from './bot.js';
import { schema } from './config.js';

export const teams = defineBackend({
  name: 'teams',
  schema,
  start: async (config, rt) => {
    const api = new TeamsApi({
      appId: config.app_id,
      appSecret: config.app_secret,
      tenantId: config.tenant_id,
      timeoutMs: config.timeout,
    });
    // Proves the app id, the secret and the tenant, and warms the cache.
    await api.accessToken();
    const bot = new TeamsBot({ config, api, core: rt.core, log: rt.log });
    void bot.prefetchKeys();
    const { server, port } = await listen({
      listen: config.listen,
      path: config.path,
      handler: (req) => bot.handle(req),
      log: rt.log,
    });
    closeOnExit(server);
    rt.log(
      `chat: teams bot ${config.app_id}, listening on ${config.listen.host}:${String(port)}${config.path}, ${String(allowedChats(config).size)} chat(s) allowed`,
    );
    return bot;
  },
});
