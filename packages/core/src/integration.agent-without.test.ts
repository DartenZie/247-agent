/**
 * #345: an `agent` task whose `tools` has no `execute` lost the whole run when Claude Code
 * ran one read-only command, which it does without asking. The manifest's `session.without`
 * takes the tools of each kind the task does not grant away at `session/new`, so the agent
 * never calls them; without it, the after-the-fact check still fails the run. The fake ACP
 * agent honours `_meta.claudeCode.options.disallowedTools` the way claude-agent-acp does.
 */
import {
  existsSync,
  mkdtempSync,
  readFileSync,
  realpathSync,
  rmSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { afterEach, beforeEach, describe, expect, it } from 'vitest';

import { ApiClient } from './api/client.js';
import { startDaemon, type Daemon } from './daemon.js';
import { createLogger } from './log.js';

const FIXTURES = new URL('../test/fixtures/', import.meta.url).pathname;

const AGENT = `
db: state.db
socket: core.sock
tasks: tasks.yaml
log: { level: debug }
defaults:
  retry: { attempts: 1 }
  agent: { max_tool_calls: 10, budget: { max_usd: 1 }, work_dir: work }
budgets: { daily_usd: 5 }
connectors:
  - name: claude
    exec: [node, ${FIXTURES}fake-acp.ts]
    transport: acp
    session:
      without:
        execute: { claudeCode: { options: { disallowedTools: [Bash, Monitor] } } }
        fetch: { claudeCode: { options: { disallowedTools: [WebFetch, WebSearch] } } }
  - name: plain
    exec: [node, ${FIXTURES}fake-acp.ts]
    transport: acp
`;

const task = (name: string, connector: string, tools: string): string => `
  - name: ${name}
    trigger: { kind: manual }
    timeout: 20s
    action:
      kind: agent
      connector: ${connector}
      model: claude-sonnet-5
      workspace: { kind: temp }
      tools: ${tools}
      bash_allow: [ls]
      prompt: "\${event.payload.body}"
`;

const NO_SHELL = '[read, edit, delete, move, search, think]';

const TASKS = `
tasks:
${task('build', 'claude', NO_SHELL)}
${task('build_plain', 'plain', NO_SHELL)}
${task('full', 'claude', '[read, edit, execute, fetch]')}
`;

const DONE = '[[result: {"status":"done","summary":"written"}]]';

let dir: string;
let daemon: Daemon;
let api: ApiClient;
let lines: Record<string, unknown>[];

beforeEach(async () => {
  dir = realpathSync(mkdtempSync(join(tmpdir(), 'oa-iw-')));
  writeFileSync(join(dir, 'agent.yaml'), AGENT);
  writeFileSync(join(dir, 'tasks.yaml'), TASKS);
  lines = [];
  daemon = await startDaemon({
    configFile: join(dir, 'agent.yaml'),
    log: createLogger({
      level: 'debug',
      sink: (l) => lines.push(JSON.parse(l) as Record<string, unknown>),
    }),
  });
  api = new ApiClient({ socketPath: daemon.config.socket });
  await until(() => daemon.core.supervisor?.status().every((s) => s.state === 'up') ?? false);
});

afterEach(async () => {
  try {
    await daemon.stop();
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

async function until(pred: () => Promise<boolean> | boolean, ms = 15_000): Promise<void> {
  const end = Date.now() + ms;
  while (!(await pred())) {
    if (Date.now() > end) {
      throw new Error('timed out waiting');
    }
    await new Promise((r) => setTimeout(r, 25));
  }
}

async function runTask(name: string, body: string) {
  const { run } = await api.run(name, { payload: { body } });
  await until(async () => ['succeeded', 'failed'].includes((await api.getRun(run.id)).status));
  await daemon.core.executor.idle();
  return api.getRun(run.id);
}

const meta = (runId: string): unknown =>
  JSON.parse(readFileSync(join(dir, 'work', runId, 'META.json'), 'utf8'));

const opened = (runId: string) =>
  lines.find((l) => l.msg === 'agent.session_opened' && l.run_id === runId);

describe('session.without on an acp manifest (#345)', () => {
  it('takes the shell and the web away from a task without execute and fetch, so a read-only command never runs', async () => {
    const run = await runTask('build', `[[look: ls -la]] [[meta]] ${DONE}`);
    expect(run).toMatchObject({ status: 'succeeded', result: { status: 'done' } });
    expect(meta(run.id)).toEqual({
      claudeCode: { options: { disallowedTools: ['Bash', 'Monitor', 'WebFetch', 'WebSearch'] } },
    });
    expect(opened(run.id)).toMatchObject({ without: 'execute,fetch' });
    const { entries } = await api.getTranscript(run.id);
    expect(entries.filter((e) => e.kind === 'tool_call')).toEqual([]);
    // The prompt says what the run may use.
    expect(entries[0]?.text).toContain(
      'You may use only tools of these kinds: read, edit, delete, move, search, think.',
    );
  }, 30_000);

  it('sends no _meta to a task that grants every kind with an entry', async () => {
    const run = await runTask('full', `[[meta]] ${DONE}`);
    expect(run).toMatchObject({ status: 'succeeded' });
    expect(meta(run.id)).toBeNull();
    expect(opened(run.id)).toMatchObject({ without: null });
  }, 30_000);

  it('sends no _meta from a manifest without session.without, and the after-the-fact check still fails the run', async () => {
    const quiet = await runTask('build_plain', `[[meta]] ${DONE}`);
    expect(quiet).toMatchObject({ status: 'succeeded' });
    expect(meta(quiet.id)).toBeNull();
    expect(opened(quiet.id)).toMatchObject({ without: null });

    const run = await runTask('build_plain', `[[look: ls -la]] ${DONE}`);
    expect(run).toMatchObject({
      status: 'failed',
      error:
        'agent ran a tool call outside the policy without asking (tool kind "execute" is not in tools); session cancelled',
    });
    expect(existsSync(join(dir, 'work', run.id))).toBe(false);
  }, 30_000);
});
