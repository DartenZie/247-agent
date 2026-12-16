import { afterEach, beforeEach, describe, expect, it } from 'vitest';

import { createBus, type EventBus } from './bus.js';
import {
  ChainLimitError,
  InvalidParamsError,
  runTaskManually,
  TaskVetoedError,
  UnknownTaskError,
} from './manual.js';
import { CHAT_REFUSED } from './matcher.js';
import { config, shell, testEnv, type TestEnv } from './testing.js';

let env: TestEnv;
let bus: EventBus;
const tasks = config([
  { name: 'poll', trigger: { kind: 'cron', schedule: '* * * * *' }, action: shell },
  { name: 'e', trigger: { kind: 'event', type: 'x.y', filter: 'payload.never' }, action: shell },
  { name: 'm', trigger: { kind: 'manual' }, action: shell },
  { name: 'guarded', trigger: { kind: 'manual' }, action: shell, chat: false },
  {
    name: 'greet',
    trigger: {
      kind: 'manual',
      params: {
        name: { type: 'string' },
        age: { type: 'integer', required: false },
        loud: { type: 'boolean', default: false },
        env: { enum: ['staging', 'prod'], default: 'staging' },
      },
    },
    action: shell,
  },
]);

beforeEach(() => {
  env = testEnv();
  bus = createBus({ store: env.store, clock: env.clock, log: env.log });
  bus.dispatcher.setConfig(tasks);
});
afterEach(() => {
  bus.dispatcher.stop();
  env.close();
});

describe('runTaskManually', () => {
  it('queues a run synchronously with the input preserved in the event', () => {
    const { event_id, run } = runTaskManually(bus, env.store, tasks, 'm', {
      type: 'x.y',
      payload: { hello: 1 },
      correlation_id: 'cor_manual',
    });
    expect(run).toMatchObject({
      task: 'm',
      status: 'queued',
      event_id,
      correlation_id: 'cor_manual',
    });
    expect(env.store.events.getById(event_id)).toMatchObject({
      type: 'manual.run',
      source: 'manual',
      payload: { task: 'm', event: { type: 'x.y', payload: { hello: 1 } } },
    });
    expect(env.store.runs.listByStatus('queued')).toHaveLength(1);
  });

  it('works without input and for any trigger kind, ignoring filters and overlap skip', () => {
    expect(runTaskManually(bus, env.store, tasks, 'e').run.task).toBe('e');
    const first = runTaskManually(bus, env.store, tasks, 'poll');
    const second = runTaskManually(bus, env.store, tasks, 'poll');
    expect(first.run.id).not.toBe(second.run.id);
    expect(
      env.store.runs
        .listByStatus('queued')
        .map((r) => r.task)
        .sort(),
    ).toEqual(['e', 'poll', 'poll']);
  });

  it('validates declared params, fills defaults and converts strings to the declared type', () => {
    const { event_id } = runTaskManually(bus, env.store, tasks, 'greet', {
      payload: { name: 'Ada', age: '36', loud: 'true' },
    });
    expect(env.store.events.getById(event_id)?.payload).toEqual({
      task: 'greet',
      event: {
        type: 'manual.input',
        payload: { name: 'Ada', age: 36, loud: true, env: 'staging' },
      },
    });
  });

  it('rejects missing, unknown and invalid params, naming each, without publishing', () => {
    const attempt = (payload?: unknown) => {
      try {
        runTaskManually(
          bus,
          env.store,
          tasks,
          'greet',
          payload === undefined ? undefined : { payload: payload as never },
        );
      } catch (err) {
        expect(err).toBeInstanceOf(InvalidParamsError);
        return (err as InvalidParamsError).issues;
      }
      throw new Error('expected InvalidParamsError');
    };
    expect(attempt()).toEqual([{ path: 'name', message: 'required parameter is missing' }]);
    expect(attempt({ nmae: 'Ada', age: 'old', env: 'dev', loud: 'maybe' })).toEqual([
      { path: 'name', message: 'required parameter is missing' },
      { path: 'age', message: 'expected integer, got string "old"' },
      { path: 'loud', message: 'expected boolean, got string "maybe"' },
      { path: 'env', message: 'expected one of "staging", "prod", got "dev"' },
      { path: 'nmae', message: 'unknown parameter; declared: name, age, loud, env' },
    ]);
    expect(attempt(['Ada'])).toEqual([
      { path: '', message: 'parameters must be an object, got array' },
    ]);
    expect(env.store.events.listAfter(0, 10)).toEqual([]);
  });

  it('reads only own payload keys and converts only plain decimal numbers', () => {
    const odd = config([
      {
        name: 'odd',
        trigger: {
          kind: 'manual',
          params: {
            constructor: { required: false },
            n: { type: 'integer', required: false },
            tags: { type: 'array', required: false },
          },
        },
        action: shell,
      },
    ]);
    bus.dispatcher.setConfig(odd);
    const payload = (p: Record<string, string>) =>
      env.store.events.getById(runTaskManually(bus, env.store, odd, 'odd', { payload: p }).event_id)
        ?.payload;
    expect(payload({})).toMatchObject({ event: { payload: {} } });
    expect(payload({ n: '-12', tags: '["a"]' })).toMatchObject({
      event: { payload: { n: -12, tags: ['a'] } },
    });
    for (const n of ['0x10', ' 3', '9007199254740993']) {
      expect(() => runTaskManually(bus, env.store, odd, 'odd', { payload: { n } })).toThrow(
        InvalidParamsError,
      );
    }
  });

  it('rejects unknown tasks without publishing anything', () => {
    expect(() => runTaskManually(bus, env.store, tasks, 'nope')).toThrow(UnknownTaskError);
    expect(env.store.events.listAfter(0, 10)).toEqual([]);
  });

  describe('on behalf of the core (a chat tool)', () => {
    const origin = 'chat:assistant';

    it('publishes the manual.run as a child with an origin and a dedup key', () => {
      const parent = bus.publish({ type: 'chat.message', source: 'chat' });
      if (parent.status !== 'inserted') {
        throw new Error('dup');
      }
      const chain = { parent_id: parent.event.id, origin, dedup_key: 'chat:run_1:call_1' };
      const first = runTaskManually(bus, env.store, tasks, 'm', undefined, chain);
      expect(env.store.events.getById(first.event_id)).toMatchObject({
        type: 'manual.run',
        parent_id: parent.event.id,
        correlation_id: parent.event.correlation_id,
        origin,
        dedup_key: 'chat:run_1:call_1',
      });
      // A retried tool call: the same run, no second event.
      const again = runTaskManually(bus, env.store, tasks, 'm', undefined, chain);
      expect(again).toEqual(first);
      expect(env.store.events.listAfter(0, 10)).toHaveLength(2);
    });

    it('refuses a vetoed task with TaskVetoedError and leaves a chat.refused', () => {
      expect(() =>
        runTaskManually(bus, env.store, tasks, 'guarded', undefined, { origin }),
      ).toThrow(TaskVetoedError);
      expect(env.store.runs.list({ task: 'guarded' })).toEqual([]);
      expect(env.store.events.list({ type: CHAT_REFUSED })).toMatchObject([
        { payload: { task: 'guarded', event_type: 'manual.run' } },
      ]);
      // A human's `oa run` is unaffected.
      expect(runTaskManually(bus, env.store, tasks, 'guarded').run.task).toBe('guarded');
    });

    it('refuses a vetoed task when the origin comes from the parent', () => {
      const parent = bus.publish({ type: 'x.asked', source: 'task:assistant', origin });
      if (parent.status !== 'inserted') {
        throw new Error('dup');
      }
      expect(() =>
        runTaskManually(bus, env.store, tasks, 'guarded', undefined, {
          parent_id: parent.event.id,
          dedup_key: 'k1',
        }),
      ).toThrow(TaskVetoedError);
      // And again on a retry with the same key.
      expect(() =>
        runTaskManually(bus, env.store, tasks, 'guarded', undefined, {
          parent_id: parent.event.id,
          dedup_key: 'k1',
        }),
      ).toThrow(TaskVetoedError);
    });

    it('returns the first call’s run on a retry after a pause or a reload', () => {
      const chain = { origin, dedup_key: 'chat:run_1:call_2' };
      const first = runTaskManually(bus, env.store, tasks, 'm', undefined, chain);
      env.store.pauses.pause('m', env.clock.now().toISOString());
      expect(runTaskManually(bus, env.store, tasks, 'm', undefined, chain)).toEqual(first);
      const reloaded = config([{ name: 'other', trigger: { kind: 'manual' }, action: shell }]);
      bus.dispatcher.setConfig(reloaded);
      expect(runTaskManually(bus, env.store, reloaded, 'm', undefined, chain)).toEqual(first);
      // A new key still gets the checks.
      expect(() =>
        runTaskManually(bus, env.store, reloaded, 'm', undefined, { origin, dedup_key: 'new' }),
      ).toThrow(UnknownTaskError);
    });

    it('throws ChainLimitError when the parent’s chain is too deep, vetoed task or not', () => {
      bus.dispatcher.configure({ maxDepth: 1 });
      const root = bus.publish({ type: 'chat.message', source: 'chat' });
      if (root.status !== 'inserted') {
        throw new Error('dup');
      }
      const deep = bus.publish({
        type: 'x.asked',
        source: 'task:a',
        parent_id: root.event.id,
        origin,
      });
      if (deep.status !== 'inserted') {
        throw new Error('dup');
      }
      for (const task of ['m', 'guarded']) {
        const err = (() => {
          try {
            runTaskManually(bus, env.store, tasks, task, undefined, { parent_id: deep.event.id });
          } catch (e) {
            return e;
          }
          return undefined;
        })();
        expect(err, task).toBeInstanceOf(ChainLimitError);
        expect(err).toMatchObject({ task, reason: 'depth' });
      }
      expect(env.store.events.list({ type: CHAT_REFUSED })).toEqual([]);
    });
  });
});
