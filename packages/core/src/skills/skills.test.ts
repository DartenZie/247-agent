import {
  linkSync,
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

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import {
  checkSkillDirs,
  createSkillsPort,
  parseSkill,
  SkillError,
  skillPath,
  skillDirWarnings,
  skillProtectedPaths,
  type SkillsPort,
} from './skills.js';

/** The repository's own skills, the ones the release ships under share/skills. */
const REPO_SKILLS = new URL('../../../../skills/', import.meta.url).pathname;
const REPO_NAMES = readdirSync(REPO_SKILLS, { withFileTypes: true })
  .filter((d) => d.isDirectory())
  .map((d) => d.name)
  .sort();

const signal = new AbortController().signal;

let dir: string;
let port: SkillsPort;

const skill = (name: string, body = 'Do it well.\n', extra = ''): string => {
  const d = join(dir, 'skills', name);
  mkdirSync(d, { recursive: true });
  writeFileSync(
    join(d, 'SKILL.md'),
    `---\nname: ${name}\ndescription: About ${name}.\n${extra}---\n${body}`,
  );
  return d;
};

beforeEach(() => {
  dir = realpathSync(mkdtempSync(join(tmpdir(), 'oa-skills-')));
  writeFileSync(join(dir, 'agent.yaml'), 'db: state.db\n');
  writeFileSync(join(dir, 'keys.yaml'), 'token: "s3cret-value"\n');
  writeFileSync(join(dir, 'state.db'), 'SQLite format 3');
  port = createSkillsPort({ configDir: dir, protected: protectedOf(dir) });
});

afterEach(() => {
  rmSync(dir, { recursive: true, force: true });
});

function protectedOf(d: string) {
  return skillProtectedPaths(
    [
      { path: join(d, 'state.db'), what: 'database' },
      { path: join(d, 'core.sock'), what: 'socket' },
      { path: join(d, 'agent.yaml'), what: 'config file' },
      { path: join(d, 'keys.yaml'), what: 'secrets file' },
    ],
    {
      file: join(d, 'agent.yaml'),
      tasks: [join(d, 'tasks.yaml')],
      connectorPaths: [join(d, 'connectors.d')],
      workDir: join(d, 'work'),
      secrets: { backend: 'file' },
    },
    {},
  );
}

describe('parseSkill', () => {
  it('reads every skill of the repository', () => {
    expect(REPO_NAMES.length).toBeGreaterThan(0);
    for (const name of REPO_NAMES) {
      const parsed = parseSkill(readFileSync(join(REPO_SKILLS, name, 'SKILL.md'), 'utf8'));
      expect(parsed).toMatchObject({ ok: true, name });
    }
  });

  it('needs front matter with a name of the Agent Skills form and a description', () => {
    expect(parseSkill('# no front matter')).toMatchObject({ ok: false });
    expect(parseSkill('---\nname: a\n')).toMatchObject({ ok: false, message: /closing/ });
    expect(parseSkill('---\ndescription: d\n---\n')).toMatchObject({ message: /name/ });
    expect(parseSkill('---\nname: Bad_Name\ndescription: d\n---\n')).toMatchObject({
      message: /name/,
    });
    expect(parseSkill('---\nname: a\ndescription: "  "\n---\n')).toMatchObject({
      message: /description/,
    });
    expect(parseSkill('---\nname: a\ndescription: [x\n---\n')).toMatchObject({ ok: false });
    expect(parseSkill('---\nname: a-b\ndescription: d\nlicense: MIT\n---\n\nBody\n')).toEqual({
      ok: true,
      name: 'a-b',
      description: 'd',
      body: 'Body\n',
    });
  });
});

describe('parseSkill on hostile front matter', () => {
  it('ends the front matter within 16 KiB', () => {
    const big = `---\nname: a\ndescription: d\npad: "${'x'.repeat(17 * 1024)}"\n---\nbody\n`;
    expect(parseSkill(big)).toMatchObject({ ok: false, message: /within the first 16 KiB/ });
  });

  it('parses without the unique-key check, whose cost is quadratic, and prints no warning of its own', () => {
    const warn = vi.spyOn(process, 'emitWarning').mockImplementation(() => undefined);
    const log = vi.spyOn(console, 'warn').mockImplementation(() => undefined);
    // A repeated key is what that check refuses: here it parses.
    expect(parseSkill('---\nname: a\ndescription: !unknown d\nname: a\n---\n')).toMatchObject({
      ok: true,
    });
    expect(warn).not.toHaveBeenCalled();
    expect(log).not.toHaveBeenCalled();
    warn.mockRestore();
    log.mockRestore();
  });

  it('never quotes the front matter in an error (#341)', () => {
    const parsed = parseSkill('---\nname: a\ndescription: *canary-value-123\n---\n');
    expect(parsed).toMatchObject({ ok: false, message: /front matter: YAML syntax error/ });
    expect(JSON.stringify(parsed)).not.toContain('canary-value-123');
  });
});

describe('skillPath', () => {
  it('keeps a plain relative path', () => {
    expect(skillPath('references/a.md')).toBe('references/a.md');
    expect(skillPath('references//a.md')).toBe('references/a.md');
  });

  it('refuses .., absolute paths, hidden parts, backslashes and NUL', () => {
    for (const p of [
      '../x',
      'a/../../x',
      '/etc/passwd',
      '.env',
      'a/.git/config',
      'a\\b',
      'a\0b',
      '',
      '.',
      './a',
    ]) {
      expect(skillPath(p)).toBeUndefined();
    }
  });
});

describe('the skills port, on the repository skills', () => {
  const dirs = REPO_NAMES.map((n) => join(REPO_SKILLS, n));

  it('indexes them by name, sorted, with their descriptions', async () => {
    const idx = await port.index([...dirs].reverse(), signal);
    expect(idx.problems).toEqual([]);
    expect(idx.skills.map((s) => s.name)).toEqual(REPO_NAMES);
    expect(idx.skills[0]?.description).toMatch(/\S/);
  });

  it('loads one: its instructions without the front matter, and its files', async () => {
    const s = await port.load(dirs, '247-agent-tasks', signal);
    expect(s.instructions.startsWith('# 247-agent tasks')).toBe(true);
    expect(s.instructions).not.toContain('description:');
    expect(s.files).toContain('references/task-reference.md');
    expect(s.files).not.toContain('SKILL.md');
    expect(s.omitted).toBe(0);
  });

  it('reads a file the skill lists', async () => {
    const f = await port.readFile(dirs, '247-agent-tasks', 'references/templating.md', signal);
    expect(f.text).toBe(
      readFileSync(join(REPO_SKILLS, '247-agent-tasks', 'references', 'templating.md'), 'utf8'),
    );
  });

  it('resolves a relative entry against the config directory, as the packaged layout does', async () => {
    // share/examples/agent.yaml reaches share/skills/<name> as ../skills/<name>.
    const configDir = join(dir, 'share', 'examples');
    mkdirSync(configDir, { recursive: true });
    symlinkSync(REPO_SKILLS, join(dir, 'share', 'skills'));
    const p = createSkillsPort({ configDir, protected: protectedOf(configDir) });
    const idx = await p.index(['../skills/247-agent-tasks'], signal);
    expect(idx.skills.map((s) => s.name)).toEqual(['247-agent-tasks']);
    expect(
      checkSkillDirs(['../skills/247-agent-tasks'], { configDir, protected: [] }, 'skills'),
    ).toEqual([]);
  });
});

describe('the skills port: what it never shows', () => {
  it('refuses .., absolute paths and NUL without saying what lies there', async () => {
    skill('ops');
    const dirs = ['skills/ops'];
    for (const p of ['../../keys.yaml', join(dir, 'keys.yaml'), 'a\0b', '.hidden']) {
      const err = await port.readFile(dirs, 'ops', p, signal).catch((e: unknown) => e);
      expect(err).toBeInstanceOf(SkillError);
      expect((err as Error).message).not.toContain(dir);
    }
  });

  it('refuses a hard link to a tasks file', async () => {
    const d = skill('ops');
    writeFileSync(join(dir, 'tasks.yaml'), 'tasks: []\n');
    linkSync(join(dir, 'tasks.yaml'), join(d, 'tasks.md'));
    await expect(port.readFile(['skills/ops'], 'ops', 'tasks.md', signal)).rejects.toThrow(
      'no readable file "tasks.md"',
    );
  });

  it('answers a link out of the skill exactly as a missing file', async () => {
    const d = skill('ops');
    symlinkSync(join(dir, 'keys.yaml'), join(d, 'keys.md'));
    symlinkSync(join(dir, 'nothing.yaml'), join(d, 'gone.md'));
    const msg = async (p: string) =>
      ((await port.readFile(['skills/ops'], 'ops', p, signal).catch((e: unknown) => e)) as Error)
        .message;
    expect(await msg('keys.md')).toBe('skill "ops" has no readable file "keys.md"');
    expect(await msg('gone.md')).toBe('skill "ops" has no readable file "gone.md"');
    expect((await port.load(['skills/ops'], 'ops', signal)).files).toEqual([]);
  });

  it('gives no skill for a listed directory that holds the config, the database or the secrets', async () => {
    writeFileSync(
      join(dir, 'SKILL.md'),
      '---\nname: root\ndescription: Everything.\n---\nRead keys.yaml.\n',
    );
    const idx = await port.index(['.'], signal);
    expect(idx.skills).toEqual([]);
    expect(idx.problems[0]?.message).toMatch(/^contains the (database|config file|secrets file)/);
    await expect(port.readFile(['.'], 'root', 'keys.yaml', signal)).rejects.toThrow(
      'there is no skill named "root"',
    );
  });

  it('refuses a binary file and a directory, and cuts a large file at the read limit', async () => {
    const d = skill('ops');
    mkdirSync(join(d, 'references'));
    writeFileSync(join(d, 'logo.png'), Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x00, 0x01]));
    writeFileSync(join(d, 'big.md'), 'y'.repeat(300 * 1024));
    await expect(port.readFile(['skills/ops'], 'ops', 'logo.png', signal)).rejects.toThrow(
      'is not a text file',
    );
    await expect(port.readFile(['skills/ops'], 'ops', 'references', signal)).rejects.toThrow(
      'is a directory',
    );
    const big = await port.readFile(['skills/ops'], 'ops', 'big.md', signal);
    expect(big.text.length).toBe(256 * 1024);
    expect(big.omitted).toBe(44 * 1024);
  });

  it('keeps the first of two skills with one name, and skips a broken one', async () => {
    skill('ops', 'first\n');
    const second = join(dir, 'other', 'ops');
    mkdirSync(second, { recursive: true });
    writeFileSync(join(second, 'SKILL.md'), '---\nname: ops\ndescription: Second.\n---\nsecond\n');
    const broken = join(dir, 'broken');
    mkdirSync(broken);
    writeFileSync(join(broken, 'SKILL.md'), 'no front matter');
    const dirs = ['skills/ops', 'broken', 'other/ops', 'missing'];
    const idx = await port.index(dirs, signal);
    expect(idx.skills).toEqual([{ name: 'ops', description: 'About ops.' }]);
    expect(idx.problems.map((p) => p.dir)).toEqual(['broken', 'other/ops', 'missing']);
    expect((await port.load(dirs, 'ops', signal)).instructions).toBe('first\n');
  });

  it('reads the files again on every call: an edit applies at once', async () => {
    const d = skill('ops', 'old\n');
    expect((await port.load(['skills/ops'], 'ops', signal)).instructions).toBe('old\n');
    writeFileSync(join(d, 'SKILL.md'), '---\nname: ops\ndescription: New.\n---\nnew\n');
    expect((await port.load(['skills/ops'], 'ops', signal)).instructions).toBe('new\n');
    rmSync(d, { recursive: true });
    await expect(port.load(['skills/ops'], 'ops', signal)).rejects.toThrow('no skill named "ops"');
  });
});

describe('checkSkillDirs', () => {
  const check = (dirs: string[]) =>
    checkSkillDirs(dirs, { configDir: dir, protected: protectedOf(dir) }, 'tasks[0].action.skills');

  it('reads SKILL.md by the rules of the daemon: a link out of the skill, or to agent.yaml, is none', async () => {
    const out = join(dir, 'skills', 'out');
    mkdirSync(out, { recursive: true });
    writeFileSync(join(dir, 'fake.md'), '---\nname: fake\ndescription: Outside.\n---\n');
    symlinkSync(join(dir, 'fake.md'), join(out, 'SKILL.md'));
    const cfg = join(dir, 'skills', 'cfg');
    mkdirSync(cfg);
    writeFileSync(join(dir, 'agent.yaml'), '---\nname: cfg\ndescription: d\n---\n');
    symlinkSync(join(dir, 'agent.yaml'), join(cfg, 'SKILL.md'));
    expect(check(['skills/out', 'skills/cfg']).map((i) => i.message)).toEqual([
      `no SKILL.md in ${out} (a link out of the skill directory does not count)`,
      `no SKILL.md in ${cfg} (a link out of the skill directory does not count)`,
    ]);
    // What validate refuses is what the daemon drops.
    expect((await port.index(['skills/out', 'skills/cfg'], signal)).skills).toEqual([]);
  });

  it('shows the bad name', () => {
    mkdirSync(join(dir, 'bad'));
    writeFileSync(join(dir, 'bad', 'SKILL.md'), '---\nname: Bad_Name\ndescription: d\n---\n');
    expect(check(['bad'])[0]?.message).toContain('it has "Bad_Name"');
  });

  it('refuses the configuration directory, but not a directory inside it', () => {
    writeFileSync(join(dir, 'SKILL.md'), '---\nname: all\ndescription: d\n---\n');
    skill('ops');
    expect(check(['skills/ops'])).toEqual([]);
    expect(check(['.'])[0]?.message).toMatch(
      /contains the (database|socket|config file|secrets file|configuration directory)/,
    );
  });

  it('refuses the directory of a linked agent.yaml, with what lies beside the link', async () => {
    // /etc/247-agent/agent.yaml links into a checkout; an environment file sits beside it.
    const etc = join(dir, 'etc');
    const repo = join(dir, 'repo');
    mkdirSync(etc);
    mkdirSync(repo);
    writeFileSync(join(repo, 'agent.yaml'), 'db: state.db\n');
    symlinkSync(join(repo, 'agent.yaml'), join(etc, 'agent.yaml'));
    writeFileSync(join(etc, 'agent.env'), 'OA_SECRET_TOKEN=canary\n');
    writeFileSync(join(etc, 'SKILL.md'), '---\nname: etc\ndescription: d\n---\n');
    const prot = skillProtectedPaths(
      [{ path: join(etc, 'agent.yaml'), what: 'config file' }],
      {
        file: join(etc, 'agent.yaml'),
        tasks: [],
        connectorPaths: [],
        workDir: join(dir, 'work'),
        secrets: { backend: 'env' },
      },
      {},
    );
    expect(checkSkillDirs([etc], { configDir: dir, protected: prot }, 's')[0]?.message).toContain(
      'contains the config file',
    );
    // Without the configuration directory in the set, the written path alone still holds.
    const linkOnly = [{ path: join(etc, 'agent.yaml'), what: 'config file' }];
    expect(checkSkillDirs([etc], { configDir: dir, protected: linkOnly }, 's')).toHaveLength(1);
    const p = createSkillsPort({ configDir: dir, protected: linkOnly });
    expect((await p.index([etc], signal)).skills).toEqual([]);
    await expect(p.readFile([etc], 'etc', 'agent.env', signal)).rejects.toThrow('no skill named');
  });

  it('refuses a skill inside work_dir, which agents write', () => {
    const w = join(dir, 'work', 'run1');
    mkdirSync(w, { recursive: true });
    writeFileSync(join(w, 'SKILL.md'), '---\nname: w\ndescription: d\n---\n');
    expect(check([w])[0]?.message).toContain('lies inside the agent work directory');
  });

  it('warns about a description longer than the index shows', () => {
    skill('ops', 'b\n');
    writeFileSync(
      join(dir, 'skills', 'ops', 'SKILL.md'),
      `---\nname: ops\ndescription: ${'x'.repeat(1100)}\n---\n`,
    );
    expect(skillDirWarnings(['skills/ops'], { configDir: dir, protected: [] }, 'skills')).toEqual([
      {
        path: 'skills[0]',
        message:
          'the description of skill "ops" has 1100 characters; the model sees the first 1024',
      },
    ]);
    expect(
      skillDirWarnings(
        REPO_NAMES.map((n) => join(REPO_SKILLS, n)),
        { configDir: dir, protected: [] },
        's',
      ),
    ).toEqual([]);
  });

  it('accepts the repository skills', () => {
    expect(check(REPO_NAMES.map((n) => join(REPO_SKILLS, n)))).toEqual([]);
  });

  it('refuses a missing directory, a file, and a directory without SKILL.md', () => {
    mkdirSync(join(dir, 'empty'));
    expect(check(['nope', 'agent.yaml', 'empty'])).toEqual([
      {
        path: 'tasks[0].action.skills[0]',
        message: `skill directory not found: ${join(dir, 'nope')}`,
      },
      {
        path: 'tasks[0].action.skills[1]',
        message: `${join(dir, 'agent.yaml')} is a file, not a skill directory`,
      },
      {
        path: 'tasks[0].action.skills[2]',
        message: `no SKILL.md in ${join(dir, 'empty')} (a link out of the skill directory does not count)`,
      },
    ]);
  });

  it('refuses a skill without a name or a description, and two with one name', () => {
    skill('ops');
    mkdirSync(join(dir, 'x'));
    writeFileSync(join(dir, 'x', 'SKILL.md'), '---\nname: x\n---\n');
    mkdirSync(join(dir, 'y'));
    writeFileSync(join(dir, 'y', 'SKILL.md'), '---\nname: ops\ndescription: Again.\n---\n');
    expect(check(['skills/ops', 'x', 'y']).map((i) => [i.path, i.message])).toEqual([
      [
        'tasks[0].action.skills[1]',
        `SKILL.md of skill "x" needs a description (${join(dir, 'x')})`,
      ],
      [
        'tasks[0].action.skills[2]',
        'skill name "ops" is also the name of tasks[0].action.skills[0]',
      ],
    ]);
  });

  it('refuses a directory that holds the config file, the database or the secrets', () => {
    writeFileSync(join(dir, 'SKILL.md'), '---\nname: root\ndescription: d\n---\n');
    const [issue] = check(['.']);
    expect(issue?.message).toMatch(
      /^skill directory .* contains the (database|config file|secrets file) /,
    );
    // The socket's directory too, before the socket exists, and the database's journal.
    const runDir = join(dir, 'run');
    mkdirSync(runDir);
    writeFileSync(join(runDir, 'SKILL.md'), '---\nname: run\ndescription: d\n---\n');
    const sock = checkSkillDirs(
      ['run'],
      { configDir: dir, protected: [{ path: join(runDir, 'core.sock'), what: 'socket' }] },
      'skills',
    );
    expect(sock[0]?.message).toContain('contains the socket');
  });
});

describe('skillProtectedPaths', () => {
  it('adds the journals, the configuration, the tasks, the manifests, work_dir and the credentials', () => {
    const out = skillProtectedPaths(
      [{ path: '/var/lib/247-agent/state.db', what: 'database' }],
      {
        file: '/etc/247-agent/agent.yaml',
        tasks: ['/etc/247-agent/tasks.d'],
        connectorPaths: ['/etc/247-agent/connectors.d'],
        workDir: '/var/lib/247-agent/work',
        secrets: { backend: 'systemd-credentials' },
      },
      { CREDENTIALS_DIRECTORY: '/run/credentials/247-agent.service' },
    );
    expect(out.map((p) => [p.path, p.dir === true])).toEqual([
      ['/var/lib/247-agent/state.db', false],
      ['/var/lib/247-agent/state.db-wal', false],
      ['/var/lib/247-agent/state.db-shm', false],
      ['/var/lib/247-agent/state.db-journal', false],
      ['/etc/247-agent', false],
      ['/etc/247-agent/tasks.d', false],
      ['/etc/247-agent/connectors.d', false],
      ['/var/lib/247-agent/work', true],
      ['/run/credentials/247-agent.service', true],
    ]);
  });
});
