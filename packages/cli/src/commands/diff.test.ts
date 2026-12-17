import { chmodSync, mkdirSync, mkdtempSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';

import { afterEach, beforeEach, describe, expect, it } from 'vitest';

import { main } from '../cli.js';
import type { Io } from '../io.js';

/** A valid tree: a chat task that may start `backup_*`, a vetoed deploy, a waiting approval. */
const BASE: Record<string, string> = {
  'agent.yaml': `db: state.db
socket: core.sock
tasks: tasks.d
connectors: connectors.d
providers:
  anthropic: { type: anthropic, api_key: "\${secrets.anthropic_key}" }
budgets: { daily_usd: 5 }
defaults:
  retry: { attempts: 2 }
  llm: { provider: anthropic }
  sandbox: bwrap
`,
  'connectors.d/chat.yaml': `name: chat
exec: ["247-agent-connector-chat"]
ops: [send, ask, typing]
config:
  token: "\${secrets.chat_token}"
  emit_sent: true
`,
  'connectors.d/claude.yaml': `name: claude
exec: ["claude-agent-acp"]
transport: acp
`,
  'prompts/assistant.md': 'You help with backups.\n',
  'tasks.d/chat.yaml': `tasks:
  - name: assistant
    trigger: { kind: event, type: chat.message }
    action:
      kind: chat
      connector: chat
      system_file: prompts/assistant.md
      tasks: [backup_*]
`,
  'tasks.d/ops.yaml': `tasks:
  - name: backup_home
    trigger: { kind: manual }
    action: { kind: shell, cmd: [backup, home] }
  - name: deploy
    trigger: { kind: event, type: deploy.requested }
    chat: false
    action: { kind: shell, cmd: [deploy] }
  - name: notify
    trigger: { kind: event, type: deploy.requested }
    action: { kind: shell, cmd: [notify] }
  - name: approve
    trigger: { kind: manual }
    action:
      kind: sequence
      steps:
        - kind: connector
          connector: chat
          op: ask
          args: { text: "Ship it?", tap_only: true }
        - kind: wait
          for: { type: deploy.approved }
  - name: fix
    trigger: { kind: manual }
    action:
      kind: agent
      connector: claude
      workspace: { kind: temp }
      tools: [read, edit]
      bash_allow: [git status]
      mcp_servers: [{ connector: chat, ops: [send] }]
      prompt: Fix the build
`,
};

let dirs: string[];
let out: string[];
let err: string[];
const io: Io = {
  out: (l) => out.push(l),
  err: (l) => err.push(l),
  readStdin: () => Promise.resolve(''),
};

/** A tree from `BASE` with `over` applied (null deletes a file); `@ROOT@` becomes its directory. */
function tree(over: Record<string, string | null> = {}): string {
  const dir = mkdtempSync(join(tmpdir(), 'oa-diff-'));
  dirs.push(dir);
  for (const [name, text] of Object.entries({ ...BASE, ...over })) {
    if (text === null) {
      continue;
    }
    mkdirSync(dirname(join(dir, name)), { recursive: true });
    writeFileSync(join(dir, name), text.replaceAll('@ROOT@', dir));
  }
  return dir;
}

/** `BASE`'s file with `from` replaced by `to`. */
function edit(file: string, from: string, to: string): string {
  const text = BASE[file] ?? '';
  expect(text).toContain(from);
  return text.replace(from, to);
}

async function oaDiff(...args: string[]): Promise<number> {
  out = [];
  err = [];
  return main(['diff', ...args], io);
}

/** The change lines (no summary), after a successful text diff. */
async function changes(a: string, b: string): Promise<string[]> {
  expect(await oaDiff(a, b), err.join('\n')).toBe(0);
  return out.slice(1);
}

beforeEach(() => {
  dirs = [];
});

afterEach(() => {
  for (const d of dirs) {
    chmodSync(d, 0o700);
    rmSync(d, { recursive: true, force: true });
  }
});

describe('oa diff', () => {
  it('finds no change between two copies in different directories, absolute paths included', async () => {
    const over = {
      'agent.yaml': BASE['agent.yaml']?.replace('tasks: tasks.d', 'tasks: @ROOT@/tasks.d') ?? '',
      'tasks.d/more.yaml': `tasks:
  - name: local
    trigger: { kind: manual }
    action: { kind: shell, cmd: ["@ROOT@/bin/run.sh"], cwd: "@ROOT@/bin" }
`,
    };
    expect(await oaDiff(tree(over), tree(over)), err.join('\n')).toBe(0);
    expect(out).toEqual(['no changes']);
    expect(err).toEqual([]);
    expect(await oaDiff('--json', tree(over), join(tree(over), 'agent.yaml'))).toBe(0);
    expect(JSON.parse(out.join('\n'))).toMatchObject({ changed: false, changes: [] });
  });

  it('finds no change when a tasks file is moved or its comments change', async () => {
    const moved = tree({
      'tasks.d/ops.yaml': null,
      'tasks.d/zz-ops.yml': `# moved here\n${BASE['tasks.d/ops.yaml'] ?? ''}`,
    });
    expect(await oaDiff(tree(), moved)).toBe(0);
    expect(out).toEqual(['no changes']);
  });

  it('lists tasks added, removed and changed, with the parts that changed', async () => {
    const next = tree({
      'tasks.d/ops.yaml': edit(
        'tasks.d/ops.yaml',
        '    action: { kind: shell, cmd: [backup, home] }\n',
        '    timeout: 30m\n    action: { kind: shell, cmd: [backup, home, --full] }\n',
      ).replace(/ {2}- name: notify\n(.*\n){2}/, ''),
      'tasks.d/report.yaml': `tasks:
  - name: report
    trigger: { kind: cron, schedule: "0 7 * * *" }
    action: { kind: shell, cmd: [report] }
`,
    });
    const lines = await changes(tree(), next);
    expect(lines).toContain('changed   task "backup_home": changed: action.cmd, timeout');
    expect(lines).toContain('changed   task "backup_home": timeout: "15m" → "30m"');
    expect(lines).toContain('changed   task "notify": removed');
    expect(lines).toContain(
      'changed   task "report": added: trigger cron "0 7 * * *"; runs shell (sandbox bwrap)',
    );
    // The read tools of the chat task see every task by default: a new task is one more.
    expect(lines).toContain('widened   chat task "assistant": the read tools now show "report"');
    expect(await oaDiff('--json', tree(), next)).toBe(0);
    const report = JSON.parse(out.join('\n')) as Record<string, unknown>;
    expect(report.tasks).toEqual({
      added: ['report'],
      removed: ['notify'],
      changed: ['backup_home'],
    });
  });

  it('reports a new task that an existing pattern opens to chat as widened, first', async () => {
    const next = tree({
      'tasks.d/backup.yaml': `tasks:
  - name: backup_db
    trigger: { kind: manual }
    action: { kind: shell, cmd: [backup, db] }
`,
    });
    expect(await oaDiff(tree(), next)).toBe(0);
    expect(out[0]).toBe('2 widened, 1 changed, 0 narrowed');
    expect(out[1]).toBe('widened   chat task "assistant": run_task may now start "backup_db"');
    expect(out).toContain('widened   chat task "assistant": the read tools now show "backup_db"');
  });

  it('compares events by effect: the patterns, the tasks they start and the waits they end', async () => {
    const withEvents = (events: string): string =>
      edit(
        'tasks.d/chat.yaml',
        '      tasks: [backup_*]\n',
        `      tasks: [backup_*]\n      events: ${events}\n`,
      );
    const before = tree();
    const after = tree({ 'tasks.d/chat.yaml': withEvents('[deploy.*]') });
    const lines = await changes(before, after);
    expect(lines).toContain(
      'widened   chat task "assistant": emit_event may now publish "deploy.*"',
    );
    expect(lines).toContain(
      'widened   chat task "assistant": events chat causes can now start runs of "notify"',
    );
    expect(lines).toContain(
      'widened   chat task "assistant": events chat causes can now end the waits of "approve"',
    );
    // deploy has chat: false: never reached.
    expect(lines.join('\n')).not.toMatch(/"deploy"/);
    // A narrower pattern the old one covers widens nothing.
    expect(
      await changes(
        after,
        tree({ 'tasks.d/chat.yaml': withEvents('[deploy.*, deploy.approved]') }),
      ),
    ).toEqual(['changed   task "assistant": changed: action.events']);
    // A new task an unchanged pattern now reaches is widened.
    const more = tree({
      'tasks.d/chat.yaml': withEvents('[deploy.*]'),
      'tasks.d/audit.yaml': `tasks:
  - name: audit
    trigger: { kind: event, type: task.notify.succeeded }
    action: { kind: shell, cmd: [audit] }
`,
    });
    expect(await changes(after, more)).toContain(
      'widened   chat task "assistant": events chat causes can now start runs of "audit"',
    );
  });

  it('reports chat: false removed, and tap_only removed from a question', async () => {
    const next = tree({
      'tasks.d/ops.yaml': edit('tasks.d/ops.yaml', '    chat: false\n', '').replace(
        'tap_only: true',
        'tap_only: false',
      ),
    });
    const lines = await changes(tree(), next);
    expect(lines).toContain(
      'widened   task "deploy": chat: false removed: events whose chain began in chat may now start it and end its waits',
    );
    expect(lines).toContain(
      'widened   task "approve": action.steps[0]: tap_only removed: the question may now be answered in words',
    );
  });

  it('compares inspect and tools by what they let the model see and call', async () => {
    const narrow = tree({
      'tasks.d/chat.yaml': edit(
        'tasks.d/chat.yaml',
        '      tasks: [backup_*]\n',
        '      tasks: [backup_*]\n      inspect: [backup_*]\n      tools: [run_task, list_tasks]\n',
      ),
    });
    const lines = await changes(narrow, tree());
    expect(lines).toContain(
      'widened   chat task "assistant": the read tools now show "approve", "assistant", "deploy", "fix", "notify"',
    );
    expect(lines.find((l) => l.includes('the model is now offered'))).toMatch(
      /^widened {3}chat task "assistant": the model is now offered "cancel_run", "emit_event", .*"remember"/,
    );
    expect(await changes(tree(), narrow)).toContain(
      'narrowed  chat task "assistant": the read tools no longer show "approve", "assistant", "deploy", "fix", "notify"',
    );
  });

  it('reports a chat task added with everything it may do', async () => {
    const next = tree({
      'tasks.d/helper.yaml': `tasks:
  - name: helper
    trigger: { kind: event, type: chat.message }
    action: { kind: chat, connector: chat, tasks: [backup_home], tools: [run_task] }
`,
    });
    const lines = await changes(tree(), next);
    expect(lines).toContain('widened   chat task "helper": chat task added on connector "chat"');
    expect(lines).toContain('widened   chat task "helper": run_task may now start "backup_home"');
    expect(lines).toContain('widened   chat task "helper": the model is now offered "run_task"');
  });

  it('reports a default that loosens every action that does not set its own', async () => {
    const next = tree({
      'agent.yaml': edit(
        'agent.yaml',
        '  sandbox: bwrap\n',
        '  sandbox: none\n  chat: { max_tool_calls: 20 }\n',
      ).replace('budgets: { daily_usd: 5 }\n', ''),
    });
    const lines = await changes(tree(), next);
    expect(lines).toContain(
      'widened   task "backup_home": action.sandbox: runs without a sandbox now (was bwrap) (from defaults.sandbox)',
    );
    expect(lines).toContain(
      'widened   task "assistant": action.max_tool_calls: 8 → 20 (from defaults.chat.max_tool_calls)',
    );
    expect(lines).toContain('widened   agent.yaml: budgets.daily_usd: 5 → none');
    expect(lines).toContain(
      'widened   agent.yaml: defaults.sandbox: runs without a sandbox now (was bwrap)',
    );
    expect(lines).toContain('widened   agent.yaml: defaults.chat.max_tool_calls: 8 → 20');
  });

  it("reports an agent's allowlists widened", async () => {
    const next = tree({
      'tasks.d/ops.yaml': edit('tasks.d/ops.yaml', '[read, edit]', '[read, edit, execute]')
        .replace('[git status]', '[git status, git status --short, git push]')
        .replace('[{ connector: chat, ops: [send] }]', '[chat]'),
    });
    const lines = await changes(tree(), next);
    expect(lines).toContain(
      'widened   task "fix": action: the agent may now use the tool kinds "execute"',
    );
    expect(lines).toContain(
      'widened   task "fix": action: the agent may now run the commands "git push"',
    );
    expect(lines).toContain(
      'widened   task "fix": action: the agent may now call every op of connector "chat"',
    );
  });

  it('reports connectors added, removed and changed, ops widened', async () => {
    const next = tree({
      'connectors.d/chat.yaml': edit('connectors.d/chat.yaml', 'ops: [send, ask, typing]\n', ''),
      'connectors.d/hook.yaml':
        'name: hook\nexec: ["247-agent-connector-webhook"]\ntransport: none\n',
    });
    const lines = await changes(tree(), next);
    expect(lines).toContain('widened   connector "chat": now serves every op its server lists');
    expect(lines).toContain('changed   connector "chat": changed: ops');
    expect(lines).toContain(
      'changed   connector "hook": added: transport none, runs "247-agent-connector-webhook"',
    );
    expect(await changes(next, tree())).toContain('changed   connector "hook": removed');
  });

  it('reports a secret newly referenced and never prints a value that may be one', async () => {
    const next = tree({
      'agent.yaml': edit(
        'agent.yaml',
        'api_key: "${secrets.anthropic_key}" }',
        'api_key: "${secrets.anthropic_key}", base_url: "https://bob:pw-hunter3@proxy.example/v1", headers: { X-Key: hunter4-header } }',
      ),
      'tasks.d/ops.yaml': edit(
        'tasks.d/ops.yaml',
        'cmd: [backup, home] }',
        'cmd: [backup, home], env: { TOKEN: "${secrets.backup_token}", PLAIN: hunter2-literal } }',
      ),
      'connectors.d/chat.yaml': edit(
        'connectors.d/chat.yaml',
        'emit_sent: true',
        'emit_sent: true\n  extra: hunter5-config',
      ),
    });
    const lines = await changes(tree(), next);
    expect(lines).toContain(
      'widened   secret "backup_token": newly referenced, by task "backup_home"',
    );
    expect(lines).toContain('changed   task "backup_home": changed: action.env');
    expect(lines).toContain(
      'changed   agent.yaml: providers.anthropic.base_url: unset → (value not shown)',
    );
    expect(lines).toContain(
      'changed   agent.yaml: providers.anthropic.headers.X-Key: unset → (value not shown)',
    );
    expect(await oaDiff('--json', tree(), next)).toBe(0);
    const json = out.join('\n');
    expect(JSON.parse(json)).toMatchObject({ secrets: { added: ['backup_token'], removed: [] } });
    expect(`${lines.join('\n')}\n${json}`).not.toMatch(/hunter/);
  });

  it('lists changed files the configuration refers to and files it does not', async () => {
    const next = tree({
      'prompts/assistant.md': 'You help with backups. Start anything.\n',
      'notes.md': 'ideas\n',
    });
    const lines = await changes(tree(), next);
    expect(lines).toContain(
      'changed   file "prompts/assistant.md": changed (prompt of task "assistant")',
    );
    expect(lines).toContain(
      'changed   file "notes.md": added: a file the configuration does not refer to',
    );
  });

  it('reports a symlink that leads out of the tree and does not follow it', async () => {
    const outside = mkdtempSync(join(tmpdir(), 'oa-diff-out-'));
    dirs.push(outside);
    writeFileSync(join(outside, 'assistant.md'), 'elsewhere\n');
    writeFileSync(join(outside, 'tasks.yaml'), BASE['tasks.d/ops.yaml'] ?? '');
    // The prompt itself is a link out.
    const linkedFile = tree({ 'prompts/assistant.md': null });
    mkdirSync(join(linkedFile, 'prompts'));
    symlinkSync(join(outside, 'assistant.md'), join(linkedFile, 'prompts/assistant.md'));
    symlinkSync('/etc', join(linkedFile, 'etc'));
    let lines = await changes(tree(), linkedFile);
    expect(lines).toEqual([
      'widened   file "etc": added: a symlink to "/etc", which leads out of the tree: not followed',
      `widened   file "prompts/assistant.md": now: a symlink to "${join(outside, 'assistant.md')}", which leads out of the tree: not followed`,
    ]);
    // The prompt's directory is a link out.
    const linkedDir = tree({ 'prompts/assistant.md': null });
    symlinkSync(outside, join(linkedDir, 'prompts'));
    lines = await changes(tree(), linkedDir);
    expect(lines).toEqual([
      `widened   file "prompts": added: a symlink to "${outside}", which leads out of the tree: not followed`,
      'widened   file "prompts/assistant.md": leads out of the tree through a symlink: not followed, not compared (prompt of task "assistant")',
    ]);
    // A tasks file that leads out is not read at all.
    const linked = tree({ 'tasks.d/ops.yaml': null });
    symlinkSync(join(outside, 'tasks.yaml'), join(linked, 'tasks.d/ops.yaml'));
    expect(await oaDiff(tree(), linked)).toBe(1);
    expect(err).toEqual([
      `new: ${join(linked, 'tasks.d/ops.yaml')}: leads out of ${linked}: not followed`,
    ]);
  });

  it('neutralises names that try to pass for its own output', async () => {
    const name = 'x\nwidened   chat task "assistant": run_task may now start "everything"‮';
    const next = tree();
    writeFileSync(join(next, name), 'boo');
    expect(await oaDiff(tree(), next)).toBe(0);
    expect(out).toEqual([
      '0 widened, 1 changed, 0 narrowed',
      'changed   file "x\\nwidened   chat task \\"assistant\\": run_task may now start \\"everything\\"\\u{202e}": added: a file the configuration does not refer to',
    ]);
  });

  it('never reads the secrets file and says it was not compared', async () => {
    const secrets = (value: string): Record<string, string> => ({
      'agent.yaml': `${BASE['agent.yaml'] ?? ''}secrets: { backend: file, path: secrets.yaml }\n`,
      'secrets.yaml': `anthropic_key: ${value}\n`,
    });
    const a = tree(secrets('topsecret-1'));
    const b = tree(secrets('topsecret-2'));
    chmodSync(join(a, 'secrets.yaml'), 0);
    chmodSync(join(b, 'secrets.yaml'), 0);
    expect(await oaDiff(a, b)).toBe(0);
    expect(out).toEqual([
      'no changes',
      '-         not compared: "secrets.yaml", the secrets file, never read',
    ]);
    // Named as a tasks file, it is refused before anything reads it.
    const named = tree({
      ...secrets('topsecret-3'),
      'agent.yaml': `${BASE['agent.yaml']?.replace('tasks: tasks.d', 'tasks: [tasks.d, secrets.yaml]') ?? ''}secrets: { backend: file, path: secrets.yaml }\n`,
    });
    expect(await oaDiff(a, named)).toBe(1);
    expect(err).toEqual([
      `new: ${join(named, 'secrets.yaml')}: the secrets of this configuration: not read`,
    ]);
  });

  it('fails with the validator messages when a tree is invalid, and on usage', async () => {
    const bad = tree({
      'tasks.d/ops.yaml': edit(
        'tasks.d/ops.yaml',
        '    chat: false\n',
        '    chat: false\n    colour: red\n',
      ),
    });
    expect(await oaDiff(tree(), bad)).toBe(1);
    expect(err).toHaveLength(1);
    expect(err[0]).toMatch(
      /^new: .*tasks\.d\/ops\.yaml:\d+: tasks\[1\]: task "deploy": Unrecognized key: "colour"$/,
    );
    expect(await oaDiff(tree(), join(tmpdir(), 'oa-diff-missing'))).toBe(1);
    expect(err[0]).toMatch(/^new: .*oa-diff-missing: cannot read/);
    expect(await oaDiff(tree(), join(tree(), 'tasks.d/ops.yaml'))).toBe(2);
    expect(err[0]).toMatch(/not an agent.yaml/);
    expect(await oaDiff(tree())).toBe(2);
    expect(await oaDiff('--json', '--max-chars', '500', tree(), tree())).toBe(2);
    expect(await oaDiff('--max-chars', '50', tree(), tree())).toBe(2);
  });

  it('shortens to --max-chars at a line, widened first, and says what it left out', async () => {
    const files: Record<string, string> = {};
    for (let i = 0; i < 40; i += 1) {
      files[`notes/n${String(i).padStart(2, '0')}.md`] = `${String(i)}\n`;
    }
    const next = tree({
      ...files,
      'tasks.d/backup.yaml': `tasks:
  - name: backup_db
    trigger: { kind: manual }
    action: { kind: shell, cmd: [backup, db] }
`,
    });
    expect(await oaDiff('--max-chars', '400', tree(), next)).toBe(0);
    expect(out.join('\n').length).toBeLessThanOrEqual(400);
    expect(out[0]).toBe('2 widened, 41 changed, 0 narrowed');
    expect(out[1]).toMatch(
      /^widened {3}chat task "assistant": run_task may now start "backup_db"$/,
    );
    expect(out.at(-1)).toMatch(
      /^… shortened: \d+ of 43 lines left out \(0 widened, \d+ changed, 0 narrowed\); oa diff without --max-chars prints them all$/,
    );
    // The same input gives the same output.
    const first = [...out];
    await oaDiff('--max-chars', '400', tree(), next);
    expect(out).toEqual(first);
  });
});
