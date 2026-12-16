import { afterEach, beforeEach, describe, expect, it } from 'vitest';

import { runShell } from '../actions/shell.js';
import type { ActionRunner, ActionRunners } from '../actions/types.js';
import { createBus, type EventBus } from '../bus/bus.js';
import { CHAT_REFUSED, compileConfig } from '../bus/matcher.js';
import { chatOrigin, runOrigins } from '../bus/origin.js';
import { testEnv, type TestEnv } from '../bus/testing.js';
import { TasksFile, type TaskConfig } from '../config/schema.js';
import type { EventRecord } from '../store/types.js';
import { Executor } from './executor.js';

/**
 * The seam #311's `chat` action uses: what a `chat` run's `emit` rules publish carries its
 * origin, its lifecycle events carry none. The kind has no schema yet, so the `chat` task
 * is a parsed task with its action swapped.
 */
const parsed = TasksFile.parse({
  tasks: [
    {
      name: 'assistant',
      trigger: { kind: 'event', type: 'chat.message' },
      action: { kind: 'shell', cmd: ['true'] },
      emit: [
        { type: 'x.asked', when: "result != 'fail'", payload: { n: 1 } },
        { type: 'x.item', each: '${`[1, 2]`}', payload: '${item}' },
      ],
    },
    {
      name: 'relay',
      trigger: { kind: 'event', type: 'x.asked' },
      action: { kind: 'shell', cmd: ['true'] },
      emit: [{ type: 'x.deploy' }],
    },
    {
      name: 'deploy',
      trigger: { kind: 'event', type: 'x.deploy' },
      action: { kind: 'shell', cmd: ['true'] },
      chat: false,
    },
  ],
});
const assistant = {
  ...parsed.tasks[0],
  action: { kind: 'chat' },
} as unknown as TaskConfig;
const tasks = compileConfig({ tasks: [assistant, ...parsed.tasks.slice(1)] });
const ORIGIN = chatOrigin('assistant');

let env: TestEnv;
let bus: EventBus;
let executor: Executor | undefined;

beforeEach(() => {
  env = testEnv();
  bus = createBus({ store: env.store, clock: env.clock, log: env.log });
  bus.dispatcher.setConfig(tasks);
});
afterEach(async () => {
  await executor?.stop();
  executor = undefined;
  env.close();
});

function make(chat: ActionRunner): Executor {
  executor = new Executor({
    store: env.store,
    bus,
    clock: env.clock,
    log: env.log,
    config: () => tasks,
    runners: { shell: runShell, chat } as unknown as ActionRunners,
  });
  executor.start();
  return executor;
}

function publish(type: string, origin?: string): EventRecord {
  const r = bus.publish({ type, source: 'chat', origin });
  if (r.status !== 'inserted') {
    throw new Error('dup');
  }
  return r.event;
}

async function settle(ex: Executor): Promise<void> {
  for (let i = 0; i < 5; i++) {
    bus.dispatcher.drain();
    await ex.idle();
  }
}

const byType = (type: string): EventRecord[] =>
  env.store.events.listAfter(0, 100).filter((e) => e.type === type);

describe('runOrigins', () => {
  it('marks a chat task’s emits and clears its lifecycle origin; other tasks inherit', () => {
    expect(runOrigins(assistant)).toEqual({ lifecycle: null, emit: ORIGIN });
    expect(runOrigins(parsed.tasks[1])).toEqual({ lifecycle: undefined, emit: undefined });
    expect(runOrigins(undefined)).toEqual({ lifecycle: undefined, emit: undefined });
  });
});

describe('origin of the events a run publishes', () => {
  it('gives a chat run’s emits its origin, which follows the chain to a vetoed task', async () => {
    const ex = make(() => Promise.resolve('ok'));
    const message = publish('chat.message');
    await settle(ex);

    expect(byType('x.asked')).toMatchObject([{ parent_id: message.id, origin: ORIGIN }]);
    expect(byType('x.item').map((e) => e.origin)).toEqual([ORIGIN, ORIGIN]);
    expect(byType('task.assistant.succeeded')).toMatchObject([{ origin: null }]);
    // Two hops on: relay inherits it, deploy is refused.
    expect(byType('task.relay.succeeded')).toMatchObject([{ origin: ORIGIN }]);
    const [deploy] = byType('x.deploy');
    expect(deploy?.origin).toBe(ORIGIN);
    expect(env.store.runs.list({ task: 'deploy' })).toEqual([]);
    expect(byType(CHAT_REFUSED)).toMatchObject([
      { parent_id: deploy?.id, payload: { task: 'deploy' } },
    ]);
  });

  it('publishes a chat run’s lifecycle events without the origin of its trigger', async () => {
    const ex = make(() => Promise.reject(new Error('model down')));
    publish('chat.message', ORIGIN); // an event turn: the trigger came from a chat chain
    await settle(ex);
    expect(byType('task.assistant.failed')).toMatchObject([{ origin: null }]);
  });

  it('publishes a cancelled chat run’s lifecycle event without the origin', async () => {
    const ex = make(
      (_action, ctx) =>
        new Promise((_resolve, reject) => {
          ctx.signal.addEventListener('abort', () => {
            reject(ctx.signal.reason as Error);
          });
        }),
    );
    const message = publish('chat.message', ORIGIN);
    bus.dispatcher.drain();
    const run = env.store.runs.list({ task: 'assistant' })[0];
    if (run === undefined) {
      throw new Error('no run');
    }
    for (let i = 0; i < 100 && env.store.runs.getById(run.id)?.status !== 'running'; i++) {
      await new Promise((r) => setTimeout(r, 5));
    }
    await ex.cancel(run.id);
    expect(byType('task.assistant.cancelled')).toMatchObject([
      { parent_id: message.id, origin: null },
    ]);
  });

  it('lets the events of any other run inherit its trigger’s origin', async () => {
    const ex = make(() => Promise.resolve('ok'));
    const asked = publish('x.asked', ORIGIN);
    await settle(ex);
    expect(byType('task.relay.succeeded')).toMatchObject([{ parent_id: asked.id, origin: ORIGIN }]);
    expect(byType('x.deploy')).toMatchObject([{ parent_id: asked.id, origin: ORIGIN }]);
  });
});
