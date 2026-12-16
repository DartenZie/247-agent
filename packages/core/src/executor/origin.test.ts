import { afterEach, beforeEach, describe, expect, it } from 'vitest';

import { join } from 'node:path';

import { runSequence } from '../actions/sequence.js';
import { runShell } from '../actions/shell.js';
import type { ActionRunner, ActionRunners } from '../actions/types.js';
import { runWait } from '../actions/wait.js';
import { createBus, type EventBus } from '../bus/bus.js';
import { CHAT_REFUSED, compileConfig } from '../bus/matcher.js';
import { chatOrigin, runOrigins } from '../bus/origin.js';
import { testEnv, type TestEnv } from '../bus/testing.js';
import { TasksFile, type TaskConfig } from '../config/schema.js';
import type { EventRecord } from '../store/types.js';
import { Executor } from './executor.js';

/**
 * The seam #311's `chat` action uses: what a `chat` run's `emit` rules publish carries its
 * origin; its lifecycle events inherit the trigger's. Any other run that a chat-origin
 * event resumed publishes with that origin from then on. The kind has no schema yet, so
 * the `chat` task is a parsed task with its action swapped.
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
    // The shape of approve_general_change in docs/examples/website-updates.yaml.
    {
      name: 'gate',
      trigger: { kind: 'event', type: 'x.request' },
      action: {
        kind: 'sequence',
        steps: [
          { kind: 'wait', for: { type: 'x.reply' }, timeout: '1h' },
          { kind: 'wait', for: { type: 'x.second' }, timeout: '1h' },
          {
            kind: 'shell',
            cmd: ['sh', '-c', 'test -f "$M" || { touch "$M"; exit 1; }'],
            env: { M: '${env.MARKER}' },
          },
        ],
      },
      retry: { attempts: 2, backoff: 'fixed', base: '10ms' },
      emit: [{ type: 'x.deploy' }],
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
    runners: {
      shell: runShell,
      wait: runWait,
      sequence: runSequence,
      chat,
    } as unknown as ActionRunners,
    env: { MARKER: join(env.dir, 'marker') },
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
  it('marks a chat task’s emits, never its lifecycle; other runs take the wait origin', () => {
    expect(runOrigins(assistant)).toEqual({ lifecycle: undefined, emit: ORIGIN });
    expect(runOrigins(assistant, 'chat:other')).toEqual({ lifecycle: undefined, emit: ORIGIN });
    expect(runOrigins(parsed.tasks[1])).toEqual({ lifecycle: undefined, emit: undefined });
    expect(runOrigins(parsed.tasks[1], 'chat:other')).toEqual({
      lifecycle: 'chat:other',
      emit: 'chat:other',
    });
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
    // A turn a person's message opened: its lifecycle events have no origin.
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

  it('gives a chat run’s lifecycle events the origin of its trigger', async () => {
    const ex = make(() => Promise.reject(new Error('model down')));
    publish('chat.message', 'chat:other'); // an event turn: another chat task's chain
    await settle(ex);
    expect(byType('task.assistant.failed')).toMatchObject([{ origin: 'chat:other' }]);
  });

  it('does not give a chat run’s lifecycle events the origin of an event that resumed it', async () => {
    const ex = make((_action, ctx) =>
      ctx.resume === undefined
        ? ctx.suspend({ type: 'x.turn', on_timeout: 'fail' }, null)
        : Promise.resolve('ok'),
    );
    publish('chat.message');
    await settle(ex);
    publish('x.turn', 'chat:other');
    await settle(ex);
    expect(byType('task.assistant.succeeded')).toMatchObject([{ origin: null }]);
    expect(byType('x.asked')).toMatchObject([{ origin: ORIGIN }]);
  });

  it('gives a cancelled chat run’s lifecycle event the origin of its trigger', async () => {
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
      { parent_id: message.id, origin: ORIGIN },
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

describe('a run that a chat-origin event resumed', () => {
  function runOf(task: string): string {
    const run = env.store.runs.list({ task })[0];
    if (run === undefined) {
      throw new Error('no run');
    }
    return run.id;
  }

  it('publishes with that origin through later waits and a retry, so a vetoed task is not reached', async () => {
    const ex = make(() => Promise.resolve('ok'));
    const request = publish('x.request'); // a person's request: no origin
    await settle(ex);
    publish('x.reply', ORIGIN); // chat answers the question
    await settle(ex);
    publish('x.second'); // a person ends the second wait; the shell step fails once
    await settle(ex);
    expect(env.store.runs.getById(runOf('gate'))).toMatchObject({
      status: 'succeeded',
      attempt: 2,
    });
    expect(byType('task.gate.succeeded')).toMatchObject([
      { parent_id: request.id, origin: ORIGIN },
    ]);
    expect(byType('x.deploy')).toMatchObject([{ parent_id: request.id, origin: ORIGIN }]);
    expect(env.store.runs.list({ task: 'deploy' })).toEqual([]);
    expect(byType(CHAT_REFUSED)).toMatchObject([{ payload: { task: 'deploy' } }]);
  });

  it('keeps the origin across a restart', async () => {
    let ex = make(() => Promise.resolve('ok'));
    publish('x.request');
    await settle(ex);
    await ex.stop();
    publish('x.reply', ORIGIN);
    publish('x.second');
    bus.dispatcher.drain(); // ends the first wait while no executor runs
    ex = make(() => Promise.resolve('ok'));
    await settle(ex);
    expect(byType('x.deploy')).toMatchObject([{ origin: ORIGIN }]);
  });

  it('cancels with the origin', async () => {
    const ex = make(() => Promise.resolve('ok'));
    publish('x.request');
    await settle(ex);
    publish('x.reply', ORIGIN);
    await settle(ex);
    expect(env.store.runs.getById(runOf('gate'))?.status).toBe('waiting');
    await ex.cancel(runOf('gate'));
    expect(byType('task.gate.cancelled')).toMatchObject([{ origin: ORIGIN }]);
  });

  it('keeps the trigger’s origin when it has one', async () => {
    const ex = make(() => Promise.resolve('ok'));
    publish('x.request', 'chat:first');
    await settle(ex);
    publish('x.reply', ORIGIN);
    publish('x.second');
    await settle(ex);
    expect(byType('x.deploy')).toMatchObject([{ origin: 'chat:first' }]);
  });

  it('publishes without an origin when no wait ended on one', async () => {
    const ex = make(() => Promise.resolve('ok'));
    publish('x.request');
    await settle(ex);
    publish('x.reply');
    publish('x.second');
    await settle(ex);
    expect(byType('x.deploy')).toMatchObject([{ origin: null }]);
    expect(env.store.runs.list({ task: 'deploy' })).toHaveLength(1);
  });
});
