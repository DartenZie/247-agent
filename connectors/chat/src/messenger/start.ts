/** Signs the Page in and starts listening; `index.ts` runs it, tests with a fake `fetch`. */
import type { Server } from 'node:http';

import type { ConnectorRuntime, FetchLike } from '@247-agent/connector-sdk';

import { allowedChats } from '../shared/config.js';
import { ChatEngine } from '../shared/engine.js';
import { listen } from '../shared/http.js';
import type { CoreLike } from '../shared/types.js';
import type { MessengerConfig } from './config.js';
import { messengerDriver } from './driver.js';
import { createMessengerApi } from './messenger.js';
import { Profiles } from './profiles.js';
import { Webhook } from './webhook.js';

export async function startMessenger(
  config: MessengerConfig,
  rt: { core: CoreLike; log: ConnectorRuntime['log'] },
  fetch?: FetchLike,
): Promise<{ bot: ChatEngine; server: Server; port: number }> {
  const api = createMessengerApi({
    pageId: config.page_id,
    token: config.page_access_token,
    appSecret: config.app_secret,
    apiBase: config.api_base,
    version: config.graph_version,
    timeoutMs: config.timeout,
    fetch,
  });
  const me = await api.whoAmI();
  if (me.id !== config.page_id) {
    throw new Error(
      `page_access_token belongs to ${me.id}, not to page_id ${config.page_id}: it must be the Page's own token, not a user's`,
    );
  }
  const driver = messengerDriver(api);
  const bot = new ChatEngine({ config, driver, core: rt.core, log: rt.log });
  const webhook = new Webhook(config, bot, driver, new Profiles(api, rt.log), rt.log);
  const { server, port } = await listen({
    listen: config.listen,
    path: config.path,
    handler: (req) => webhook.handle(req),
    log: rt.log,
  });
  rt.log(
    `chat: messenger page ${JSON.stringify(me.name)}, listening on ${config.listen.host}:${String(port)}${config.path}, ${String(allowedChats(config).size)} chat(s) allowed`,
  );
  return { bot, server, port };
}
