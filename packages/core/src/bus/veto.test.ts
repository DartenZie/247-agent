import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { Metrics } from '../metrics.js';
import type { EventRecord, NewEvent } from '../store/types.js';
import { Dispatcher } from './dispatcher.js';
import { CHAT_REFUSED, MANUAL_RUN } from './matcher.js';
import { chatOrigin, runVetoesChat } from './origin.js';
import { publishEvent } from './publish.js';
import { config, shell, testEnv, type TestEnv } from './testing.js';

let env: TestEnv;
let metrics: Metrics;
let dispatcher: Dispatcher;

const tasks = config([
  { name: 'relay', trigger: { kind: 'event', type: 'x.asked' }, action: shell },
  { name: 'deploy', trigger: { kind: 'event', type: 'x.deploy' }, action: shell, chat: false },
  { name: 'audit', trigger: { kind: 'event', type: 'x.deploy' }, action: shell },
  { name: 'approve', trigger: { kind: 'manual' }, action: shell, chat: false },
  { name: 'heed', trigger: { kind: 'event', type: CHAT_REFUSED }, action: shell, chat: false },
]);

const ORIGIN = chatOrigin('assistant');

function publish(input: Omit<NewEvent, 'source'> & { source?: string }): EventRecord {
  const r = publishEvent(env.store, env.clock, env.log, { source: 'test', ...input });
  if (r.status !== 'inserted') {
    throw new Error('dup');
  }
  return r.event;
}

/** A user message, what the chat task emitted from it, and a relay hop: `x.deploy` is two hops from chat. */
function chatChain(): { asked: EventRecord; deploy: EventRecord } {
  const message = publish({ type: 'chat.message', source: 'chat' });
  const asked = publish({
    type: 'x.asked',
    source: 'task:assistant',
    parent_id: message.id,
    origin: ORIGIN,
  });
  const relayed = publish({ type: 'x.relayed', source: 'task:relay', parent_id: asked.id });
  const deploy = publish({ type: 'x.deploy', source: 'task:other', parent_id: relayed.id });
  return { asked, deploy };
}

function refusals(): EventRecord[] {
  return env.store.events.list({ type: CHAT_REFUSED, limit: 100 });
}

function runsOf(task: string): string[] {
  return env.store.runs.list({ task }).map((r) => r.event_id);
}

/** A `waiting` run of `task` (pinned to `pinned` when given) waiting for `type`. */
function armWait(runId: string, task: string, type: string, pinned?: unknown): EventRecord {
  const trigger = publish({ type: 'x.trigger' });
  dispatcher.drain();
  env.store.runs.insertQueued({
    id: runId,
    task,
    event_id: trigger.id,
    correlation_id: trigger.correlation_id,
    created_at: env.clock.now().toISOString(),
  });
  env.store.runs.setStatus(runId, 'waiting');
  if (pinned !== undefined) {
    env.store.runs.setConfig(runId, pinned);
  }
  env.store.waits.insert({
    run_id: runId,
    task,
    type,
    filter: null,
    expires_at: null,
    on_timeout: 'fail',
    resume: null,
    created_at: env.clock.now().toISOString(),
    consumed: [],
  });
  return trigger;
}

beforeEach(() => {
  env = testEnv();
  metrics = new Metrics();
  dispatcher = new Dispatcher({ store: env.store, clock: env.clock, log: env.log, metrics });
  dispatcher.setConfig(tasks);
});
afterEach(() => {
  dispatcher.stop();
  env.close();
});

describe('chat: false', () => {
  it('starts no run of a vetoed task two hops from chat and publishes one chat.refused', () => {
    const { deploy } = chatChain();
    dispatcher.drain();
    expect(runsOf('deploy')).toEqual([]);
    expect(runsOf('audit')).toEqual([deploy.id]); // a task without the veto still runs
    const [refused, ...more] = refusals();
    expect(more).toEqual([]);
    expect(refused).toMatchObject({
      source: 'core',
      parent_id: deploy.id,
      correlation_id: deploy.correlation_id,
      origin: ORIGIN,
      payload: {
        task: 'deploy',
        event_id: deploy.id,
        event_type: 'x.deploy',
        origin: ORIGIN,
        run_id: null,
      },
    });
    expect(env.lines.filter((l) => l.msg === 'task.skipped_chat_veto')).toEqual([
      expect.objectContaining({ task: 'deploy', event_id: deploy.id, origin: ORIGIN }),
    ]);
    expect(metrics.render()).toMatch(/^oa_events_vetoed_total\{task="deploy",kind="run"\} 1$/m);
  });

  it('publishes chat.refused once per event and task when a batch is replayed', () => {
    chatChain();
    dispatcher.drain();
    env.store.cursors.set('dispatch', 0);
    dispatcher.drain();
    expect(refusals()).toHaveLength(1);
    expect(metrics.render()).toMatch(/^oa_events_vetoed_total\{task="deploy",kind="run"\} 1$/m);
  });

  it('logs and counts every skip once, with one chat.refused per event and task, across a rolled-back batch', () => {
    armWait('run_1', 'deploy', 'x.deploy');
    armWait('run_2', 'deploy', 'x.deploy');
    const { deploy } = chatChain(); // matches deploy's trigger and both of its waits
    const spy = vi.spyOn(env.store.cursors, 'set').mockImplementationOnce(() => {
      throw new Error('disk full');
    });
    expect(() => dispatcher.drain()).toThrow('disk full');
    spy.mockRestore();
    expect(env.lines.filter((l) => String(l.msg).includes('skipped_chat_veto'))).toEqual([]);
    dispatcher.drain();
    env.store.cursors.set('dispatch', 0);
    dispatcher.drain(); // a replay of what was committed
    expect(refusals().map((e) => e.parent_id)).toEqual([deploy.id]);
    const skips = env.lines
      .filter((l) => String(l.msg).includes('skipped_chat_veto') && l.task === 'deploy')
      .map((l) => [l.msg, l.run_id]);
    expect(skips).toEqual([
      ['wait.skipped_chat_veto', 'run_1'],
      ['wait.skipped_chat_veto', 'run_2'],
      ['task.skipped_chat_veto', null],
    ]);
    expect(metrics.render()).toMatch(/^oa_events_vetoed_total\{task="deploy",kind="wait"\} 2$/m);
    expect(metrics.render()).toMatch(/^oa_events_vetoed_total\{task="deploy",kind="run"\} 1$/m);
  });

  it('starts the vetoed task from the same event without a chat origin', () => {
    const deploy = publish({ type: 'x.deploy', source: 'api' });
    dispatcher.drain();
    expect(runsOf('deploy')).toEqual([deploy.id]);
    expect(refusals()).toEqual([]);
  });

  it('refuses a manual.run that carries a chat origin', () => {
    const run = publish({
      type: MANUAL_RUN,
      source: 'manual',
      payload: { task: 'approve', event: null },
      origin: ORIGIN,
    });
    const plain = publish({ type: MANUAL_RUN, source: 'manual', payload: { task: 'approve' } });
    dispatcher.drain();
    expect(runsOf('approve')).toEqual([plain.id]);
    expect(refusals().map((e) => e.parent_id)).toEqual([run.id]);
  });

  it('does not answer a chat.refused with another one, so a vetoed listener cannot loop', () => {
    chatChain();
    dispatcher.drain();
    dispatcher.drain();
    // `heed` listens for chat.refused and is vetoed: the refused refusal is logged and counted.
    expect(refusals()).toHaveLength(1);
    expect(runsOf('heed')).toEqual([]);
    expect(env.lines.filter((l) => l.msg === 'task.skipped_chat_veto').map((l) => l.task)).toEqual([
      'deploy',
      'heed',
    ]);
  });

  it('does not end a wait of a vetoed task with a chat-origin event, in the batch', () => {
    armWait('run_w', 'deploy', 'x.answer');
    const asked = publish({ type: 'x.asked', origin: ORIGIN });
    const answer = publish({ type: 'x.answer', parent_id: asked.id });
    dispatcher.drain();
    expect(env.store.waits.get('run_w')?.outcome).toBeNull();
    expect(env.store.runs.getById('run_w')?.status).toBe('waiting');
    expect(refusals().map((e) => e.payload)).toEqual([
      {
        task: 'deploy',
        event_id: answer.id,
        event_type: 'x.answer',
        origin: ORIGIN,
        run_id: 'run_w',
      },
    ]);
    expect(env.lines.filter((l) => l.msg === 'wait.skipped_chat_veto')).toHaveLength(1);
    expect(metrics.render()).toMatch(/^oa_events_vetoed_total\{task="deploy",kind="wait"\} 1$/m);
    expect(env.lines.some((l) => l.msg === 'event.unconsumed' && l.event_id === answer.id)).toBe(
      false,
    );

    const human = publish({ type: 'x.answer', source: 'api' });
    dispatcher.drain();
    expect(env.store.waits.get('run_w')).toMatchObject({ outcome: 'matched', event_id: human.id });
  });

  it('does not end a wait of a vetoed task with a chat-origin event already dispatched', () => {
    const trigger = publish({ type: 'x.trigger' });
    const answer = publish({ type: 'x.answer', origin: ORIGIN });
    dispatcher.drain();
    env.store.runs.insertQueued({
      id: 'run_w',
      task: 'deploy',
      event_id: trigger.id,
      correlation_id: trigger.correlation_id,
      created_at: env.clock.now().toISOString(),
    });
    env.store.runs.setStatus('run_w', 'waiting');
    env.store.waits.insert({
      run_id: 'run_w',
      task: 'deploy',
      type: 'x.answer',
      filter: null,
      expires_at: null,
      on_timeout: 'fail',
      resume: null,
      created_at: env.clock.now().toISOString(),
      consumed: [],
    });
    expect(dispatcher.matchWaitAgainstBacklog('run_w', trigger.seq)).toBeUndefined();
    expect(env.store.waits.get('run_w')?.outcome).toBeNull();
    expect(refusals().map((e) => e.parent_id)).toEqual([answer.id]);
    // Checked again (a later suspend of the run): still one refusal.
    expect(dispatcher.matchWaitAgainstBacklog('run_w', trigger.seq)).toBeUndefined();
    expect(refusals()).toHaveLength(1);
    expect(env.lines.filter((l) => l.msg === 'wait.skipped_chat_veto')).toHaveLength(1);

    // An event without the origin, past the vetoed one, still ends it.
    const human = publish({ type: 'x.answer' });
    dispatcher.drain(); // the dispatcher ends it here, so check the backlog on a fresh wait
    expect(env.store.waits.get('run_w')).toMatchObject({ outcome: 'matched', event_id: human.id });
  });

  it('ends a wait of a task without the veto with a chat-origin event', () => {
    armWait('run_w', 'audit', 'x.answer');
    const answer = publish({ type: 'x.answer', origin: ORIGIN });
    dispatcher.drain();
    expect(env.store.waits.get('run_w')).toMatchObject({ outcome: 'matched', event_id: answer.id });
    expect(refusals()).toEqual([]);
  });

  it('vetoes a wait when either the pinned or the current definition says chat: false', () => {
    // Pinned before a reload added the veto: the current definition holds it.
    armWait('run_now', 'deploy', 'x.answer', { name: 'deploy' });
    // Pinned with the veto that a reload has since removed.
    armWait('run_then', 'audit', 'x.answer', { name: 'audit', chat: false });
    publish({ type: 'x.answer', origin: ORIGIN });
    dispatcher.drain();
    expect(env.store.waits.get('run_now')?.outcome).toBeNull();
    expect(env.store.waits.get('run_then')?.outcome).toBeNull();
    expect(
      refusals()
        .map((e) => (e.payload as { run_id: string }).run_id)
        .sort(),
    ).toEqual(['run_now', 'run_then']);
  });

  it('explains the skip as a veto, before and after dispatch, and lists no vetoed waiter', () => {
    armWait('run_w', 'deploy', 'x.deploy');
    const { deploy } = chatChain();
    const before = dispatcher.explain(deploy);
    expect(before.tasks.find((t) => t.task === 'deploy')).toMatchObject({
      outcome: 'skipped',
      reason: 'chat_veto',
    });
    expect(before.waiting_runs).toEqual([]);
    dispatcher.drain();
    const after = dispatcher.explain(deploy);
    expect(after.tasks.find((t) => t.task === 'deploy')).toMatchObject({
      outcome: 'skipped',
      reason: 'chat_veto',
      detail: expect.stringContaining(ORIGIN) as unknown,
    });
    expect(after.tasks.find((t) => t.task === 'audit')?.outcome).toBe('started');
  });

  it('answers whether a run belongs to a vetoed task, by its pinned or the current definition', () => {
    armWait('run_now', 'deploy', 'x.answer', { name: 'deploy' });
    armWait('run_then', 'audit', 'x.answer', { name: 'audit', chat: false });
    armWait('run_free', 'audit', 'x.answer', { name: 'audit' });
    const ask = (id: string, task: string) => runVetoesChat(env.store, tasks, { id, task });
    expect(ask('run_now', 'deploy')).toBe(true);
    expect(ask('run_then', 'audit')).toBe(true);
    expect(ask('run_free', 'audit')).toBe(false);
    expect(ask('run_gone', 'removed')).toBe(false);
  });
});
