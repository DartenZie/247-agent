import { defineBackend } from '../shared/backend.js';
import { closeOnExit } from '../shared/http.js';
import { schema } from './config.js';
import { startMessenger } from './start.js';

export const messenger = defineBackend({
  name: 'messenger',
  schema,
  start: async (config, rt) => {
    const { bot, server } = await startMessenger(config, rt);
    closeOnExit(server);
    return bot;
  },
});
