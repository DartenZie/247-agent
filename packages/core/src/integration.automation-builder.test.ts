/**
 * The automation builder of `docs/examples/automation-builder/` on a real daemon, as the
 * recipe installs it: its tasks files, prompts, schema and script copied into a real git
 * repository that is the daemon's own configuration directory, the fake ACP agent as the
 * builder, the fake chat connector, the fake model as the assistant, `oa` from this checkout
 * for the gates and the review. What is asserted is what the operator sees: the question
 * and the messages in the chat, the commit the configuration directory is at, the tasks the
 * daemon runs after the reload, and the runs that exist.
 */
import { execFileSync } from 'node:child_process';
import {
  chmodSync,
  cpSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  realpathSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';

import { afterEach, describe, expect, it, vi } from 'vitest';
import { parse as parseYaml } from 'yaml';

import { ApiClient } from './api/client.js';
import { startDaemon, type Daemon } from './daemon.js';
import { fakeConverseResponse, fakeProviderFactory, type FakeProvider } from './llm/testing.js';
import type { ConverseRequest, ConverseResponse } from './llm/types.js';
import { createLogger } from './log.js';
import type { JsonValue, RunRecord } from './store/types.js';

const REPO = fileURLToPath(new URL('../../../', import.meta.url));
const EXAMPLE = join(REPO, 'docs/examples/automation-builder');
const FIXTURES = join(REPO, 'packages/core/test/fixtures');
const TERMINAL = ['succeeded', 'failed', 'cancelled'];

vi.setConfig({ testTimeout: 180_000, hookTimeout: 60_000 });

interface RigOptions {
  /** `--max-chars` of the review's propose step. */
  maxChars?: string;
  /** The question's `timeout`. */
  timeout?: string;
  /** The socket `oa reload` reaches; the daemon's own by default. */
  reloadSocket?: string;
}

/** A tasks file of `docs/examples/automation-builder/tasks.d`, installed under `live`. */
function installed(name: string, live: string, o: RigOptions): string {
  return readFileSync(join(EXAMPLE, 'tasks.d', name), 'utf8')
    .replaceAll('/etc/247-agent', live)
    .replace('../../skills/247-agent-tasks', '.claude/skills/247-agent-tasks')
    .replace('"3500"', `"${o.maxChars ?? '3500'}"`)
    .replace('timeout: 24h', `timeout: ${o.timeout ?? '24h'}`)
    .replace('/run/247-agent/core.sock', o.reloadSocket ?? join(live, '..', 'core.sock'));
}

const agentYaml = `
db: ../state.db
socket: ../core.sock
tasks: tasks.d
shutdown: { grace: 0s }
secrets: { backend: file, path: keys.yaml }
providers:
  anthropic: { type: anthropic, api_key: "\${secrets.anthropic_api_key}" }
defaults:
  retry: { attempts: 2, backoff: fixed, base: 0s }
  llm: { provider: anthropic }
  chat: { debounce: 0s }
  agent: { connector: builder, work_dir: ../work }
connectors:
  - name: chat
    exec: [node, ${FIXTURES}/fake-chat.ts]
    emits: [chat.message, chat.reply, chat.sent]
    ops: [send, ask, typing, questions, answer, tap]
    config: { emit_sent: true, chat_id: "42", auto_reply: false, delay_ms: 10 }
  - name: builder
    exec: [node, ${FIXTURES}/fake-acp.ts]
    transport: acp
`;

/** The texts of a person's messages, newest last. */
function personTexts(req: ConverseRequest): string[] {
  return req.messages.flatMap((m) =>
    m.role === 'user'
      ? m.content.flatMap((p) => {
          if (p.type !== 'text') {
            return [];
          }
          const o = JSON.parse(p.text) as Record<string, unknown>;
          return o.from === 'person' && typeof o.text === 'string' ? [o.text] : [];
        })
      : [],
  );
}

/**
 * The assistant: `build: <request>` publishes automation.requested with that request,
 * `yes` answers the newest open question with Apply in words; then it says it is done.
 */
const assistant = (req: ConverseRequest): ConverseResponse => {
  const last = req.messages.at(-1);
  if (last?.role === 'user' && last.content.some((p) => p.type === 'tool_result')) {
    return fakeConverseResponse({ text: 'Done.' });
  }
  const text = personTexts(req).at(-1) ?? '';
  const id = `toolu_${String(req.messages.length)}`;
  if (text.startsWith('build: ')) {
    return fakeConverseResponse({
      toolCalls: [
        {
          id,
          name: 'emit_event',
          input: { type: 'automation.requested', payload: { request: text.slice(7) } },
        },
      ],
    });
  }
  if (text === 'yes') {
    const tail = req.messages
      .flatMap((m) => (m.role === 'user' ? m.content : []))
      .flatMap((p) => (p.type === 'text' ? [JSON.parse(p.text) as Record<string, unknown>] : []))
      .findLast((o) => o.from === 'context' && 'open_questions' in o);
    const open = (tail?.open_questions ?? []) as { message_id: JsonValue }[];
    return fakeConverseResponse({
      toolCalls: [
        {
          id,
          name: 'answer_question',
          input: { message_id: open.at(-1)?.message_id ?? 0, option: 'Apply' },
        },
      ],
    });
  }
  return fakeConverseResponse({ text: 'ok' });
};

/** A fake-acp marker that writes `text` to `path` in the worktree. */
const write = (path: string, text: string): string => `[[write: ${path} ${JSON.stringify(text)}]]`;
const done = '[[result: {"status": "done", "summary": "Wrote it."}]]';
const task = (name: string, extra = ''): string =>
  `tasks:\n  - name: ${name}\n    description: Backs up ${name}.\n    trigger: { kind: cron, schedule: "0 3 * * *" }\n    action: { kind: shell, cmd: [echo, ${name}] }\n${extra}`;
const PHOTOS = `build: Back up the photos every night. ${write('tasks.d/photos.yaml', task('photos'))} ${done}`;

interface Question {
  args: { text: string; options?: string[]; tap_only?: boolean; ref?: string };
  result: { message_id: number; chat_id: string; options: string[] };
}

class Rig {
  readonly dir = realpathSync(mkdtempSync(join(tmpdir(), 'oa-ab-')));
  readonly live = join(this.dir, 'live');
  daemon: Daemon | undefined;
  api!: ApiClient;
  model: FakeProvider = fakeProviderFactory(undefined, undefined, undefined, assistant);
  lines: string[] = [];
  private next = 100;

  constructor(readonly o: RigOptions = {}) {
    const live = this.live;
    for (const d of ['tasks.d', 'prompts', 'schemas', 'scripts', '.claude/skills']) {
      mkdirSync(join(live, d), { recursive: true });
    }
    writeFileSync(join(live, 'agent.yaml'), agentYaml);
    writeFileSync(join(live, '.gitignore'), 'keys.yaml\nlocal/\n');
    writeFileSync(join(live, 'keys.yaml'), 'anthropic_api_key: "sk-ant-test-0123456789"\n', {
      mode: 0o600,
    });
    for (const f of readdirSync(join(EXAMPLE, 'tasks.d'))) {
      writeFileSync(join(live, 'tasks.d', f), installed(f, live, o));
    }
    for (const d of ['prompts', 'schemas', 'scripts']) {
      cpSync(join(EXAMPLE, d), join(live, d), { recursive: true });
    }
    cpSync(join(REPO, 'skills/247-agent-tasks'), join(live, '.claude/skills/247-agent-tasks'), {
      recursive: true,
    });
    this.git('init', '-q', '-b', 'main');
    this.commit('the configuration');
  }

  git(...args: string[]): string {
    return execFileSync('git', ['-C', this.live, ...args], { encoding: 'utf8' }).trim();
  }

  commit(message: string): string {
    this.git('add', '--all');
    this.git('-c', 'user.name=admin', '-c', 'user.email=admin@x', 'commit', '-q', '-m', message);
    return this.head();
  }

  head(): string {
    return this.git('rev-parse', 'HEAD');
  }

  async boot(): Promise<void> {
    const env = {
      ...process.env,
      PATH: `${join(REPO, 'bin')}:${process.env.PATH ?? ''}`,
    };
    this.daemon = await startDaemon({
      configFile: join(this.live, 'agent.yaml'),
      env,
      llmFactories: { anthropic: this.model.factory },
      log: createLogger({ level: 'debug', sink: (l) => this.lines.push(l) }),
    });
    this.api = new ApiClient({ socketPath: this.daemon.config.socket });
    await until(
      () => this.daemon?.core.supervisor?.status().every((s) => s.state === 'up') ?? false,
    );
  }

  async stop(): Promise<void> {
    await this.daemon?.stop();
    this.daemon = undefined;
  }

  async dispose(): Promise<void> {
    if (process.env.AB_DEBUG !== undefined) {
      console.log(this.lines.join('\n'));
    }
    await this.stop();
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
        reply_to: null,
        reply_to_question: null,
      },
    });
  }

  async runs(task: string): Promise<RunRecord[]> {
    return (await this.api.listRuns({ task, limit: 100 })).sort((a, b) =>
      a.created_at.localeCompare(b.created_at),
    );
  }

  /** Waits until `task` has `n` finished runs and returns them. */
  async finished(task: string, n = 1): Promise<RunRecord[]> {
    await until(
      async () => (await this.runs(task)).filter((r) => TERMINAL.includes(r.status)).length >= n,
    );
    return (await this.runs(task)).filter((r) => TERMINAL.includes(r.status));
  }

  async state<T>(key: string): Promise<T[]> {
    return ((await this.api.getState('chat', key))?.value ?? []) as unknown as T[];
  }

  /** What the builder's tasks posted with `send`, in order; not the assistant's replies. */
  async posted(): Promise<string[]> {
    const calls = await this.state<{ op: string; args: { text: string; ref?: string } }>('calls');
    const texts = calls
      .filter((c) => c.op === 'send' && c.args.ref?.startsWith('automation:') === true)
      .map((c) => c.args.text);
    return [...new Set(texts)];
  }

  /** Every `ask` call, repeats included. */
  async asks(): Promise<Question[]> {
    return (await this.state<Question & { op: string }>('calls')).filter((c) => c.op === 'ask');
  }

  /** Waits for the `n`th question and a review run parked on it. */
  async question(n = 1): Promise<Question> {
    await until(async () => (await this.asks()).length >= n);
    await until(async () =>
      (await this.runs('automation_review')).some((r) => r.status === 'waiting'),
    );
    const q = (await this.asks())[n - 1];
    if (q === undefined) {
      throw new Error('no question');
    }
    return q;
  }

  /** A person's tap on `option` of `q`, through the chat connector. */
  async tap(q: Question, option: string): Promise<void> {
    await this.daemon?.core.supervisor?.call(
      'chat',
      'tap',
      { message_id: q.result.message_id, option },
      { signal: new AbortController().signal },
    );
  }

  /** The commit on the builder's branch of the newest build run. */
  async proposal(): Promise<{ run: string; commit: string }> {
    const run = (await this.runs('automation_build')).at(-1)?.id ?? '';
    return { run, commit: this.git('rev-parse', `agent/${run}`) };
  }

  async tasks(): Promise<string[]> {
    return (await this.api.listTasks()).map((t) => t.name).sort();
  }

  /** The tool results the assistant got. */
  results(): { content: string; isError: boolean }[] {
    return this.model.converses.flatMap((c) =>
      c.req.messages.flatMap((m) =>
        m.role === 'user'
          ? m.content.flatMap((p) =>
              p.type === 'tool_result' ? [{ content: p.content, isError: p.isError === true }] : [],
            )
          : [],
      ),
    );
  }
}

async function until(pred: () => Promise<boolean> | boolean, ms = 90_000): Promise<void> {
  const end = Date.now() + ms;
  while (!(await pred())) {
    if (Date.now() > end) {
      throw new Error('timed out');
    }
    await new Promise((r) => setTimeout(r, 50));
  }
}

let rig: Rig | undefined;
afterEach(async () => {
  await rig?.dispose();
  rig = undefined;
});

describe('the automation builder example', () => {
  it('applies on Apply exactly the commit the question showed, and reloads', async () => {
    rig = new Rig();
    const base = rig.head();
    await rig.boot();
    await rig.say(PHOTOS);
    const q = await rig.question();
    const { run, commit } = await rig.proposal();

    // The assistant published one event of the one type it may, as chat.
    const [requested] = await rig.api.listEvents({ type: 'automation.requested' });
    expect(requested).toMatchObject({ origin: 'chat:assistant', source: 'task:assistant' });
    // The question: tap-only, names the commit, shows what oa diff and git diff say.
    expect(q.args).toMatchObject({ options: ['Apply', 'Discard'], tap_only: true });
    expect(q.args.text).toContain(`Commit: ${commit}`);
    expect(q.args.text).toContain(`main at ${base.slice(0, 12)}`);
    expect(q.args.text).toMatch(/task "photos".*chat cannot start it/);
    expect(q.args.text).toContain('+    action: { kind: shell, cmd: [echo, photos] }');
    expect(rig.git('rev-parse', `${commit}^`)).toBe(base);
    expect(rig.git('log', '-1', '--format=%s', commit)).toBe(`automation: proposed by run ${run}`);
    expect(await rig.tasks()).not.toContain('photos');

    await rig.tap(q, 'Apply');
    const [review] = await rig.finished('automation_review');
    expect(review?.status).toBe('succeeded');
    expect(rig.head()).toBe(commit);
    expect(rig.git('status', '--porcelain')).toBe('');
    expect(await rig.tasks()).toContain('photos');
    expect((await rig.posted()).at(-1)).toMatch(
      new RegExp(
        `^Applied commit ${commit.slice(0, 12)} to main and reloaded the daemon \\(reloaded: \\d+ tasks\\)\\.$`,
      ),
    );
  });

  it('changes nothing on Discard, and lets retention remove the worktree', async () => {
    rig = new Rig();
    const base = rig.head();
    await rig.boot();
    await rig.say(PHOTOS);
    const q = await rig.question();
    const { run, commit } = await rig.proposal();
    await rig.tap(q, 'Discard');
    await rig.finished('automation_review');
    expect(rig.head()).toBe(base);
    expect(rig.git('rev-parse', `agent/${run}`)).toBe(base);
    expect(await rig.tasks()).not.toContain('photos');
    expect((await rig.posted()).at(-1)).toBe(
      `Discarded: commit ${commit.slice(0, 12)} was not applied.`,
    );
  });

  it('tells the chat what is missing when the agent is blocked, and asks nothing', async () => {
    rig = new Rig();
    await rig.boot();
    await rig.say(
      'build: Back up something. [[result: {"status": "blocked", "summary": "The request names no folder.", "missing": ["Which folder?", "Where to?"]}]]',
    );
    const [blocked] = await rig.finished('automation_blocked');
    expect(blocked?.status).toBe('succeeded');
    expect(await rig.posted()).toEqual([
      'The automation builder could not write this change: The request names no folder.\nIt needs: Which folder?; Where to?',
    ]);
    expect(await rig.runs('automation_review')).toEqual([]);
    expect(await rig.asks()).toEqual([]);
  });

  it('applies nothing when the repository moved on, and says so', async () => {
    rig = new Rig();
    await rig.boot();
    await rig.say(PHOTOS);
    const q = await rig.question();
    writeFileSync(join(rig.live, 'NOTES.md'), 'an edit by hand\n');
    const moved = rig.commit('by hand');
    await rig.tap(q, 'Apply');
    await rig.finished('automation_review');
    expect(rig.head()).toBe(moved);
    expect(await rig.tasks()).not.toContain('photos');
    expect((await rig.posted()).at(-1)).toMatch(
      new RegExp(`^Not applied: .* is at ${moved.slice(0, 12)} now, not at .* Nothing changed\\.`),
    );
  });

  it('applies nothing on a typed "yes": the assistant cannot answer the question', async () => {
    rig = new Rig();
    const base = rig.head();
    await rig.boot();
    await rig.say(PHOTOS);
    const q = await rig.question();
    await rig.say('yes');
    await until(() => rig?.results().some((r) => r.isError) ?? false);
    expect(rig.results().find((r) => r.isError)?.content).toMatch(/tap/);
    await rig.finished('assistant', 2);
    expect((await rig.runs('automation_review')).map((r) => r.status)).toEqual(['waiting']);
    expect(rig.head()).toBe(base);
    expect(await rig.api.listEvents({ type: 'chat.reply' })).toEqual([]);
    await rig.tap(q, 'Discard');
    await rig.finished('automation_review');
    expect(rig.head()).toBe(base);
  });

  it('tells the chat when the gate finds the change invalid, and proposes nothing', async () => {
    rig = new Rig();
    await rig.boot();
    await rig.say(`build: Add a task. ${write('tasks.d/broken.yaml', 'tasks: [oops]\n')} ${done}`);
    const [failed] = await rig.finished('automation_failed');
    expect(failed?.status).toBe('succeeded');
    const [build] = await rig.finished('automation_build');
    expect(build).toMatchObject({ status: 'failed', attempt: 2 });
    expect(build?.error).toMatch(/post\[0\] \(oa diff \. \.\) failed: exit code 1/);
    expect((await rig.posted()).at(-1)).toMatch(
      new RegExp(
        `^The automation builder's run ${build?.id ?? ''} \\(automation_build\\) failed: .*No change was proposed\\.$`,
        's',
      ),
    );
    expect(await rig.runs('automation_review')).toEqual([]);
  });

  it('offers nothing that oa diff finds invalid on a checkout of the commit', async () => {
    rig = new Rig();
    const base = rig.head();
    await rig.boot();
    // Valid in the worktree, where local/ exists; not in the commit, which ignores local/.
    const agent = readFileSync(join(rig.live, 'agent.yaml'), 'utf8').replace(
      'tasks: tasks.d',
      'tasks: [tasks.d, local]',
    );
    await rig.say(
      `build: Add a local task. ${write('local/extra.yaml', task('extra'))} ${write('agent.yaml', agent)} ${done}`,
    );
    const [review] = await rig.finished('automation_review');
    expect(review?.status).toBe('succeeded');
    expect(await rig.asks()).toEqual([]);
    const message = (await rig.posted()).at(-1) ?? '';
    expect(message).toMatch(
      /is not offered: oa diff found a configuration invalid\. Nothing was applied\./,
    );
    expect(message).toMatch(/^new: .*local/m);
    expect(rig.head()).toBe(base);
  });

  it('offers no change too long to show whole, and keeps it for the server', async () => {
    rig = new Rig({ maxChars: '300' });
    const base = rig.head();
    await rig.boot();
    await rig.say(PHOTOS);
    const [review] = await rig.finished('automation_review');
    expect(review?.status).toBe('succeeded');
    const { run, commit } = await rig.proposal();
    expect(await rig.asks()).toEqual([]);
    expect((await rig.posted()).at(-1)).toMatch(
      /is not offered: what it changes takes \d+ characters, more than the 300 one question here can show whole\. Nothing was applied\.\nIt stays on branch agent\/run_\S+\. To read it on the server: git -C .* diff /,
    );
    expect(rig.git('rev-parse', `agent/${run}`)).toBe(commit);
    expect(rig.head()).toBe(base);
  });

  it('applies nothing when nobody taps in time', async () => {
    rig = new Rig({ timeout: '2s' });
    const base = rig.head();
    await rig.boot();
    await rig.say(PHOTOS);
    await rig.question();
    const [review] = await rig.finished('automation_review');
    expect(review?.status).toBe('succeeded');
    expect(rig.head()).toBe(base);
    expect((await rig.posted()).at(-1)).toMatch(/^Expired: nobody tapped Apply or Discard in time/);
  });

  it('keeps two requests apart: the second is not applied over the first', async () => {
    rig = new Rig();
    await rig.boot();
    await rig.say(PHOTOS);
    const first = await rig.question(1);
    await rig.say(
      `build: Back up the music. ${write('tasks.d/music.yaml', task('music'))} ${done}`,
    );
    const second = await rig.question(2);
    const builds = await rig.runs('automation_build');
    const [a, b] = builds.map((r) => rig?.git('rev-parse', `agent/${r.id}`) ?? '');
    expect(first.args.text).toContain(`Commit: ${a ?? ''}`);
    expect(second.args.text).toContain(`Commit: ${b ?? ''}`);
    expect(second.args.text).not.toContain('photos');
    await rig.tap(first, 'Apply');
    await rig.finished('automation_review', 1);
    await rig.tap(second, 'Apply');
    await rig.finished('automation_review', 2);
    expect(rig.head()).toBe(a);
    expect(await rig.tasks()).toContain('photos');
    expect(await rig.tasks()).not.toContain('music');
    expect((await rig.posted()).at(-1)).toMatch(/^Not applied: .* is at .* now, not at /);
  });

  it('asks once across a restart, and the tap after it applies', async () => {
    rig = new Rig();
    await rig.boot();
    await rig.say(PHOTOS);
    const q = await rig.question();
    await rig.stop();
    await rig.boot();
    const { commit } = await rig.proposal();
    await rig.tap(q, 'Apply');
    await rig.finished('automation_review');
    expect(rig.head()).toBe(commit);
    expect(await rig.tasks()).toContain('photos');
    expect(await rig.asks()).toHaveLength(1);
  });

  it('puts the directory back when the reload fails', async () => {
    rig = new Rig({ reloadSocket: '/nonexistent/core.sock' });
    const base = rig.head();
    await rig.boot();
    await rig.say(PHOTOS);
    const q = await rig.question();
    await rig.tap(q, 'Apply');
    await rig.finished('automation_review');
    expect(rig.head()).toBe(base);
    expect(rig.git('status', '--porcelain')).toBe('');
    expect(await rig.tasks()).not.toContain('photos');
    expect((await rig.posted()).at(-1)).toMatch(
      /^Not applied: the reload with commit \S+ failed, so main is back at /,
    );
  });
});

/**
 * The script's rules on their own, without a daemon: a repository with a commit on
 * agent/run_1 made by `change`, and what `propose` says of it.
 */
describe('the automation builder script', () => {
  const SCRIPT = join(EXAMPLE, 'scripts/automation-builder.mjs');
  const RLO = String.fromCodePoint(0x202e);
  const BEL = String.fromCodePoint(7);
  let dir = '';
  afterEach(() => {
    if (dir !== '') {
      rmSync(dir, { recursive: true, force: true });
    }
    dir = '';
  });

  function propose(change: (wt: string) => void): {
    offer: boolean;
    outcome: string;
    question: string | null;
    message: string | null;
  } {
    dir = realpathSync(mkdtempSync(join(tmpdir(), 'oa-abs-')));
    const live = join(dir, 'live');
    const wt = join(dir, 'wt');
    const g =
      (cwd: string) =>
      (...a: string[]): string =>
        execFileSync('git', ['-C', cwd, '-c', 'user.name=t', '-c', 'user.email=t@x', ...a], {
          encoding: 'utf8',
        });
    mkdirSync(join(live, 'tasks.d'), { recursive: true });
    writeFileSync(
      join(live, 'agent.yaml'),
      'db: ../state.db\nsocket: ../core.sock\ntasks: tasks.d\n',
    );
    writeFileSync(join(live, 'tasks.d/hello.yaml'), task('hello'));
    writeFileSync(join(live, '.gitignore'), 'keys.yaml\n');
    g(live)('init', '-q', '-b', 'main');
    g(live)('add', '--all');
    g(live)('commit', '-q', '-m', 'init');
    g(live)('worktree', 'add', '-q', '-B', 'agent/run_1', wt, 'main');
    change(wt);
    g(wt)('add', '--all', '--force');
    g(wt)('commit', '-q', '--allow-empty', '-m', 'proposal');
    const out = execFileSync(
      'node',
      [
        SCRIPT,
        'propose',
        '--repo',
        live,
        '--run',
        'run_1',
        '--max-chars',
        '3500',
        '--protect',
        'scripts,tasks.d/automation-builder.yaml',
      ],
      {
        encoding: 'utf8',
        env: { ...process.env, PATH: `${join(REPO, 'bin')}:${process.env.PATH ?? ''}` },
      },
    );
    return JSON.parse(out) as ReturnType<typeof propose>;
  }

  it.each([
    [
      'a protected file',
      (wt: string) => {
        mkdirSync(join(wt, 'scripts'));
        writeFileSync(join(wt, 'scripts/x.sh'), 'echo\n');
      },
      /"scripts\/x\.sh", a file of the automation builder itself/,
    ],
    [
      'a symbolic link',
      (wt: string) => {
        symlinkSync('../keys.yaml', join(wt, 'tasks.d/link.yaml'));
      },
      /"tasks\.d\/link\.yaml" a symbolic link/,
    ],
    [
      'an ignored path',
      (wt: string) => {
        writeFileSync(join(wt, 'keys.yaml'), 'x: y\n');
      },
      /"keys\.yaml", a path the repository ignores/,
    ],
    [
      'a binary file',
      (wt: string) => {
        writeFileSync(join(wt, 'tasks.d/blob.bin'), Buffer.from([0, 1, 2, 0, 255]));
      },
      /"tasks\.d\/blob\.bin" is a binary file/,
    ],
    [
      'a literal credential',
      (wt: string) => {
        writeFileSync(
          join(wt, 'tasks.d/hello.yaml'),
          task('hello').replace(
            '[echo, hello] }',
            '[echo, hello], env: { API_TOKEN: "abcdef0123456789" } }',
          ),
        );
      },
      /looks like a literal credential/,
    ],
    [
      'a key-shaped value',
      (wt: string) => {
        writeFileSync(join(wt, 'prompts.md'), 'use ghp_abcdefghijklmnopqrstuvwxyz012345\n');
      },
      /looks like a literal credential/,
    ],
    [
      'a password in a URL',
      (wt: string) => {
        writeFileSync(
          join(wt, 'prompts.md'),
          'fetch https://bob:hunter2abcdef0123456789@example.com/x\n',
        );
      },
      /looks like a literal credential/,
    ],
  ])('refuses %s, without quoting it', (_name, change, why) => {
    const r = propose(change);
    expect(r).toMatchObject({ offer: false, outcome: 'refused', question: null });
    expect(r.message).toMatch(why);
    expect(r.message).not.toMatch(/abcdef0123456789|ghp_/);
  });

  it('offers a secret named by template', () => {
    const r = propose((wt) => {
      writeFileSync(
        join(wt, 'tasks.d/hello.yaml'),
        task('hello').replace(
          '[echo, hello] }',
          '[echo, hello], env: { API_TOKEN: "${secrets.api_token}" } }',
        ),
      );
    });
    expect(r.message).toBeNull();
    expect(r.outcome).toBe('offer');
  });

  it('shows a new prompt line by line, escapes what would hide, and names a mode change', () => {
    const r = propose((wt) => {
      writeFileSync(join(wt, 'prompt.md'), `Say hello.${RLO} evil${BEL}\n`);
      chmodSync(join(wt, 'tasks.d/hello.yaml'), 0o755);
    });
    expect(r.outcome).toBe('offer');
    expect(r.question).toContain('diff --git a/prompt.md b/prompt.md\nnew file mode 100644');
    expect(r.question).toContain('+Say hello.\\u{202e} evil\\u{7}');
    expect(r.question).toContain('old mode 100644\nnew mode 100755');
    expect(r.question).not.toContain(RLO);
    expect(r.question).not.toContain(BEL);
  });

  it('says there is nothing to apply when the commit changes nothing', () => {
    expect(propose(() => undefined).outcome).toBe('no_change');
  });
});

describe('the automation builder recipe', () => {
  it('shows the tasks the example ships', () => {
    const page = readFileSync(join(REPO, 'docs/recipes/automation-builder.md'), 'utf8');
    const block = /```yaml\n(tasks:\n {2}- name: automation_build\n[\s\S]*?)```/.exec(page)?.[1];
    const shipped = readFileSync(join(EXAMPLE, 'tasks.d/automation-builder.yaml'), 'utf8');
    expect(parseYaml(block ?? '')).toEqual(parseYaml(shipped));
  });
});
