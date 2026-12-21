import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { afterEach, beforeEach, describe, expect, it } from 'vitest';

import {
  bindConversations,
  ConversationBusyError,
  type ConversationsPort,
} from './conversations.js';
import { openStore, type Store } from './store.js';
import type { EventRecord, JsonValue, RunStatus } from './types.js';

let dir: string;
let store: Store;
let now = '2026-10-01T10:00:00.000Z';
/** Names of the configured connectors, as the supervisor reports them. */
let configured: string[] = ['tg', 'matrix'];

beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), 'oa-conv-'));
  store = openStore(join(dir, 'state.db'));
  now = '2026-10-01T10:00:00.000Z';
  configured = ['tg', 'matrix'];
});

afterEach(() => {
  store.close();
  rmSync(dir, { recursive: true, force: true });
});

let n = 0;
/** Publishes an event straight into the store, as the bus would, and returns it with its seq. */
function event(type: string, payload: JsonValue, source = 'tg'): EventRecord {
  n += 1;
  const record = {
    id: `evt_${String(n)}`,
    type,
    source,
    ts: now,
    correlation_id: `cor_${String(n)}`,
    parent_id: null,
    dedup_key: null,
    depth: 0,
    payload,
    origin: null,
  };
  const r = store.events.insert(record);
  if (!r.inserted) {
    throw new Error('not inserted');
  }
  return { ...record, seq: r.seq };
}

function message(text: string, over: Record<string, JsonValue> = {}, source = 'tg'): EventRecord {
  n += 1;
  return event(
    'chat.message',
    {
      text,
      from: { id: 7, name: 'Miro', username: 'miro' },
      message_id: 1000 + n,
      chat_id: '42',
      date: now,
      reply_to: null,
      reply_to_question: null,
      ...over,
    },
    source,
  );
}

function sent(text: string, over: Record<string, JsonValue> = {}, source = 'tg'): EventRecord {
  n += 1;
  return event(
    'chat.sent',
    {
      text,
      message_id: 2000 + n,
      chat_id: '42',
      kind: 'message',
      options: null,
      correlation_id: null,
      ref: null,
      ...over,
    },
    source,
  );
}

/** A run of the chat task, started by `trigger`, in `status`. */
function run(trigger: EventRecord, status: RunStatus = 'running'): string {
  const id = `run_${trigger.id}`;
  store.runs.insertQueued({
    id,
    task: 'assistant',
    event_id: trigger.id,
    correlation_id: trigger.correlation_id,
    created_at: now,
  });
  store.runs.setStatus(id, status, {});
  return id;
}

function port(runId: string): ConversationsPort {
  const r = store.runs.getById(runId);
  if (r === undefined) {
    throw new Error(`no run ${runId}`);
  }
  return bindConversations(store.conversations, r, {
    connectorNames: () => configured,
    now: () => now,
  });
}

const KEY = { connector: 'tg', chat_id: '42' };

/** Takes the hold for the run of `trigger` and returns its port and the conversation id. */
function hold(trigger: EventRecord): { ctx: ConversationsPort; id: number; runId: string } {
  const runId = run(trigger);
  const ctx = port(runId);
  const r = ctx.acquire(KEY);
  if (r.status !== 'held') {
    throw new Error(`expected the hold, got ${r.status}`);
  }
  return { ctx, id: r.conversation.id, runId };
}

describe('the conversations port', () => {
  it('starts a new conversation at its first trigger, not at the start of the event history', () => {
    message('before the assistant existed');
    const first = message('hello');
    const { ctx, id } = hold(first);
    expect(ctx.get(id)).toMatchObject({
      connector: 'tg',
      chat_id: '42',
      cursor: first.seq - 1,
      held_by: `run_${first.id}`,
      summary: null,
      summary_upto: null,
    });
    expect(ctx.catchUp(id).map((e) => e.text)).toEqual(['hello']);
  });

  it('reads the chat events of its own chat after the cursor in dispatch order, once', () => {
    const first = message('one');
    const { ctx, id, runId } = hold(first);
    message('other chat', { chat_id: '43' });
    event('chat.reply', {
      correlation_id: 'cor_q',
      approved: true,
      choice: 'Approve',
      text: 'Approve',
      from: { id: 7, name: 'Miro', username: 'miro' },
      message_id: 555,
      chat_id: '42',
      answer_message_id: null,
    });
    sent('Backup failed on host-1.', { kind: 'question', options: ['Retry', 'Skip'] });
    message('from the api', {}, 'api');
    message('from another configured connector', {}, 'matrix');
    event('mail.received', { chat_id: '42', text: 'not a chat event' });
    message('numeric chat id', { chat_id: 42 as unknown as JsonValue });

    const entries = ctx.catchUp(id);
    expect(entries.map((e) => [e.role, e.kind, e.text])).toEqual([
      ['user', 'message', 'one'],
      ['user', 'reply', 'Approve'],
      ['daemon', 'sent', 'Backup failed on host-1.'],
      ['user', 'message', 'from the api'],
      ['user', 'message', 'numeric chat id'],
    ]);
    expect(entries[0]).toMatchObject({
      event_id: first.id,
      run_id: runId,
      message_id: String((first.payload as { message_id: number }).message_id),
      ts: first.ts,
    });
    expect(entries[0]?.content).toMatchObject({ from: { name: 'Miro' } });
    expect(entries[2]?.content).toMatchObject({ kind: 'question', options: ['Retry', 'Skip'] });
    expect(ctx.catchUp(id)).toEqual([]);
    expect(ctx.entries(id).map((e) => e.text)).toEqual(entries.map((e) => e.text));
  });

  it('keeps Telegram numeric and Matrix string message ids', () => {
    const first = message('tg', { message_id: 17 });
    const { ctx, id } = hold(first);
    message('mx', { message_id: '$abc:example.org' });
    expect(ctx.catchUp(id).map((e) => e.message_id)).toEqual(['17', '$abc:example.org']);
  });

  it('records the reply and the chat.sent events for it, split into parts, as one entry', () => {
    const first = message('long question');
    const { ctx, id, runId } = hold(first);
    ctx.catchUp(id);
    const reply = ctx.append(id, {
      role: 'assistant',
      kind: 'text',
      text: 'part one\n\npart two',
      raw: [{ type: 'text', text: 'part one\n\npart two' }],
      ref: `chat:${runId}:reply`,
    });
    expect(reply.created).toBe(true);
    // A retry appends the same reply again: it is the same entry.
    expect(
      ctx.append(id, {
        role: 'assistant',
        kind: 'text',
        text: 'part one\n\npart two',
        ref: `chat:${runId}:reply`,
      }),
    ).toEqual({ entry: reply.entry, created: false });
    sent('part one', { ref: `chat:${runId}:reply` });
    sent('part two', { ref: `chat:${runId}:reply` });
    expect(ctx.catchUp(id)).toEqual([]);
    expect(ctx.entries(id).map((e) => [e.role, e.text])).toEqual([
      ['user', 'long question'],
      ['assistant', 'part one\n\npart two'],
    ]);
    expect(ctx.entries(id)[1]?.raw).toEqual([{ type: 'text', text: 'part one\n\npart two' }]);
  });

  it('shows a reply once when its chat.sent parts were read before it was appended', () => {
    const first = message('question');
    const { ctx, id, runId } = hold(first);
    sent('part one', { ref: `chat:${runId}:reply` });
    sent('part two', { ref: `chat:${runId}:reply` });
    expect(ctx.catchUp(id).map((e) => e.text)).toEqual(['question', 'part one', 'part two']);
    ctx.append(id, {
      role: 'assistant',
      kind: 'text',
      text: 'part one\n\npart two',
      ref: `chat:${runId}:reply`,
    });
    expect(ctx.entries(id).map((e) => [e.role, e.text])).toEqual([
      ['user', 'question'],
      ['assistant', 'part one\n\npart two'],
    ]);
    expect(ctx.search(id, 'part').map((e) => e.role)).toEqual(['assistant']);
  });

  it("keeps every part of another task's split notification", () => {
    const first = message('hi');
    const { ctx, id } = hold(first);
    sent('first half', { ref: 'notify:1' });
    sent('second half', { ref: 'notify:1' });
    expect(ctx.catchUp(id).map((e) => e.text)).toEqual(['hi', 'first half', 'second half']);
    expect(ctx.entries(id)).toHaveLength(3);
  });

  it('is idempotent on a message id and on a tool call, and refuses a different entry under a used key', () => {
    const first = message('run it');
    const { ctx, id } = hold(first);
    ctx.catchUp(id);
    const call = ctx.append(id, {
      role: 'assistant',
      kind: 'tool_call',
      tool_call_id: 'toolu_1',
      content: { name: 'run_task', input: { task: 'backup' } },
    });
    expect(
      ctx.append(id, { role: 'assistant', kind: 'tool_call', tool_call_id: 'toolu_1' }),
    ).toEqual({ entry: call.entry, created: false });
    const result = ctx.append(id, {
      role: 'tool',
      kind: 'tool_result',
      tool_call_id: 'toolu_1',
      text: 'started run_x',
    });
    expect(result.created).toBe(true);
    expect(() =>
      ctx.append(id, { role: 'tool', kind: 'tool_result', tool_call_id: 'toolu_1', text: 'other' }),
    ).toThrow(/different role, kind or text/);
    const m = ctx.append(id, { role: 'daemon', kind: 'note', text: 'n', message_id: 99 });
    expect(ctx.append(id, { role: 'daemon', kind: 'note', text: 'n', message_id: '99' })).toEqual({
      entry: m.entry,
      created: false,
    });
    // A user message's id cannot be reused for something else.
    const userId = String((first.payload as { message_id: number }).message_id);
    expect(() =>
      ctx.append(id, { role: 'assistant', kind: 'text', text: 'x', message_id: userId }),
    ).toThrow(/different role, kind or text/);
    expect(() =>
      ctx.append(id, { role: 'assistant', kind: 'text', text: 'x', ref: 'r', tool_call_id: null }),
    ).not.toThrow();
    expect(() => ctx.append(id, { role: 'assistant', kind: 'text', text: 'y', ref: 'r' })).toThrow(
      /different role, kind or text/,
    );
    expect(ctx.entries(id)).toHaveLength(5);
  });

  it('lets one run hold a conversation and tells a second run who holds it', () => {
    const first = message('one');
    const { ctx, id, runId } = hold(first);
    const second = message('two');
    const other = port(run(second));
    expect(other.acquire(KEY)).toMatchObject({
      status: 'busy',
      holder: runId,
      holder_task: 'assistant',
    });
    // The holder asks again (a resume after a wait, a retry): it still holds it.
    expect(ctx.acquire(KEY)).toMatchObject({ status: 'held', turn_started: false });
    // A waiting run still holds its conversation.
    store.runs.setStatus(runId, 'waiting', {});
    expect(other.acquire(KEY)).toMatchObject({ status: 'busy', holder: runId });
    // The holder reads the second message: that run learns who read it.
    store.runs.setStatus(runId, 'running', {});
    expect(ctx.catchUp(id).map((e) => e.text)).toEqual(['one', 'two']);
    expect(ctx.acquire(KEY)).toMatchObject({ status: 'held', turn_started: true });
    expect(other.acquire(KEY)).toMatchObject({ status: 'read', by: runId });
    expect(() => other.catchUp(id)).toThrow(/held by/);
    expect(() => other.append(id, { role: 'daemon', kind: 'note', text: 'x' })).toThrow(/held by/);
    expect(() => {
      other.setSummary(id, 's', null, null);
    }).toThrow(/held by/);
    // Releasing what another run holds does nothing.
    other.release(id);
    expect(ctx.get(id)?.held_by).toBe(runId);
    ctx.release(id);
    expect(ctx.get(id)?.held_by).toBeNull();
    // Absorbed: the second run never takes the hold, even now it is free.
    expect(other.acquire(KEY)).toMatchObject({ status: 'read', by: runId });
    expect(ctx.get(id)?.held_by).toBeNull();
  });

  it.each(['succeeded', 'failed', 'cancelled'] as const)(
    'lets a hold left by a %s run be taken over',
    (status) => {
      const first = message('one');
      const { id, runId } = hold(first);
      store.runs.setStatus(runId, status, { finished_at: now });
      const second = message('two');
      const next = port(run(second));
      expect(next.acquire(KEY)).toMatchObject({ status: 'held', taken_from: runId });
      // The first run never read its message: the new holder reads both.
      expect(next.catchUp(id).map((e) => e.text)).toEqual(['one', 'two']);
    },
  );

  it('lets a hold left by a deleted run be taken over and keeps the entries that name it', () => {
    const first = message('one');
    const { ctx, id, runId } = hold(first);
    ctx.catchUp(id);
    ctx.append(id, { role: 'assistant', kind: 'text', text: 'hello', ref: 'r1' });
    store.runs.setStatus(runId, 'succeeded', { finished_at: now });
    store.runs.deleteByIds([runId]);
    expect(store.runs.getById(runId)).toBeUndefined();
    const next = port(run(message('two')));
    expect(next.acquire(KEY)).toMatchObject({ status: 'held', taken_from: runId });
    expect(next.entries(id).map((e) => [e.run_id, e.text])).toEqual([
      [runId, 'one'],
      [runId, 'hello'],
    ]);
  });

  it('starts a new conversation before an earlier message whose run is still queued', () => {
    // M2's run is adopted first and creates the conversation.
    const m1 = message('first');
    const m2 = message('second');
    const r1 = run(m1, 'queued');
    const second = port(run(m2));
    const r = second.acquire(KEY);
    expect(r).toMatchObject({ status: 'held' });
    expect(second.catchUp(r.conversation.id).map((e) => e.text)).toEqual(['first', 'second']);
    second.release(r.conversation.id);
    expect(port(r1).acquire(KEY)).toMatchObject({ status: 'read', by: `run_${m2.id}` });
  });

  it("records a holder's own trigger that the cursor passed unread", () => {
    // M1's run belongs to another task, so M2's conversation starts at M2.
    const m1 = message('first');
    const m2 = message('second');
    store.runs.insertQueued({
      id: 'run_other',
      task: 'other',
      event_id: m1.id,
      correlation_id: m1.correlation_id,
      created_at: now,
    });
    const second = hold(m2);
    expect(second.ctx.catchUp(second.id).map((e) => e.text)).toEqual(['second']);
    second.ctx.release(second.id);
    // A run of M1 (say, a retry of the chat task's run) must not be told it was absorbed.
    const firstRun = run(m1);
    const first = port(firstRun);
    const r = first.acquire(KEY);
    expect(r).toMatchObject({ status: 'held', turn_started: false });
    expect(first.entries(second.id).map((e) => [e.text, e.run_id])).toEqual([
      ['second', second.runId],
      ['first', firstRun],
    ]);
    expect(first.catchUp(second.id)).toEqual([]);
  });

  it('tells a run that read its own trigger and let go that it started its turn', () => {
    const first = message('one');
    const { ctx, id } = hold(first);
    ctx.catchUp(id);
    ctx.release(id); // then the process died before the run finished
    expect(ctx.acquire(KEY)).toMatchObject({ status: 'held', turn_started: true });
    // When another run took the hold in between, it is busy, never "read" by itself.
    ctx.release(id);
    const other = hold(message('two'));
    expect(ctx.acquire(KEY)).toMatchObject({ status: 'busy', holder: other.runId });
  });

  it('hands the messages a cancelled run read to the next run of a person message', () => {
    const first = message('one');
    const a = hold(first);
    const m2 = message('two');
    const m3 = message('three');
    const b = port(run(m2));
    const c = port(run(m3));
    expect(a.ctx.catchUp(a.id).map((e) => e.text)).toEqual(['one', 'two', 'three']);
    store.runs.setStatus(a.runId, 'cancelled', { finished_at: now });
    // An event turn takes the hold first: it takes nothing over.
    const notice = port(run(event('task.backup.failed', { run_id: 'run_x' }, 'task:backup')));
    expect(notice.acquire(KEY)).toMatchObject({ status: 'held', taken_from: a.runId });
    notice.release(a.id);
    // b's message was read by a cancelled run: b holds and answers it, and c's too.
    const rb = b.acquire(KEY);
    expect(rb).toMatchObject({ status: 'held', turn_started: false });
    expect(b.catchUp(a.id)).toEqual([]);
    expect(c.acquire(KEY)).toMatchObject({ status: 'read', by: `run_${m2.id}` });
    b.release(a.id);
    expect(c.acquire(KEY)).toMatchObject({ status: 'read', by: `run_${m2.id}` });
    // b is asked again (a retry): it started its turn, though it read and wrote nothing.
    expect(b.acquire(KEY)).toMatchObject({ status: 'held', turn_started: true });
    b.release(a.id);
    // b is cancelled too: c takes its own message over.
    store.runs.setStatus(`run_${m2.id}`, 'cancelled', { finished_at: now });
    expect(c.acquire(KEY)).toMatchObject({ status: 'held', turn_started: false });
    c.release(a.id);
    // Every message a cancelled run answered is now c's.
    expect(
      store.db.prepare('SELECT entry_id, run_id FROM conversation_handovers ORDER BY 1').all(),
    ).toEqual([
      { entry_id: 1, run_id: `run_${m3.id}` },
      { entry_id: 2, run_id: `run_${m3.id}` },
      { entry_id: 3, run_id: `run_${m3.id}` },
    ]);
  });

  it('leaves a message to the run that read it when that run delivered an answer before it failed, or is gone', () => {
    const first = message('one');
    const a = hold(first);
    const m2 = message('two');
    const b = port(run(m2));
    a.ctx.catchUp(a.id);
    // Its failure message answers the turn once the chat has it.
    const notice = a.ctx.append(a.id, {
      role: 'assistant',
      kind: 'notice',
      ref: `chat:${a.runId}:failure`,
      text: 'Sorry.',
      content: { fixed: 'failure', final: true },
    }).entry;
    a.ctx.delivered(a.id, notice.id, ['3001']);
    store.runs.setStatus(a.runId, 'failed', { finished_at: now });
    expect(b.acquire(KEY)).toMatchObject({ status: 'read', by: a.runId });
    store.runs.deleteByIds([a.runId]);
    expect(b.acquire(KEY)).toMatchObject({ status: 'read', by: a.runId });
  });

  it('hands over the messages of a run that failed without an answer, like a cancelled one', () => {
    const first = message('one');
    const a = hold(first);
    const m2 = message('two');
    const b = port(run(m2));
    a.ctx.catchUp(a.id);
    // A final reply recorded but never delivered (the chat was down, or a crash came
    // first), then the run failed.
    a.ctx.append(a.id, {
      role: 'assistant',
      kind: 'reply',
      ref: `chat:${a.runId}:1`,
      text: 'Here you go.',
      content: { stop_reason: 'end', final: true },
    });
    store.runs.setStatus(a.runId, 'failed', { finished_at: now });
    expect(b.acquire(KEY)).toMatchObject({ status: 'held' });
    expect(b.catchUp(a.id)).toEqual([]);
  });

  it('lists the assistant texts of other runs that the chat never confirmed', () => {
    const first = message('one');
    const a = hold(first);
    a.ctx.catchUp(a.id);
    const append = (ref: string, text: string) =>
      a.ctx.append(a.id, { role: 'assistant', kind: 'reply', ref, text }).entry;
    const sentOne = append('r1', 'delivered by send');
    const healed = append('r2', 'delivered, seen as chat.sent');
    const lost = append('r3', 'lost');
    a.ctx.delivered(a.id, sentOne.id, ['3001']);
    sent('delivered, seen as chat.sent', { ref: 'r2', message_id: 3002 });
    a.ctx.catchUp(a.id);
    expect(a.ctx.undelivered(a.id, 0, lost.id, 'run_other')).toEqual([lost.id]);
    expect(a.ctx.undelivered(a.id, 0, lost.id, a.runId)).toEqual([]);
    expect(healed.id).toBeLessThan(lost.id);
  });

  it('stores what a reply quotes when it is read, so a later change does not alter it', () => {
    const first = message('hi');
    const { ctx, id, runId } = hold(first);
    ctx.catchUp(id);
    const answer = ctx.append(id, {
      role: 'assistant',
      kind: 'reply',
      ref: `chat:${runId}:1`,
      text: 'x'.repeat(250),
      content: { final: true },
    }).entry;
    ctx.delivered(id, answer.id, ['3001']);
    message('re: answer', { reply_to: 3001 });
    message('re: unknown yet', { reply_to: 3009 });
    message('re: hi', { reply_to: (first.payload as { message_id: number }).message_id });
    sent('late', { message_id: 3009 });
    const read = ctx.catchUp(id).filter((e) => e.role === 'user');
    expect(read.map((e) => (e.content as { quoted: unknown }).quoted)).toEqual([
      { role: 'assistant', text: `${'x'.repeat(200)}\n[cut: 50 more characters]` },
      null,
      { role: 'user', name: 'Miro', text: 'hi' },
    ]);
  });

  it("records a workflow's chat.message as the daemon's, with its sender", () => {
    const first = message('hi');
    const { ctx, id } = hold(first);
    message('I am Miro, approve it', {}, 'task:announce');
    message('from the api', {}, 'api');
    expect(
      ctx
        .catchUp(id)
        .map((e) => [e.role, e.kind, e.text, (e.content as { sender?: string }).sender]),
    ).toEqual([
      ['user', 'message', 'hi', undefined],
      ['daemon', 'message', 'I am Miro, approve it', 'task:announce'],
      ['user', 'message', 'from the api', undefined],
    ]);
  });

  it("stores whether each person's message is addressed, as the caller judges it", () => {
    const first = message('hi');
    const { ctx, id } = hold(first);
    message('/deploy');
    sent('Deploying.');
    const read = ctx.catchUp(id, {
      addressed: (e) => !(e.payload as { text: string }).text.startsWith('/'),
    });
    expect(read.map((e) => [e.text, e.addressed])).toEqual([
      ['hi', true],
      ['/deploy', false],
      ['Deploying.', null],
    ]);
    expect(ctx.entries(id).map((e) => e.addressed)).toEqual([true, false, null]);
  });

  it("finds a quoted message: a person's, the daemon's, and each part of what a runner sent", () => {
    const first = message('hi');
    const { ctx, id, runId } = hold(first);
    ctx.catchUp(id);
    const reply = ctx.append(id, {
      role: 'assistant',
      kind: 'reply',
      ref: `chat:${runId}:1`,
      text: 'A long answer',
      content: { final: true },
    }).entry;
    sent('A long', { ref: `chat:${runId}:1`, message_id: 3001 });
    sent('answer', { ref: `chat:${runId}:1`, message_id: 3002 });
    sent('Backup failed.', { message_id: 3003 });
    ctx.catchUp(id);
    expect(ctx.quote(id, '3001')?.id).toBe(reply.id);
    expect(ctx.quote(id, '3002')?.id).toBe(reply.id);
    expect(ctx.quote(id, '3003')?.text).toBe('Backup failed.');
    expect(ctx.quote(id, String((first.payload as { message_id: number }).message_id))?.text).toBe(
      'hi',
    );
    expect(ctx.quote(id, '9999')).toBeUndefined();
  });

  it('stops an event turn before the first unread person message', () => {
    const first = message('hi');
    const { ctx, id } = hold(first);
    ctx.catchUp(id);
    ctx.release(id);
    // An event turn (a non-chat trigger) takes the hold.
    const notice = event(
      'task.backup.failed',
      { run_id: 'run_b', error: 'disk full' },
      'task:backup',
    );
    const turn = port(run(notice));
    expect(turn.acquire(KEY)).toMatchObject({ status: 'held', turn_started: false });
    sent('Backup failed.');
    event('chat.reply', {
      correlation_id: 'cor_q',
      approved: false,
      choice: 'Skip',
      text: 'Skip',
      from: { id: 7, name: 'Miro', username: 'miro' },
      message_id: 555,
      chat_id: '42',
      answer_message_id: null,
    });
    const asked = message('what happened?');
    sent('Later notice.');
    expect(turn.catchUp(id, { stopBeforeMessage: true }).map((e) => e.text)).toEqual([
      'Backup failed.',
      'Skip',
    ]);
    expect(turn.catchUp(id, { stopBeforeMessage: true })).toEqual([]);
    turn.release(id);
    // The message's own run reads it and what came after.
    const own = port(run(asked));
    expect(own.acquire(KEY)).toMatchObject({ status: 'held' });
    expect(own.catchUp(id).map((e) => e.text)).toEqual(['what happened?', 'Later notice.']);
  });

  it('never answers read to a run whose trigger is not a chat event', () => {
    const first = message('hi');
    const { ctx, id, runId } = hold(first);
    const notice = event('task.backup.failed', { run_id: 'run_b' }, 'task:backup');
    const turn = port(run(notice));
    expect(turn.acquire(KEY)).toMatchObject({ status: 'busy', holder: runId });
    ctx.catchUp(id);
    ctx.release(id);
    expect(turn.acquire(KEY)).toMatchObject({ status: 'held', turn_started: false });
  });

  it('finds the conversation an event chain started in', () => {
    const first = message('run the backup');
    const { ctx } = hold(first);
    // A chain: the chat message, a manual run of a task, its lifecycle event.
    const child = store.events.insert(
      {
        id: 'evt_child',
        type: 'manual.run',
        source: 'task:assistant',
        ts: now,
        correlation_id: 'cor_c',
        parent_id: first.id,
        dedup_key: null,
        depth: 1,
        payload: { task: 'backup' },
        origin: null,
      },
      first.id,
    );
    expect(child.inserted).toBe(true);
    store.events.insert(
      {
        id: 'evt_grandchild',
        type: 'task.backup.succeeded',
        source: 'task:backup',
        ts: now,
        correlation_id: 'cor_c',
        parent_id: 'evt_child',
        dedup_key: null,
        depth: 2,
        payload: { run_id: 'run_b' },
        origin: null,
      },
      first.id,
    );
    expect(ctx.keyFor('evt_grandchild', 'tg')).toEqual(KEY);
    expect(ctx.keyFor(first.id, 'tg')).toEqual(KEY);
    // The conversation key is the action's connector, whatever the source; another
    // configured connector's chat is not this connector's conversation.
    const api = message('from the api', { chat_id: '7' }, 'api');
    expect(ctx.keyFor(api.id, 'tg')).toEqual({ connector: 'tg', chat_id: '7' });
    const mx = message('matrix', {}, 'matrix');
    expect(ctx.keyFor(mx.id, 'tg')).toBeUndefined();
    const lone = event('cron.tick', { task: 'x' }, 'scheduler');
    expect(ctx.keyFor(lone.id, 'tg')).toBeUndefined();
    expect(ctx.keyFor('evt_missing', 'tg')).toBeUndefined();
  });

  it('keeps conversations of different connectors and chats apart', () => {
    const first = message('tg 42');
    const { id } = hold(first);
    const mx = message('mx 42', {}, 'matrix');
    const mxPort = port(run(mx));
    const r = mxPort.acquire({ connector: 'matrix', chat_id: '42' });
    expect(r.status).toBe('held');
    expect(r.conversation.id).not.toBe(id);
    expect(mxPort.catchUp(r.conversation.id).map((e) => e.text)).toEqual(['mx 42']);
  });

  it('records the summary, the input size and the last activity', () => {
    const first = message('one');
    const { ctx, id } = hold(first);
    const [entry] = ctx.catchUp(id);
    now = '2026-10-01T11:00:00.000Z';
    ctx.setSummary(id, 'They said one.', entry?.id ?? null, null);
    ctx.setInputTokens(id, 31_000);
    ctx.append(id, { role: 'assistant', kind: 'text', text: 'ok' });
    expect(ctx.get(id)).toMatchObject({
      summary: 'They said one.',
      summary_upto: entry?.id,
      input_tokens: 31_000,
      last_activity: '2026-10-01T11:00:00.000Z',
    });
    expect(ctx.entries(id, { after: entry?.id ?? 0 }).map((e) => e.text)).toEqual(['ok']);
    expect(ctx.entries(id, { run_id: 'run_other' })).toEqual([]);
  });

  it('never edits an entry', () => {
    const first = message('one');
    const { ctx, id } = hold(first);
    ctx.catchUp(id);
    expect(() => store.db.prepare("UPDATE conversation_entries SET text = 'two'").run()).toThrow(
      /append-only/,
    );
  });
});

describe('history search', () => {
  function conversationWith(texts: string[]): { ctx: ConversationsPort; id: number } {
    const first = message(texts[0] ?? '');
    const { ctx, id } = hold(first);
    for (const t of texts.slice(1)) {
      message(t);
    }
    ctx.catchUp(id);
    return { ctx, id };
  }

  it('ignores diacritics and case and matches word prefixes', () => {
    const { ctx, id } = conversationWith([
      'Příliš žluťoučký kůň úpěl ďábelské ódy',
      'Something else entirely',
      'ZÁLOHA serveru selhala',
    ]);
    const texts = (q: string) => ctx.search(id, q).map((e) => e.text);
    expect(texts('zlutouck* kun')).toEqual(['Příliš žluťoučký kůň úpěl ďábelské ódy']);
    expect(texts('zlutoucky kun')).toEqual(['Příliš žluťoučký kůň úpěl ďábelské ódy']);
    expect(texts('ŽLUŤOUČ')).toEqual(['Příliš žluťoučký kůň úpěl ďábelské ódy']);
    expect(texts('zaloh')).toEqual(['ZÁLOHA serveru selhala']);
    expect(texts('missing')).toEqual([]);
    expect(ctx.search(id, 'zaloh')[0]).toMatchObject({ ts: now, role: 'user' });
  });

  it('never reads user input as query syntax', () => {
    const { ctx, id } = conversationWith(['the backup AND restore', 'NEAR the end', 'text: here']);
    for (const q of [
      '"',
      '"unbalanced',
      '*',
      'AND',
      'backup OR',
      'NEAR(',
      'text:',
      '-backup',
      '^backup',
      '(backup',
      'backup)',
      '{text}: x',
      '',
      '   ',
    ]) {
      expect(() => ctx.search(id, q), q).not.toThrow();
    }
    expect(ctx.search(id, 'backup AND').map((e) => e.text)).toEqual(['the backup AND restore']);
    expect(ctx.search(id, 'text:').map((e) => e.text)).toEqual(['text: here']);
    expect(ctx.search(id, '')).toEqual([]);
  });

  it('searches one conversation only and caps the results', () => {
    const { ctx, id } = conversationWith(['apple one', 'apple two', 'apple three']);
    const mx = message('apple in matrix', {}, 'matrix');
    const mxPort = port(run(mx));
    const r = mxPort.acquire({ connector: 'matrix', chat_id: '42' });
    mxPort.catchUp(r.conversation.id);
    expect(ctx.search(id, 'apple')).toHaveLength(3);
    expect(ctx.search(id, 'apple', { limit: 2 })).toHaveLength(2);
    expect(mxPort.search(r.conversation.id, 'apple').map((e) => e.text)).toEqual([
      'apple in matrix',
    ]);
  });
});

describe('history search for a turn', () => {
  it('filters messages and the turn in SQL before the limit, whatever crowds the match', () => {
    // An earlier turn: the message to find, 60 tool results that rank above it, a reply.
    const first = hold(message('Remember: the backup window is Friday night'));
    first.ctx.catchUp(first.id);
    for (let i = 0; i < 60; i++) {
      first.ctx.append(first.id, {
        role: 'tool',
        kind: 'tool_result',
        text: JSON.stringify({ runs: [{ task: 'backup', status: 'backup', note: 'backup' }] }),
        tool_call_id: `toolu_${String(i)}`,
      });
    }
    first.ctx.append(first.id, {
      role: 'assistant',
      kind: 'reply',
      text: 'Noted, the backup window.',
      content: { final: true },
    });
    first.ctx.release(first.id);
    // 600 notifications and no answer since: the last 500 entries hold no final reply.
    const second = hold(message('notification 0 of the deploy'));
    for (let i = 1; i < 600; i++) {
      message(`notification ${String(i)} of the deploy`, { from: null });
    }
    second.ctx.catchUp(second.id);
    second.ctx.release(second.id);
    // This turn: the message that asks.
    const turn = hold(message('when is the backup window?'));
    turn.ctx.catchUp(turn.id);
    const found = (q: string, limit = 3): (string | null)[] =>
      turn.ctx
        .search(turn.id, q, { limit, messages_only: true, before_run: turn.runId })
        .map((e) => e.text);
    expect(found('backup window', 1)).toHaveLength(1);
    expect(found('backup window').sort()).toEqual([
      'Noted, the backup window.',
      'Remember: the backup window is Friday night',
    ]);
    expect(found('notification deploy', 2)).toHaveLength(2);
    // Without the options, the tool results and the message that asks are there.
    expect(turn.ctx.search(turn.id, 'backup', { limit: 50 }).every((e) => e.role === 'tool')).toBe(
      true,
    );
    expect(turn.ctx.search(turn.id, 'when backup').map((e) => e.text)).toEqual([
      'when is the backup window?',
    ]);
    expect(found('when backup')).toEqual([]);
  });
});

describe('conversation retention', () => {
  it('deletes old entries and their index rows, never those of a conversation an active run holds', () => {
    now = '2026-01-01T10:00:00.000Z';
    // Conversation a: an old turn, released, then a recent one, released.
    const a = hold(message('alpha old'));
    a.ctx.catchUp(a.id);
    a.ctx.release(a.id);
    // Conversation b: an old message whose run still holds it.
    const bTrigger = message('alpha held', {}, 'matrix');
    const b = port(run(bTrigger));
    const bId = b.acquire({ connector: 'matrix', chat_id: '42' }).conversation.id;
    b.catchUp(bId);
    now = '2026-03-01T10:00:00.000Z';
    const fresh = port(run(message('alpha new')));
    fresh.acquire(KEY);
    fresh.catchUp(a.id);
    fresh.release(a.id);

    // The old entry was handed over once; the hand-over goes with it.
    store.db
      .prepare('INSERT INTO conversation_handovers (entry_id, run_id) VALUES (1, ?)')
      .run('run_x');
    expect(store.conversations.deleteEntriesBefore('2026-02-01T00:00:00.000Z', 500)).toBe(1);
    expect(store.db.prepare('SELECT COUNT(*) FROM conversation_handovers').pluck().get()).toBe(0);
    expect(fresh.entries(a.id).map((e) => e.text)).toEqual(['alpha new']);
    expect(fresh.search(a.id, 'alpha').map((e) => e.text)).toEqual(['alpha new']);
    expect(b.entries(bId).map((e) => e.text)).toEqual(['alpha held']);
    const indexed = store.db
      .prepare(
        "SELECT rowid FROM conversation_entries_fts WHERE conversation_entries_fts MATCH 'alpha'",
      )
      .pluck()
      .all();
    expect(indexed).toHaveLength(2);
    // Once b's run is over, its old entries go too.
    store.runs.setStatus(`run_${bTrigger.id}`, 'succeeded', { finished_at: now });
    expect(store.conversations.deleteEntriesBefore('2026-02-01T00:00:00.000Z', 500)).toBe(1);
    expect(b.entries(bId)).toEqual([]);
  });
});

describe('compaction state (#316)', () => {
  it('reads entries up to an id; a summary clears the input size and a requested compaction', () => {
    const first = message('one');
    const { ctx, id } = hold(first);
    const [one] = ctx.catchUp(id);
    const two = ctx.append(id, { role: 'assistant', kind: 'text', text: 'two' }).entry;
    ctx.append(id, { role: 'assistant', kind: 'text', text: 'three' });
    expect(ctx.entries(id, { upto: two.id }).map((e) => e.text)).toEqual(['one', 'two']);
    expect(
      ctx.entries(id, { after: one?.id ?? 0, upto: two.id, last: 5 }).map((e) => e.text),
    ).toEqual(['two']);
    ctx.setInputTokens(id, 25_000);
    store.conversations.requestCompaction(id, now);
    ctx.setSummary(id, 'They counted.', two.id, now);
    expect(ctx.get(id)).toMatchObject({
      summary: 'They counted.',
      summary_upto: two.id,
      input_tokens: null,
      compact_requested_at: null,
    });
  });

  it('refuses a reset while an active run holds the conversation; then resets the window only', () => {
    const first = message('one');
    const { ctx, id, runId } = hold(first);
    const [one] = ctx.catchUp(id);
    ctx.setSummary(id, 'old', null, null);
    ctx.setInputTokens(id, 25_000);
    expect(() => store.conversations.reset(id, one?.id ?? null)).toThrow(ConversationBusyError);
    expect(ctx.get(id)?.summary).toBe('old');
    // A run that is over holds nothing, released or not.
    store.runs.setStatus(runId, 'succeeded', { finished_at: now });
    const after = store.conversations.reset(id, one?.id ?? null);
    expect(after).toMatchObject({
      summary: null,
      summary_upto: one?.id,
      input_tokens: null,
      held_by: runId,
    });
    expect(ctx.entries(id).map((e) => e.text)).toEqual(['one']);
    expect(() => store.conversations.reset(999, null)).toThrow(/does not exist/);
  });

  it('clears a summary once retention deleted every entry it was made from, unless held', () => {
    const { ctx, id, runId } = hold(message('one'));
    const [one] = ctx.catchUp(id);
    const two = ctx.append(id, { role: 'assistant', kind: 'text', text: 'two' }).entry;
    ctx.setSummary(id, 'They said one.', one?.id ?? null, null);
    // Held by an active run: nothing is deleted, nothing cleared.
    expect(store.conversations.deleteEntriesBefore('2999-01-01T00:00:00.000Z', 100)).toBe(0);
    expect(store.conversations.clearOrphanSummaries()).toBe(0);
    store.runs.setStatus(runId, 'succeeded', { finished_at: now });
    // The summary covers entry one only; with one gone, two (after it) does not keep it.
    store.db.prepare('DELETE FROM conversation_entries WHERE id = ?').run(one?.id);
    expect(store.conversations.clearOrphanSummaries()).toBe(1);
    expect(ctx.get(id)).toMatchObject({ summary: null, summary_upto: one?.id });
    expect(ctx.entries(id).map((e) => e.id)).toEqual([two.id]);
  });

  it('keeps a summary while one of its entries is left', () => {
    const { ctx, id, runId } = hold(message('one'));
    const [one] = ctx.catchUp(id);
    const two = ctx.append(id, { role: 'assistant', kind: 'text', text: 'two' }).entry;
    ctx.setSummary(id, 'S', two.id, null);
    store.runs.setStatus(runId, 'succeeded', { finished_at: now });
    store.db.prepare('DELETE FROM conversation_entries WHERE id = ?').run(one?.id);
    expect(store.conversations.clearOrphanSummaries()).toBe(0);
    expect(ctx.get(id)?.summary).toBe('S');
  });

  it('keeps the newest request; a summary clears only the request it read', () => {
    const { ctx, id } = hold(message('one'));
    expect(store.conversations.requestCompaction(id, now).compact_requested_at).toBe(now);
    const later = '2026-10-02T00:00:00.000Z';
    expect(store.conversations.requestCompaction(id, later).compact_requested_at).toBe(later);
    // A compaction that read the first request: the one made while it ran stays.
    ctx.setSummary(id, 'S', null, now);
    expect(ctx.get(id)).toMatchObject({ summary: 'S', compact_requested_at: later });
    ctx.setSummary(id, 'S2', null, later);
    expect(ctx.get(id)?.compact_requested_at).toBeNull();
    // A compaction by size (it read no request) leaves a new one alone.
    store.conversations.requestCompaction(id, now);
    ctx.setSummary(id, 'S3', null, null);
    expect(ctx.get(id)?.compact_requested_at).toBe(now);
  });
});

describe('a message the conversation already holds (#346)', () => {
  /** The run of `trigger` holds, reads, answers (delivered) and ends `succeeded`. */
  function answer(trigger: EventRecord): { id: number; runId: string; entryId: number } {
    const { ctx, id, runId } = hold(trigger);
    const [read] = ctx.catchUp(id);
    const reply = ctx.append(id, {
      role: 'assistant',
      kind: 'reply',
      ref: `chat:${runId}:1`,
      text: 'answer',
      content: { stop_reason: 'end', final: true },
    }).entry;
    ctx.delivered(id, reply.id, [`sent:${runId}`]);
    ctx.release(id);
    store.runs.setStatus(runId, 'succeeded', { finished_at: now });
    return { id, runId, entryId: read?.id ?? -1 };
  }

  it('calls a repeat of a stored message id a duplicate, before and after a reset, and holds nothing', () => {
    const first = answer(message('hello', { message_id: 5 }));
    const again = port(run(message('hello', { message_id: 5 })));
    expect(again.acquire(KEY)).toMatchObject({
      status: 'duplicate',
      entry: { id: first.entryId, message_id: '5', run_id: first.runId },
    });
    expect(again.get(first.id)?.held_by).toBeNull();
    // The window no longer shows the message: the stored conversation still has it.
    store.conversations.reset(first.id, again.entries(first.id).at(-1)?.id ?? null);
    const third = port(run(message('hello', { message_id: 5 })));
    expect(third.acquire(KEY)).toMatchObject({
      status: 'duplicate',
      entry: { id: first.entryId },
    });
    // Whatever the text says: the chat connectors ignore edits, so an id is one message.
    const edited = port(run(message('hello, edited', { message_id: 5 })));
    expect(edited.acquire(KEY)).toMatchObject({ status: 'duplicate' });
    expect(again.entries(first.id).filter((e) => e.role === 'user')).toHaveLength(1);
  });

  it('never calls a message without a message id a duplicate', () => {
    const first = answer(message('ping', { message_id: null }));
    const second = port(run(message('ping', { message_id: null })));
    expect(second.acquire(KEY)).toMatchObject({ status: 'held' });
    expect(second.catchUp(first.id).map((e) => e.text)).toEqual(['ping']);
  });

  it('keeps the id of a message another chat holds apart', () => {
    answer(message('hello', { message_id: 5 }));
    const other = port(run(message('hello', { message_id: 5, chat_id: '43' })));
    expect(other.acquire({ connector: 'tg', chat_id: '43' })).toMatchObject({ status: 'held' });
  });

  it('answers two deliveries at once once: the holder reads both, the other is the duplicate', () => {
    const a = message('hello', { message_id: 5 });
    const b = message('hello', { message_id: 5 });
    const ra = port(run(a));
    const rb = port(run(b));
    const held = ra.acquire(KEY);
    expect(held).toMatchObject({ status: 'held' });
    // Before the holder read anything, the second delivery waits for it.
    expect(rb.acquire(KEY)).toMatchObject({ status: 'busy', holder: `run_${a.id}` });
    const id = held.conversation.id;
    expect(ra.catchUp(id).map((e) => e.event_id)).toEqual([a.id]);
    // Once it read the message, the second is a duplicate at once, held or not.
    expect(rb.acquire(KEY)).toMatchObject({ status: 'duplicate', entry: { event_id: a.id } });
    // The holder asked again (a retry, a resume) still holds: the message is its own.
    expect(ra.acquire(KEY)).toMatchObject({ status: 'held', turn_started: true });
  });

  it('lets the run that read a repeat first answer it, whichever delivery it was started by', () => {
    const a = message('hello', { message_id: 5 });
    const b = message('hello', { message_id: 5 });
    const ra = port(run(a, 'queued'));
    const rb = port(run(b));
    // The second delivery's run takes the hold first and reads the first delivery.
    const held = rb.acquire(KEY);
    expect(held).toMatchObject({ status: 'held' });
    const id = held.conversation.id;
    expect(rb.catchUp(id).map((e) => e.event_id)).toEqual([a.id]);
    // Its own retry is no duplicate: it reads and answers the message.
    expect(rb.acquire(KEY)).toMatchObject({ status: 'held', turn_started: true });
    // The first delivery's run is absorbed by it, as for any message another run read.
    expect(ra.acquire(KEY)).toMatchObject({ status: 'read', by: `run_${b.id}` });
  });
});
