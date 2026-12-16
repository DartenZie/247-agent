import { describe, expect, it } from 'vitest';

import { ChatAction } from './chat.js';
import type { ChatTurn } from './chat-extension.js';
import { CHAT_EXTENSIONS, chatToolNames } from './chat-registry.js';
import { testContext } from './testing.js';

const turn: ChatTurn = {
  kind: 'user',
  conversation: { id: 1, connector: 'chat', chat_id: '42' },
  trigger: testContext().event,
  people: () => [],
};

describe('the chat registry', () => {
  it('declares in toolNames every tool an extension offers, so a tools list can name it', () => {
    const action = ChatAction.parse({ kind: 'chat', connector: 'chat' });
    for (const ext of CHAT_EXTENSIONS) {
      const offered = (ext.tools?.(turn, action, testContext()) ?? []).map((t) => t.name);
      expect(ext.toolNames ?? [], ext.name).toEqual(expect.arrayContaining(offered));
    }
  });

  it('names each tool once', () => {
    const all = CHAT_EXTENSIONS.flatMap((e) => e.toolNames ?? []);
    expect(new Set(all).size).toBe(all.length);
    expect(chatToolNames()).toEqual(
      expect.arrayContaining([
        'forget',
        'get_run',
        'list_runs',
        'list_tasks',
        'remember',
        'search_history',
      ]),
    );
  });
});
