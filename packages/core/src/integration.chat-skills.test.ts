/**
 * Skills of the `chat` action (#322) on a real daemon: a temporary SQLite file, the fake
 * provider scripted per request with `load_skill` and `read_skill_file` calls, the fake
 * chat connector, the default chat runner with its registered extensions. The skills are a
 * temporary one and the repository's own `skills/247-agent-tasks`.
 */
import { mkdirSync, mkdtempSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { afterEach, describe, expect, it } from 'vitest';

import { SKILL_TOOLS } from './actions/chat-tool-names.js';
import { ApiClient } from './api/client.js';
import { checkConfigFile } from './config/check.js';
import { startDaemon, type Daemon } from './daemon.js';
import {
  fakeConverseResponse,
  fakeProviderFactory,
  type ConverseScript,
  type FakeProvider,
} from './llm/testing.js';
import type { ConverseRequest, ConverseResponse } from './llm/types.js';
import { createLogger } from './log.js';
import type { JsonValue, RunRecord } from './store/types.js';

const FIXTURES = new URL('../test/fixtures/', import.meta.url).pathname;
const REPO_TASKS_SKILL = new URL('../../../skills/247-agent-tasks', import.meta.url).pathname;
const API_KEY = 'sk-ant-test-0123456789-secret';
const TERMINAL = ['succeeded', 'failed', 'cancelled'];

const agentYaml = `
db: state.db
socket: core.sock
tasks: tasks.yaml
shutdown: { grace: 0s }
secrets: { backend: file, path: keys.yaml }
providers:
  anthropic: { type: anthropic, api_key: "\${secrets.anthropic_api_key}" }
defaults:
  retry: { attempts: 1 }
  llm: { provider: anthropic }
  chat: { debounce: 0s }
connectors:
  - name: chat
    exec: [node, ${FIXTURES}fake-chat.ts]
    emits: [chat.reply, chat.sent]
    ops: [send, typing]
    config: { emit_sent: true, delay_ms: 10, chat_id: "42", auto_reply: false }
`;

const tasksYaml = (skills: string[]): string => `
tasks:
  - name: assistant
    trigger: { kind: event, type: chat.message }
    concurrency: 1
    retry: { attempts: 2, base: 0s }
    action:
      kind: chat
      connector: chat
      system: "You are the test assistant."
      skills: ${JSON.stringify(skills)}
`;

class Rig {
  dir = mkdtempSync(join(tmpdir(), 'oa-chat-skills-'));
  daemon: Daemon | undefined;
  api!: ApiClient;
  model: FakeProvider;
  lines: string[] = [];
  private next = 100;

  constructor(script: ConverseScript, skills: string[]) {
    writeFileSync(join(this.dir, 'agent.yaml'), agentYaml);
    this.tasks(skills);
    writeFileSync(join(this.dir, 'keys.yaml'), `anthropic_api_key: "${API_KEY}"\n`, {
      mode: 0o600,
    });
    this.model = fakeProviderFactory(undefined, undefined, undefined, script);
  }

  tasks(skills: string[]): void {
    writeFileSync(join(this.dir, 'tasks.yaml'), tasksYaml(skills));
  }

  /** A skill directory under the config directory. */
  skill(name: string, description: string, body: string): string {
    const d = join(this.dir, 'skills', name);
    mkdirSync(join(d, 'references'), { recursive: true });
    writeFileSync(
      join(d, 'SKILL.md'),
      `---\nname: ${name}\ndescription: ${description}\n---\n${body}`,
    );
    return d;
  }

  async boot(): Promise<void> {
    this.daemon = await startDaemon({
      configFile: join(this.dir, 'agent.yaml'),
      llmFactories: { anthropic: this.model.factory },
      log: createLogger({ level: 'debug', sink: (l) => this.lines.push(l) }),
    });
    this.api = new ApiClient({ socketPath: this.daemon.config.socket });
    await until(
      () => this.daemon?.core.supervisor?.status().every((s) => s.state === 'up') ?? false,
    );
  }

  async dispose(): Promise<void> {
    await this.daemon?.stop();
    rmSync(this.dir, { recursive: true, force: true });
  }

  async say(text: string): Promise<void> {
    this.next += 1;
    await this.api.emit({
      type: 'chat.message',
      source: 'chat',
      dedup_key: `chat:message:42:${String(this.next)}`,
      payload: {
        text,
        message_id: this.next,
        chat_id: '42',
        from: { id: 7, name: 'Miro', username: 'miro' },
        date: new Date().toISOString(),
      },
    });
  }

  async finished(n: number): Promise<RunRecord[]> {
    const runs = async () =>
      (await this.api.listRuns({ task: 'assistant', limit: 100 })).sort((a, b) =>
        a.created_at.localeCompare(b.created_at),
      );
    await until(async () => (await runs()).filter((r) => TERMINAL.includes(r.status)).length >= n);
    await this.daemon?.core.executor.idle();
    return runs();
  }
}

async function until(pred: () => Promise<boolean> | boolean, ms = 20_000): Promise<void> {
  const end = Date.now() + ms;
  while (!(await pred())) {
    if (Date.now() > end) {
      throw new Error('timed out waiting');
    }
    await new Promise((r) => setTimeout(r, 20));
  }
}

/** The tool results of the request, in order, as the model got them. */
function results(req: ConverseRequest): { content: string; isError: boolean }[] {
  return req.messages.flatMap((m) =>
    m.role === 'user'
      ? m.content.flatMap((p) =>
          p.type === 'tool_result' ? [{ content: p.content, isError: p.isError === true }] : [],
        )
      : [],
  );
}

/** The skills block of the system, if any. */
const skillsBlock = (req: ConverseRequest | undefined): string | undefined =>
  req?.system.map((b) => b.text).find((t) => t.startsWith('Skills\n'));

/** Calls one tool per response of the turn, in this order, then replies with `done`. */
function calls(list: { name: string; input: Record<string, JsonValue> }[]): ConverseScript {
  return (req) => {
    // The turn's responses are the assistant messages after the context note (the tail).
    const tail = req.messages.findLastIndex(
      (m) =>
        m.role === 'user' &&
        m.content.some((p) => p.type === 'text' && p.text.includes('"from":"context"')),
    );
    const inTurn = req.messages.slice(tail).filter((m) => m.role === 'assistant').length;
    const next = list[inTurn];
    return next === undefined
      ? fakeConverseResponse({ text: 'done' })
      : fakeConverseResponse({ toolCalls: [{ id: `toolu_${String(inTurn)}`, ...next }] });
  };
}

let rig: Rig | undefined;

afterEach(async () => {
  await rig?.dispose();
  rig = undefined;
});

describe('chat skills on a daemon', () => {
  it('lists the skills in the system text and loads one with its files on request', async () => {
    const script: ConverseScript = calls([
      { name: 'load_skill', input: { name: 'ops' } },
      { name: 'read_skill_file', input: { skill: 'ops', path: 'references/runbook.md' } },
      { name: 'read_skill_file', input: { skill: 'ops', path: '../../keys.yaml' } },
      { name: 'read_skill_file', input: { skill: 'ops', path: 'keys.md' } },
      { name: 'read_skill_file', input: { skill: 'ops', path: 'nothing.md' } },
      { name: 'load_skill', input: { name: 'unlisted' } },
      { name: 'load_skill', input: { name: '247-agent-tasks' } },
    ]);
    rig = new Rig(script, ['skills/ops', REPO_TASKS_SKILL]);
    const ops = rig.skill('ops', 'Restart services and read their logs.', 'Restart with care.\n');
    writeFileSync(join(ops, 'references', 'runbook.md'), 'Step 1: look at the logs.');
    symlinkSync(join(rig.dir, 'keys.yaml'), join(ops, 'keys.md'));
    await rig.boot();
    await rig.say('restart nginx please');
    const [run] = await rig.finished(1);

    expect(run?.status).toBe('succeeded');
    const first = rig.model.converses[0]?.req;
    const block = skillsBlock(first);
    expect(block).toBeDefined();
    // Sorted by name; one line each.
    const lines = (block ?? '').split('\n').filter((l) => l.startsWith('- '));
    expect(lines[0]).toMatch(/^- 247-agent-tasks: Write, edit and review 247-agent task/);
    expect(lines[1]).toBe('- ops: Restart services and read their logs.');
    expect(first?.tools.map((t) => t.name)).toEqual(expect.arrayContaining([...SKILL_TOOLS]));

    const last = rig.model.converses.at(-1)?.req;
    const got = last === undefined ? [] : results(last);
    expect(got[0]).toEqual({
      isError: false,
      content:
        'Skill "ops": its instructions follow.\n\nRestart with care.\n\nFiles of this skill, for read_skill_file:\n- references/runbook.md',
    });
    expect(got[1]?.content).toBe(
      'File "references/runbook.md" of skill "ops":\n\nStep 1: look at the logs.',
    );
    expect(got[2]?.isError).toBe(true);
    expect(got[2]?.content).toMatch(/relative, without "\.\."/);
    // A link out of the skill reads exactly like a file that is not there.
    expect(got[3]).toEqual({
      isError: true,
      content: 'skill "ops" has no readable file "keys.md"',
    });
    expect(got[4]).toEqual({
      isError: true,
      content: 'skill "ops" has no readable file "nothing.md"',
    });
    expect(got[5]).toEqual({ isError: true, content: 'there is no skill named "unlisted"' });
    expect(got[6]?.content).toMatch(
      /^Skill "247-agent-tasks": its instructions follow\.\n\n# 247-agent tasks/,
    );
    expect(got[6]?.content).toContain('- references/task-reference.md');
    // Nothing of the secrets file, nor the paths outside the skill, reached the model.
    const sent = JSON.stringify(rig.model.converses.map((c) => c.req));
    expect(sent).not.toContain(API_KEY);
    expect(sent).not.toContain(rig.dir);
    expect(run?.result).toMatchObject({
      reply: 'done',
      tool_calls: [
        { name: 'load_skill', outcome: 'ok' },
        { name: 'read_skill_file', outcome: 'ok' },
        { name: 'read_skill_file', outcome: 'refused' },
        { name: 'read_skill_file', outcome: 'refused' },
        { name: 'read_skill_file', outcome: 'refused' },
        { name: 'load_skill', outcome: 'refused' },
        { name: 'load_skill', outcome: 'ok' },
      ],
    });
  });

  it('offers neither the tools nor the block without skills', async () => {
    rig = new Rig(() => fakeConverseResponse({ text: 'hi' }), []);
    await rig.boot();
    await rig.say('hello');
    await rig.finished(1);
    const req = rig.model.converses[0]?.req;
    expect(skillsBlock(req)).toBeUndefined();
    const names = (req?.tools ?? []).map((t) => t.name);
    expect(names.filter((n) => (SKILL_TOOLS as readonly string[]).includes(n))).toEqual([]);
  });

  it('shows an edit at the next turn, a reload at the next turn, and survives a skill gone mid-way', async () => {
    let turn = 0;
    const script: ConverseScript = (req): ConverseResponse => {
      if (results(req).length > 0 || turn !== 3) {
        return fakeConverseResponse({ text: `turn ${String(turn)}` });
      }
      return fakeConverseResponse({
        toolCalls: [{ id: 'toolu_gone', name: 'load_skill', input: { name: 'ops' } }],
      });
    };
    rig = new Rig(script, ['skills/ops', 'skills/db']);
    const ops = rig.skill('ops', 'Old text.', 'body\n');
    rig.skill('db', 'Databases.', 'db body\n');
    await rig.boot();

    turn = 1;
    await rig.say('one');
    await rig.finished(1);
    // Edited on disk without a reload: the next turn reads it.
    writeFileSync(join(ops, 'SKILL.md'), '---\nname: ops\ndescription: New text.\n---\nbody\n');
    turn = 2;
    await rig.say('two');
    await rig.finished(2);
    // A reload drops db from the list: the next turn has no db.
    rig.tasks(['skills/ops']);
    expect((await rig.api.reload()).ok).toBe(true);
    // Removed without a reload: the turn goes on, the call is refused.
    rmSync(ops, { recursive: true });
    turn = 3;
    await rig.say('three');
    const runs = await rig.finished(3);

    const blocks = rig.model.converses.map((c) => skillsBlock(c.req));
    expect(blocks[0]).toContain('- ops: Old text.');
    expect(blocks[1]).toContain('- ops: New text.');
    expect(blocks[1]).toContain('- db: Databases.');
    // The third turn found no readable skill: no block, a warning in the log, and the
    // model's call for the vanished one refused.
    expect(blocks[2]).toBeUndefined();
    expect(rig.lines.some((l) => l.includes('"chat.skill_skipped"'))).toBe(true);
    expect(runs.map((r) => r.status)).toEqual(['succeeded', 'succeeded', 'succeeded']);
    expect(runs[2]?.result).toMatchObject({
      reply: 'turn 3',
      tool_calls: [{ name: 'load_skill', outcome: 'refused' }],
    });
  });

  it('refuses at start, on reload and in oa validate a skills directory that holds the secrets', async () => {
    rig = new Rig(() => fakeConverseResponse({ text: 'hi' }), ['.']);
    writeFileSync(
      join(rig.dir, 'SKILL.md'),
      '---\nname: all\ndescription: Everything here.\n---\n',
    );
    const checks = checkConfigFile(join(rig.dir, 'agent.yaml'));
    const issues = JSON.stringify(checks.filter((c) => !c.ok));
    expect(issues).toMatch(/skill directory .* contains the (database|config file|secrets file)/);
    await expect(rig.boot()).rejects.toThrow();

    rig.tasks(['skills/ops']);
    rig.skill('ops', 'Ops.', 'body\n');
    await rig.boot();
    rig.tasks(['skills/ops', '.']);
    const refused = await rig.api.reload();
    expect(refused.ok).toBe(false);
    expect(JSON.stringify(refused.files)).toMatch(/must never read/);
  });

  it('refuses at start, on reload and in oa validate an llm system_file that is the secrets file', async () => {
    const r = new Rig(() => fakeConverseResponse({ text: 'hi' }), []);
    rig = r;
    const promptOn = (file: string): void => {
      writeFileSync(
        join(r.dir, 'tasks.yaml'),
        `${tasksYaml([])}
  - name: summarise
    trigger: { kind: manual }
    action: { kind: llm, model: claude-haiku-4-5, prompt: x, system_file: ${file} }
`,
      );
    };
    promptOn('keys.yaml');
    const checks = checkConfigFile(join(rig.dir, 'agent.yaml'));
    expect(JSON.stringify(checks.filter((c) => !c.ok))).toMatch(
      /system_file .*keys\.yaml\W* is the secrets file/,
    );
    await expect(rig.boot()).rejects.toThrow();

    writeFileSync(join(rig.dir, 'prompt.md'), 'You are the test assistant.\n');
    promptOn('prompt.md');
    await rig.boot();
    promptOn('keys.yaml');
    const refused = await rig.api.reload();
    expect(refused.ok).toBe(false);
    expect(JSON.stringify(refused.files)).toMatch(/is the secrets file/);
  });
});
