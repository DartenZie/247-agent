/**
 * The chat connector: one chat service per process, picked by `backend`. Ops `send`,
 * `ask`, `typing`, `questions`, `answer` and `close`; events `chat.message`, `chat.reply`
 * and, with `emit_sent`, `chat.sent`, the same shapes on every service. Spawned by the
 * core with the manifest's `config` in `OA_CONFIG_JSON`; see README.md.
 */
import { runConnector } from '@247-agent/connector-sdk';

import { pickBackend } from './backends.js';
import { chatTools } from './shared/tools.js';
import type { Bot } from './shared/types.js';

let bot: Bot | undefined;

await runConnector({
  version: '0.1.0',
  setup: async (rt) => {
    // Fails fast on a bad config or credential: the supervisor backs off.
    bot = await pickBackend(rt.env.config).start(rt.env.config, rt);
  },
  tools: () => {
    if (bot === undefined) {
      throw new Error('chat: setup did not run');
    }
    return chatTools(bot);
  },
});
