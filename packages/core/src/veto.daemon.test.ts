/**
 * `chat: false` on a real daemon (#318): an event the core publishes with a chat origin
 * (what a `chat` run's tool or `emit` rule will do) reaches a vetoed task two hops later
 * and starts no run there, nor ends its wait; the same event through the API does both.
 */
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { afterEach, beforeEach, describe, expect, it } from 'vitest';

import { ApiClient } from './api/client.js';
import { CHAT_REFUSED } from './bus/matcher.js';
import { chatOrigin } from './bus/origin.js';
import { startDaemon, type Daemon } from './daemon.js';
import { createLogger } from './log.js';
import type { EventRecord, JsonValue } from './store/types.js';

const TASKS = `tasks:
  - name: relay
    trigger: { kind: event, type: x.asked }
    action: { kind: shell, cmd: ["true"] }
    emit: [{ type: x.deploy, payload: { from: "\${event.origin}" } }]
  - name: deploy
    trigger: { kind: event, type: x.deploy }
    action: { kind: shell, cmd: ["true"] }
    chat: false
  - name: approve
    trigger: { kind: manual }
    action: { kind: wait, for: { type: x.answer }, timeout: 1h }
    chat: false
  # The shape of approve_general_change and publish_site in docs/examples/website-updates.yaml.
  - name: approve_change
    trigger: { kind: event, type: site.change_ready }
    action:
      kind: sequence
      steps:
        - kind: wait
          for: { type: chat.reply, filter: "payload.correlation_id == '\${event.correlation_id}'" }
          timeout: 24h
          on_timeout: fail
        - kind: shell
          when: "steps[0].payload.approved == \`true\`"
          cmd: ["true"]
    emit:
      - type: site.change_pushed
        when: "result.steps[1] != \`null\`"
  - name: publish_site
    trigger: { kind: event, type: site.change_pushed }
    action: { kind: shell, cmd: ["true"] }
    chat: false
  - name: watch_chat
    trigger: { kind: event, type: "x.*", filter: "origin == 'chat:assistant'" }
    action: { kind: shell, cmd: ["true"] }
`;

const ORIGIN = chatOrigin('assistant');

let dir: string;
let daemon: Daemon;
let api: ApiClient;

beforeEach(async () => {
  dir = mkdtempSync(join(tmpdir(), 'oa-veto-'));
  writeFileSync(join(dir, 'tasks.yaml'), TASKS);
  writeFileSync(join(dir, 'agent.yaml'), 'db: state.db\nsocket: core.sock\n');
  daemon = await startDaemon({
    configFile: join(dir, 'agent.yaml'),
    log: createLogger({ level: 'error', sink: () => undefined }),
  });
  api = new ApiClient({ socketPath: daemon.config.socket });
});

afterEach(async () => {
  try {
    await daemon.stop();
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

/** Dispatches and runs until nothing is left to do. */
async function settle(): Promise<void> {
  for (let i = 0; i < 5; i++) {
    daemon.core.bus.dispatcher.drain();
    await daemon.core.executor.idle();
  }
}

/**
 * What a `chat` run will publish: a child of the user's message (which has no origin),
 * marked as begun in chat.
 */
function publishFromChat(type: string, payload: JsonValue = null): EventRecord {
  const message = daemon.core.bus.publish({ type: 'chat.message', source: 'chat' });
  if (message.status !== 'inserted') {
    throw new Error('dup');
  }
  const r = daemon.core.bus.publish({
    type,
    source: 'task:assistant',
    parent_id: message.event.id,
    origin: ORIGIN,
    payload,
  });
  if (r.status !== 'inserted') {
    throw new Error('dup');
  }
  return r.event;
}

describe('chat: false on the daemon', () => {
  it('stops a chat chain two hops before a vetoed task, and not the same event from the API', async () => {
    const asked = publishFromChat('x.asked');
    await settle();
    const [deploy] = await api.listEvents({ type: 'x.deploy' });
    expect(deploy).toMatchObject({ origin: ORIGIN, depth: 2, payload: { from: ORIGIN } });
    expect(await api.listRuns({ task: 'deploy' })).toEqual([]);
    expect(await api.listEvents({ type: CHAT_REFUSED })).toMatchObject([
      {
        parent_id: deploy?.id,
        origin: ORIGIN,
        payload: { task: 'deploy', event_type: 'x.deploy', event_id: deploy?.id },
      },
    ]);
    const shown = await api.getEventTasks(deploy?.id ?? '');
    expect(shown.tasks.find((t) => t.task === 'deploy')).toMatchObject({
      outcome: 'skipped',
      reason: 'chat_veto',
    });
    // A trigger filter selects what this chat task started.
    expect((await api.listRuns({ task: 'watch_chat' })).map((r) => r.event_id).sort()).toEqual(
      [asked.id, deploy?.id].sort(),
    );

    const human = await api.emit({ type: 'x.asked', source: 'api' });
    await settle();
    expect(human).toMatchObject({ status: 'inserted', event: { origin: null } });
    const runs = await api.listRuns({ task: 'deploy' });
    expect(runs.map((r) => r.status)).toEqual(['succeeded']);
    expect(await api.listEvents({ type: CHAT_REFUSED })).toHaveLength(1);
  });

  it('does not end a vetoed task’s wait with a chat-origin event; an API one ends it', async () => {
    const { run } = await api.run('approve');
    await settle();
    expect((await api.getRun(run.id)).status).toBe('waiting');
    publishFromChat('x.answer');
    await settle();
    expect((await api.getRun(run.id)).status).toBe('waiting');
    expect(await api.listEvents({ type: CHAT_REFUSED })).toMatchObject([
      { payload: { task: 'approve', run_id: run.id } },
    ]);

    await api.emit({ type: 'x.answer', source: 'api' });
    await settle();
    expect((await api.getRun(run.id)).status).toBe('succeeded');
  });

  it('refuses a chat-origin manual.run of a vetoed task and leaves oa run alone', () => {
    expect(() =>
      daemon.core.runTask('approve', undefined, { origin: ORIGIN, dedup_key: 'chat:r:c' }),
    ).toThrow(/chat: false/);
    expect(daemon.core.runTask('approve').run.task).toBe('approve');
  });

  it('does not publish the site when chat answers the approval question', async () => {
    const ready = await api.emit({ type: 'site.change_ready', source: 'api' });
    if (ready.status !== 'inserted') {
      throw new Error('dup');
    }
    const correlation = ready.event.correlation_id;
    await settle();
    publishFromChat('chat.reply', { correlation_id: correlation, approved: true });
    await settle();
    const [approve] = await api.listRuns({ task: 'approve_change' });
    expect(approve?.status).toBe('succeeded');
    const [pushed] = await api.listEvents({ type: 'site.change_pushed' });
    expect(pushed).toMatchObject({ parent_id: ready.event.id, origin: ORIGIN });
    expect(await api.listRuns({ task: 'publish_site' })).toEqual([]);
    expect(await api.listEvents({ type: CHAT_REFUSED })).toMatchObject([
      { parent_id: pushed?.id, payload: { task: 'publish_site' } },
    ]);

    // A person's answer publishes it.
    const again = await api.emit({ type: 'site.change_ready', source: 'api' });
    if (again.status !== 'inserted') {
      throw new Error('dup');
    }
    await settle();
    await api.emit({
      type: 'chat.reply',
      source: 'chat',
      payload: { correlation_id: again.event.correlation_id, approved: true },
    });
    await settle();
    expect((await api.listRuns({ task: 'publish_site' })).map((r) => r.status)).toEqual([
      'succeeded',
    ]);
  });
});
