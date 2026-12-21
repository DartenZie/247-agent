import { existsSync, readFileSync } from 'node:fs';
import { join } from 'node:path';

import { afterEach, beforeEach, describe, expect, it } from 'vitest';

import { runConnector } from '../actions/connector.js';
import { NonRetryableError, type ActionRunner, type ActionRunners } from '../actions/types.js';
import { createBus, type EventBus } from '../bus/bus.js';
import { runTaskManually } from '../bus/manual.js';
import { type CompiledConfig, taskSource } from '../bus/matcher.js';
import { config, shell, testEnv, type TestEnv } from '../bus/testing.js';
import { runSequence } from '../actions/sequence.js';
import { runShell } from '../actions/shell.js';
import { parseManifest } from '../config/connector.js';
import { AgentGoneError } from '../connectors/acp.js';
import { Metrics } from '../metrics.js';
import { ConnectorSupervisor } from '../connectors/supervisor.js';
import { createSecretsBackend, SecretsConfig, staticSecrets } from '../secrets/secrets.js';
import type { EventRecord } from '../store/types.js';
import { Executor, type ExecutorOptions } from './executor.js';

const tasks = config([
  {
    name: 'echo',
    trigger: { kind: 'event', type: 'x.go' },
    action: { kind: 'shell', cmd: ['echo', 'hi'] },
  },
  {
    name: 'wide',
    trigger: { kind: 'event', type: 'x.wide' },
    action: shell,
    concurrency: 2,
  },
  { name: 'serial', trigger: { kind: 'event', type: 'x.serial' }, action: shell },
  {
    name: 'slow',
    trigger: { kind: 'event', type: 'x.slow' },
    action: { kind: 'shell', cmd: ['sleep', '30'] },
    timeout: '200ms',
  },
  {
    name: 'model',
    trigger: { kind: 'event', type: 'x.model' },
    action: { kind: 'agent', workspace: { kind: 'temp' }, tools: ['read'], prompt: 'x' },
  },
  {
    name: 'penv',
    trigger: { kind: 'event', type: 'x.penv' },
    action: { kind: 'shell', cmd: ['sh', '-c', 'echo "$MYAPP_X|$HOME"'] },
  },
]);

let env: TestEnv;
let bus: EventBus;
let executor: Executor | undefined;
let current: CompiledConfig;

beforeEach(() => {
  env = testEnv();
  current = tasks;
  bus = createBus({ store: env.store, clock: env.clock, log: env.log });
  bus.dispatcher.setConfig(tasks);
});
afterEach(async () => {
  await executor?.stop();
  executor = undefined;
  env.close();
});

function make(
  runners: ActionRunners = { shell: runShell },
  workers = 4,
  opts: Partial<ExecutorOptions> = {},
): Executor {
  executor = new Executor({
    ...opts,
    store: env.store,
    bus,
    clock: env.clock,
    log: env.log,
    config: () => current,
    runners,
    workers,
  });
  return executor;
}

function publish(type: string, payload: unknown = null): EventRecord {
  const r = bus.publish({ type, source: 'test', payload: payload as never });
  if (r.status !== 'inserted') {
    throw new Error('dup');
  }
  return r.event;
}

const events = (): EventRecord[] => env.store.events.listAfter(0, 100);
const lifecycle = (): EventRecord[] => events().filter((e) => e.type.startsWith('task.'));

/** A runner whose completion the test controls. */
function deferredRunner(): {
  runner: ActionRunner;
  active: () => number;
  calls: number;
  finish: (value?: unknown, err?: Error) => void;
} {
  const waiting: { resolve: (v: never) => void; reject: (e: Error) => void }[] = [];
  const state = {
    calls: 0,
    active: () => waiting.length,
    finish: (value: unknown = null, err?: Error) => {
      const w = waiting.shift();
      if (w === undefined) {
        throw new Error('nothing active');
      }
      if (err) {
        w.reject(err);
      } else {
        w.resolve(value as never);
      }
    },
    runner: ((_action, ctx) => {
      state.calls++;
      return new Promise((resolve, reject) => {
        waiting.push({ resolve, reject });
        ctx.signal.addEventListener('abort', () => {
          const i = waiting.findIndex((w) => w.reject === reject);
          if (i >= 0) {
            waiting.splice(i, 1);
          }
          reject(ctx.signal.reason instanceof Error ? ctx.signal.reason : new Error('abort'));
        });
      });
    }) as ActionRunner,
  };
  return state;
}

const tick = (): Promise<void> => new Promise((r) => setImmediate(r));

/** Resolves once `cond` holds; fails after `ms`. */
async function until(cond: () => boolean, ms = 2000): Promise<void> {
  const deadline = Date.now() + ms;
  while (!cond()) {
    if (Date.now() > deadline) {
      throw new Error('condition not met in time');
    }
    await new Promise((r) => setTimeout(r, 5));
  }
}

describe('Executor', () => {
  it('runs a queued shell action and publishes task.<name>.succeeded from the task', async () => {
    const ex = make();
    ex.start();
    const trigger = publish('x.go');
    bus.dispatcher.drain();
    await ex.idle();

    const run = env.store.runs.getByTaskAndEvent('echo', trigger.id);
    expect(run).toMatchObject({ status: 'succeeded', attempt: 1, result: 'hi', error: null });
    expect(run?.started_at).not.toBeNull();
    expect(run?.finished_at).not.toBeNull();

    const [done] = lifecycle();
    expect(done).toMatchObject({
      type: 'task.echo.succeeded',
      source: taskSource('echo'),
      parent_id: trigger.id,
      correlation_id: trigger.correlation_id,
      depth: 1,
      payload: { run_id: run?.id, task: 'echo', result: 'hi' },
    });
    expect(env.lines.filter((l) => l.msg === 'run.succeeded')).toMatchObject([
      { run_id: run?.id, task: 'echo', correlation_id: trigger.correlation_id },
    ]);
  });

  it('fails the run with the error message and publishes task.<name>.failed', async () => {
    const ex = make({ shell: () => Promise.reject(new Error('disk on fire')) });
    ex.start();
    const trigger = publish('x.go');
    bus.dispatcher.drain();
    await ex.idle();

    const run = env.store.runs.getByTaskAndEvent('echo', trigger.id);
    expect(run).toMatchObject({
      status: 'failed',
      attempt: 1,
      error: 'disk on fire',
      result: null,
    });
    expect(lifecycle()).toMatchObject([
      {
        type: 'task.echo.failed',
        source: taskSource('echo'),
        parent_id: trigger.id,
        payload: { run_id: run?.id, task: 'echo', error: 'disk on fire', attempt: 1 },
      },
    ]);
  });

  it('keeps stdout that is not JSON out of the stored run, the events and the log', async () => {
    const canary = 'sk-canary-on-stdout';
    current = config([
      {
        name: 'leaky',
        trigger: { kind: 'event', type: 'x.leaky' },
        action: { kind: 'shell', cmd: ['echo', `token=${canary}`], result: 'json_stdout' },
      },
    ]);
    bus.dispatcher.setConfig(current);
    const ex = make();
    ex.start();
    const trigger = publish('x.leaky');
    bus.dispatcher.drain();
    await ex.idle();
    const run = env.store.runs.getByTaskAndEvent('leaky', trigger.id);
    expect(run).toMatchObject({
      status: 'failed',
      error: 'stdout is not JSON: JSON syntax error at line 1, column 2: unexpected token',
    });
    expect(JSON.stringify(run)).not.toContain(canary);
    expect(JSON.stringify(events())).not.toContain(canary);
    expect(JSON.stringify(env.lines)).not.toContain(canary);
  });

  it('fails runs whose action kind has no runner or whose task was removed', async () => {
    const ex = make();
    ex.start();
    const m = publish('x.model');
    bus.dispatcher.drain();
    await ex.idle();
    const gone = publish('x.go');
    current = { tasks: [], byName: new Map() }; // a reload dropped every task
    bus.dispatcher.drain();
    await ex.idle();
    expect(env.store.runs.getByTaskAndEvent('model', m.id)?.error).toBe(
      'action kind "agent" has no runner',
    );
    expect(env.store.runs.getByTaskAndEvent('echo', gone.id)?.error).toBe(
      'task "echo" is no longer configured',
    );
  });

  it('enforces per-task concurrency and the global worker cap', async () => {
    const d = deferredRunner();
    const ex = make({ shell: d.runner }, 3);
    ex.start();
    for (let i = 0; i < 4; i++) {
      publish('x.wide', i);
    }
    publish('x.serial', 'a');
    publish('x.serial', 'b');
    bus.dispatcher.drain();
    await tick();
    // 2 wide (task cap) + 1 serial (task cap) = 3 = global cap; 2 wide + 1 serial pending.
    expect(d.active()).toBe(3);
    expect(ex.stats()).toEqual({ pending: 3, in_flight: 3 });
    expect(
      env.store.runs
        .listByStatus('running')
        .map((r) => r.task)
        .sort(),
    ).toEqual(['serial', 'wide', 'wide']);

    d.finish('one');
    await tick();
    expect(d.active()).toBe(3); // a third wide took the slot; serial still waits on its cap
    expect(
      env.store.runs
        .listByStatus('running')
        .map((r) => r.task)
        .sort(),
    ).toEqual(['serial', 'wide', 'wide']);

    while (d.active() > 0) {
      d.finish('done');
      await tick();
    }
    await ex.idle();
    expect(env.store.runs.listByStatus('succeeded')).toHaveLength(6);
    expect(d.calls).toBe(6);
  });

  describe('a run waiting out its retry backoff', () => {
    /**
     * `flaky`'s first attempt fails with a retryable error when the test calls `failFlaky`,
     * its second succeeds; `urgent` is held by `d`.
     */
    function setup(base: string): {
      ex: Executor;
      d: ReturnType<typeof deferredRunner>;
      flakyCalls: () => number;
      failFlaky: () => void;
    } {
      current = config([
        {
          name: 'flaky',
          trigger: { kind: 'event', type: 'x.flaky' },
          action: { kind: 'shell', cmd: ['flaky'] },
          retry: { attempts: 2, backoff: 'fixed', base },
        },
        { name: 'urgent', trigger: { kind: 'event', type: 'x.urgent' }, action: shell },
      ]);
      bus.dispatcher.setConfig(current);
      const d = deferredRunner();
      let flakyCalls = 0;
      let failFlaky = (): void => {
        throw new Error('flaky has not started');
      };
      const runner: ActionRunner = (action, ctx) => {
        if (ctx.run.task !== 'flaky') {
          return d.runner(action, ctx);
        }
        flakyCalls++;
        if (flakyCalls > 1) {
          return Promise.resolve('ok');
        }
        return new Promise((_resolve, reject) => {
          failFlaky = () => {
            reject(new Error('flaky'));
          };
        });
      };
      return {
        ex: make({ shell: runner }, 1),
        d,
        flakyCalls: () => flakyCalls,
        failFlaky: () => {
          failFlaky();
        },
      };
    }

    /** Starts `flaky`, queues `urgent` behind it, then fails `flaky`'s first attempt. */
    async function failWhileUrgentQueued(failFlaky: () => void): Promise<EventRecord> {
      const flaky = publish('x.flaky');
      bus.dispatcher.drain();
      await until(() => env.store.runs.listByStatus('running').length === 1);
      publish('x.urgent');
      bus.dispatcher.drain();
      await tick();
      failFlaky();
      return flaky;
    }

    it('frees its worker slot for other runs (#37)', async () => {
      const { ex, d, failFlaky } = setup('1h');
      ex.start();
      const flaky = await failWhileUrgentQueued(failFlaky);
      await until(() => d.active() === 1);
      d.finish('done');
      await until(() => env.store.runs.listByStatus('succeeded').length === 1);
      expect(env.store.runs.getByTaskAndEvent('flaky', flaky.id)).toMatchObject({
        status: 'running',
        attempt: 1,
        error: 'flaky',
      });

      // stop() cuts the backoff short and leaves the run for recovery.
      await ex.stop();
      expect(env.store.runs.getByTaskAndEvent('flaky', flaky.id)?.status).toBe('running');
    });

    it('takes a worker slot again before its next attempt', async () => {
      const { ex, d, flakyCalls, failFlaky } = setup('20ms');
      ex.start();
      // `urgent` takes the worker as soon as `flaky` backs off, before the 20ms are over.
      const flaky = await failWhileUrgentQueued(failFlaky);
      await until(() => d.active() === 1);

      // The backoff is over, but `urgent` holds the only worker.
      await new Promise((r) => setTimeout(r, 100));
      expect(flakyCalls()).toBe(1);

      d.finish('done');
      await ex.idle();
      expect(flakyCalls()).toBe(2);
      expect(env.store.runs.getByTaskAndEvent('flaky', flaky.id)).toMatchObject({
        status: 'succeeded',
        attempt: 2,
      });
    });

    it('succeeds without the earlier error and is timed from its first attempt (#88)', async () => {
      const { ex, d, failFlaky } = setup('10ms');
      ex.start();
      const flaky = await failWhileUrgentQueued(failFlaky);
      await until(() => d.active() === 1);
      env.clock.set('2026-09-19T10:00:02.000Z');
      d.finish('done');
      await ex.idle();
      expect(env.store.runs.getByTaskAndEvent('flaky', flaky.id)).toMatchObject({
        status: 'succeeded',
        attempt: 2,
        error: null,
        started_at: '2026-09-19T10:00:00.000Z',
        finished_at: '2026-09-19T10:00:02.000Z',
      });
    });
  });

  it('times out a run by the task timeout and kills the process', async () => {
    const ex = make();
    ex.start();
    const t = publish('x.slow');
    bus.dispatcher.drain();
    const started = Date.now();
    await ex.idle();
    expect(Date.now() - started).toBeLessThan(5000);
    expect(env.store.runs.getByTaskAndEvent('slow', t.id)).toMatchObject({
      status: 'failed',
      error: 'timed out after 200ms',
    });
    expect(lifecycle().map((e) => e.type)).toEqual(['task.slow.failed']);
  });

  it('adopts queued runs and fails interrupted running ones on start', async () => {
    // Two runs dispatched by a previous process: one never started, one mid-flight.
    const a = publish('x.go');
    const b = publish('x.go');
    bus.dispatcher.drain();
    const runB = env.store.runs.getByTaskAndEvent('echo', b.id);
    env.store.runs.setStatus(runB?.id ?? '', 'running', { started_at: 'earlier', attempt: 1 });

    const ex = make();
    expect(ex.start()).toEqual({ interrupted: 1, resumed: 1, waiting: 0 });
    await ex.idle();

    expect(env.store.runs.getByTaskAndEvent('echo', a.id)).toMatchObject({
      status: 'succeeded',
      result: 'hi',
    });
    expect(env.store.runs.getByTaskAndEvent('echo', b.id)).toMatchObject({
      status: 'failed',
      attempt: 1,
      error: expect.stringMatching(/^interrupted/) as string,
    });
    expect(lifecycle().map((e) => [e.type, e.parent_id])).toEqual([
      ['task.echo.failed', b.id],
      ['task.echo.succeeded', a.id],
    ]);
  });

  it('runs each queued run exactly once even if the store and the dispatcher both hand it over', async () => {
    const d = deferredRunner();
    publish('x.go');
    bus.dispatcher.drain(); // queued in the store before the executor exists
    const ex = make({ shell: d.runner });
    ex.start(); // adopts it
    ex.enqueue(env.store.runs.listByStatus('running')); // a late hand-over of the same run
    await tick();
    expect(d.calls).toBe(1);
    d.finish();
    await ex.idle();
    expect(env.store.runs.listByStatus('succeeded')).toHaveLength(1);
  });

  it('stop() aborts runs in flight without spending their attempt, and leaves pending ones queued (#39)', async () => {
    const d = deferredRunner();
    const ex = make({ shell: d.runner }, 1);
    ex.start();
    const a = publish('x.serial');
    const b = publish('x.serial');
    bus.dispatcher.drain();
    await tick();
    expect(ex.stats()).toEqual({ pending: 1, in_flight: 1 });

    await ex.stop();
    expect(env.store.runs.getByTaskAndEvent('serial', a.id)).toMatchObject({
      status: 'running',
      attempt: 0,
    });
    expect(env.store.runs.getByTaskAndEvent('serial', b.id)?.status).toBe('queued');
    expect(lifecycle()).toEqual([]);
    expect(env.lines.some((l) => l.msg === 'run.abandoned')).toBe(true);

    // With `attempts: 1`, the next start reruns the aborted attempt instead of failing it.
    expect(ex.start()).toEqual({ interrupted: 0, resumed: 2, waiting: 0 });
    await until(() => d.active() === 1);
    d.finish('ok');
    await until(() => d.active() === 1);
    d.finish('ok');
    await ex.idle();
    expect(env.store.runs.getByTaskAndEvent('serial', a.id)).toMatchObject({
      status: 'succeeded',
      attempt: 1,
    });
    expect(env.store.runs.getByTaskAndEvent('serial', b.id)?.status).toBe('succeeded');
    expect(lifecycle().map((e) => e.type)).toEqual([
      'task.serial.succeeded',
      'task.serial.succeeded',
    ]);
  });

  describe('a stop with a grace window (#39)', () => {
    it('lets runs in flight finish and takes no new ones', async () => {
      const d = deferredRunner();
      const ex = make({ shell: d.runner });
      ex.configure({ stopGrace: '5s' });
      ex.start();
      const a = publish('x.serial');
      bus.dispatcher.drain();
      await until(() => d.active() === 1);

      const started = Date.now();
      const stopped = ex.stop();
      const b = publish('x.wide');
      bus.dispatcher.drain();
      await tick();
      expect(d.calls).toBe(1);
      d.finish('ok');
      await stopped;
      expect(Date.now() - started).toBeLessThan(2000);
      expect(env.store.runs.getByTaskAndEvent('serial', a.id)?.status).toBe('succeeded');
      expect(env.store.runs.getByTaskAndEvent('wide', b.id)?.status).toBe('queued');
    });

    it('aborts what is still in flight when the window ends', async () => {
      const d = deferredRunner();
      const ex = make({ shell: d.runner });
      ex.configure({ stopGrace: '50ms' });
      ex.start();
      const a = publish('x.serial');
      bus.dispatcher.drain();
      await until(() => d.active() === 1);

      const started = Date.now();
      await ex.stop();
      expect(Date.now() - started).toBeGreaterThanOrEqual(45);
      expect(d.active()).toBe(0);
      expect(env.store.runs.getByTaskAndEvent('serial', a.id)).toMatchObject({
        status: 'running',
        attempt: 0,
      });
      expect(lifecycle()).toEqual([]);
    });

    it('is skipped by a stop that asks for none', async () => {
      const d = deferredRunner();
      const ex = make({ shell: d.runner });
      ex.configure({ stopGrace: '5s' });
      ex.start();
      const a = publish('x.serial');
      bus.dispatcher.drain();
      await until(() => d.active() === 1);

      const started = Date.now();
      await ex.stop({ grace: false });
      expect(Date.now() - started).toBeLessThan(1000);
      expect(env.store.runs.getByTaskAndEvent('serial', a.id)).toMatchObject({
        status: 'running',
        attempt: 0,
      });
    });

    it('leaves a run that fails with attempts left to the next start', async () => {
      const d = deferredRunner();
      current = config([
        {
          name: 'retried',
          trigger: { kind: 'event', type: 'x.retried' },
          action: shell,
          retry: { attempts: 2, backoff: 'fixed', base: '1h' },
        },
      ]);
      bus.dispatcher.setConfig(current);
      const ex = make({ shell: d.runner });
      ex.configure({ stopGrace: '5s' });
      ex.start();
      const a = publish('x.retried');
      bus.dispatcher.drain();
      await until(() => d.active() === 1);

      const stopped = ex.stop();
      d.finish(undefined, new Error('flaky'));
      await stopped;
      expect(env.store.runs.getByTaskAndEvent('retried', a.id)).toMatchObject({
        status: 'running',
        attempt: 1,
        error: 'flaky',
      });
      expect(lifecycle()).toEqual([]);

      expect(ex.start()).toEqual({ interrupted: 0, resumed: 1, waiting: 0 });
      await until(() => d.active() === 1);
      d.finish('ok');
      await ex.idle();
      expect(env.store.runs.getByTaskAndEvent('retried', a.id)).toMatchObject({
        status: 'succeeded',
        attempt: 2,
      });
    });
  });

  describe('a queued run the executor was never handed (#104)', () => {
    /** Queues runs for `type` in the store through a dispatcher nobody listens to. */
    function queueBehindItsBack(type: string): EventRecord {
      const deaf = createBus({ store: env.store, clock: env.clock, log: env.log });
      deaf.dispatcher.setConfig(current);
      const e = publish(type);
      deaf.dispatcher.drain();
      return e;
    }

    it('is adopted from the store and run without a restart', async () => {
      const metrics = new Metrics();
      const ex = make({ shell: runShell }, 4, { adoptIntervalMs: 20, metrics });
      ex.start();
      const e = queueBehindItsBack('x.go');
      expect(env.store.runs.getByTaskAndEvent('echo', e.id)?.status).toBe('queued');
      await until(() => env.store.runs.getByTaskAndEvent('echo', e.id)?.status === 'succeeded');
      expect(lifecycle().map((l) => l.type)).toEqual(['task.echo.succeeded']);
      expect(env.lines.filter((l) => l.msg === 'run.adopted')).toMatchObject([
        { task: 'echo', run_id: env.store.runs.getByTaskAndEvent('echo', e.id)?.id },
      ]);
      expect(metrics.render()).toContain('oa_runs_adopted_total{task="echo"} 1');
    });

    it('does not adopt a run it already holds a second time', async () => {
      const d = deferredRunner();
      const ex = make({ shell: d.runner }, 4, { adoptIntervalMs: 10 });
      ex.start();
      publish('x.serial', 'a');
      publish('x.serial', 'b');
      bus.dispatcher.drain();
      await until(() => d.active() === 1);
      await new Promise((r) => setTimeout(r, 60)); // several sweeps over a pending run
      expect(d.calls).toBe(1);
      expect(ex.stats()).toEqual({ pending: 1, in_flight: 1 });
      d.finish('ok');
      await until(() => d.active() === 1);
      d.finish('ok');
      await ex.idle();
      expect(d.calls).toBe(2);
      // enqueue() refuses a known run anyway; the log pins that adopt() skips it first.
      expect(env.lines.some((l) => l.msg === 'run.adopted')).toBe(false);
    });

    it('is left queued for the next start once the executor stopped', async () => {
      const ex = make({ shell: runShell }, 4, { adoptIntervalMs: 10 });
      ex.start();
      await ex.stop();
      const e = queueBehindItsBack('x.go');
      await new Promise((r) => setTimeout(r, 60));
      expect(env.store.runs.getByTaskAndEvent('echo', e.id)?.status).toBe('queued');
    });
  });

  it('presents a manual run its inner event, or the manual.run event itself', async () => {
    const seen: EventRecord[] = [];
    const ex = make({
      shell: (_a, ctx) => {
        seen.push(ctx.event);
        return Promise.resolve(null);
      },
    });
    ex.start();
    const withInput = runTaskManually(bus, env.store, tasks, 'echo', {
      type: 'x.custom',
      payload: { a: 1 },
    });
    const bare = runTaskManually(bus, env.store, tasks, 'echo');
    await ex.idle();
    expect(seen).toMatchObject([
      { id: withInput.event_id, type: 'x.custom', payload: { a: 1 }, source: 'manual' },
      { id: bare.event_id, type: 'manual.run', payload: { task: 'echo', event: null } },
    ]);
  });
});

/**
 * The hold protocol of the `chat` action (docs/internal/store.md), as its runner follows it:
 * a run told `busy` parks on the holder's lifecycle event and acquires again when it
 * resumes; `read` ends it as absorbed. Real runs, one task with `concurrency: 1`.
 */
describe('the conversations port', () => {
  const KEY = { connector: 'chat', chat_id: '42' };
  /** Called in a run that was told `busy`, before it parks. */
  let onBusy: (holder: string) => void = () => undefined;

  const protocol: ActionRunner = async (_a, ctx) => {
    const port = ctx.conversations;
    if (port === undefined) {
      throw new Error('no conversations port');
    }
    const r = port.acquire(KEY);
    if (r.status === 'read') {
      return { absorbed_by: r.by };
    }
    if (r.status === 'duplicate') {
      return { duplicate: r.entry.id };
    }
    if (r.status === 'busy') {
      onBusy(r.holder);
      return ctx.suspend(
        {
          type: `task.${r.holder_task}.*`,
          filter: `payload.run_id == '${r.holder}'`,
          on_timeout: 'succeed',
        },
        { behind: r.holder },
      );
    }
    const userTurn = ctx.event.type === 'chat.message';
    const text = userTurn ? (ctx.event.payload as { text: string }).text : ctx.event.type;
    const resumedBy = ctx.resume?.event?.type;
    // `park` and `fail` wait for x.go first (a run_task wait, a confirmation); `park2` then
    // reads again and waits for x.end.
    if (['park', 'park2', 'fail'].includes(text) && resumedBy !== 'x.go' && resumedBy !== 'x.end') {
      port.catchUp(r.conversation.id);
      return ctx.suspend({ type: 'x.go', on_timeout: 'fail' }, null);
    }
    if (text === 'park2' && resumedBy === 'x.go') {
      port.catchUp(r.conversation.id);
      return ctx.suspend({ type: 'x.end', on_timeout: 'fail' }, null);
    }
    if (text === 'fail') {
      throw new NonRetryableError('the model is down');
    }
    // `crash`: the first attempt of a run that took over dies before it answers.
    if (text === 'crash' && r.taken_from !== undefined && !r.turn_started) {
      port.catchUp(r.conversation.id);
      return new Promise((_resolve, reject) => {
        ctx.signal.addEventListener('abort', () => {
          reject(new Error('stopped'));
        });
      });
    }
    const read = port
      .catchUp(r.conversation.id, { stopBeforeMessage: !userTurn })
      .map((e) => e.text);
    // The turn is built from the window, not from what catchUp returned.
    const window = port
      .entries(r.conversation.id)
      .filter((e) => e.kind === 'message')
      .map((e) => e.text);
    port.append(r.conversation.id, {
      role: 'assistant',
      kind: 'text',
      text: `answer to ${window.join(', ')}`,
      ref: `reply:${ctx.run.id}`,
    });
    port.release(r.conversation.id);
    return { read, window, taken_from: r.taken_from ?? null, turn_started: r.turn_started };
  };

  beforeEach(() => {
    onBusy = () => undefined;
    current = config([
      {
        name: 'assistant',
        trigger: { kind: 'event', type_any: ['chat.message', 'x.notice'] },
        action: shell,
        concurrency: 1,
      },
    ]);
    bus.dispatcher.setConfig(current);
  });

  const status = (id: string): string | undefined => env.store.runs.getById(id)?.status;
  const result = (id: string): unknown => env.store.runs.getById(id)?.result;
  const entries = (): unknown[] => {
    const conv = env.store.conversations.find(KEY);
    return env.store.conversations
      .entries(conv?.id ?? 0)
      .filter((e) => e.kind === 'message')
      .map((e) => [e.text, e.run_id]);
  };
  /** The replies the assistant appended, by run. */
  const replies = (): unknown[] => {
    const conv = env.store.conversations.find(KEY);
    return env.store.conversations
      .entries(conv?.id ?? 0)
      .filter((e) => e.role === 'assistant')
      .map((e) => [e.run_id, e.text]);
  };

  /** Publishes an event, dispatches it and returns the id of the assistant's run, if any. */
  function send(type: string, payload: unknown = null): string {
    const r = bus.publish({ type, source: 'chat', payload: payload as never });
    if (r.status !== 'inserted') {
      throw new Error('dup');
    }
    bus.dispatcher.drain();
    return env.store.runs.getByTaskAndEvent('assistant', r.event.id)?.id ?? '';
  }
  let n = 0;
  const say = (text: string): string =>
    send('chat.message', { text, chat_id: '42', message_id: ++n });
  /** Dispatches until every run has settled: a lifecycle event can end another run's wait. */
  async function settle(ex: Executor): Promise<void> {
    for (let i = 0; i < 10; i++) {
      bus.dispatcher.drain();
      await ex.idle();
    }
  }

  it('reads a message that came while the holder waited in a later turn of its own', async () => {
    const ex = make({ shell: protocol });
    ex.start();
    const a = say('park');
    await until(() => status(a) === 'waiting');
    const b = say('second');
    await until(() => status(b) === 'waiting'); // busy: parked behind a
    send('x.go');
    await settle(ex);
    // a read b's message when it resumed: b was absorbed by a.
    expect(result(a)).toMatchObject({ read: ['second'], taken_from: null });
    expect(result(b)).toEqual({ absorbed_by: a });
    expect(entries()).toEqual([
      ['park', a],
      ['second', a],
    ]);
  });

  it('takes over when the holder is cancelled while it waits', async () => {
    const ex = make({ shell: protocol });
    ex.start();
    const a = say('park');
    await until(() => status(a) === 'waiting');
    const b = say('second');
    await until(() => status(b) === 'waiting');
    await ex.cancel(a);
    await settle(ex);
    expect(status(a)).toBe('cancelled');
    expect(result(b)).toMatchObject({ read: ['second'], taken_from: a });
    expect(entries()).toEqual([
      ['park', a],
      ['second', b],
    ]);
  });

  it('takes over when the holder fails', async () => {
    const ex = make({ shell: protocol });
    ex.start();
    const a = say('fail');
    await until(() => status(a) === 'waiting');
    const b = say('second');
    await until(() => status(b) === 'waiting');
    send('x.go');
    await settle(ex);
    expect(status(a)).toBe('failed');
    expect(result(b)).toMatchObject({ read: ['second'], taken_from: a });
  });

  it('takes over when the holder ends between busy and the park', async () => {
    const ex = make({ shell: protocol });
    ex.start();
    const a = say('park');
    await until(() => status(a) === 'waiting');
    onBusy = (holder) => {
      void ex.cancel(holder); // a waiting run is cancelled before this returns
    };
    const b = say('second');
    await settle(ex);
    expect(status(a)).toBe('cancelled');
    expect(result(b)).toMatchObject({ read: ['second'], taken_from: a });
  });

  it('runs a turn whose trigger is not a chat event, and leaves a person message to its own run', async () => {
    const ex = make({ shell: protocol });
    ex.start();
    const a = say('park');
    await until(() => status(a) === 'waiting');
    const notice = send('x.notice', { what: 'backup failed' });
    await until(() => status(notice) === 'waiting');
    const b = say('second');
    await until(() => status(b) === 'waiting');
    await ex.cancel(a);
    await settle(ex);
    expect(env.store.runs.getById(notice)).toMatchObject({
      status: 'succeeded',
      result: { read: [] },
    });
    expect(env.store.runs.getById(b)).toMatchObject({
      status: 'succeeded',
      result: { read: ['second'] },
    });
    expect(entries()).toEqual([
      ['park', a],
      ['second', b],
    ]);
  });

  it('answers a message itself when the run that read it was cancelled', async () => {
    const ex = make({ shell: protocol });
    ex.start();
    const a = say('park2');
    await until(() => status(a) === 'waiting');
    const b = say('second');
    await until(() => status(b) === 'waiting');
    send('x.go'); // a reads "second", then waits again
    await until(() => entries().length === 2 && status(a) === 'waiting');
    await ex.cancel(a);
    await settle(ex);
    expect(entries()).toEqual([
      ['park2', a],
      ['second', a],
    ]);
    // catchUp had nothing new for b: its message was already in the window.
    expect(result(b)).toEqual({
      read: [],
      window: ['park2', 'second'],
      taken_from: a,
      turn_started: false,
    });
    expect(replies()).toEqual([[b, 'answer to park2, second']]);
  });

  it('makes one turn of two runs parked behind a holder that read both and was cancelled', async () => {
    const ex = make({ shell: protocol });
    ex.start();
    const a = say('park2');
    await until(() => status(a) === 'waiting');
    const b = say('second');
    await until(() => status(b) === 'waiting');
    const c = say('third');
    await until(() => status(c) === 'waiting');
    send('x.go');
    await until(() => entries().length === 3 && status(a) === 'waiting');
    await ex.cancel(a);
    await settle(ex);
    // Whichever resumed first took over and answered both; the other was absorbed.
    const answered = (result(b) as { absorbed_by?: string }).absorbed_by === undefined ? b : c;
    const absorbed = answered === b ? c : b;
    expect(result(answered)).toMatchObject({
      window: ['park2', 'second', 'third'],
      taken_from: a,
      turn_started: false,
    });
    expect(result(absorbed)).toEqual({ absorbed_by: answered });
    expect(replies()).toEqual([[answered, 'answer to park2, second, third']]);
  });

  it('resumes the turn of a run that took over after a crash, and absorbs a later message', async () => {
    const ex = make({ shell: protocol });
    ex.start();
    const a = say('park2');
    await until(() => status(a) === 'waiting');
    const b = say('crash');
    await until(() => status(b) === 'waiting');
    send('x.go'); // a reads "crash"
    await until(() => entries().length === 2 && status(a) === 'waiting');
    await ex.cancel(a);
    bus.dispatcher.drain();
    await until(() => status(b) === 'running'); // b took over and is in its turn
    const c = say('third'); // queued behind b
    await ex.stop(); // the process dies in the middle of b's turn
    expect(status(b)).toBe('running');
    const again = make({ shell: protocol });
    again.start();
    await settle(again);
    expect(result(b)).toEqual({
      read: ['third'],
      window: ['park2', 'crash', 'third'],
      taken_from: null,
      turn_started: true,
    });
    expect(result(c)).toEqual({ absorbed_by: b });
    expect(replies()).toEqual([[b, 'answer to park2, crash, third']]);
  });
});

describe('the attempts of a run (#89)', () => {
  const attempts = (task: string, eventId: string) =>
    env.store.attempts.listByRun(env.store.runs.getByTaskAndEvent(task, eventId)?.id ?? '');

  it('records a shell step output tail on its attempt', async () => {
    const ex = make();
    ex.start();
    const trigger = publish('x.go');
    bus.dispatcher.drain();
    await ex.idle();
    expect(attempts('echo', trigger.id)).toEqual([
      {
        run_id: env.store.runs.getByTaskAndEvent('echo', trigger.id)?.id,
        attempt: 1,
        status: 'succeeded',
        started_at: '2026-09-19T10:00:00.000Z',
        finished_at: '2026-09-19T10:00:00.000Z',
        error: null,
        stdout: 'hi\n',
        stderr: null,
      },
    ]);
  });

  it('keeps every attempt of a retried run with its own times, error and output, secrets redacted', async () => {
    current = config([
      {
        name: 'flaky',
        trigger: { kind: 'event', type: 'x.flaky' },
        action: { kind: 'shell', cmd: ['deploy', '${secrets.token}'] },
        retry: { attempts: 3, backoff: 'fixed', base: '1ms' },
      },
    ]);
    bus.dispatcher.setConfig(current);
    let calls = 0;
    executor = new Executor({
      store: env.store,
      bus,
      clock: env.clock,
      log: env.log,
      config: () => current,
      secrets: staticSecrets({ token: 'tok-s3cr3t' }),
      runners: {
        shell: (_a, ctx) => {
          calls++;
          env.clock.set(`2026-09-19T10:00:0${String(calls)}.000Z`);
          ctx.output?.write('stdout', `try ${String(calls)} with tok-s3cr3t\n`);
          if (calls < 3) {
            ctx.output?.write('stderr', 'refused tok-s3cr3t\n');
            return Promise.reject(new Error(`attempt ${String(calls)} refused`));
          }
          return Promise.resolve('ok');
        },
      },
    });
    executor.start();
    const trigger = publish('x.flaky');
    bus.dispatcher.drain();
    await executor.idle();
    expect(env.store.runs.getByTaskAndEvent('flaky', trigger.id)).toMatchObject({
      status: 'succeeded',
      attempt: 3,
    });
    expect(
      attempts('flaky', trigger.id).map((a) => [
        a.attempt,
        a.status,
        a.started_at,
        a.finished_at,
        a.error,
        a.stdout,
        a.stderr,
      ]),
    ).toEqual([
      [
        1,
        'failed',
        '2026-09-19T10:00:00.000Z',
        '2026-09-19T10:00:01.000Z',
        'attempt 1 refused',
        'try 1 with [secret:token]\n',
        'refused [secret:token]\n',
      ],
      [
        2,
        'failed',
        '2026-09-19T10:00:01.000Z',
        '2026-09-19T10:00:02.000Z',
        'attempt 2 refused',
        'try 2 with [secret:token]\n',
        'refused [secret:token]\n',
      ],
      [
        3,
        'succeeded',
        '2026-09-19T10:00:02.000Z',
        '2026-09-19T10:00:03.000Z',
        null,
        'try 3 with [secret:token]\n',
        null,
      ],
    ]);
  });

  it('keeps a secret the command printed to stderr out of the run and attempt errors', async () => {
    current = config([
      {
        name: 'leaky',
        trigger: { kind: 'event', type: 'x.leaky' },
        action: {
          kind: 'shell',
          cmd: ['sh', '-c', 'echo "token=$T" >&2; exit 1'],
          env: { T: '${secrets.token}' },
        },
      },
    ]);
    bus.dispatcher.setConfig(current);
    executor = new Executor({
      store: env.store,
      bus,
      clock: env.clock,
      log: env.log,
      config: () => current,
      secrets: staticSecrets({ token: 'tok-s3cr3t' }),
      runners: { shell: runShell },
    });
    executor.start();
    const trigger = publish('x.leaky');
    bus.dispatcher.drain();
    await executor.idle();
    const run = env.store.runs.getByTaskAndEvent('leaky', trigger.id);
    expect(run?.error).toBe('exit code 1: token=[secret:token]');
    expect(attempts('leaky', trigger.id)).toMatchObject([
      { error: 'exit code 1: token=[secret:token]', stderr: 'token=[secret:token]\n' },
    ]);
    expect(JSON.stringify(lifecycle())).not.toContain('tok-s3cr3t');
    expect(JSON.stringify(env.lines)).not.toContain('tok-s3cr3t');
  });

  it('records a cancelled attempt with what it printed', async () => {
    const d = deferredRunner();
    const ex = make({
      shell: (a, ctx) => {
        ctx.output?.write('stdout', 'working\n');
        return d.runner(a, ctx);
      },
    });
    ex.start();
    const trigger = publish('x.go');
    bus.dispatcher.drain();
    await until(() => d.active() === 1);
    const run = env.store.runs.getByTaskAndEvent('echo', trigger.id);
    await ex.cancel(run?.id ?? '');
    expect(attempts('echo', trigger.id)).toMatchObject([
      { attempt: 1, status: 'cancelled', stdout: 'working\n' },
    ]);
    expect(attempts('echo', trigger.id)[0]?.finished_at).not.toBeNull();
  });

  it('marks the attempt a stop gave back interrupted, then replaces it when it runs again', async () => {
    const d = deferredRunner();
    const ex = make({ shell: d.runner }, 1);
    ex.start();
    const trigger = publish('x.serial');
    bus.dispatcher.drain();
    await until(() => d.active() === 1);
    await ex.stop();
    expect(attempts('serial', trigger.id)).toMatchObject([{ attempt: 1, status: 'interrupted' }]);
    ex.start();
    await until(() => d.active() === 1);
    d.finish('ok');
    await ex.idle();
    expect(attempts('serial', trigger.id)).toMatchObject([
      { attempt: 1, status: 'succeeded', error: null },
    ]);
  });

  it('marks the attempt a crash left open interrupted when recovery retries the run', async () => {
    current = config([
      {
        name: 'again',
        trigger: { kind: 'event', type: 'x.again' },
        action: shell,
        retry: { attempts: 2, backoff: 'fixed', base: '1ms' },
      },
    ]);
    bus.dispatcher.setConfig(current);
    const trigger = publish('x.again');
    bus.dispatcher.drain();
    const run = env.store.runs.getByTaskAndEvent('again', trigger.id);
    env.store.runs.setStatus(run?.id ?? '', 'running', { started_at: 'earlier', attempt: 1 });
    env.store.attempts.start(run?.id ?? '', 1, 'earlier');
    make().start();
    await executor?.idle();
    expect(attempts('again', trigger.id)).toMatchObject([
      { attempt: 1, status: 'interrupted', error: expect.stringMatching(/^interrupted/) as string },
      { attempt: 2, status: 'succeeded' },
    ]);
  });

  it('closes the attempt a crash left open as failed when recovery ends the run', async () => {
    const trigger = publish('x.go');
    bus.dispatcher.drain();
    const run = env.store.runs.getByTaskAndEvent('echo', trigger.id);
    env.store.runs.setStatus(run?.id ?? '', 'running', { started_at: 'earlier', attempt: 1 });
    env.store.attempts.start(run?.id ?? '', 1, 'earlier');
    make().start();
    await executor?.idle();
    expect(attempts('echo', trigger.id)).toMatchObject([
      {
        attempt: 1,
        status: 'failed',
        error: expect.stringMatching(/^interrupted/) as string,
        finished_at: '2026-09-19T10:00:00.000Z',
      },
    ]);
  });
});

describe('the child environment of a shell step', () => {
  afterEach(() => {
    delete process.env.MYAPP_X;
  });

  async function penv(opts: Partial<ExecutorOptions>) {
    executor = new Executor({
      store: env.store,
      bus,
      clock: env.clock,
      log: env.log,
      config: () => current,
      runners: { shell: runShell },
      ...opts,
    });
    executor.start();
    const trigger = publish('x.penv');
    bus.dispatcher.drain();
    await executor.idle();
    const run = env.store.runs.getByTaskAndEvent('penv', trigger.id);
    expect(run?.status).toBe('succeeded');
    return (run?.result as string).split('|') as [string, string];
  }

  it('is scrubbed by the configured backend when no childEnv is given, whatever the prefix', async () => {
    process.env.MYAPP_X = 'leaked';
    const secrets = createSecretsBackend(
      SecretsConfig.parse({ backend: 'env', prefix: 'MYAPP_' }),
      '/etc/247-agent',
      process.env,
    );
    const [secret, home] = await penv({ secrets });
    expect(secret).toBe('');
    expect(home).toBe(process.env.HOME);
  });

  it('is not the env template scope: a narrow scope leaves the child its environment', async () => {
    // `sh` supplies a PATH of its own when none is set, so HOME is the observable one.
    const [, home] = await penv({ env: {} });
    expect(home).toBe(process.env.HOME);
  });

  it('is exactly childEnv plus the action env when given', async () => {
    process.env.MYAPP_X = 'leaked';
    const [secret, home] = await penv({
      env: {},
      childEnv: { PATH: process.env.PATH ?? '/usr/bin:/bin', MYAPP_X: 'from-childEnv' },
    });
    expect(secret).toBe('from-childEnv');
    expect(home).toBe('');
  });
});

describe('Executor retrying a connector op', () => {
  const FIXTURES = new URL('../../test/fixtures/', import.meta.url).pathname;
  const retry = { attempts: 2, backoff: 'fixed', base: '10ms' };
  const op = (name: string, args: Record<string, unknown> = {}, timeout?: string) => ({
    kind: 'connector',
    connector: 'fake',
    op: name,
    args,
    ...(timeout === undefined ? {} : { timeout }),
  });
  let sup: ConnectorSupervisor;

  beforeEach(async () => {
    current = config([
      {
        name: 'call_timeout',
        trigger: { kind: 'event', type: 'c.call_timeout' },
        action: op('slow', { ms: 2000 }, '100ms'),
        retry,
      },
      {
        name: 'task_timeout',
        trigger: { kind: 'event', type: 'c.task_timeout' },
        action: op('slow', { ms: 2000 }),
        timeout: '200ms',
        retry,
      },
      {
        name: 'died',
        trigger: { kind: 'event', type: 'c.died' },
        action: op('die'),
        retry,
      },
      {
        name: 'transient',
        trigger: { kind: 'event', type: 'c.transient' },
        action: op('fail', { message: 'try later', transient: true }),
        retry,
      },
      {
        name: 'permanent',
        trigger: { kind: 'event', type: 'c.permanent' },
        action: op('fail', { message: 'bad args' }),
        retry,
      },
    ]);
    bus.dispatcher.setConfig(current);
    const m = parseManifest(
      {
        name: 'fake',
        exec: ['node', `${FIXTURES}fake-mcp.ts`],
        restart: { base: '20ms', max: '100ms' },
      },
      '/x/connectors.d/fake.yaml',
    );
    if (!m.ok) {
      throw new Error(JSON.stringify(m.issues));
    }
    sup = new ConnectorSupervisor({
      manifests: [m.config],
      socketPath: '/tmp/oa-test.sock',
      secrets: staticSecrets({}),
      log: env.log,
      env: { PATH: process.env.PATH ?? '' },
    });
    await sup.start();
  });
  afterEach(async () => {
    await executor?.stop();
    executor = undefined;
    await sup.stop();
  });

  /** Runs `task` once; returns the run and how many times the op was called. */
  async function runOnce(
    task: string,
  ): Promise<{ status: string; attempt: number; error: string | null; calls: number }> {
    let calls = 0;
    executor = new Executor({
      store: env.store,
      bus,
      clock: env.clock,
      log: env.log,
      config: () => current,
      runners: {
        connector: (action, ctx) => {
          calls++;
          return runConnector(action, ctx);
        },
      },
      connectors: sup,
    });
    executor.start();
    const trigger = publish(`c.${task}`);
    bus.dispatcher.drain();
    await executor.idle();
    const run = env.store.runs.getByTaskAndEvent(task, trigger.id);
    return {
      status: run?.status ?? 'missing',
      attempt: run?.attempt ?? 0,
      error: run?.error ?? null,
      calls,
    };
  }

  // The connector may still be running the op, or may have done it: a retry could do it twice.
  it('does not retry an op that outlived its call timeout', async () => {
    expect(await runOnce('call_timeout')).toEqual({
      status: 'failed',
      attempt: 1,
      error: 'fake.slow: timed out after 100 ms; it may have taken effect',
      calls: 1,
    });
  });

  it('does not retry an op cut off by the task timeout', async () => {
    expect(await runOnce('task_timeout')).toEqual({
      status: 'failed',
      attempt: 1,
      error: 'fake.slow: cut off (timed out after 200ms); it may have taken effect',
      calls: 1,
    });
  });

  it('retries an op error the connector marked transient, up to the policy (#32)', async () => {
    expect(await runOnce('transient')).toEqual({
      status: 'failed',
      attempt: 2,
      error: 'fake.fail: try later',
      calls: 2,
    });
  });

  it('does not retry any other op error', async () => {
    expect(await runOnce('permanent')).toEqual({
      status: 'failed',
      attempt: 1,
      error: 'fake.fail: bad args',
      calls: 1,
    });
  });

  it('does not retry an op whose connector exited before answering', async () => {
    expect(await runOnce('died')).toEqual({
      status: 'failed',
      attempt: 1,
      error: 'fake.die: the connector exited before answering; it may have taken effect',
      calls: 1,
    });
  });
});

/**
 * systemd's default `KillMode=control-group` signals every process of the unit at the
 * moment it signals the daemon. Here `stop()` is the daemon's half and `process.kill` the
 * rest: a real child, killed by a signal the daemon did not send, while the stop drains.
 */
describe('a stop whose signal also reaches the children (#348)', () => {
  const pidsToKill: number[] = [];

  afterEach(() => {
    for (const pid of pidsToKill.splice(0)) {
      try {
        process.kill(pid, 'SIGKILL');
      } catch {
        // already gone
      }
    }
  });

  const pidPath = (name: string): string => join(env.dir, `${name}.pid`);

  /** The pid a child wrote to `name.pid`, once it has; killed after the test either way. */
  async function childPid(name: string): Promise<number> {
    const file = pidPath(name);
    await until(() => existsSync(file) && readFileSync(file, 'utf8').trim() !== '', 5000);
    const pid = Number(readFileSync(file, 'utf8').trim());
    pidsToKill.push(pid);
    return pid;
  }

  /** A shell command that records its pid in `name.pid`, then sleeps as that same process. */
  const sleeper = (name: string): string[] => [
    'sh',
    '-c',
    `echo $$ > ${pidPath(name)}; exec sleep 30`,
  ];

  const attempts = (task: string, eventId: string) =>
    env.store.attempts.listByRun(env.store.runs.getByTaskAndEvent(task, eventId)?.id ?? '');

  function useTasks(list: unknown[]): void {
    current = config(list);
    bus.dispatcher.setConfig(current);
  }

  function shellExecutor(): Executor {
    return make({ shell: runShell, sequence: runSequence }, 4, {
      stopGrace: '5s',
      childEnv: { PATH: process.env.PATH ?? '/usr/bin:/bin' },
    });
  }

  describe('a shell child killed by that signal', () => {
    for (const attemptsAllowed of [1, 2]) {
      it(`gives the attempt back instead of failing the run (retry.attempts: ${String(attemptsAllowed)})`, async () => {
        useTasks([
          {
            name: 'sleeper',
            trigger: { kind: 'event', type: 'x.sleep' },
            action: { kind: 'shell', cmd: sleeper('child') },
            retry: { attempts: attemptsAllowed, backoff: 'fixed', base: '1h' },
          },
        ]);
        const ex = shellExecutor();
        ex.start();
        const trigger = publish('x.sleep');
        bus.dispatcher.drain();
        const pid = await childPid('child');

        const stopped = ex.stop();
        process.kill(pid, 'SIGTERM');
        await stopped;

        expect(env.store.runs.getByTaskAndEvent('sleeper', trigger.id)).toMatchObject({
          status: 'running',
          attempt: 0,
        });
        expect(attempts('sleeper', trigger.id)).toMatchObject([
          { attempt: 1, status: 'interrupted' },
        ]);
        expect(lifecycle()).toEqual([]);
        expect(env.lines.filter((l) => l.msg === 'run.failed')).toEqual([]);
        expect(env.lines.filter((l) => l.msg === 'run.abandoned')).toMatchObject([
          { task: 'sleeper', attempt: 1, reason: 'shell child killed by SIGTERM' },
        ]);
      });
    }

    it('in a sequence step, gives the attempt back and keeps the steps before it', async () => {
      useTasks([
        {
          name: 'steps',
          trigger: { kind: 'event', type: 'x.steps' },
          action: {
            kind: 'sequence',
            steps: [
              { kind: 'shell', cmd: ['echo', 'one'] },
              { kind: 'shell', cmd: sleeper('step') },
            ],
          },
        },
      ]);
      const ex = shellExecutor();
      ex.start();
      const trigger = publish('x.steps');
      bus.dispatcher.drain();
      const pid = await childPid('step');

      const stopped = ex.stop();
      process.kill(pid, 'SIGINT');
      await stopped;

      const run = env.store.runs.getByTaskAndEvent('steps', trigger.id);
      expect(run).toMatchObject({ status: 'running', attempt: 0 });
      expect(env.store.runs.progress(run?.id ?? '')).toEqual({ step: 1, steps: ['one'] });
      expect(lifecycle()).toEqual([]);
    });

    it('is still a failure when a signal the stop does not send kills the command', async () => {
      useTasks([
        {
          name: 'pair',
          trigger: { kind: 'event', type: 'x.pair' },
          action: { kind: 'shell', cmd: sleeper('sig-${event.payload}') },
          concurrency: 2,
        },
      ]);
      const ex = shellExecutor();
      ex.start();
      const oom = publish('x.pair', 'kill');
      const stop = publish('x.pair', 'term');
      bus.dispatcher.drain();
      const killed = await childPid('sig-kill');
      const termed = await childPid('sig-term');

      const stopped = ex.stop();
      process.kill(killed, 'SIGKILL'); // the OOM killer's signal, not the stop's
      process.kill(termed, 'SIGTERM');
      await stopped;

      expect(env.store.runs.getByTaskAndEvent('pair', oom.id)).toMatchObject({
        status: 'failed',
        attempt: 1,
        error: 'killed by SIGKILL',
      });
      expect(env.store.runs.getByTaskAndEvent('pair', stop.id)).toMatchObject({
        status: 'running',
        attempt: 0,
      });
      expect(lifecycle().map((e) => e.type)).toEqual(['task.pair.failed']);
      expect(env.lines.filter((l) => l.msg === 'run.abandoned')).toMatchObject([
        { task: 'pair', attempt: 1, reason: 'shell child killed by SIGTERM' },
      ]);
      expect(env.lines.filter((l) => l.msg === 'executor.children_killed')).toMatchObject([
        { runs: 1 },
      ]);
    });

    it('is still a failure when the command exits non-zero on its own during the window', async () => {
      useTasks([
        {
          name: 'quits',
          trigger: { kind: 'event', type: 'x.quits' },
          action: {
            kind: 'shell',
            // The trap runs once the current short `sleep` returns; no grandchild outlives it.
            cmd: [
              'sh',
              '-c',
              `echo $$ > ${pidPath('quits')}; trap 'exit 3' TERM; while :; do sleep 0.05; done`,
            ],
          },
        },
      ]);
      const ex = shellExecutor();
      ex.start();
      const trigger = publish('x.quits');
      bus.dispatcher.drain();
      const pid = await childPid('quits');

      const stopped = ex.stop();
      process.kill(pid, 'SIGTERM'); // the command handles it and exits 3: an answer, not a casualty
      await stopped;

      expect(env.store.runs.getByTaskAndEvent('quits', trigger.id)).toMatchObject({
        status: 'failed',
        attempt: 1,
        error: 'exit code 3',
      });
      expect(lifecycle().map((e) => e.type)).toEqual(['task.quits.failed']);
    });

    it('warns once per stop, with how many runs it gave back and what to change', async () => {
      useTasks([
        {
          name: 'pair',
          trigger: { kind: 'event', type: 'x.pair' },
          action: { kind: 'shell', cmd: sleeper('pair-${event.payload}') },
          concurrency: 2,
        },
      ]);
      const ex = shellExecutor();
      ex.start();
      publish('x.pair', 'a');
      publish('x.pair', 'b');
      bus.dispatcher.drain();
      const pids = [await childPid('pair-a'), await childPid('pair-b')];

      const stopped = ex.stop();
      for (const pid of pids) {
        process.kill(pid, 'SIGTERM');
      }
      await stopped;

      expect(env.lines.filter((l) => l.msg === 'run.abandoned')).toHaveLength(2);
      expect(env.lines.filter((l) => l.msg === 'executor.children_killed')).toEqual([
        expect.objectContaining({
          level: 'warn',
          runs: 2,
          hint: expect.stringContaining('check that the unit sets KillMode=mixed') as string,
        }),
      ]);

      // The next start runs both again; a stop that aborts them itself gives them back
      // without a warning.
      expect(ex.start()).toMatchObject({ resumed: 2 });
      await ex.stop({ grace: false });
      expect(env.store.runs.listByStatus('running').map((r) => r.attempt)).toEqual([0, 0]);
      expect(env.lines.filter((l) => l.msg === 'executor.children_killed')).toHaveLength(1);
    });

    it('outside a stop is a failure, as any other signal death', async () => {
      useTasks([
        {
          name: 'sleeper',
          trigger: { kind: 'event', type: 'x.sleep' },
          action: { kind: 'shell', cmd: sleeper('alone') },
        },
      ]);
      const ex = shellExecutor();
      ex.start();
      const trigger = publish('x.sleep');
      bus.dispatcher.drain();
      process.kill(await childPid('alone'), 'SIGTERM');
      await ex.idle();

      expect(env.store.runs.getByTaskAndEvent('sleeper', trigger.id)).toMatchObject({
        status: 'failed',
        attempt: 1,
        error: 'killed by SIGTERM',
      });
      expect(lifecycle().map((e) => e.type)).toEqual(['task.sleeper.failed']);
    });
  });
  describe('a connector killed by that signal', () => {
    const FIXTURES = new URL('../../test/fixtures/', import.meta.url).pathname;
    let sup: ConnectorSupervisor;

    beforeEach(async () => {
      const m = parseManifest(
        { name: 'fake', exec: ['node', `${FIXTURES}fake-mcp.ts`] },
        '/x/connectors.d/fake.yaml',
      );
      if (!m.ok) {
        throw new Error(JSON.stringify(m.issues));
      }
      sup = new ConnectorSupervisor({
        manifests: [m.config],
        socketPath: '/tmp/oa-test.sock',
        secrets: staticSecrets({}),
        log: env.log,
        env: { PATH: process.env.PATH ?? '' },
        // No respawn while a test runs: what the run meets is the connector the signal killed.
        setTimer: () => () => undefined,
      });
      await sup.start();
    });
    afterEach(async () => {
      await executor?.stop({ grace: false });
      executor = undefined;
      await sup.stop();
    });

    function connectorExecutor(): Executor {
      return make({ connector: runConnector, sequence: runSequence }, 4, {
        stopGrace: '5s',
        connectors: sup,
        childEnv: { PATH: process.env.PATH ?? '/usr/bin:/bin' },
      });
    }

    /** A first step that ends with exit 0 on SIGTERM: done, not a casualty, so the next step runs. */
    const quitsCleanly = (name: string) => ({
      kind: 'shell',
      cmd: [
        'sh',
        '-c',
        `echo $$ > ${pidPath(name)}; trap 'exit 0' TERM; while :; do sleep 0.05; done`,
      ],
    });

    it('under an op, gives the attempt back instead of failing the run', async () => {
      useTasks([
        {
          name: 'fetch',
          trigger: { kind: 'event', type: 'c.fetch' },
          action: {
            kind: 'connector',
            connector: 'fake',
            op: 'slow',
            args: { ms: 30_000, mark: pidPath('op') },
          },
        },
      ]);
      const ex = connectorExecutor();
      ex.start();
      const trigger = publish('c.fetch');
      bus.dispatcher.drain();
      const pid = await childPid('op'); // the op is in the connector's handler

      const stopped = ex.stop();
      process.kill(pid, 'SIGTERM');
      await stopped;

      expect(env.store.runs.getByTaskAndEvent('fetch', trigger.id)).toMatchObject({
        status: 'running',
        attempt: 0,
      });
      expect(attempts('fetch', trigger.id)).toMatchObject([{ attempt: 1, status: 'interrupted' }]);
      expect(lifecycle()).toEqual([]);
      expect(env.lines.filter((l) => l.msg === 'run.abandoned')).toMatchObject([
        { task: 'fetch', attempt: 1, reason: 'connector "fake" exited' },
      ]);
    });

    it('before an op, gives the attempt back instead of failing the run', async () => {
      useTasks([
        {
          name: 'later',
          trigger: { kind: 'event', type: 'c.later' },
          action: {
            kind: 'sequence',
            steps: [quitsCleanly('first'), { kind: 'connector', connector: 'fake', op: 'echo' }],
          },
        },
      ]);
      const ex = connectorExecutor();
      ex.start();
      const trigger = publish('c.later');
      bus.dispatcher.drain();
      const first = await childPid('first');
      const connector = sup.status()[0]?.pid ?? 0;
      pidsToKill.push(connector);

      const stopped = ex.stop();
      process.kill(connector, 'SIGTERM');
      await until(() => sup.status()[0]?.state !== 'up', 5000);
      process.kill(first, 'SIGTERM'); // the step ends, and the op finds the connector gone
      await stopped;

      expect(env.store.runs.getByTaskAndEvent('later', trigger.id)).toMatchObject({
        status: 'running',
        attempt: 0,
      });
      expect(lifecycle()).toEqual([]);
      expect(env.lines.filter((l) => l.msg === 'run.abandoned')).toMatchObject([
        { task: 'later', attempt: 1, reason: 'connector "fake" is not running' },
      ]);
    });

    it('leaves an op that timed out or answered with an error a failure during the window', async () => {
      useTasks([
        {
          name: 'answered',
          trigger: { kind: 'event', type: 'c.answered' },
          action: {
            kind: 'sequence',
            steps: [
              quitsCleanly('answered'),
              { kind: 'connector', connector: 'fake', op: 'fail', args: { message: 'bad args' } },
            ],
          },
        },
        {
          name: 'timed_out',
          trigger: { kind: 'event', type: 'c.timed_out' },
          action: {
            kind: 'sequence',
            steps: [
              quitsCleanly('timed_out'),
              {
                kind: 'connector',
                connector: 'fake',
                op: 'slow',
                args: { ms: 30_000 },
                timeout: '100ms',
              },
            ],
          },
        },
      ]);
      const ex = connectorExecutor();
      ex.start();
      const answered = publish('c.answered');
      const timedOut = publish('c.timed_out');
      bus.dispatcher.drain();
      const pids = [await childPid('answered'), await childPid('timed_out')];

      const stopped = ex.stop();
      for (const pid of pids) {
        process.kill(pid, 'SIGTERM');
      }
      await stopped;

      expect(env.store.runs.getByTaskAndEvent('answered', answered.id)).toMatchObject({
        status: 'failed',
        error: 'fake.fail: bad args',
      });
      expect(env.store.runs.getByTaskAndEvent('timed_out', timedOut.id)).toMatchObject({
        status: 'failed',
        error: 'fake.slow: timed out after 100 ms; it may have taken effect',
      });
      expect(
        lifecycle()
          .map((e) => e.type)
          .sort(),
      ).toEqual(['task.answered.failed', 'task.timed_out.failed']);
    });
  });

  it('fails a run whose error says never retry, even when a lost process is its cause', async () => {
    // The shape of `agent.ts` for an agent that reported its cost only in another currency
    // and then exited: a retry could not be budgeted, so giving the attempt back is wrong.
    let release!: () => void;
    const released = new Promise<void>((resolve) => {
      release = resolve;
    });
    let started = 0;
    const gone = (): AgentGoneError => new AgentGoneError('a', new Error('connection closed'));
    const runner: ActionRunner = async (_action, ctx) => {
      started++;
      await released;
      if ((ctx.scope.event as { payload: string }).payload === 'unbudgeted') {
        throw new NonRetryableError(
          'agent "a" reported its cost only in EUR and the turn ended without a stop (connection closed), so a retry could not be budgeted',
          { cause: gone() },
        );
      }
      throw gone();
    };
    useTasks([
      {
        name: 'agentish',
        trigger: { kind: 'event', type: 'x.agent' },
        action: { kind: 'shell', cmd: ['true'] },
        concurrency: 2,
        retry: { attempts: 2, backoff: 'fixed', base: '1h' },
      },
    ]);
    const ex = make({ shell: runner }, 4, { stopGrace: '5s' });
    ex.start();
    const unbudgeted = publish('x.agent', 'unbudgeted');
    const plain = publish('x.agent', 'plain');
    bus.dispatcher.drain();
    await until(() => started === 2);

    const stopped = ex.stop();
    release();
    await stopped;

    expect(env.store.runs.getByTaskAndEvent('agentish', unbudgeted.id)).toMatchObject({
      status: 'failed',
      attempt: 1,
      error: expect.stringContaining('so a retry could not be budgeted') as string,
    });
    // The control: the same lost process, not wrapped, is given back.
    expect(env.store.runs.getByTaskAndEvent('agentish', plain.id)).toMatchObject({
      status: 'running',
      attempt: 0,
    });
    expect(lifecycle().map((e) => e.type)).toEqual(['task.agentish.failed']);
    expect(env.lines.filter((l) => l.msg === 'run.abandoned')).toMatchObject([
      { attempt: 1, reason: 'agent "a" exited' },
    ]);
  });
});
