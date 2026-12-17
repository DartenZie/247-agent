/**
 * What `oa diff` says about chat (docs/internal/config.md, "Comparing two configurations"):
 * permissions compared by their effect on the tasks of each tree, computed with the same
 * pure functions the daemon's acting port uses (`actions/chat-allow.ts`). One row of
 * `CHAT_PERMISSIONS` per effect; a field of a `chat` action no row and no setting knows is
 * reported as changed, so a field added later is never left out.
 */
import {
  chatStartVerdict,
  listsTask,
  triggerTypes,
  typePatternsOverlap,
} from '../actions/chat-allow.js';
import { CONFIRM_TIMEOUT, confirmsTask } from '../actions/chat-confirm.js';
import { CHAT_TOOL_NAMES } from '../actions/chat-tool-names.js';
import type { ChangeDraft } from './compare-format.js';
import {
  arrow,
  canonical,
  capLevel,
  quote,
  quoteList,
  quoteLong,
  show,
  showCap,
  showLong,
} from './compare-format.js';
import { maskDeep, maskText } from './compare-mask.js';
import { patternCovers } from './compare-facts.js';
import type { TaskConfig } from './schema.js';
import { taskActions } from './walk.js';

/** One tree as the chat rows see it. */
export interface ChatSide {
  tasks: readonly TaskConfig[];
  byName: ReadonlyMap<string, TaskConfig>;
  /** `defaults.chat` of agent.yaml, what a chat action leaves out falls back to. */
  defaults: Record<string, unknown>;
}

export function chatSide(
  tasks: readonly TaskConfig[],
  defaults: Record<string, unknown> = {},
): ChatSide {
  return { tasks, byName: new Map(tasks.map((t) => [t.name, t])), defaults };
}

type ChatAction = Extract<TaskConfig['action'], { kind: 'chat' }>;

/** The `chat` action of a task, as a plain record, so a field this build does not know is seen. */
function chatAction(
  task: TaskConfig | undefined,
): (ChatAction & Record<string, unknown>) | undefined {
  return task?.action.kind === 'chat' ? task.action : undefined;
}

/** The tasks `run_task` may start, by `chatStartVerdict` over the tree (a pause is not configuration). */
export function startable(action: ChatAction | undefined, side: ChatSide): string[] {
  if (action === undefined) {
    return [];
  }
  const allow = [action.tasks ?? []];
  return side.tasks
    .filter(
      (t) =>
        chatStartVerdict({
          task: t.name,
          allow,
          lookup: (n) => side.byName.get(n),
          paused: () => false,
        }).ok,
    )
    .map((t) => t.name)
    .sort();
}

/** The types a task's runs publish: its `emit` types and its three lifecycle events. */
function produced(task: TaskConfig): string[] {
  return [
    ...(task.emit ?? []).map((r) => r.type),
    `task.${task.name}.succeeded`,
    `task.${task.name}.failed`,
    `task.${task.name}.cancelled`,
  ];
}

/** The `for.type` of every `wait` a task runs. */
function waitTypes(task: TaskConfig): string[] {
  return taskActions(task, 'action').flatMap(({ action }) =>
    action.kind === 'wait' ? [action.for.type] : [],
  );
}

/**
 * What a turn of the chat task can set going beyond `run_task`: every task whose trigger an
 * event of chat origin can match, followed hop by hop through what each such run publishes,
 * and every task whose wait such an event can end (a resumed run publishes with the origin
 * from then on). The seeds are the `events` patterns and the chat task's own `emit` types.
 * A task with `chat: false` and a `chat` task are never reached. A task under `confirm` is
 * not started by an `emit_event` event (the port refuses one that would start it), but is
 * by what a run publishes. Filters are not judged: a task they would turn away still counts.
 */
export function chatReach(chat: TaskConfig, side: ChatSide): { runs: string[]; waits: string[] } {
  const action = chatAction(chat);
  if (action === undefined) {
    return { runs: [], waits: [] };
  }
  // What `emit_event` publishes directly, and what the routing publishes after it.
  const direct = [...(action.events ?? [])];
  const types = [...(chat.emit ?? []).map((r) => r.type)];
  const confirm = [stringList(action.confirm) ?? []];
  const runs = new Set<string>();
  const waits = new Set<string>();
  const done = new Set<string>();
  const publish = (t: TaskConfig): void => {
    if (!done.has(t.name)) {
      done.add(t.name);
      types.push(...produced(t));
    }
  };
  for (const name of startable(action, side)) {
    const t = side.byName.get(name);
    if (t !== undefined) {
      publish(t);
    }
  }
  const candidates = side.tasks.filter((t) => t.chat !== false && t.action.kind !== 'chat');
  for (let grew = true; grew;) {
    grew = false;
    for (const t of candidates) {
      const hits = (patterns: readonly string[], seeds = [...types, ...direct]): boolean =>
        patterns.some((p) => seeds.some((x) => typePatternsOverlap(p, x)));
      const starts = confirmsTask(confirm, t.name)
        ? hits(triggerTypes(t), types)
        : hits(triggerTypes(t));
      if (!runs.has(t.name) && starts) {
        runs.add(t.name);
        publish(t);
        grew = true;
      }
      if (!waits.has(t.name) && hits(waitTypes(t))) {
        waits.add(t.name);
        publish(t);
        grew = true;
      }
    }
  }
  return { runs: [...runs].sort(), waits: [...waits].sort() };
}

/** One side of one chat task, for a row. */
export interface ChatRowSide {
  task: TaskConfig | undefined;
  action: (ChatAction & Record<string, unknown>) | undefined;
  side: ChatSide;
}

/** One effect of a chat task's configuration: the fields it reads and how it compares. */
export interface ChatPermission {
  /** The action fields this row covers; none of them is then reported as unknown. */
  fields: readonly string[];
  compare(o: ChatRowSide, n: ChatRowSide): ChangeDraft[];
}

/** Added items widen, removed ones narrow, each as one change. */
function setChange(
  kind: string,
  oldItems: readonly string[],
  newItems: readonly string[],
  widened: string,
  narrowed: string,
): ChangeDraft[] {
  const added = newItems.filter((x) => !oldItems.includes(x));
  const removed = oldItems.filter((x) => !newItems.includes(x));
  const out: ChangeDraft[] = [];
  if (added.length > 0) {
    out.push({ level: 'widened', kind, message: `${widened} ${quoteList(added)}`, items: added });
  }
  if (removed.length > 0) {
    out.push({
      level: 'narrowed',
      kind,
      message: `${narrowed} ${quoteList(removed)}`,
      items: removed,
    });
  }
  return out;
}

/** Task names a name-pattern list matches in a tree. */
function matched(patterns: readonly string[], side: ChatSide): string[] {
  return side.tasks
    .map((t) => t.name)
    .filter((n) => listsTask(patterns, n))
    .sort();
}

function stringList(v: unknown): string[] | undefined {
  return Array.isArray(v) && v.every((x) => typeof x === 'string') ? v : undefined;
}

/**
 * The chat permissions, one row per effect. A new permission field is one more row; until
 * it has one, a change to it is reported as `chat.field` (not classified).
 */
export const CHAT_PERMISSIONS: readonly ChatPermission[] = [
  {
    fields: ['tasks'],
    compare: (o, n) =>
      setChange(
        'chat.start',
        startable(o.action, o.side),
        startable(n.action, n.side),
        'run_task may now start',
        'run_task no longer starts',
      ),
  },
  {
    fields: ['events'],
    compare: (o, n) => {
      const before = o.action?.events ?? [];
      const after = n.action?.events ?? [];
      const added = after.filter((p) => !before.some((q) => patternCovers(q, p))).sort();
      const removed = before.filter((p) => !after.some((q) => patternCovers(q, p))).sort();
      // The lines show the field when they name every pattern that came or went.
      const named = new Set([...added, ...removed]);
      const whole = [
        ...after.filter((p) => !before.includes(p)),
        ...before.filter((p) => !after.includes(p)),
      ].every((p) => named.has(p));
      const shows = whole ? { shows: ['action.events'] } : {};
      return [
        ...(added.length === 0
          ? []
          : [
              {
                level: 'widened' as const,
                kind: 'chat.emit',
                message: `emit_event may now publish ${quoteList(added)}`,
                items: added,
                ...shows,
              },
            ]),
        ...(removed.length === 0
          ? []
          : [
              {
                level: 'narrowed' as const,
                kind: 'chat.emit',
                message: `emit_event no longer publishes ${quoteList(removed)}`,
                items: removed,
                ...shows,
              },
            ]),
      ];
    },
  },
  {
    // An effect of `tasks`, `events`, the `emit` rules and every other task's triggers and waits.
    fields: [],
    compare: (o, n) => {
      const before = o.task === undefined ? { runs: [], waits: [] } : chatReach(o.task, o.side);
      const after = n.task === undefined ? { runs: [], waits: [] } : chatReach(n.task, n.side);
      return [
        ...setChange(
          'chat.reach',
          before.runs,
          after.runs,
          'events chat causes can now start runs of',
          'events chat causes no longer start runs of',
        ),
        ...setChange(
          'chat.wait',
          before.waits,
          after.waits,
          'events chat causes can now end the waits of',
          'events chat causes no longer end the waits of',
        ),
      ];
    },
  },
  {
    fields: ['inspect'],
    compare: (o, n) =>
      setChange(
        'chat.inspect',
        o.action === undefined ? [] : matched(o.action.inspect ?? ['*'], o.side),
        n.action === undefined ? [] : matched(n.action.inspect ?? ['*'], n.side),
        'the read tools now show',
        'the read tools no longer show',
      ),
  },
  {
    fields: ['tools'],
    compare: (o, n) =>
      setChange(
        'chat.tools',
        o.action === undefined ? [] : [...(o.action.tools ?? CHAT_TOOL_NAMES)].sort(),
        n.action === undefined ? [] : [...(n.action.tools ?? CHAT_TOOL_NAMES)].sort(),
        'the model is now offered',
        'the model is no longer offered',
      ).map((d) => ({ ...d, shows: ['action.tools'] })),
  },
  {
    // A start that needs a person's tap: fewer such tasks is wider.
    fields: ['confirm'],
    compare: (o, n) => {
      const before = o.action?.confirm;
      const after = n.action?.confirm;
      if (canonical(before) === canonical(after)) {
        return [];
      }
      const b = before === undefined ? [] : stringList(before);
      const a = after === undefined ? [] : stringList(after);
      if (b === undefined || a === undefined) {
        return [
          { level: 'changed', kind: 'chat.field', message: 'confirm changed (not classified)' },
        ];
      }
      const startNow = startable(n.action, n.side);
      const startBefore = startable(o.action, o.side);
      const confirmedBefore = matched(b, o.side).filter((t) => startBefore.includes(t));
      const confirmedNow = matched(a, n.side).filter((t) => startNow.includes(t));
      return [
        ...setChange(
          'chat.confirm',
          confirmedNow.filter((t) => startBefore.includes(t)),
          confirmedBefore.filter((t) => startNow.includes(t)),
          'run_task now starts without a confirmation tap',
          'run_task now asks for a confirmation tap before it starts',
        ),
      ];
    },
  },
];

/** A chat action's own value of `path`, else `defaults.chat`'s. */
function effective(r: ChatRowSide, path: readonly string[]): unknown {
  const at = (v: unknown): unknown =>
    path.reduce<unknown>(
      (x, k) =>
        x !== null && typeof x === 'object' ? (x as Record<string, unknown>)[k] : undefined,
      v,
    );
  return at(r.action) ?? at(r.side.defaults);
}

/** A setting compared by its effective value: shown old → new, masked. */
function settingRow(path: readonly string[], cap = false, fallback?: unknown): ChatPermission {
  const name = path.join('.');
  const shows = [`action.${name}`];
  return {
    fields: [path[0] ?? name],
    compare: (o, n) => {
      if (o.action === undefined || n.action === undefined) {
        return [];
      }
      const before = effective(o, path) ?? fallback;
      const after = effective(n, path) ?? fallback;
      if (canonical(before) === canonical(after)) {
        return [];
      }
      return cap
        ? [
            {
              level: capLevel(before, after),
              kind: 'chat.limit',
              message: `${name}: ${showCap(before)} → ${showCap(after)}`,
              shows,
            },
          ]
        : [
            {
              level: 'changed',
              kind: 'chat.setting',
              message: `${name}: ${arrow(show(maskDeep(before)), show(maskDeep(after)))}`,
              shows,
            },
          ];
    },
  };
}

/**
 * The settings of a chat action, compared by their effective value, one row each. `skills`
 * and the content of `system_file` are files a model reads: the task's facts and the file
 * comparison report them. `kind` and `connector` are the action itself.
 */
export const CHAT_SETTINGS: readonly ChatPermission[] = [
  { fields: ['kind', 'connector', 'skills'], compare: () => [] },
  {
    fields: ['system'],
    compare: (o, n) =>
      o.action === undefined ||
      n.action === undefined ||
      canonical(o.action.system) === canonical(n.action.system)
        ? []
        : [
            {
              level: 'changed',
              kind: 'chat.setting',
              needs_reading: true,
              shows: ['action.system'],
              message:
                n.action.system === undefined
                  ? 'system removed: needs reading'
                  : `system ${o.action.system === undefined ? 'set' : 'changed'}: needs reading: ${quoteLong(maskText(n.action.system))}`,
            },
          ],
  },
  settingRow(['system_file']),
  settingRow(['provider']),
  settingRow(['model']),
  settingRow(['effort']),
  settingRow(['max_tokens']),
  settingRow(['debounce']),
  settingRow(['wait']),
  settingRow(['context']),
  settingRow(['messages']),
  settingRow(['max_tool_calls'], true),
  settingRow(['budget', 'max_usd'], true),
  settingRow(['budget', 'daily_usd'], true),
  settingRow(['confirm_timeout'], false, CONFIRM_TIMEOUT),
];

/** What changed about chat for one task name, present in either tree. */
export function compareChatTask(name: string, oldSide: ChatSide, newSide: ChatSide): ChangeDraft[] {
  const o: ChatRowSide = {
    task: oldSide.byName.get(name),
    action: chatAction(oldSide.byName.get(name)),
    side: oldSide,
  };
  const n: ChatRowSide = {
    task: newSide.byName.get(name),
    action: chatAction(newSide.byName.get(name)),
    side: newSide,
  };
  if (o.action === undefined && n.action === undefined) {
    return [];
  }
  const out: ChangeDraft[] = [];
  if (o.action === undefined && n.action !== undefined) {
    out.push({
      level: 'widened',
      kind: 'chat.action',
      message: `chat task added on connector ${quote(n.action.connector)}`,
    });
  } else if (n.action === undefined) {
    out.push({ level: 'narrowed', kind: 'chat.action', message: 'chat task removed' });
  } else if (o.action !== undefined && o.action.connector !== n.action.connector) {
    out.push({
      level: 'changed',
      kind: 'chat.action',
      shows: ['action.connector'],
      message: `the conversation moves from connector ${quote(o.action.connector)} to ${quote(n.action.connector)}`,
    });
  }
  for (const row of [...CHAT_PERMISSIONS, ...CHAT_SETTINGS]) {
    out.push(...row.compare(o, n));
  }
  if (o.action !== undefined && n.action !== undefined) {
    const known = new Set([...CHAT_SETTINGS, ...CHAT_PERMISSIONS].flatMap((r) => r.fields));
    const fields = new Set([...Object.keys(o.action), ...Object.keys(n.action)]);
    for (const field of [...fields].sort()) {
      if (!known.has(field) && canonical(o.action[field]) !== canonical(n.action[field])) {
        out.push({
          level: 'changed',
          kind: 'chat.field',
          needs_reading: true,
          shows: [`action.${field}`],
          message: `${quote(field)} changed (not classified), needs reading: ${arrow(showLong(maskDeep(o.action[field])), showLong(maskDeep(n.action[field])))}`,
        });
      }
    }
  }
  return out;
}

/** `chat: false` added or removed on a task in both trees. */
export function compareVeto(o: TaskConfig, n: TaskConfig): ChangeDraft[] {
  if (o.chat === false && n.chat !== false) {
    return [
      {
        level: 'widened',
        kind: 'chat.veto',
        shows: ['chat'],
        message: `chat: false → ${n.chat === undefined ? 'unset' : String(n.chat)}: events whose chain began in chat may now start it and end its waits`,
      },
    ];
  }
  if (o.chat !== false && n.chat === false) {
    return [
      {
        level: 'narrowed',
        kind: 'chat.veto',
        shows: ['chat'],
        message: `chat: ${o.chat === undefined ? 'unset' : String(o.chat)} → false`,
      },
    ];
  }
  return [];
}
