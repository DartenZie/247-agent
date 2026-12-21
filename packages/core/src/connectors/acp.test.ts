import { existsSync, mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { createLogger } from '../log.js';
import { AcpAgent, normalisePermission, normaliseUpdate, normaliseUsage } from './acp.js';
import type { AgentSession, AgentStop, AgentUpdate } from './acp-types.js';

const FIXTURES = new URL('../../test/fixtures/', import.meta.url).pathname;

let dir: string;
let lines: Record<string, unknown>[];
let agent: AcpAgent | undefined;

const log = () =>
  createLogger({
    level: 'debug',
    sink: (l) => lines.push(JSON.parse(l) as Record<string, unknown>),
  });

async function spawnFake(): Promise<AcpAgent> {
  agent = await AcpAgent.spawn({
    exec: ['node', `${FIXTURES}fake-acp.ts`],
    env: { PATH: process.env.PATH ?? '' },
    log: log(),
  });
  return agent;
}

/** Drains a turn into its updates and stop. */
async function drain(
  session: AgentSession,
  text: string,
  onUpdate?: (u: AgentUpdate) => Promise<void> | void,
): Promise<{ updates: AgentUpdate[]; stop: AgentStop }> {
  const updates: AgentUpdate[] = [];
  const gen = session.prompt(text);
  for (;;) {
    const next = await gen.next();
    if (next.done) {
      return { updates, stop: next.value };
    }
    updates.push(next.value);
    await onUpdate?.(next.value);
  }
}

beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), 'oa-acp-'));
  lines = [];
});

afterEach(async () => {
  if (agent !== undefined) {
    agent.kill('SIGTERM');
    await agent.exited;
    agent = undefined;
  }
  rmSync(dir, { recursive: true, force: true });
});

describe('AcpAgent', () => {
  it('initialises, opens a session in the cwd, streams a turn and routes permission requests', async () => {
    const a = await spawnFake();
    expect(a.info).toEqual({ name: 'fake-acp', version: '0.1.0' });
    expect(a.pid).toEqual(expect.any(Number));
    const asked: string[] = [];
    const session = await a.openSession({
      cwd: dir,
      signal: new AbortController().signal,
      log: log(),
      onPermission: (req) => {
        asked.push(`${req.toolCall.toolKind}:${req.toolCall.command ?? req.toolCall.title}`);
        return req.toolCall.command === 'npm run build' ? 'yes' : 'no';
      },
    });
    expect(session.sessionId).toMatch(/^sess_/);
    const { updates, stop } = await drain(
      session,
      '[[run: npm run build]] [[edit: notes/a.txt]] [[cost: 0.25]] [[result: {"status":"done","summary":"ok"}]]',
    );
    expect(stop).toEqual({
      stopReason: 'end_turn',
      usage: { input: 1000, output: 200, cacheRead: 0, cacheWrite: 0 },
    });
    expect(asked).toEqual(['execute:npm run build', 'edit:Edit notes/a.txt']);
    expect(updates).toEqual([
      { kind: 'text', text: 'Working on it. ', messageId: null },
      expect.objectContaining({
        kind: 'tool_call',
        toolKind: 'execute',
        command: 'npm run build',
        status: 'pending',
      }),
      expect.objectContaining({ kind: 'tool_call_update', status: 'completed' }),
      expect.objectContaining({
        kind: 'tool_call',
        toolKind: 'edit',
        locations: [join(dir, 'notes/a.txt')],
      }),
      expect.objectContaining({ kind: 'tool_call_update', status: 'failed' }),
      { kind: 'text', text: 'Done.', messageId: null },
      { kind: 'usage', used: 1200, size: 200_000, costUsd: 0.25, currency: 'USD' },
    ]);
    expect(existsSync(join(dir, 'notes/a.txt'))).toBe(false); // the edit was refused
    expect(JSON.parse(readFileSync(join(dir, 'RESULT.json'), 'utf8'))).toEqual({
      status: 'done',
      summary: 'ok',
    });

    // A second turn on the same session; cost is cumulative on the agent's side.
    const again = await drain(session, '[[no-usage]]');
    expect(again.stop).toEqual({ stopReason: 'end_turn', usage: undefined });
    expect(again.updates.at(-1)).toEqual({
      kind: 'usage',
      used: 1200,
      size: 200_000,
      costUsd: 0.26,
      currency: 'USD',
    });
    session.close();
    expect(lines.filter((l) => l.msg === 'connector.output').map((l) => l.line)).toEqual(
      expect.arrayContaining([expect.stringMatching(/^fake-acp session sess_/)]),
    );
  });

  it('reports the session config options and sets them over session/set_config_option', async () => {
    const a = await spawnFake();
    const session = await a.openSession({
      cwd: dir,
      signal: new AbortController().signal,
      log: log(),
      onPermission: () => 'no',
    });
    expect(session.configOptions).toEqual([
      {
        id: 'model',
        name: 'Model',
        category: 'model',
        type: 'select',
        currentValue: 'default',
        values: ['default', 'claude-sonnet-5', 'claude-opus-5'],
      },
      expect.objectContaining({ id: 'effort', currentValue: 'medium', values: ['low', 'medium'] }),
    ]);
    const after = await session.setConfigOption('model', 'claude-opus-5');
    expect(after[1]).toMatchObject({ id: 'effort', values: ['low', 'medium', 'high'] });
    await session.setConfigOption('effort', 'high');
    expect(session.configOptions.map((o) => o.currentValue)).toEqual(['claude-opus-5', 'high']);
    await expect(session.setConfigOption('effort', 'max')).rejects.toThrow();
    await drain(session, '[[config]]');
    expect(JSON.parse(readFileSync(join(dir, 'CONFIG.json'), 'utf8'))).toEqual({
      model: 'claude-opus-5',
      effort: 'high',
    });
    session.close();
  });

  it('cancels a running turn and answers pending permission requests as cancelled after the signal aborts', async () => {
    const a = await spawnFake();
    const controller = new AbortController();
    const session = await a.openSession({
      cwd: dir,
      signal: controller.signal,
      log: log(),
      onPermission: () => 'yes',
    });
    const { updates, stop } = await drain(session, '[[slow: 5000]]', async (u) => {
      if (u.kind === 'text') {
        await session.cancel();
      }
    });
    expect(stop.stopReason).toBe('cancelled');
    expect(updates[0]).toMatchObject({ kind: 'text' });

    controller.abort();
    const refused = await drain(session, '[[run: npm run build]]');
    expect(refused.updates).toContainEqual(
      expect.objectContaining({ kind: 'tool_call_update', status: 'failed' }),
    );
    session.close();
  });

  it('fails to spawn a program that never initialises or exits first', async () => {
    await expect(
      AcpAgent.spawn({
        exec: ['node', '-e', 'setInterval(() => undefined, 1000)'],
        env: { PATH: process.env.PATH ?? '' },
        log: log(),
        initTimeoutMs: 300,
      }),
    ).rejects.toThrow(/no initialize response after 300ms/);
    await expect(
      AcpAgent.spawn({
        exec: ['node', '-e', 'process.exit(2)'],
        env: { PATH: process.env.PATH ?? '' },
        log: log(),
      }),
    ).rejects.toThrow(/exited with code 2 before completing initialize/);
  });

  it("keeps a malformed batch from the agent's stdout off the daemon's stderr (#375)", async () => {
    // SDK 1.9.0 closes the connection on any batch (`allowBatches: false`), so the line never
    // reaches its `console.error("Invalid message", …)`; an upgrade that accepts batches
    // again would print the agent's words raw and fail here.
    const said: string[] = [];
    const write = vi.spyOn(process.stderr, 'write').mockImplementation((chunk) => {
      said.push(String(chunk));
      return true;
    });
    const consoleError = vi.spyOn(console, 'error').mockImplementation((...args: unknown[]) => {
      said.push(args.map((a) => (typeof a === 'string' ? a : JSON.stringify(a))).join(' '));
    });
    try {
      agent = await AcpAgent.spawn({
        exec: ['node', `${FIXTURES}fake-acp.ts`],
        env: { PATH: process.env.PATH ?? '', FAKE_KEY: 'key-canary-375-batch' },
        log: log(),
      });
      const session = await agent.openSession({
        cwd: dir,
        signal: new AbortController().signal,
        log: log(),
        onPermission: () => 'yes',
      });
      const err = await drain(session, '[[raw-batch: FAKE_KEY]]').catch((e: unknown) => e);
      expect(String(err)).toMatch(/batches are not supported/);
      await agent.closed;
    } finally {
      write.mockRestore();
      consoleError.mockRestore();
    }
    expect(said.join('').includes('key-canary')).toBe(false);
    expect(JSON.stringify(lines).includes('key-canary')).toBe(false);
  });

  it("prints three malformed messages from the agent's stdout with console.error, its words in the further arguments only (#375)", async () => {
    // What `dependency-console.ts` takes over in the daemon: should an SDK upgrade stop
    // printing these, or put the agent's words in the first argument, this fails.
    const calls: unknown[][] = [];
    const consoleError = vi.spyOn(console, 'error').mockImplementation((...args: unknown[]) => {
      calls.push(args);
    });
    try {
      agent = await AcpAgent.spawn({
        exec: ['node', `${FIXTURES}fake-acp.ts`],
        env: { PATH: process.env.PATH ?? '', FAKE_KEY: 'key-canary-375-stray' },
        log: log(),
      });
      const session = await agent.openSession({
        cwd: dir,
        signal: new AbortController().signal,
        log: log(),
        onPermission: () => 'yes',
      });
      const { stop } = await drain(session, '[[stray: FAKE_KEY]]');
      expect(stop.stopReason).toBe('end_turn');
    } finally {
      consoleError.mockRestore();
    }
    expect(calls.map((c) => c[0])).toEqual([
      'Invalid message',
      'Got response to unknown request',
      'Error handling notification',
    ]);
    for (const c of calls) {
      expect(JSON.stringify(c.slice(1))).toContain('key-canary-375-stray');
    }
  });

  it('reports the process exit and closes the connection', async () => {
    const a = await spawnFake();
    const session = await a.openSession({
      cwd: dir,
      signal: new AbortController().signal,
      log: log(),
      onPermission: () => 'yes',
    });
    await expect(drain(session, '[[crash]]')).rejects.toThrow();
    await a.exited;
    await a.closed;
    agent = undefined;
  });
});

describe('normalise', () => {
  it('keeps every token class of a turn and prices separate thought tokens as output', () => {
    const counts = {
      inputTokens: 100,
      outputTokens: 20,
      cachedReadTokens: 5000,
      cachedWriteTokens: 800,
    };
    expect(normaliseUsage({ ...counts, totalTokens: 5920 })).toEqual({
      input: 100,
      output: 20,
      cacheRead: 5000,
      cacheWrite: 800,
    });
    // `totalTokens` is the sum of all classes: thought tokens outside it would be lost.
    expect(normaliseUsage({ ...counts, thoughtTokens: 30, totalTokens: 5950 })).toMatchObject({
      output: 50,
    });
    // An agent that counts thought tokens inside the output must not have them added twice.
    expect(normaliseUsage({ ...counts, thoughtTokens: 15, totalTokens: 5920 })).toMatchObject({
      output: 20,
    });
  });

  it('moves cache tokens out of the input when the total shows they are inside it', () => {
    // OpenAI's convention: cache inside input, reasoning inside output, total = input + output.
    expect(
      normaliseUsage({
        inputTokens: 5900,
        outputTokens: 50,
        cachedReadTokens: 5000,
        cachedWriteTokens: 800,
        thoughtTokens: 30,
        totalTokens: 5950,
      }),
    ).toEqual({ input: 100, output: 50, cacheRead: 5000, cacheWrite: 800 });
  });

  it('reads a usage_update cost as USD only when its currency is USD', () => {
    const update = { sessionUpdate: 'usage_update' as const, used: 1, size: 2 };
    expect(normaliseUpdate({ ...update, cost: { amount: 0.5, currency: 'usd' } })).toMatchObject({
      costUsd: 0.5,
      currency: 'USD',
    });
    expect(normaliseUpdate({ ...update, cost: { amount: 1, currency: 'EUR' } })).toEqual({
      kind: 'usage',
      used: 1,
      size: 2,
      costUsd: undefined,
      currency: 'EUR',
    });
    // The wire is untrusted: a cost without a currency is not a USD cost.
    const bare = { amount: 1 } as unknown as { amount: number; currency: string };
    expect(normaliseUpdate({ ...update, cost: bare })).toMatchObject({
      costUsd: undefined,
      currency: undefined,
    });
  });

  it('maps wire updates and permission requests to the runner shapes', () => {
    expect(
      normaliseUpdate({
        sessionUpdate: 'tool_call',
        toolCallId: 'c',
        title: 'Run',
        kind: 'execute',
        status: 'in_progress',
        rawInput: { command: 'ls' },
        locations: [{ path: '/x' }],
      }),
    ).toEqual({
      kind: 'tool_call',
      id: 'c',
      title: 'Run',
      toolKind: 'execute',
      status: 'in_progress',
      command: 'ls',
      locations: ['/x'],
    });
    expect(
      normaliseUpdate({ sessionUpdate: 'tool_call', toolCallId: 'c', title: 'T' }),
    ).toMatchObject({ toolKind: 'other', status: 'pending', command: undefined, locations: [] });
    expect(
      normaliseUpdate({
        sessionUpdate: 'agent_message_chunk',
        content: { type: 'image', data: '', mimeType: 'image/png' },
      }),
    ).toEqual({ kind: 'text', text: '[image]', messageId: null });
    expect(normaliseUpdate({ sessionUpdate: 'usage_update', used: 1, size: 2 })).toEqual({
      kind: 'usage',
      used: 1,
      size: 2,
      costUsd: undefined,
      currency: undefined,
    });
    expect(normaliseUpdate({ sessionUpdate: 'plan', entries: [] })).toEqual({
      kind: 'other',
      sessionUpdate: 'plan',
    });
    expect(
      normalisePermission({
        sessionId: 's',
        toolCall: { toolCallId: 'c', kind: 'edit', locations: [{ path: '/a' }] },
        options: [{ optionId: 'o', name: 'Allow', kind: 'allow_once' }],
      }),
    ).toEqual({
      toolCall: { id: 'c', title: '', toolKind: 'edit', command: undefined, locations: ['/a'] },
      options: [{ optionId: 'o', kind: 'allow_once' }],
    });
  });
});
