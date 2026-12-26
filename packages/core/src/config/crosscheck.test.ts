import { mkdirSync, mkdtempSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { afterEach, beforeEach, describe, expect, it } from 'vitest';

import { MAX_SOCKET_PATH } from '../api/socket-path.js';
import { EXPLICIT_GRANT_META_KEY } from '../connectors/mcp-bridge.js';
import { resolvePricing } from '../llm/pricing.js';
import { parseManifest } from './connector.js';
import {
  agentToolWarnings,
  EXPLICIT_GRANT_OPS,
  chatTaskWarnings,
  checkAgentTools,
  checkChatTasks,
  checkConnectorActions,
  checkLlmTasks,
  checkSandboxes,
  isInside,
  sentEventWarnings,
  type ChatCheckContext,
  type LlmCheckContext,
  type SandboxCheckContext,
} from './crosscheck.js';
import { Retry, Task } from './schema.js';
import { ChatDefaults, chatContextSettings } from '../actions/chat-config.js';

let dir: string;
beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), 'oa-xcheck-'));
  mkdirSync(join(dir, 'prompts'));
  writeFileSync(join(dir, 'prompts', 'p.md'), 'x');
});
afterEach(() => {
  rmSync(dir, { recursive: true, force: true });
});

const ctx = (over: Partial<LlmCheckContext> = {}): LlmCheckContext => ({
  providers: {
    anthropic: { type: 'anthropic', api_key: '${secrets.k}', headers: {} },
    router: { type: 'openrouter', api_key: '${secrets.k}', headers: {} },
  },
  pricing: resolvePricing({}),
  defaults: { provider: 'anthropic', model: 'claude-haiku-4-5', max_tokens: 1024 },
  configDir: dir,
  ...over,
});

const task = (action: Record<string, unknown>) =>
  Task.parse({
    name: 'a',
    trigger: { kind: 'manual' },
    action: { kind: 'llm', prompt: 'x', ...action },
  });

const shell = Task.parse({
  name: 's',
  trigger: { kind: 'manual' },
  action: { kind: 'shell', cmd: ['x'] },
});

describe('checkLlmTasks', () => {
  it('passes a fully resolved task, an OpenRouter model without a price, and non-llm tasks', () => {
    expect(
      checkLlmTasks(
        [
          shell,
          task({ system_file: 'prompts/p.md' }),
          task({ provider: 'router', model: 'vendor/x' }),
        ],
        ctx(),
      ),
    ).toEqual([]);
  });

  it('takes batch: true on an anthropic provider only', () => {
    expect(checkLlmTasks([task({ batch: true })], ctx())).toEqual([]);
    expect(
      checkLlmTasks([task({ batch: true, provider: 'router', model: 'vendor/x' })], ctx()),
    ).toEqual([
      {
        path: 'tasks[0].action.batch',
        message:
          'batch: true needs an anthropic provider (Message Batches); "router" is type openrouter',
      },
    ]);
  });

  it('reports missing defaults, unknown providers, unpriced models and bad system files with task paths', () => {
    const issues = checkLlmTasks(
      [
        shell,
        task({}),
        task({ provider: 'nope' }),
        task({ model: 'claude-9' }),
        task({ system_file: 'prompts/missing.md' }),
        task({ system_file: '../outside.md' }),
      ],
      ctx({ defaults: { max_tokens: 1024 } }),
    );
    expect(issues.map((i) => i.path)).toEqual([
      'tasks[1].action.provider',
      'tasks[1].action.model',
      'tasks[2].action.model',
      'tasks[2].action.provider',
      'tasks[3].action.provider',
      'tasks[4].action.provider',
      'tasks[4].action.model',
      'tasks[4].action.system_file',
      'tasks[5].action.provider',
      'tasks[5].action.model',
      'tasks[5].action.system_file',
    ]);
    expect(issues[3]?.message).toMatch(/unknown provider "nope"/);
    const priced = checkLlmTasks([task({ model: 'claude-9' })], ctx());
    expect(priced).toEqual([
      {
        path: 'tasks[0].action.model',
        message: expect.stringMatching(/no price for model "claude-9"/) as string,
      },
    ]);
    expect(checkLlmTasks([task({ system_file: '../outside.md' })], ctx())[0]?.message).toMatch(
      /stay under the config directory/,
    );
    expect(checkLlmTasks([task({ system_file: 'prompts/missing.md' })], ctx())[0]?.message).toMatch(
      /not found/,
    );
  });

  it('checks an output_schema file of an llm and an agent action', () => {
    mkdirSync(join(dir, 'schemas'), { recursive: true });
    writeFileSync(join(dir, 'schemas', 'ok.json'), '{"type":"object"}');
    writeFileSync(join(dir, 'schemas', 'any.json'), '{"required":["x"]}');
    writeFileSync(join(dir, 'schemas', 'list.json'), '[]');
    writeFileSync(join(dir, 'schemas', 'bad.json'), '{');
    const agent = (output_schema: unknown) =>
      Task.parse({
        name: 'g',
        trigger: { kind: 'manual' },
        action: {
          kind: 'agent',
          workspace: { kind: 'temp' },
          tools: ['read'],
          prompt: 'x',
          output_schema,
        },
      });
    const messages = (t: ReturnType<typeof task>): string[] =>
      checkLlmTasks([t], ctx()).map((i) => `${i.path}: ${i.message}`);
    expect(messages(task({ output_schema: 'schemas/ok.json' }))).toEqual([]);
    expect(messages(task({ output_schema: { type: 'object' } }))).toEqual([]);
    expect(messages(agent('schemas/any.json'))).toEqual([]);
    expect(messages(agent({ required: ['x'] }))).toEqual([]);
    expect(messages(task({ output_schema: 'schemas/any.json' }))).toEqual([
      'tasks[0].action.output_schema: output_schema schemas/any.json must be a JSON Schema with "type": "object"',
    ]);
    expect(messages(agent('schemas/list.json'))).toEqual([
      'tasks[0].action.output_schema: output_schema schemas/list.json must be a JSON Schema object',
    ]);
    expect(messages(agent('schemas/bad.json'))).toEqual([
      expect.stringMatching(
        /^tasks\[0\]\.action\.output_schema: output_schema schemas\/bad\.json: JSON syntax error/,
      ),
    ]);
    expect(messages(task({ output_schema: 'schemas/none.json' }))).toEqual([
      expect.stringMatching(/^tasks\[0\]\.action\.output_schema: output_schema not found/),
    ]);
  });

  it('refuses a system_file or output_schema file that is one of the protected paths', () => {
    writeFileSync(join(dir, 'keys.yml'), 'k: v\n');
    symlinkSync('../keys.yml', join(dir, 'prompts', 'link.md'));
    mkdirSync(join(dir, 'work'));
    writeFileSync(join(dir, 'work', 'p.md'), 'x');
    const guarded = ctx({
      protected: [
        { path: join(dir, 'keys.yml'), what: 'secrets file' },
        { path: join(dir, 'work'), what: 'agent work directory', dir: true },
      ],
    });
    const agent = (over: Record<string, unknown>) =>
      Task.parse({
        name: 'a',
        trigger: { kind: 'manual' },
        action: {
          kind: 'agent',
          connector: 'c',
          workspace: { kind: 'temp' },
          tools: ['read'],
          prompt: 'x',
          ...over,
        },
      });
    const messages = (t: ReturnType<typeof task>) =>
      checkLlmTasks([t], guarded).map((i) => `${i.path}: ${i.message}`);
    expect(messages(task({ system_file: 'keys.yml' }))).toEqual([
      expect.stringMatching(/^tasks\[0\]\.action\.system_file: .*is the secrets file/),
    ]);
    expect(messages(task({ system_file: 'prompts/link.md' }))).toEqual([
      expect.stringMatching(/system_file: .*is the secrets file/),
    ]);
    expect(messages(task({ system_file: 'work/p.md' }))).toEqual([
      expect.stringMatching(/system_file: .*lies inside the agent work directory/),
    ]);
    expect(messages(agent({ output_schema: 'keys.yml' }))).toEqual([
      expect.stringMatching(/output_schema: .*is the secrets file/),
    ]);
    expect(messages(task({ system_file: 'prompts/p.md' }))).toEqual([]);
  });

  it('isInside handles the directory itself and prefix look-alikes', () => {
    expect(isInside('/srv/oa', '/srv/oa')).toBe(true);
    expect(isInside('/srv/oa', '/srv/oa/prompts/p.md')).toBe(true);
    expect(isInside('/srv/oa', '/srv/oa2/p.md')).toBe(false);
    expect(isInside('/srv/oa', '/srv/oa/../etc')).toBe(false);
  });
});

describe('checkLlmTasks: decide', () => {
  const decide = (action: Record<string, unknown>) =>
    Task.parse({
      name: 'd',
      trigger: { kind: 'manual' },
      action: {
        kind: 'decide',
        state: '${event.payload}',
        questions: { urgent: { type: 'noul', instructions: 'Urgent?' } },
        ...action,
      },
    });

  it('passes an openrouter provider, from the action or defaults.decide, with any model', () => {
    expect(
      checkLlmTasks(
        [
          decide({ provider: 'router' }),
          decide({ provider: 'router', model: '~typesafe/jev-latest' }),
        ],
        ctx(),
      ),
    ).toEqual([]);
    expect(
      checkLlmTasks(
        [decide({})],
        ctx({ decideDefaults: { provider: 'router', model: 'typesafe/jev-1.13' } }),
      ),
    ).toEqual([]);
  });

  it('reports a missing or unknown provider and a provider of the wrong type', () => {
    expect(checkLlmTasks([decide({})], ctx())).toEqual([
      {
        path: 'tasks[0].action.provider',
        message: 'no provider: set action.provider or defaults.decide.provider in agent.yaml',
      },
    ]);
    expect(checkLlmTasks([decide({ provider: 'nope' })], ctx())[0]?.message).toMatch(
      /unknown provider "nope"/,
    );
    const wrong = checkLlmTasks([decide({ provider: 'anthropic' })], ctx());
    expect(wrong.map((i) => i.path)).toEqual(['tasks[0].action.provider']);
    expect(wrong[0]?.message).toMatch(
      /decide needs an openrouter provider.*"anthropic" is type anthropic/,
    );
  });
});

const manifest = (doc: Record<string, unknown>) => {
  const r = parseManifest(doc, `/etc/247-agent/connectors.d/${String(doc.name)}.yaml`);
  if (!r.ok) {
    throw new Error(JSON.stringify(r.issues));
  }
  return r.config;
};
const manifests = [
  manifest({ name: 'claude', exec: ['claude-agent-acp'], transport: 'acp' }),
  manifest({ name: 'email', exec: ['247-agent-connector-email'], ops: ['send', 'fetch_new'] }),
  manifest({ name: 'github', exec: ['github-mcp'] }),
  manifest({ name: 'hook', exec: ['hook'], transport: 'none' }),
  manifest({
    name: 'prs',
    builtin: 'poller',
    config: {
      schedule: '* * * * *',
      connector: 'github',
      op: 'list',
      event: 'pr.new',
      item_key: 'n',
    },
  }),
];

const agent = (mcp_servers: unknown[]) =>
  Task.parse({
    name: 'edit',
    trigger: { kind: 'manual' },
    action: {
      kind: 'agent',
      workspace: { kind: 'temp' },
      tools: ['other'],
      prompt: 'x',
      mcp_servers,
    },
  });

describe('checkAgentTools', () => {
  it('accepts stdio connectors and ops their manifests allow', () => {
    expect(
      checkAgentTools([agent(['github', { connector: 'email', ops: ['send'] }]), shell], manifests),
    ).toEqual([]);
    expect(
      checkAgentTools([agent([{ connector: 'github', ops: ['anything'] }])], manifests),
    ).toEqual([]);
  });

  it('refuses unknown connectors, ones that serve no ops and ops outside the manifest', () => {
    expect(
      checkAgentTools(
        [agent(['nope', 'claude', 'hook', 'prs', { connector: 'email', ops: ['send', 'delete'] }])],
        manifests,
      ),
    ).toEqual([
      { path: 'tasks[0].action.mcp_servers[0]', message: 'unknown connector "nope"' },
      {
        path: 'tasks[0].action.mcp_servers[1]',
        message: expect.stringMatching(
          /^connector "claude" serves no ops \(transport acp\)/,
        ) as string,
      },
      {
        path: 'tasks[0].action.mcp_servers[2]',
        message: expect.stringMatching(
          /^connector "hook" serves no ops \(transport none\)/,
        ) as string,
      },
      {
        path: 'tasks[0].action.mcp_servers[3]',
        message: expect.stringMatching(
          /^connector "prs" serves no ops \(built-in poller\)/,
        ) as string,
      },
      {
        path: 'tasks[0].action.mcp_servers[4].ops',
        message:
          'not in the ops of connector "email" (/etc/247-agent/connectors.d/email.yaml): delete',
      },
    ]);
  });
});

describe('agentToolWarnings', () => {
  it('warns when a grant without ops names a connector whose manifest has no ops', () => {
    expect(agentToolWarnings([shell, agent(['email', 'github'])], manifests)).toEqual([
      {
        path: 'tasks[1].action.mcp_servers[1]',
        task: 'edit',
        message:
          'connector "github" (/etc/247-agent/connectors.d/github.yaml) has no ops in its ' +
          'manifest, so the agent can call every tool the connector exposes, including ' +
          'ones that change things; list the ops in the manifest or in this grant',
      },
    ]);
  });

  it('does not warn about a grant that lists its own ops, or a connector with ops', () => {
    expect(
      agentToolWarnings(
        [agent([{ connector: 'github', ops: ['list'] }, 'email', 'nope', 'claude'])],
        manifests,
      ),
    ).toEqual([]);
  });
});

describe('explicit grants', () => {
  const chat = manifest({
    name: 'chat',
    exec: ['247-agent-connector-chat'],
    ops: ['send', 'ask', 'questions', 'answer'],
  });

  it("warns when an agent grant names an op that acts in any user's name", () => {
    expect(
      agentToolWarnings([agent([{ connector: 'chat', ops: ['send', 'answer'] }])], [chat]),
    ).toEqual([
      {
        path: 'tasks[0].action.mcp_servers[0].ops',
        task: 'edit',
        message: expect.stringMatching(
          /^the agent may call "answer" of connector "chat".*in the name of any user/,
        ) as string,
      },
    ]);
    // A grant of every op leaves it out (the bridge does), so it gets no warning.
    expect(agentToolWarnings([agent(['chat'])], [chat])).toEqual([]);
  });

  it('names what the bundled connectors mark for an explicit grant', async () => {
    // Loaded by path: the core does not depend on the connector's package.
    const tools = (await import(
      new URL('../../../../connectors/chat/src/shared/tools.ts', import.meta.url).href
    )) as { chatTools: (bot: unknown) => unknown[] };
    const sdkTesting = '@247-agent/connector-sdk/testing';
    const testing = (await import(sdkTesting)) as {
      listTools: (t: unknown[]) => Promise<{ name: string; _meta?: Record<string, unknown> }[]>;
    };
    const listed = await testing.listTools(tools.chatTools({}));
    expect(EXPLICIT_GRANT_OPS['247-agent-connector-chat']).toEqual(
      listed.filter((t) => t._meta?.[EXPLICIT_GRANT_META_KEY] === true).map((t) => t.name),
    );
  });
});

describe('sentEventWarnings', () => {
  const chat = (emit_sent: unknown) =>
    manifest({ name: 'chat', exec: ['247-agent-connector-chat'], config: { emit_sent } });
  const on = (name: string, trigger: Record<string, unknown>) =>
    Task.parse({
      name,
      trigger: { kind: 'event', ...trigger },
      action: { kind: 'shell', cmd: ['x'] },
    });

  it('warns about a wildcard trigger that matches chat.sent while emit_sent is on', () => {
    const tasks = [
      on('all_chat', { type: 'chat.*' }),
      on('any_sent', { type: ['email.received', '*.sent'] }),
      on('exact', { type: 'chat.sent' }),
      on('messages', { type: 'chat.message' }),
      on('other', { type: 'email.*' }),
      shell,
    ];
    expect(sentEventWarnings(tasks, [chat(true)])).toEqual([
      {
        path: 'tasks[0].trigger.type',
        task: 'all_chat',
        message:
          '"chat.*" matches chat.sent, which connector "chat" emits for every message it ' +
          'posts (emit_sent: true): if this task posts through it, every message starts the ' +
          'task again, and neither limits.max_event_depth nor limits.max_runs_per_chain ' +
          'stops that; list the types the task needs instead of the wildcard',
      },
      expect.objectContaining({ path: 'tasks[1].trigger.type[1]', task: 'any_sent' }),
    ]);
  });

  it('is quiet while emit_sent is off or unset', () => {
    const tasks = [on('all_chat', { type: 'chat.*' })];
    expect(sentEventWarnings(tasks, [chat(false)])).toEqual([]);
    expect(sentEventWarnings(tasks, manifests)).toEqual([]);
  });
});

describe('checkConnectorActions', () => {
  const call = (connector: string, op: string) => ({ kind: 'connector', connector, op });
  const tasks = (...actions: Record<string, unknown>[]) =>
    actions.map((action, i) =>
      Task.parse({ name: `t${String(i)}`, trigger: { kind: 'manual' }, action }),
    );

  it('accepts ops a manifest lists, and any op on a manifest without ops', () => {
    expect(
      checkConnectorActions(
        [
          ...tasks(call('email', 'send'), call('github', 'anything'), {
            kind: 'sequence',
            steps: [{ ...call('email', 'fetch_new') }],
          }),
          shell,
        ],
        manifests,
      ),
    ).toEqual([]);
  });

  it('refuses unknown connectors, ones that serve no ops and ops outside the manifest', () => {
    expect(
      checkConnectorActions(
        tasks(
          call('nosuch', 'bogus'),
          call('email', 'delete_everything'),
          call('claude', 'x'),
          call('hook', 'x'),
          call('prs', 'x'),
          { kind: 'sequence', steps: [{ ...call('emial', 'send') }] },
        ),
        manifests,
      ),
    ).toEqual([
      { path: 'tasks[0].action.connector', message: 'unknown connector "nosuch"' },
      {
        path: 'tasks[1].action.op',
        message:
          'op "delete_everything" is not in the ops of connector "email" (/etc/247-agent/connectors.d/email.yaml)',
      },
      {
        path: 'tasks[2].action.connector',
        message: 'connector "claude" serves no ops (transport acp)',
      },
      {
        path: 'tasks[3].action.connector',
        message: 'connector "hook" serves no ops (transport none)',
      },
      {
        path: 'tasks[4].action.connector',
        message: 'connector "prs" serves no ops (built-in poller)',
      },
      { path: 'tasks[5].action.steps[0].connector', message: 'unknown connector "emial"' },
    ]);
  });
});

describe('checkSandboxes', () => {
  const manifest = (doc: Record<string, unknown>) => {
    const r = parseManifest(
      { name: 'claude', exec: ['claude-agent-acp'], transport: 'acp', ...doc },
      '/etc/247-agent/connectors.d/claude.yaml',
    );
    if (!r.ok) {
      throw new Error(JSON.stringify(r.issues));
    }
    return r.config;
  };
  const agentTask = (over: Record<string, unknown> = {}) =>
    Task.parse({
      name: 'edit',
      trigger: { kind: 'manual' },
      action: {
        kind: 'agent',
        workspace: { kind: 'git-worktree', repo: '/var/lib/247-agent/repos/site' },
        tools: ['read', 'edit'],
        prompt: 'x',
        ...over,
      },
    });
  const sctx = (over: Partial<SandboxCheckContext> = {}): SandboxCheckContext => ({
    manifests: [
      manifest({ sandbox: { backend: 'bwrap', ro_binds: ['/var/lib/247-agent/repos'] } }),
    ],
    defaultConnector: 'claude',
    workDir: '/var/lib/247-agent/work',
    protected: [
      { path: '/var/lib/247-agent/state.db', what: 'database' },
      { path: '/run/247-agent/core.sock', what: 'socket' },
      { path: '/etc/247-agent/agent.yaml', what: 'config file' },
    ],
    ...over,
  });

  it('passes a repo under a bind, a temp workspace, an unsandboxed connector and no sandbox at all', () => {
    const empty = { tasks: [], manifests: [], agent: [] };
    expect(checkSandboxes([agentTask(), shell], sctx())).toEqual(empty);
    expect(
      checkSandboxes([agentTask({ workspace: { kind: 'temp' } })], sctx({ manifests: [] })),
    ).toEqual(empty);
    expect(
      checkSandboxes([agentTask({ connector: 'codex' })], sctx({ manifests: [manifest({})] })),
    ).toEqual(empty);
    expect(checkSandboxes([agentTask()], sctx({ manifests: [manifest({})] }))).toEqual(empty);
  });

  it('refuses a network allowlist whose proxy sockets would not fit the platform limit (#62)', () => {
    const allowlisted = manifest({
      sandbox: { backend: 'bwrap', network: { allow: ['api.anthropic.com'] } },
    });
    const at = (dir: string) =>
      checkSandboxes([], sctx({ manifests: [allowlisted], netProxyDir: dir }));
    expect(at('/run/247-agent/core.sock.net').manifests).toEqual([]);
    const deep = `/run/${'d'.repeat(MAX_SOCKET_PATH)}/core.sock.net`;
    expect(at(deep).manifests).toEqual([
      {
        file: '/etc/247-agent/connectors.d/claude.yaml',
        issues: [
          {
            path: 'sandbox.network',
            message: expect.stringMatching(
              /proxy sockets would not fit: .*\/core\.sock\.net\/4194304-9999999999\.sock is \d+ bytes, .* Use a shorter socket in agent\.yaml/,
            ) as string,
          },
        ],
      },
    ]);
    // Without an allowlist no proxy is opened, so the length does not matter.
    expect(
      checkSandboxes([], sctx({ manifests: [manifest({ sandbox: 'bwrap' })], netProxyDir: deep }))
        .manifests,
    ).toEqual([]);
    // allow_private alone opens a proxy too.
    const privateOnly = manifest({
      sandbox: { backend: 'bwrap', network: { allow_private: ['gitea.internal:*'] } },
    });
    expect(
      checkSandboxes([], sctx({ manifests: [privateOnly], netProxyDir: deep })).manifests,
    ).toEqual([
      expect.objectContaining({ issues: [expect.objectContaining({ path: 'sandbox.network' })] }),
    ]);
  });

  it('reports a repo outside every bind, on the action or the default connector', () => {
    const ctx = sctx({ manifests: [manifest({ sandbox: 'bwrap' })] });
    const r = checkSandboxes([agentTask(), agentTask({ connector: 'claude' })], ctx);
    expect(r.tasks.map((i) => i.path)).toEqual([
      'tasks[0].action.workspace.repo',
      'tasks[1].action.workspace.repo',
    ]);
    expect(r.tasks[0]?.message).toMatch(
      /not visible to the sandboxed agent program "claude": add it to sandbox.ro_binds in \/etc\/247-agent\/connectors.d\/claude.yaml/,
    );
    // A repo under work_dir is visible without a bind.
    expect(
      checkSandboxes(
        [agentTask({ workspace: { kind: 'git-worktree', repo: '/var/lib/247-agent/work/base' } })],
        ctx,
      ).tasks,
    ).toEqual([]);
  });

  it('refuses a sandboxed shell action whose cwd or binds hold a protected file', () => {
    const shellTask = (action: Record<string, unknown>) =>
      Task.parse({ name: 'sh', trigger: { kind: 'manual' }, action: { kind: 'shell', ...action } });
    const ctx = sctx({ manifests: [] });
    // Its own sandbox: cwd is bound read-write, the binds as listed; a templated cwd is left alone.
    const r = checkSandboxes(
      [
        shellTask({
          cmd: ['true'],
          cwd: '/var/lib/247-agent',
          sandbox: { backend: 'bwrap', ro_binds: ['/etc/247-agent'] },
        }),
        shellTask({ cmd: ['true'], cwd: '${event.payload.dir}', sandbox: 'bwrap' }),
        shellTask({ cmd: ['true'], cwd: '/var/lib/247-agent' }),
        Task.parse({
          name: 'seq',
          trigger: { kind: 'manual' },
          action: {
            kind: 'sequence',
            steps: [{ kind: 'shell', cmd: ['true'], cwd: '/run/247-agent', sandbox: 'bwrap' }],
          },
        }),
      ],
      ctx,
    );
    expect(r.tasks).toEqual([
      {
        path: 'tasks[0].action.cwd',
        message:
          '/var/lib/247-agent would expose the database /var/lib/247-agent/state.db to the sandboxed command',
      },
      {
        path: 'tasks[0].action.sandbox.ro_binds[0]',
        message:
          '/etc/247-agent would expose the config file /etc/247-agent/agent.yaml to the sandboxed command',
      },
      {
        path: 'tasks[3].action.steps[0].cwd',
        message:
          '/run/247-agent would expose the socket /run/247-agent/core.sock to the sandboxed command',
      },
    ]);
    // `defaults.sandbox` applies to the unsandboxed action (tasks[2]) and its binds to all of them.
    const withDefault = checkSandboxes(
      [shellTask({ cmd: ['true'], cwd: '/var/lib/247-agent' })],
      sctx({
        manifests: [],
        defaultSandbox: { backend: 'bwrap', extra_args: [], ro_binds: ['/etc'], rw_binds: [] },
      }),
    );
    expect(withDefault.tasks.map((i) => i.path)).toEqual(['tasks[0].action.cwd']);
    expect(withDefault.agent).toEqual([
      {
        path: 'defaults.sandbox.ro_binds[0]',
        message:
          '/etc would expose the config file /etc/247-agent/agent.yaml to every sandboxed shell action',
      },
    ]);
  });

  it('refuses a bind of /, which shows every protected file', () => {
    const shellTask = (action: Record<string, unknown>) =>
      Task.parse({ name: 'sh', trigger: { kind: 'manual' }, action: { kind: 'shell', ...action } });
    const r = checkSandboxes(
      [shellTask({ cmd: ['true'], sandbox: { backend: 'bwrap', ro_binds: ['/'] } })],
      sctx({ manifests: [] }),
    );
    expect(r.tasks).toContainEqual({
      path: 'tasks[0].action.sandbox.ro_binds[0]',
      message: '/ would expose the database /var/lib/247-agent/state.db to the sandboxed command',
    });
  });

  it('refuses binds and a work_dir that would show the daemon its own files, and an invisible cwd', () => {
    const r = checkSandboxes(
      [],
      sctx({
        manifests: [
          manifest({
            cwd: '/srv/agents',
            sandbox: { backend: 'bwrap', ro_binds: ['/etc'], rw_binds: ['/var/lib/247-agent'] },
          }),
        ],
        workDir: '/run/247-agent',
      }),
    );
    expect(r.agent).toEqual([
      {
        path: 'defaults.agent.work_dir',
        message: expect.stringMatching(
          /\/run\/247-agent contains the socket \/run\/247-agent\/core.sock, which a sandboxed agent program \(connector "claude"\) could then read/,
        ) as string,
      },
    ]);
    expect(r.manifests).toEqual([
      {
        file: '/etc/247-agent/connectors.d/claude.yaml',
        issues: [
          {
            path: 'sandbox.ro_binds[0]',
            message:
              '/etc would expose the config file /etc/247-agent/agent.yaml to the sandboxed agent program',
          },
          {
            path: 'sandbox.rw_binds[0]',
            message:
              '/var/lib/247-agent would expose the database /var/lib/247-agent/state.db to the sandboxed agent program',
          },
          {
            path: 'cwd',
            message: expect.stringMatching(
              /^\/srv\/agents is not visible inside the sandbox/,
            ) as string,
          },
        ],
      },
    ]);
  });

  it('refuses a bind or a work_dir that holds the proxy sockets or lies among them', () => {
    const net = '/run/247-agent/core.sock.net';
    const r = checkSandboxes(
      [],
      sctx({
        protected: [...sctx().protected, { path: net, what: 'proxy socket directory', dir: true }],
        manifests: [
          manifest({
            sandbox: {
              backend: 'bwrap',
              ro_binds: [net, '/run/247-agent/other'],
              rw_binds: [`${net}/1.sock`],
            },
          }),
        ],
        workDir: `${net}/work`,
      }),
    );
    expect(r.agent).toEqual([
      {
        path: 'defaults.agent.work_dir',
        message: expect.stringContaining(
          `${net}/work contains the proxy socket directory ${net}, which`,
        ) as string,
      },
    ]);
    const exposed = (bind: string): string =>
      `${bind} would expose the proxy socket directory ${net} to the sandboxed agent program`;
    expect(r.manifests[0]?.issues).toEqual([
      { path: 'sandbox.ro_binds[0]', message: exposed(net) },
      { path: 'sandbox.rw_binds[0]', message: exposed(`${net}/1.sock`) },
    ]);
  });
});

describe('model steps inside a sequence', () => {
  const sequence = (...steps: Record<string, unknown>[]) =>
    Task.parse({
      name: 'flow',
      trigger: { kind: 'manual' },
      action: { kind: 'sequence', steps: [{ kind: 'shell', cmd: ['x'] }, ...steps] },
    });

  it('checks llm and decide steps like top-level actions, at the step path', () => {
    expect(checkLlmTasks([sequence({ kind: 'llm', prompt: 'x' })], ctx())).toEqual([]);
    expect(
      checkLlmTasks(
        [
          sequence(
            { kind: 'llm', prompt: 'x', model: 'claude-9' },
            {
              kind: 'decide',
              provider: 'anthropic',
              state: 'x',
              questions: { ok: { type: 'noul', instructions: 'Ok?' } },
            },
          ),
        ],
        ctx(),
      ),
    ).toEqual([
      {
        path: 'tasks[0].action.steps[1].model',
        message: expect.stringMatching(/no price for model "claude-9"/) as string,
      },
      {
        path: 'tasks[0].action.steps[2].provider',
        message: expect.stringMatching(/decide needs an openrouter provider/) as string,
      },
    ]);
  });

  it('checks an agent step: its model price, its tools and its repo in the sandbox', () => {
    const step = {
      kind: 'agent',
      model: 'claude-9',
      workspace: { kind: 'git-worktree', repo: '/srv/repo' },
      tools: ['read'],
      prompt: 'x',
      mcp_servers: ['nope', 'github'],
    };
    expect(checkLlmTasks([sequence(step)], ctx()).map((i) => i.path)).toEqual([
      'tasks[0].action.steps[1].model',
    ]);
    expect(checkAgentTools([sequence(step)], manifests)).toEqual([
      { path: 'tasks[0].action.steps[1].mcp_servers[0]', message: 'unknown connector "nope"' },
    ]);
    expect(agentToolWarnings([sequence(step)], manifests).map((w) => w.path)).toEqual([
      'tasks[0].action.steps[1].mcp_servers[1]',
    ]);
    const sandboxed = parseManifest(
      { name: 'claude', exec: ['claude-agent-acp'], transport: 'acp', sandbox: 'bwrap' },
      '/etc/247-agent/connectors.d/claude.yaml',
    );
    if (!sandboxed.ok) {
      throw new Error('bad manifest');
    }
    expect(
      checkSandboxes([sequence(step)], {
        manifests: [sandboxed.config],
        defaultConnector: 'claude',
        workDir: '/var/lib/247-agent/work',
        protected: [],
      }).tasks.map((i) => i.path),
    ).toEqual(['tasks[0].action.steps[1].workspace.repo']);
  });
});

describe('checkChatTasks and chatTaskWarnings', () => {
  const chatManifests = [
    manifest({
      name: 'tg',
      exec: ['247-agent-connector-telegram'],
      ops: ['send', 'ask', 'typing'],
      config: { emit_sent: true },
    }),
    manifest({ name: 'quiet', exec: ['x'], ops: ['send'] }),
    manifest({ name: 'readonly', exec: ['x'], ops: ['fetch'] }),
    ...manifests,
  ];
  const chat = (action: Record<string, unknown>, extra: Record<string, unknown> = {}) =>
    Task.parse({
      name: 'assistant',
      trigger: { kind: 'event', type: 'chat.message' },
      retry: { attempts: 3 },
      action: { kind: 'chat', connector: 'tg', ...action },
      ...extra,
    });
  const chatCtx = (over: Partial<ChatCheckContext> = {}): ChatCheckContext => ({
    ...ctx(),
    chatDefaults: ChatDefaults.parse(undefined),
    defaultRetry: Retry.parse({}),
    manifests: chatManifests,
    ...over,
  });

  it('passes a chat task on an anthropic provider with a priced model and a send op', () => {
    expect(checkChatTasks([chat({}), shell], chatCtx())).toEqual([]);
    expect(chatTaskWarnings([chat({})], chatManifests)).toEqual([]);
  });

  it('refuses context sizes that contradict defaults.chat, and an unpriced summary model (#316)', () => {
    const d = ChatDefaults.parse({ context: { max_tokens: 50_000, compact_at: 40_000 } });
    const issues = checkChatTasks(
      [
        chat({ context: { compact_at: 30_000 } }), // under the defaults' max: fine
        chat({ context: { max_tokens: 30_000 } }), // the default compact_at (40000) is over it
        chat({ context: { keep_recent: 45_000 } }),
        chat({ context: { summary_model: 'claude-unknown-9' } }),
      ],
      chatCtx({ chatDefaults: d }),
    );
    expect(issues.map((i) => i.path)).toEqual([
      'tasks[1].action.context.compact_at',
      'tasks[2].action.context.keep_recent',
      'tasks[3].action.context.summary_model',
    ]);
    expect(issues[0]?.message).toMatch(
      /must be below max_tokens \(30000\).*defaults\.chat\.context/,
    );
  });

  it('derives compact_at and keep_recent nobody wrote from max_tokens, and refuses only written conflicts', () => {
    // A window the default compact_at (20000) would have contradicted is valid as written.
    expect(
      checkChatTasks(
        [
          chat({ context: { max_tokens: 12_000 } }),
          chat({ context: { max_tokens: 1000 } }),
          chat({ context: { compact_at: 4000 } }), // keep_recent derived below it
          chat({ context: { keep_recent: 25_000 } }), // compact_at derived above it
        ],
        chatCtx(),
      ),
    ).toEqual([]);
    const d = ChatDefaults.parse({});
    expect(chatContextSettings({}, d.context)).toMatchObject({
      max_tokens: 30_000,
      compact_at: 20_000,
      keep_recent: 6000,
    });
    expect(chatContextSettings({ max_tokens: 12_000 }, d.context)).toMatchObject({
      compact_at: 8000,
      keep_recent: 2400,
    });
    expect(chatContextSettings({ compact_at: 4000 }, d.context)).toMatchObject({
      compact_at: 4000,
      keep_recent: 1200,
    });
    expect(chatContextSettings({ keep_recent: 25_000 }, d.context)).toMatchObject({
      compact_at: 27_500,
      keep_recent: 25_000,
    });
    // Written against written (or the max_tokens default, the hard limit) is refused.
    expect(
      checkChatTasks(
        [
          chat({ context: { compact_at: 5000 } }), // against the defaults' keep_recent
          chat({ context: { keep_recent: 30_000 } }),
          chat({ context: { compact_at: 30_000 } }),
        ],
        chatCtx({ chatDefaults: ChatDefaults.parse({ context: { keep_recent: 5000 } }) }),
      ).map((i) => i.path),
    ).toEqual([
      'tasks[0].action.context.keep_recent',
      'tasks[1].action.context.keep_recent',
      'tasks[2].action.context.compact_at',
    ]);
    expect(() => chat({ context: { compact_at: 5000, keep_recent: 5000 } })).toThrow(
      /keep_recent \(5000\) must be below compact_at/,
    );
  });

  it('refuses a provider without tool use, an unpriced model and a missing system_file', () => {
    const issues = checkChatTasks(
      [
        chat({ provider: 'router' }),
        chat({ model: 'claude-unknown-9' }),
        chat({ system_file: 'prompts/none.md' }),
        chat({ provider: 'nope' }),
      ],
      chatCtx(),
    );
    expect(issues.map((i) => [i.path, i.message])).toEqual([
      [
        'tasks[0].action.provider',
        expect.stringMatching(/tool use \(type anthropic\); "router" is type openrouter/),
      ],
      ['tasks[1].action.model', expect.stringMatching(/no price for model "claude-unknown-9"/)],
      ['tasks[2].action.system_file', expect.stringMatching(/system_file not found/)],
      ['tasks[3].action.provider', expect.stringMatching(/unknown provider "nope"/)],
    ]);
  });

  it('refuses a task that relies on defaults.retry with a single attempt', () => {
    const t = Task.parse({
      name: 'assistant',
      trigger: { kind: 'event', type: 'chat.message' },
      action: { kind: 'chat', connector: 'tg' },
    });
    expect(checkChatTasks([t], chatCtx({ defaultRetry: Retry.parse({ attempts: 1 }) }))).toEqual([
      {
        path: 'tasks[0].retry',
        message: expect.stringMatching(/at least 2.*defaults.retry has 1/) as string,
      },
    ]);
    expect(checkChatTasks([t], chatCtx({ defaultRetry: Retry.parse({ attempts: 2 }) }))).toEqual(
      [],
    );
  });

  it('refuses a connector without send, an unknown one and one serving no ops', () => {
    const issues = checkChatTasks(
      [chat({ connector: 'readonly' }), chat({ connector: 'ghost' }), chat({ connector: 'hook' })],
      chatCtx(),
    );
    expect(issues.map((i) => i.message)).toEqual([
      expect.stringMatching(/does not allow send/),
      'unknown connector "ghost"',
      expect.stringMatching(/serves no ops \(transport none\)/),
    ]);
    expect(
      checkChatTasks([chat({ connector: 'ghost' })], chatCtx({ manifests: undefined })),
    ).toEqual([]);
  });

  it('refuses confirm on a connector that does not allow ask (#320)', () => {
    const issues = checkChatTasks(
      [
        chat({ connector: 'quiet', tasks: ['deploy'], confirm: ['deploy'] }),
        chat({ connector: 'quiet', tasks: ['deploy'] }),
        chat({ tasks: ['deploy'], confirm: ['deploy'] }),
      ],
      chatCtx(),
    );
    expect(issues).toEqual([
      {
        path: 'tasks[0].action.confirm',
        message: expect.stringMatching(
          /connector "quiet" \(.*\) does not allow ask, which confirm posts its question with/,
        ) as string,
      },
    ]);
  });

  it('warns about a chat without typing or emit_sent', () => {
    expect(chatTaskWarnings([chat({ connector: 'quiet' })], chatManifests)).toEqual([
      expect.objectContaining({
        task: 'assistant',
        message: expect.stringMatching(/does not allow typing/) as string,
      }),
      expect.objectContaining({
        task: 'assistant',
        message: expect.stringMatching(/no emit_sent: true/) as string,
      }),
    ]);
  });
});
