/**
 * The floor of `oa diff`, as a property: in a tree that uses every action kind and every
 * manifest field (docs/examples plus `test/fixtures/compare-coverage`), each leaf is changed
 * on its own, and the comparison must show the new value, or `***` with the leaf's name.
 * The leaves come from the tree, so a field the tree gains is covered at once; a second
 * test fails when the schema has a field the tree does not use.
 */
import { cpSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';

import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { isScalar, isSeq, parse, parseDocument } from 'yaml';

import { TOOL_KINDS } from '../connectors/acp-types.js';
import { escapeText } from '../text-escape.js';

import { compareConfigTrees } from './compare.js';
import { loadConfigTree, type ConfigTree } from './compare-tree.js';
import { ConnectorManifest } from './connector.js';
import { Task } from './schema.js';

const here = dirname(fileURLToPath(import.meta.url));
const repo = join(here, '../../../..');
const EXAMPLES = join(repo, 'docs/examples');
const COVERAGE = join(repo, 'packages/core/test/fixtures/compare-coverage');
const TASK_FILES = ['website-updates.yaml', 'decide-triage.yaml', 'coverage.yaml'];

/** Schema fields no valid tree can use: `on_failure` is refused with a hint. */
const SCHEMA_EXEMPT = new Set(['on_failure']);

/**
 * Leaves no other value of which loads: a name another part refers to, an action's `kind`,
 * a path to a file that must exist. Each `file:path` the test cannot change must match one.
 */
const UNCHANGEABLE: readonly RegExp[] = [
  // A kind or a type: another one needs other fields.
  /\.kind$/,
  /^connectors\.d\/[^:]+:(name|transport|builtin|managed_by)$/,
  /^agent\.yaml:(secrets\.backend|providers\.[a-z]+\.type)$/,
  /:tasks\[\d+\]\.action\.questions\.[a-z_]+\.type$/,
  /:tasks\[\d+\]\.action\.output_schema\.type$/,
  // Names other parts refer to: a connector, a provider, an op, a file, a task.
  /:tasks\[\d+\]\.(action\.)?(steps\[\d+\]\.)?(connector|provider|op|system_file)$/,
  // An `output_schema` given as a path; the leaves of an inline one change freely.
  /:tasks\[\d+\]\.action\.(steps\[\d+\]\.)?output_schema$/,
  /:tasks\[\d+\]\.action\.(skills|tasks|report_to)\[\d+\]$/,
  /:tasks\[\d+\]\.action\.mcp_servers\[\d+\](\.connector|\.ops\[\d+\])?$/,
  /^coverage\.yaml:tasks\[1\]\.name$/,
  // What makes it a chat, which a `report_to` needs.
  /^connectors\.d\/chat-slack\.yaml:emits\[0\]$/,
  /^connectors\.d\/[^:]+:(ops\[\d+\]|config\.(connector|op))$/,
  /^agent\.yaml:(tasks(\[\d+\])?|connectors|defaults\.(llm|decide)\.provider|defaults\.agent\.connector)$/,
  // Every tool kind is in the list already.
  /:tasks\[5\]\.action\.tools\[\d+\]$/,
  // A sandbox without bwrap takes no binds.
  /^connectors\.d\/[^:]+:sandbox\.backend$/,
  // The parameter's type, enum and default must fit one another.
  /^coverage\.yaml:tasks\[1\]\.trigger\.params\.dir\.(type|enum\[1\])$/,
];

let base: string;
let baseTree: ConfigTree;
const dirs: string[] = [];

function copyBase(): string {
  const dir = mkdtempSync(join(tmpdir(), 'oa-leaves-'));
  dirs.push(dir);
  cpSync(EXAMPLES, dir, { recursive: true });
  cpSync(COVERAGE, dir, { recursive: true });
  const agent = join(dir, 'agent.yaml');
  writeFileSync(
    agent,
    readFileSync(agent, 'utf8').replace(/^tasks: .*$/m, `tasks: [${TASK_FILES.join(', ')}]`),
  );
  return dir;
}

function load(dir: string): ConfigTree {
  const r = loadConfigTree(dir);
  if (!r.ok) {
    throw new Error(r.lines.join('\n'));
  }
  return r.tree;
}

/** The files whose leaves are changed, relative to the tree. */
function files(dir: string): string[] {
  return [
    'agent.yaml',
    ...TASK_FILES,
    ...readdirSync(join(dir, 'connectors.d'))
      .filter((f) => f.endsWith('.yaml'))
      .map((f) => `connectors.d/${f}`),
  ];
}

interface YamlLeaf {
  file: string;
  path: (string | number)[];
  value: string | number | boolean;
}

function leavesOf(v: unknown, file: string, path: (string | number)[], out: YamlLeaf[]): void {
  if (Array.isArray(v)) {
    v.forEach((x, i) => {
      leavesOf(x, file, [...path, i], out);
    });
  } else if (v !== null && typeof v === 'object') {
    for (const [k, x] of Object.entries(v)) {
      leavesOf(x, file, [...path, k], out);
    }
  } else if (typeof v === 'string' || typeof v === 'number' || typeof v === 'boolean') {
    out.push({ file, path, value: v });
  }
}

const label = (l: YamlLeaf): string =>
  `${l.file}:${l.path
    .map((s) => (typeof s === 'number' ? `[${String(s)}]` : `.${s}`))
    .join('')
    .replace(/^\./, '')}`;

/** Values that may replace one, most likely to stay valid first. */
const ALTERNATES: Readonly<Record<string, readonly string[]>> = {
  'claude-haiku-4-5': ['claude-sonnet-5'],
  'claude-sonnet-5': ['claude-opus-5'],
  'claude-opus-5': ['claude-sonnet-5'],
  'Europe/Prague': ['Europe/Berlin'],
  srv: ['var'],
  fail: ['succeed'],
  succeed: ['fail'],
  allow: ['skip'],
  bwrap: ['none'],
  none: ['bwrap'],
  info: ['debug'],
  skip: ['run_once', 'allow', 'emit'],
  run_once: ['skip'],
  exponential: ['fixed'],
  fixed: ['exponential'],
  judge: ['sandboxed'],
  sandboxed: ['judge'],
  core: ['systemd'],
  string: ['integer'],
  integer: ['string'],
  low: ['high'],
  high: ['low'],
  medium: ['low'],
};

function candidates(v: string | number | boolean): (string | number | boolean)[] {
  if (typeof v === 'boolean') {
    return [!v];
  }
  if (typeof v === 'number') {
    return [v + 7919, v + 1, v * 2 + 3, v - 1, v / 2].filter((x) => x !== v);
  }
  const out: string[] = [...(ALTERNATES[v] ?? [])];
  if ((TOOL_KINDS as readonly string[]).includes(v)) {
    out.push(...TOOL_KINDS.filter((k) => k !== v));
  }
  const template = /^\$\{(.+)\}$/.exec(v);
  if (template !== null) {
    out.push(`\${${template[1] ?? ''}_zq}`);
  }
  if (/^([\d*/,-]+\s+){4}[\d*/,-]+$/.test(v)) {
    // A cron schedule: the first number one more.
    out.push(v.replace(/\d+/, (n) => String((Number(n) % 50) + 1)));
  }
  if (v.startsWith('/') && v.lastIndexOf('/') > 0) {
    out.push(v.slice(0, v.lastIndexOf('/')), `${v}/zq`);
  }
  const duration = /^(\d+)(ms|s|m|h|d)$/.exec(v);
  if (duration !== null) {
    out.push(`${String(Number(duration[1]) + 7)}${duration[2] ?? ''}`);
  }
  out.push(`${v}zq`, `${v}.zq`, `zq${v}`);
  return out.filter((x) => x !== v);
}

/** Values a fact line states in words rather than as the value. */
const IN_WORDS: Readonly<Record<string, RegExp>> = {
  none: /without a sandbox/,
  judge: /no longer lets the agent run commands it does not ask for/,
};

/**
 * Whether the comparison shows `value`, or a mask on a line that names the leaf. Of a long
 * text, the part around where it differs from the old one must show, in one of the ways a
 * line escapes it.
 */
function shows(lines: readonly string[], leaf: YamlLeaf, value: unknown): boolean {
  const key = [...leaf.path].reverse().find((s) => typeof s === 'string') ?? '';
  let wanted = String(value);
  if (typeof value === 'string' && typeof leaf.value === 'string' && value.length > 80) {
    let i = 0;
    while (i < value.length && value[i] === leaf.value[i]) {
      i += 1;
    }
    wanted = value.slice(Math.max(0, i - 20), i + 20);
  }
  const forms = [wanted, escapeText(wanted, false), JSON.stringify(wanted).slice(1, -1)];
  forms.push(escapeText(forms[2] ?? '', false));
  const words = IN_WORDS[String(value)];
  return lines.some(
    (l) =>
      forms.some((f) => l.includes(f)) ||
      (l.includes('***') && l.includes(key)) ||
      words?.test(l) === true,
  );
}

beforeAll(() => {
  base = copyBase();
  baseTree = load(base);
});

afterAll(() => {
  for (const d of dirs) {
    rmSync(d, { recursive: true, force: true });
  }
});

describe('oa diff: every leaf that changes shows', () => {
  it('shows the new value of each leaf of a tree that uses every action kind and manifest field', () => {
    const leaves: YamlLeaf[] = [];
    for (const f of files(base)) {
      leavesOf(parse(readFileSync(join(base, f), 'utf8')), f, [], leaves);
    }
    expect(leaves.length).toBeGreaterThan(200);
    const work = copyBase();
    const unchangeable: string[] = [];
    const hidden: string[] = [];
    for (const leaf of leaves) {
      const file = join(work, leaf.file);
      const original = readFileSync(file, 'utf8');
      let tried = false;
      const parent = leaf.path.slice(0, -1);
      const siblings = parseDocument(original).getIn(parent, false);
      for (const value of candidates(leaf.value)) {
        // A list that holds the value already would not change as a set.
        if (typeof leaf.path.at(-1) === 'number' && isSeq(siblings)) {
          if (siblings.items.some((x) => isScalar(x) && x.value === value)) {
            continue;
          }
        }
        const doc = parseDocument(original);
        doc.setIn(leaf.path, value);
        writeFileSync(file, doc.toString());
        const r = loadConfigTree(work);
        if (!r.ok) {
          continue;
        }
        tried = true;
        const report = compareConfigTrees(baseTree, r.tree);
        const lines = [
          ...report.changes.map((c) => `${c.subject}: ${c.message}`),
          ...report.not_compared.map((x) => `${x.file}: ${x.reason}`),
        ];
        if (!shows(lines, leaf, value)) {
          hidden.push(`${label(leaf)} → ${String(value)}: ${lines.join(' | ') || 'no changes'}`);
        }
        break;
      }
      writeFileSync(file, original);
      if (!tried) {
        unchangeable.push(label(leaf));
      }
    }
    expect(hidden).toEqual([]);
    expect(unchangeable.filter((l) => !UNCHANGEABLE.some((re) => re.test(l)))).toEqual([]);
  }, 600_000);

  it('shows both ends of each long free-text value that changed at both ends', () => {
    const filler = Array.from({ length: 300 }, (_, i) => `plain${String(i)}`).join(' ');
    expect(filler.length).toBeGreaterThan(2000);
    const leaves: YamlLeaf[] = [];
    for (const f of files(base)) {
      leavesOf(parse(readFileSync(join(base, f), 'utf8')), f, [], leaves);
    }
    const work = copyBase();
    const hidden: string[] = [];
    let tested = 0;
    for (const leaf of leaves.filter((l) => typeof l.value === 'string')) {
      const file = join(work, leaf.file);
      const original = readFileSync(file, 'utf8');
      const put = (value: string): ConfigTree | undefined => {
        const doc = parseDocument(original);
        doc.setIn(leaf.path, value);
        writeFileSync(file, doc.toString());
        try {
          const r = loadConfigTree(work);
          return r.ok ? r.tree : undefined;
        } catch {
          // A few schema checks throw on such a value rather than report it.
          return undefined;
        }
      };
      // Free text is text that still loads with more words in it.
      const before = put(`${String(leaf.value)} ${filler}`);
      const after =
        before === undefined ? undefined : put(`HEADzq ${String(leaf.value)} ${filler} TAILzq`);
      writeFileSync(file, original);
      if (before === undefined || after === undefined) {
        continue;
      }
      tested += 1;
      const report = compareConfigTrees(before, after);
      const lines = [
        ...report.changes.map((c) => `${c.subject}: ${c.message}`),
        ...report.not_compared.map((x) => `${x.file}: ${x.reason}`),
      ];
      const key = [...leaf.path].reverse().find((x) => typeof x === 'string') ?? '';
      const masked = lines.some((l) => l.includes('***') && l.includes(key));
      const all = lines.join('\n');
      if (!masked && !(all.includes('HEADzq') && all.includes('TAILzq'))) {
        hidden.push(`${label(leaf)}: ${all || 'no changes'}`);
      }
    }
    expect(hidden).toEqual([]);
    expect(tested).toBeGreaterThan(40);
  }, 600_000);

  it('uses every field of the task and manifest schemas in that tree', () => {
    const schemaFields = (t: unknown): Set<string> => {
      const out = new Set<string>();
      const seen = new Set<unknown>();
      const walk = (s: unknown, path: string): void => {
        const def = (s as { _zod?: { def?: Record<string, unknown> } } | undefined)?._zod?.def;
        if (def === undefined) {
          return;
        }
        switch (def.type) {
          case 'object':
            for (const [k, v] of Object.entries(def.shape as Record<string, unknown>)) {
              const p = path === '' ? k : `${path}.${k}`;
              out.add(p);
              walk(v, p);
            }
            break;
          case 'optional':
          case 'nullable':
          case 'default':
          case 'prefault':
          case 'readonly':
          case 'catch':
          case 'nonoptional':
            walk(def.innerType, path);
            break;
          case 'pipe':
            walk(def.in, path);
            walk(def.out, path);
            break;
          case 'union':
            for (const o of def.options as unknown[]) {
              walk(o, path);
            }
            break;
          case 'intersection':
            walk(def.left, path);
            walk(def.right, path);
            break;
          case 'array':
            walk(def.element, `${path}[]`);
            break;
          case 'record':
            walk(def.valueType, `${path}.*`);
            break;
          case 'lazy':
            if (!seen.has(s)) {
              seen.add(s);
              walk((def.getter as () => unknown)(), path);
            }
            break;
          default:
            break;
        }
      };
      walk(t, '');
      return out;
    };
    const used = (values: unknown[]): Set<string> => {
      const out = new Set<string>();
      const walk = (v: unknown, path: string): void => {
        if (Array.isArray(v)) {
          v.forEach((x) => {
            walk(x, `${path}[]`);
          });
        } else if (v !== null && typeof v === 'object') {
          for (const [k, x] of Object.entries(v)) {
            const p = path === '' ? k : `${path}.${k}`;
            // A step of a sequence has the fields of an action.
            out.add(p.replace(/(action)(\.steps\[\])+/g, '$1'));
            walk(x, p);
          }
        }
      };
      values.forEach((v) => {
        walk(v, '');
      });
      return out;
    };
    const missing = (fields: Set<string>, tree: Set<string>): string[] =>
      [...fields].filter((f) => {
        if (SCHEMA_EXEMPT.has(f) || f.startsWith('action.steps[]')) {
          return false;
        }
        const re = new RegExp(
          `^${f.replace(/[.[\]]/g, (c) => `\\${c}`).replace(/\\\.\*/g, '\\.[^.\\[]+')}$`,
        );
        return ![...tree].some((p) => re.test(p));
      });
    const tasks = TASK_FILES.flatMap(
      (f) => (parse(readFileSync(join(base, f), 'utf8')) as { tasks: unknown[] }).tasks,
    );
    const manifests = readdirSync(join(base, 'connectors.d'))
      .filter((f) => f.endsWith('.yaml'))
      .map((f) => parse(readFileSync(join(base, 'connectors.d', f), 'utf8')) as unknown);
    expect(missing(schemaFields(Task), used(tasks))).toEqual([]);
    expect(missing(schemaFields(ConnectorManifest), used(manifests))).toEqual([]);
  });
});
