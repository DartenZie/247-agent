import { defineBackend } from '../shared/backend.js';
import { allowedChats } from '../shared/config.js';
import { closeOnExit, listen } from '../shared/http.js';
import { WhatsAppBot } from './bot.js';
import { schema } from './config.js';
import { createWhatsAppApi } from './whatsapp.js';

export const whatsapp = defineBackend({
  name: 'whatsapp',
  schema,
  start: async (config, rt) => {
    const api = createWhatsAppApi(config);
    const me = await api.whoAmI();
    const bot = new WhatsAppBot(config, api, rt.core, rt.log);
    const { server, port } = await listen({
      listen: config.listen,
      path: config.path,
      handler: (req) => bot.webhook(req),
      log: rt.log,
    });
    closeOnExit(server);
    rt.log(
      `chat: whatsapp number ${me}, webhook on ${config.listen.host}:${String(port)}${config.path}, ${String(allowedChats(config).size)} chat(s) allowed`,
    );
    return bot;
  },
});
