import { afterEach, beforeEach, describe, expect, it } from 'vitest';

import type { TaskConfig } from '../config/schema.js';
import type { EventRecord, RunRecord } from '../store/types.js';
import { createBus, type EventBus } from './bus.js';
import { bindChatControl, ChatActError, type ChatControlPort } from './chat-control.js';
import { chatLoopReason } from './chat-loop.js';
import type { CompiledConfig } from './matcher.js';
import { config, shell, testEnv, type TestEnv } from './testing.js';

let env: TestEnv;

/** The assistant task of the active configuration. */
function chatTask(): TaskConfig {
  const t = active.byName.get('assistant');
  if (t === undefined) {
    throw new Error('no assistant');
  }
  return t.config;
}
let bus: EventBus;
let active: CompiledConfig;
const cancelled: string[] = [];

const chat = (over: Record<string, unknown> = {}): Record<string, unknown> => ({
  name: 'assistant',
  trigger: { kind: 'event', type_any: ['chat.message', 'ops.alert', 'task.*.failed'] },
  retry: { attempts: 2 },
  action: {
    kind: 'chat',
    connector: 'tg',
    tasks: ['m', 'guarded_*', 'other_chat'],
    events: ['ops.*'],
  },
  ...over,
});
const base = [
  chat(),
  {
    name: 'other_chat',
    trigger: { kind: 'event', type: 'chat.message' },
    retry: { attempts: 2 },
    action: { kind: 'chat', connector: 'tg' },
  },
  { name: 'm', trigger: { kind: 'manual' }, action: shell },
  { name: 'guarded_x', trigger: { kind: 'manual' }, action: shell, chat: false },
  { name: 'unlisted', trigger: { kind: 'manual' }, action: shell },
  { name: 'waits', trigger: { kind: 'event', type: 'ops.go' }, action: shell },
];

beforeEach(() => {
  env = testEnv();
  bus = createBus({ store: env.store, clock: env.clock, log: env.log });
  active = config(base);
  bus.dispatcher.setConfig(active);
  cancelled.length = 0;
});
afterEach(() => {
  bus.dispatcher.stop();
  env.close();
});

function publish(input: Parameters<EventBus['publish']>[0]): EventRecord {
  const r = bus.publish(input);
  if (r.status !== 'inserted') {
    throw new Error('duplicate');
  }
  return r.event;
}

/** A run of the chat task on `trigger`, and its port. */
function turn(trigger: EventRecord): { run: RunRecord; port: ChatControlPort } {
  bus.dispatcher.drain();
  const run = env.store.runs.getByTaskAndEvent('assistant', trigger.id);
  if (run === undefined) {
    throw new Error('no run');
  }
  const task = chatTask();
  const port = bindChatControl(
    {
      store: env.store,
      bus,
      config: () => active,
      cancel: (id) => {
        cancelled.push(id);
        const r = env.store.runs.getById(id);
        env.store.runs.setStatus(id, 'cancelled');
        return Promise.resolve(r === undefined ? undefined : env.store.runs.getById(id));
      },
    },
    run,
    task,
  );
  return { run, port };
}

const message = (source = 'tg'): EventRecord =>
  publish({ type: 'chat.message', source, payload: { chat_id: '1', text: 'hi' } });

const refusal = (f: () => unknown): string | undefined => {
  try {
    f();
  } catch (err) {
    if (err instanceof ChatActError) {
      return err.reason;
    }
    throw err;
  }
  return undefined;
};

describe('bindChatControl', () => {
  it('starts a listed task as a child of the message with chat origin, once per dedup key', () => {
    const trigger = message();
    const { port } = turn(trigger);
    const first = port.startTask('m', undefined, 'chat:r:1');
    expect(env.store.events.getById(first.event_id)).toMatchObject({
      type: 'manual.run',
      parent_id: trigger.id,
      origin: 'chat:assistant',
      dedup_key: 'chat:r:1',
    });
    // A pause, or a reload that drops the task from the list, does not change a repeat.
    env.store.pauses.pause('m', env.clock.now().toISOString());
    active = config([chat({ action: { kind: 'chat', connector: 'tg' } }), ...base.slice(1)]);
    bus.dispatcher.setConfig(active);
    expect(port.startTask('m', undefined, 'chat:r:1').run.id).toBe(first.run.id);
    expect(refusal(() => port.startTask('m', undefined, 'chat:r:2'))).toBe('not_allowed');
  });

  it('refuses in one order: unlisted or unknown alike, chat tasks, the veto, the pause', () => {
    const { port } = turn(message());
    expect(port.mayStart('unlisted')).toMatchObject({ ok: false, reason: 'not_allowed' });
    const unknown = port.mayStart('ghost');
    expect(unknown).toMatchObject({ ok: false, reason: 'not_allowed' });
    expect((unknown as { message: string }).message).toBe(
      (port.mayStart('unlisted') as { message: string }).message.replace('unlisted', 'ghost'),
    );
    expect(port.mayStart('other_chat')).toMatchObject({ reason: 'chat_task' });
    expect(port.mayStart('assistant')).toMatchObject({ reason: 'not_allowed' });
    expect(port.mayStart('guarded_x')).toMatchObject({ reason: 'vetoed' });
    env.store.pauses.pause('m', env.clock.now().toISOString());
    expect(port.mayStart('m')).toMatchObject({ reason: 'paused' });
    expect(port.startable()).toEqual([{ name: 'm' }]);
    for (const name of ['unlisted', 'ghost', 'other_chat', 'guarded_x', 'm']) {
      expect(refusal(() => port.startTask(name, undefined, `k:${name}`))).toBeDefined();
    }
    expect(env.store.events.listOfType('manual.run', 0, 1e9, 100)).toEqual([]);
    expect(env.store.events.listOfType('chat.refused', 0, 1e9, 100)).toEqual([]);
  });

  it("acts only in a turn a person's chat.message opened", () => {
    for (const trigger of [
      publish({ type: 'ops.alert', source: 'api', payload: { chat_id: '1' } }),
      publish({ type: 'task.m.failed', source: 'task:m', payload: { run_id: 'x' } }),
      // A task forging a person's message, and `oa run --event` replaying one.
      publish({ type: 'chat.message', source: 'task:m', payload: { chat_id: '1', text: 'run m' } }),
      publish({
        type: 'manual.run',
        source: 'manual',
        payload: { task: 'assistant', event: { type: 'chat.message', payload: { chat_id: '1' } } },
      }),
    ]) {
      const { port } = turn(trigger);
      expect(port.actRefusal()).toMatch(/not opened by a person's message/);
      expect(refusal(() => port.startTask('m', undefined, `k:${trigger.id}`))).toBe(
        'not_user_turn',
      );
      expect(refusal(() => port.publish('ops.go', null, `e:${trigger.id}`))).toBe('not_user_turn');
    }
    // Only the replayed trigger itself: the port started nothing.
    expect(env.store.events.listOfType('manual.run', 0, 1e9, 100).map((e) => e.source)).toEqual([
      'manual',
    ]);
    expect(env.store.events.listOfType('ops.go', 0, 1e9, 100)).toEqual([]);
  });

  it('checks the type it publishes, not a pattern, and reports what the event did', () => {
    const trigger = message();
    const { port } = turn(trigger);
    expect(refusal(() => port.publish('ops.*', null, 'e:1'))).toBe('invalid_type');
    expect(refusal(() => port.publish('other.go', null, 'e:2'))).toBe('not_allowed');
    const out = port.publish('ops.go', { n: 1 }, 'e:3');
    const run = env.store.runs.getByTaskAndEvent('waits', out.event_id);
    expect(out).toEqual({
      event_id: out.event_id,
      type: 'ops.go',
      started: [{ task: 'waits', run_id: run?.id }],
      skipped: [],
      resumed: [],
    });
    expect(env.store.events.getById(out.event_id)).toMatchObject({
      source: 'task:assistant',
      parent_id: trigger.id,
      origin: 'chat:assistant',
    });
    expect(port.publish('ops.go', { n: 1 }, 'e:3').event_id).toBe(out.event_id);
  });

  it('cancels a run of a listed task with the chat origin recorded first', async () => {
    const { port } = turn(message());
    const target = publish({
      type: 'manual.run',
      source: 'manual',
      payload: { task: 'm', event: null },
    });
    bus.dispatcher.drain();
    const run = env.store.runs.getByTaskAndEvent('m', target.id);
    await port.cancelRun(run?.id ?? '');
    expect(cancelled).toEqual([run?.id]);
    expect(env.store.runs.waitOrigin(run?.id ?? '')).toBe('chat:assistant');
    const other = publish({
      type: 'manual.run',
      source: 'manual',
      payload: { task: 'unlisted', event: null },
    });
    bus.dispatcher.drain();
    const theirs = env.store.runs.getByTaskAndEvent('unlisted', other.id);
    await expect(port.cancelRun(theirs?.id ?? '')).rejects.toThrow(
      `run "${theirs?.id ?? ''}" is not a run chat may cancel`,
    );
    await expect(port.cancelRun('run_ghost')).rejects.toThrow(
      'run "run_ghost" is not a run chat may cancel',
    );
    expect(env.store.runs.waitOrigin(theirs?.id ?? '')).toBeUndefined();
  });
});

describe('bindChatControl: what a reload, a payload and the limits change', () => {
  it('refuses a payload for a task that declares no params, and takes none', () => {
    const { port } = turn(message());
    const err = (() => {
      try {
        port.startTask('m', { target: '/etc' }, 'p:1');
      } catch (e) {
        return e as ChatActError;
      }
      return undefined;
    })();
    expect(err?.reason).toBe('invalid_params');
    expect(err?.message).toBe(
      'task "m" declares no params, so chat starts it without a payload: call run_task again with no payload',
    );
    expect(env.store.events.listOfType('manual.run', 0, 1e9, 100)).toEqual([]);
    expect(port.startTask('m', {}, 'p:2').run.task).toBe('m');
    expect(port.startTask('m', undefined, 'p:3').run.task).toBe('m');
  });

  it('acts on nothing once a reload removed the chat task or made it another kind', () => {
    const { port } = turn(message());
    active = config(base.slice(1));
    bus.dispatcher.setConfig(active);
    expect(refusal(() => port.startTask('m', undefined, 'r:1'))).toBe('not_allowed');
    expect(refusal(() => port.publish('ops.go', null, 'r:2'))).toBe('not_allowed');
    active = config([
      { name: 'assistant', trigger: { kind: 'manual' }, action: shell },
      ...base.slice(1),
    ]);
    bus.dispatcher.setConfig(active);
    expect(refusal(() => port.startTask('m', undefined, 'r:3'))).toBe('not_allowed');
    expect(port.startable()).toEqual([]);
    expect(env.store.events.listOfType('manual.run', 0, 1e9, 100)).toEqual([]);
  });

  it('says when the chain is at the limit, starting nothing', () => {
    const { port } = turn(message());
    bus.dispatcher.configure({ maxDepth: 0 });
    const err = (() => {
      try {
        port.startTask('m', undefined, 'c:1');
      } catch (e) {
        return e as ChatActError;
      }
      return undefined;
    })();
    expect(err?.reason).toBe('chain_limit');
    expect(err?.message).toMatch(
      /the chain of events this conversation started is at the daemon's limit$/,
    );
    expect(env.store.runs.listActiveByOrigin('chat:assistant', 10)).toEqual([]);
  });

  it('never cancels a run its pinned definition vetoes, even after a reload lifted the veto', async () => {
    const { port } = turn(message());
    const target = publish({
      type: 'manual.run',
      source: 'manual',
      payload: { task: 'guarded_x', event: null },
    });
    bus.dispatcher.drain();
    const run = env.store.runs.getByTaskAndEvent('guarded_x', target.id);
    // The executor pins the definition a run started with.
    env.store.runs.setConfig(run?.id ?? '', active.byName.get('guarded_x')?.config ?? null);
    active = config([
      ...base.filter((t) => t.name !== 'guarded_x'),
      { name: 'guarded_x', trigger: { kind: 'manual' }, action: shell },
    ]);
    bus.dispatcher.setConfig(active);
    expect(port.mayStart('guarded_x')).toEqual({ ok: true });
    const err = await port.cancelRun(run?.id ?? '').catch((e: unknown) => e as ChatActError);
    expect(err).toBeInstanceOf(ChatActError);
    expect((err as ChatActError).reason).toBe('vetoed');
    expect((err as ChatActError).message).toBe(
      `run "${run?.id ?? ''}" belongs to a task with chat: false: chat never cancels it`,
    );
    expect(cancelled).toEqual([]);
    expect(env.store.runs.waitOrigin(run?.id ?? '')).toBeUndefined();
  });

  it('filters the runs in flight before it counts them', () => {
    const other = turn(message());
    for (let i = 0; i < 30; i += 1) {
      other.port.startTask('m', undefined, `o:${String(i)}`);
    }
    const { port } = turn(message());
    const mine = port.startTask('m', undefined, 'mine').run.id;
    expect(port.inFlight((r) => r.id === mine, 20).map((r) => r.id)).toEqual([mine]);
    expect(port.inFlight(undefined, 20)).toHaveLength(20);
  });
});

describe('chatLoopReason', () => {
  const task = (): TaskConfig => chatTask();

  it('refuses anything that follows from a message posted to a chat', () => {
    const sent = publish({
      type: 'chat.sent',
      source: 'tg',
      payload: { chat_id: '1', text: 'Report' },
    });
    const archived = publish({
      type: 'task.archive.succeeded',
      source: 'task:archive',
      parent_id: sent.id,
    });
    const relayed = publish({ type: 'ops.done', source: 'task:relay', parent_id: archived.id });
    for (const e of [archived, relayed]) {
      expect(chatLoopReason(env.store, active, task(), e)).toBe(
        'it follows from a message posted to a chat (chat.sent): reporting it would post again',
      );
    }
    // A task that is not a chat task is not concerned.
    const plain = { action: { kind: 'shell', cmd: ['true'] } } as Pick<TaskConfig, 'action'>;
    expect(chatLoopReason(env.store, active, plain, relayed)).toBeUndefined();
  });

  it("refuses a chat task's outcome and anything an event turn published, never a user turn's", () => {
    const msg = message();
    // What a user turn published may be reported.
    const fromUser = publish({ type: 'ops.alert', source: 'task:assistant', parent_id: msg.id });
    expect(chatLoopReason(env.store, active, task(), fromUser)).toBeUndefined();
    // Its outcome, and what follows from it, never.
    const outcome = publish({
      type: 'task.assistant.failed',
      source: 'task:assistant',
      parent_id: msg.id,
    });
    expect(chatLoopReason(env.store, active, task(), outcome)).toMatch(/outcome of a chat task/);
    const after = publish({ type: 'ops.alert', source: 'task:m', parent_id: outcome.id });
    expect(chatLoopReason(env.store, active, task(), after)).toMatch(
      /follows from task\.assistant\.failed/,
    );
    // What an event turn published, and what follows from it, never.
    const root = publish({ type: 'ops.alert', source: 'api' });
    const fromEvent = publish({ type: 'ops.alert', source: 'task:other_chat', parent_id: root.id });
    const refused = publish({ type: 'chat.refused', source: 'core', parent_id: fromEvent.id });
    expect(chatLoopReason(env.store, active, task(), refused)).toMatch(
      /no person's message started/,
    );
    // A person's message, and a task that is not a chat task, are never refused.
    expect(chatLoopReason(env.store, active, task(), msg)).toBeUndefined();
    expect(
      chatLoopReason(env.store, active, { action: shell as TaskConfig['action'] }, outcome),
    ).toBeUndefined();
  });

  it('keeps the dispatcher from starting the chat task on such an event, and explains why', () => {
    const outcome = publish({
      type: 'task.other_chat.failed',
      source: 'task:other_chat',
      payload: {},
    });
    bus.dispatcher.drain();
    expect(env.store.runs.getByTaskAndEvent('assistant', outcome.id)).toBeUndefined();
    expect(bus.dispatcher.explain(outcome).tasks.find((t) => t.task === 'assistant')).toMatchObject(
      {
        outcome: 'skipped',
        reason: 'chat_loop',
      },
    );
  });
});

describe('bindChatControl: the confirmation tap (#320)', () => {
  /** The chat task with `confirm`, a task that declares params, and the base tasks. */
  const confirming = (action: Record<string, unknown> = {}): CompiledConfig =>
    config([
      chat({
        action: {
          kind: 'chat',
          connector: 'tg',
          tasks: ['m', 'p', 'guarded_*'],
          confirm: ['m', 'p', 'wipe*'],
          events: ['ops.*'],
          ...action,
        },
      }),
      ...base.slice(1),
      // Under confirm, not in tasks: chat may not start it at all, and no event may either.
      {
        name: 'wipe',
        trigger: { kind: 'event', type: 'ops.wipe', filter: 'payload.really == `true`' },
        action: shell,
      },
      {
        name: 'wipe_guarded',
        trigger: { kind: 'event', type: 'ops.wipe' },
        action: shell,
        chat: false,
      },
      {
        name: 'p',
        trigger: {
          kind: 'manual',
          params: {
            who: { type: 'string' },
            n: { type: 'number', required: false, default: 1 },
          },
        },
        action: shell,
      },
    ]);
  const SECRET = 'hunter2-the-secret-value';

  /** A port on `trigger` bound with the redaction pairs of one configured secret. */
  const bound = (trigger: EventRecord): { run: RunRecord; port: ChatControlPort } => {
    bus.dispatcher.drain();
    const run = env.store.runs.getByTaskAndEvent('assistant', trigger.id);
    if (run === undefined) {
      throw new Error('no run');
    }
    const port = bindChatControl(
      { store: env.store, bus, config: () => active, cancel: () => Promise.resolve(undefined) },
      run,
      chatTask(),
      [[SECRET, '[secret:token]']],
    );
    return { run, port };
  };

  /** What the connector emits when someone answers the question `q` (approved by default). */
  const tap = (
    q: { correlation_id: string; chat_id: string },
    over: Partial<Parameters<EventBus['publish']>[0]> = {},
    payload: Record<string, unknown> = {},
  ): EventRecord =>
    publish({
      type: 'chat.reply',
      source: 'tg',
      correlation_id: q.correlation_id,
      payload: {
        correlation_id: q.correlation_id,
        approved: true,
        choice: 'Start',
        text: 'Start',
        from: { id: 7, name: 'Miro', username: 'miro' },
        message_id: 99,
        chat_id: q.chat_id,
        answer_message_id: null,
        ...payload,
      },
      ...over,
    });

  const manualRuns = (): EventRecord[] => env.store.events.listOfType('manual.run', 0, 1e9, 100);

  beforeEach(() => {
    active = confirming();
    bus.dispatcher.setConfig(active);
  });

  it('says a tap is needed, and asks the question the code writes, tap-only, under the call', () => {
    const { port } = bound(message());
    expect(port.mayStart('m')).toEqual({ ok: true, confirm: true });
    expect(port.mayStart('guarded_x')).toMatchObject({ ok: false, reason: 'vetoed' });
    expect(port.startable()).toEqual([
      { name: 'm', confirm: true },
      {
        name: 'p',
        params: {
          who: { type: 'string' },
          n: { type: 'number', required: false, default: 1 },
        },
        confirm: true,
      },
    ]);
    const q = port.confirmation('p', { who: 'Ann' }, 'chat:r:1', [
      { name: 'Miro', username: 'miro', id: '7' },
    ]);
    expect(q).toMatchObject({
      ref: 'chat:r:1',
      chat_id: '1',
      connector: 'tg',
      options: ['Start', 'Cancel'],
      tap_only: true,
      timeout: '5m',
      timeout_ms: 300_000,
      correlation_id: expect.stringMatching(/^chat_confirm_/) as string,
    });
    // The payload shown is the one the task gets: defaults filled in.
    expect(q?.text).toContain('"who": "Ann"');
    expect(q?.text).toContain('"n": 1');
    expect(q?.text).toContain('Asked by "Miro" (@miro)');
    // A task under neither the pinned nor the current confirm needs no question.
    active = confirming({ confirm: ['p'] });
    bus.dispatcher.setConfig(active);
    const { port: plain } = bound(message());
    expect(plain.mayStart('m')).toEqual({ ok: true });
    expect(plain.confirmation('m', undefined, 'chat:r:0', [])).toBeUndefined();
    expect(plain.startTask('m', undefined, 'chat:r:0').run.task).toBe('m');
  });

  it('refuses before it asks what it would refuse to start', () => {
    const { port } = bound(message());
    expect(refusal(() => port.confirmation('unlisted', undefined, 'k:1', []))).toBe('not_allowed');
    expect(refusal(() => port.confirmation('guarded_x', undefined, 'k:2', []))).toBe('vetoed');
    expect(refusal(() => port.confirmation('m', { x: 1 }, 'k:3', []))).toBe('invalid_params');
    expect(refusal(() => port.confirmation('p', { who: 3 }, 'k:4', []))).toBe('invalid_params');
    env.store.pauses.pause('m', env.clock.now().toISOString());
    expect(refusal(() => port.confirmation('m', undefined, 'k:5', []))).toBe('paused');
    // A payload that holds a secret's value: the question could not show what would start.
    expect(refusal(() => port.confirmation('p', { who: `x${SECRET}x` }, 'k:6', []))).toBe(
      'invalid_params',
    );
    // A payload a question cannot show whole: a person would approve what they cannot see.
    const long = (() => {
      try {
        port.confirmation('p', { who: 'x'.repeat(3100) }, 'k:8', []);
      } catch (err) {
        return err as ChatActError;
      }
      return undefined;
    })();
    expect(long).toMatchObject({ reason: 'invalid_params' });
    expect(long?.message).toMatch(/cannot show it whole.*nothing was asked or started/);
    expect(port.confirmation('p', { who: 'x'.repeat(2900) }, 'k:9', [])).toBeDefined();
    // An event turn asks nothing.
    const { port: ev } = bound(publish({ type: 'ops.alert', source: 'api', payload: {} }));
    expect(refusal(() => ev.confirmation('m', undefined, 'k:7', []))).toBe('not_user_turn');
  });

  it('starts a task under confirm only with the approving answer to exactly its question', () => {
    const trigger = message();
    const { port } = bound(trigger);
    const q = port.confirmation('p', { who: 'Ann' }, 'chat:r:1', []);
    if (q === undefined) {
      throw new Error('no question');
    }
    const other = port.confirmation('p', { who: 'Ann' }, 'chat:r:2', []);
    const forged = [
      undefined, // no answer at all: a path that forgot the question
      'evt_ghost',
      tap(q, { source: 'manual' }).id, // oa emit
      tap(q, { source: 'api' }).id, // the API without a source
      tap(q, { source: 'other_chat' }).id, // another connector
      tap(q, { source: 'task:m' }).id, // a task's emit
      tap(q, { parent_id: trigger.id, origin: 'chat:assistant' }).id, // a chain chat began
      tap(q, {}, { chat_id: '2' }).id, // another chat
      tap(q, {}, { approved: false, choice: 'Cancel' }).id, // the rejection
      tap({ correlation_id: other?.correlation_id ?? '', chat_id: '1' }).id, // another question
      tap(q, { correlation_id: 'cor_x' }).id,
      publish({
        type: 'chat.message',
        source: 'tg',
        correlation_id: q.correlation_id,
        payload: { chat_id: '1', text: 'Start', correlation_id: q.correlation_id, approved: true },
      }).id,
    ];
    for (const id of forged) {
      const proof = id === undefined ? undefined : { reply_id: id, message_id: 99 };
      expect([id, refusal(() => port.startTask('p', { who: 'Ann' }, 'chat:r:1', proof))]).toEqual([
        id,
        'not_confirmed',
      ]);
    }
    expect(manualRuns()).toEqual([]);
    const yes = tap(q);
    // The answer binds the payload: another one is not what was approved.
    expect(
      refusal(() =>
        port.startTask('p', { who: 'Bob' }, 'chat:r:1', { reply_id: yes.id, message_id: 99 }),
      ),
    ).toBe('not_confirmed');
    expect(
      refusal(() =>
        port.startTask('m', undefined, 'chat:r:1', { reply_id: yes.id, message_id: 99 }),
      ),
    ).toBe('not_confirmed');
    // The answer to another message under the same correlation (a question posted again).
    expect(
      refusal(() =>
        port.startTask('p', { who: 'Ann' }, 'chat:r:1', { reply_id: yes.id, message_id: 98 }),
      ),
    ).toBe('not_confirmed');
    const started = port.startTask('p', { who: 'Ann' }, 'chat:r:1', {
      reply_id: yes.id,
      message_id: '99',
    });
    expect(started.run.task).toBe('p');
    expect(env.store.events.getById(started.event_id)?.payload).toMatchObject({
      event: { payload: { who: 'Ann', n: 1 } },
    });
    // Once: a repeat returns the same run, and the call asks nothing more.
    expect(port.startTask('p', { who: 'Ann' }, 'chat:r:1').run.id).toBe(started.run.id);
    expect(port.confirmation('p', { who: 'Ann' }, 'chat:r:1', [])).toBeUndefined();
    expect(manualRuns()).toHaveLength(1);
  });

  it('checks again after the tap: a pause, the veto or a narrowed list starts nothing', () => {
    const { port } = bound(message());
    const ask = (key: string) => {
      const q = port.confirmation('m', undefined, key, []);
      if (q === undefined) {
        throw new Error('no question');
      }
      return tap(q).id;
    };
    const proof = (id: string) => ({ reply_id: id });
    const paused = ask('a:1');
    const vetoed = ask('a:2');
    const removed = ask('a:3');
    env.store.pauses.pause('m', env.clock.now().toISOString());
    expect(refusal(() => port.startTask('m', undefined, 'a:1', proof(paused)))).toBe('paused');
    env.store.pauses.resume('m');
    active = config([
      ...confirming()
        .tasks.filter((t) => t.name !== 'm')
        .map((t) => t.config),
      { name: 'm', trigger: { kind: 'manual' }, action: shell, chat: false },
    ]);
    bus.dispatcher.setConfig(active);
    expect(refusal(() => port.startTask('m', undefined, 'a:2', proof(vetoed)))).toBe('vetoed');
    active = confirming({ tasks: ['p'] });
    bus.dispatcher.setConfig(active);
    expect(refusal(() => port.startTask('m', undefined, 'a:3', proof(removed)))).toBe(
      'not_allowed',
    );
    expect(manualRuns()).toEqual([]);
  });

  it('takes the pinned and the current confirm together', () => {
    // Pinned with confirm, current without: still a question.
    const { port } = bound(message());
    active = confirming({ confirm: [] });
    bus.dispatcher.setConfig(active);
    expect(port.mayStart('m')).toEqual({ ok: true, confirm: true });
    expect(refusal(() => port.startTask('m', undefined, 'b:1'))).toBe('not_confirmed');
    // Pinned without, current with: a reload that adds a task to confirm applies at once.
    active = confirming({ confirm: [] });
    bus.dispatcher.setConfig(active);
    const { port: later } = bound(message());
    expect(later.mayStart('m')).toEqual({ ok: true });
    active = confirming({ confirm: ['m*'] });
    bus.dispatcher.setConfig(active);
    expect(later.mayStart('m')).toEqual({ ok: true, confirm: true });
    expect(refusal(() => later.startTask('m', undefined, 'b:2'))).toBe('not_confirmed');
    expect(later.confirmation('m', undefined, 'b:2', [])).toMatchObject({ tap_only: true });
    expect(manualRuns()).toEqual([]);
  });

  it('refuses an answer the task would now receive differently than it was shown', () => {
    const { port } = bound(message());
    const q = port.confirmation('p', { who: 'Ann' }, 'd:1', []);
    const yes = tap(q ?? { correlation_id: '', chat_id: '1' });
    // A reload changes the default the person saw.
    active = config([
      ...confirming()
        .tasks.filter((t) => t.name !== 'p')
        .map((t) => t.config),
      {
        name: 'p',
        trigger: {
          kind: 'manual',
          params: { who: { type: 'string' }, n: { type: 'number', required: false, default: 2 } },
        },
        action: shell,
      },
    ]);
    bus.dispatcher.setConfig(active);
    expect(refusal(() => port.startTask('p', { who: 'Ann' }, 'd:1', { reply_id: yes.id }))).toBe(
      'not_confirmed',
    );
    expect(manualRuns()).toEqual([]);
  });

  it('publishes no event that would start a task under confirm, wherever chat may start it', () => {
    const trigger = message();
    const { port } = bound(trigger);
    const refused = (() => {
      try {
        port.publish('ops.wipe', { really: true }, 'e:1');
      } catch (err) {
        return err as ChatActError;
      }
      return undefined;
    })();
    expect(refused).toMatchObject({ reason: 'not_confirmed' });
    expect(refused?.message).toMatch(/would start the task "wipe".*nothing was published/);
    expect(refused?.message).toMatch(/chat cannot start it/i);
    expect(env.store.events.listOfType('ops.wipe', 0, 1e9, 10)).toEqual([]);
    // The filter leaves wipe out, and wipe_guarded never runs on chat's events: published.
    const out = port.publish('ops.wipe', { really: false }, 'e:2');
    expect(out.started).toEqual([]);
    expect(out.skipped).toContainEqual({ task: 'wipe_guarded', reason: 'chat_veto' });
    // A task chat may start points the model to run_task.
    active = config([
      ...confirming({ tasks: ['m', 'p', 'w_go'], confirm: ['w_go'] }).tasks.map((t) => t.config),
      { name: 'w_go', trigger: { kind: 'event', type: 'ops.w_go' }, action: shell },
    ]);
    bus.dispatcher.setConfig(active);
    const { port: later } = bound(message());
    const go = (() => {
      try {
        later.publish('ops.w_go', null, 'e:3');
      } catch (err) {
        return err as ChatActError;
      }
      return undefined;
    })();
    expect(go?.message).toMatch(/call run_task for "w_go" instead/i);
    // The pinned confirm still counts after a reload that empties the current one.
    active = confirming({ confirm: [] });
    bus.dispatcher.setConfig(active);
    expect(refusal(() => port.publish('ops.wipe', { really: true }, 'e:4'))).toBe('not_confirmed');
    expect(manualRuns()).toEqual([]);
    const wipes = env.store.events.listOfType('ops.wipe', 0, 1e9, 10);
    expect(wipes.map((e) => e.payload)).toEqual([{ really: false }]);
    expect(wipes.flatMap((e) => env.store.runs.listByEvent(e.id))).toEqual([]);
  });

  it('starts no task under the current confirm from an event the chat task published', () => {
    // As if the configuration changed between the port's check and the dispatch.
    const trigger = message();
    bound(trigger);
    const e = publish({
      type: 'ops.wipe',
      source: 'task:assistant',
      origin: 'chat:assistant',
      parent_id: trigger.id,
      payload: { really: true },
    });
    bus.dispatcher.drain();
    expect(env.store.runs.listByEvent(e.id)).toEqual([]);
    expect(bus.dispatcher.explain(e).tasks).toContainEqual(
      expect.objectContaining({ task: 'wipe', outcome: 'skipped', reason: 'chat_confirm' }),
    );
    // Another source: the operator's own routing, not chat's.
    const other = publish({ type: 'ops.wipe', source: 'api', payload: { really: true } });
    bus.dispatcher.drain();
    expect(env.store.runs.listByEvent(other.id).map((r) => r.task)).toContain('wipe');
  });
});
