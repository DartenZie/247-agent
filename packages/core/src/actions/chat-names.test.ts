import { describe, expect, it } from 'vitest';

import type { ChatControlPort } from '../bus/chat-control.js';
import type { InspectPort, InspectTask } from '../executor/inspect-port.js';
import { ChatAction } from './chat.js';
import type { ChatTurn } from './chat-extension.js';
import { chatNames } from './chat-names.js';
import { testContext } from './testing.js';

const task = (name: string, display_name: string | null): InspectTask => ({
  name,
  display_name,
  description: null,
  trigger: 'manual',
  paused: false,
  chat: false,
  schedule: null,
  next_fire: null,
  types: null,
});

const inspect: InspectPort = {
  tasks: () => [task('backup_home', 'Home backup'), task('hush', 'Quiet job'), task('plain', null)],
  eventNames: () => [
    { type: 'site.changed', display_name: 'Site change' },
    { type: 'task.hush.failed', display_name: 'Quiet job broke' },
  ],
  runs: () => [],
  run: () => undefined,
};

const turn = (type = 'chat.message'): ChatTurn => ({
  kind: type === 'chat.message' ? 'user' : 'event',
  conversation: { id: 1, connector: 'chat', chat_id: '42' },
  trigger: { ...testContext().event, type },
  people: () => [],
});

function block(o: {
  inspect?: string[];
  type?: string;
  startable?: string[];
  port?: InspectPort;
}): string | undefined {
  const action = ChatAction.parse({
    kind: 'chat',
    connector: 'chat',
    ...(o.inspect === undefined ? {} : { inspect: o.inspect }),
  });
  const ctx = {
    ...testContext(),
    inspect: o.port ?? inspect,
    ...(o.startable === undefined
      ? {}
      : {
          chatControl: {
            startable: () => (o.startable ?? []).map((name) => ({ name })),
          } as unknown as ChatControlPort,
        }),
  };
  return chatNames.system?.(turn(o.type), action, ctx)[0];
}

describe('the display names of a chat turn', () => {
  it('maps each named task and event type to what people call it', () => {
    const text = block({}) ?? '';
    expect(text.split('\n').slice(2)).toEqual([
      '{"task":"backup_home","display_name":"Home backup"}',
      '{"task":"hush","display_name":"Quiet job"}',
      '{"event":"site.changed","display_name":"Site change"}',
      '{"event":"task.hush.failed","display_name":"Quiet job broke"}',
    ]);
  });

  it('says nothing of a task inspect hides, unless the turn tells of it anyway', () => {
    const hidden = { inspect: ['backup_*'] };
    expect(block(hidden)).not.toMatch(/hush|Quiet/);
    expect(block({ ...hidden, startable: ['hush'] })).toContain('"Quiet job"');
    expect(block({ ...hidden, type: 'task.hush.failed' })).toContain('"Quiet job"');
  });

  it('adds no block when nothing has a display name', () => {
    const port = { ...inspect, tasks: () => [task('plain', null)], eventNames: () => [] };
    expect(block({ port })).toBeUndefined();
  });
});
