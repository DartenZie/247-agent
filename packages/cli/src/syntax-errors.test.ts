/**
 * A file named by mistake may be a secrets file: no command quotes a file it cannot parse
 * (#341). Each test puts a canary in a broken file and searches the whole output for it.
 */
import { chmodSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { afterEach, beforeEach, describe, expect, it } from 'vitest';

import { main } from './cli.js';
import type { Io } from './io.js';

const CANARY = 'canary-value-123';
/** The issue's file: one line that is not valid YAML. */
const KEYS = `api_key: ${CANARY}: [oops\n`;
/** The same mistake in JSON. */
const KEYS_JSON = `{"api_key": ${CANARY}}\n`;
const TASKS =
  'tasks:\n  - name: t\n    trigger: { kind: manual }\n    action: { kind: shell, cmd: ["true"] }\n';

let dir: string;
let out: string[];
let err: string[];
let stdin = '';
const io: Io = {
  out: (l) => out.push(l),
  err: (l) => err.push(l),
  readStdin: () => Promise.resolve(stdin),
};

function file(name: string, text: string): string {
  const path = join(dir, name);
  writeFileSync(path, text);
  return path;
}

const printed = (): string => [...out, ...err].join('\n');

beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), 'oa-syntax-'));
  out = [];
  err = [];
  stdin = '';
  chmodSync(file('keys.yaml', KEYS), 0o600);
});

afterEach(() => {
  rmSync(dir, { recursive: true, force: true });
});

describe('oa validate on a file that is not valid YAML (#341)', () => {
  it("names the file, line and column of the issue's tasks path, never its content", async () => {
    const agent = file(
      'agent.yaml',
      'db: x.db\nsocket: c.sock\ntasks: keys.yaml\nsecrets: { backend: file, path: keys.yaml }\n',
    );
    expect(await main(['validate', agent], io)).toBe(1);
    expect(err).toContainEqual(
      expect.stringMatching(/keys\.yaml: YAML syntax error at line 1, column 10: \S/),
    );
    expect(printed()).not.toContain(CANARY);
  });

  it('says the same for a file named under connectors', async () => {
    const agent = file('agent.yaml', 'db: x.db\nsocket: c.sock\nconnectors: [keys.yaml]\n');
    expect(await main(['validate', agent], io)).toBe(1);
    expect(err).toContainEqual(
      expect.stringMatching(
        /keys\.yaml: cannot read manifest: YAML syntax error at line 1, column 10: /,
      ),
    );
    expect(printed()).not.toContain(CANARY);
  });

  it('says the same for a connectors directory and for the file named itself', async () => {
    mkdirSync(join(dir, 'connectors.d'));
    file('connectors.d/x.yaml', KEYS);
    const agent = file('agent.yaml', 'db: x.db\nsocket: c.sock\nconnectors: connectors.d\n');
    expect(await main(['validate', agent], io)).toBe(1);
    expect(await main(['validate', join(dir, 'keys.yaml')], io)).toBe(1);
    expect(err.filter((l) => l.includes('YAML syntax error at line 1, column 10'))).toHaveLength(2);
    expect(printed()).not.toContain(CANARY);
  });
});

describe('oa diff on a file that is not valid YAML (#341)', () => {
  it('never quotes the broken file of either tree', async () => {
    mkdirSync(join(dir, 'old'));
    mkdirSync(join(dir, 'new'));
    file('old/agent.yaml', 'db: x.db\nsocket: c.sock\n');
    file('old/tasks.yaml', TASKS);
    file('new/agent.yaml', 'db: x.db\nsocket: c.sock\ntasks: keys.yaml\n');
    file('new/keys.yaml', KEYS);
    expect(await main(['diff', join(dir, 'old'), join(dir, 'new')], io)).not.toBe(0);
    expect(printed()).toMatch(/YAML syntax error at line 1, column 10/);
    file('new/agent.yaml', KEYS);
    expect(await main(['diff', join(dir, 'old'), join(dir, 'new')], io)).not.toBe(0);
    expect(printed()).not.toContain(CANARY);
  });
});

describe('oa dry-run, oa emit and oa run on a data file that does not parse (#341)', () => {
  it('names the line and column of a broken event or stub file, never its content', async () => {
    const tasks = file('tasks.yaml', TASKS);
    const keys = join(dir, 'keys.yaml');
    expect(await main(['dry-run', 't', '--tasks', tasks, '--event', keys], io)).toBe(2);
    expect(await main(['dry-run', 't', '--tasks', tasks, '--stubs', keys], io)).toBe(2);
    expect(err.filter((l) => l.includes('YAML syntax error at line 1, column 10'))).toHaveLength(2);
    expect(printed()).not.toContain(CANARY);
  });

  it('names the line and column of a broken JSON payload or event file, never its content', async () => {
    const json = file('keys.json', KEYS_JSON);
    // The file is read before the daemon is asked, so no daemon is needed.
    const socket = ['--socket', join(dir, 'none.sock')];
    expect(await main(['emit', 'a.b', json, ...socket], io)).toBe(2);
    expect(await main(['run', 't', '--payload', json, ...socket], io)).toBe(2);
    expect(await main(['run', 't', '--event', json, ...socket], io)).toBe(2);
    stdin = KEYS_JSON;
    expect(await main(['emit', 'a.b', '-', ...socket], io)).toBe(2);
    expect(err.filter((l) => l.includes('JSON syntax error at line 1, column 13: '))).toHaveLength(
      4,
    );
    expect(printed()).not.toContain(CANARY);
  });
});
