import { z } from 'zod';

import { AgentAction } from '../actions/agent.js';
import { ChatAction } from '../actions/chat.js';
import { CHAT_TOOL_NAMES } from '../actions/chat-tool-names.js';
import { NOTES_PREFIX } from '../store/chat-notes.js';
import { ConnectorAction } from '../actions/connector.js';
import { DecideAction } from '../actions/decide.js';
import { LlmAction } from '../actions/llm.js';
import { SequenceAction } from '../actions/sequence.js';
import { ShellAction } from '../actions/shell.js';
import { WaitAction } from '../actions/wait.js';
import { compileTypePattern } from '../expr/glob.js';
import { collectTemplateRefs } from '../expr/template.js';
import { Budget } from '../llm/config.js';
import { aliasConflict, normaliseTask, typePath } from './aliases.js';
import { DisplayName, nameClashes } from './display-name.js';
import { timerDuration } from './duration.js';
import { ManualParams } from './params.js';
import {
  validateCron,
  validateEventType,
  validateJmespath,
  validateTemplate,
  validateTimezone,
  validateTypePattern,
} from './validators.js';

const NAME = /^[a-z][a-z0-9_]*$/;
const OWN_LIFECYCLE = /^task\.([a-z][a-z0-9_]*)\.(succeeded|failed|cancelled)$/;
const STATE_KEY = /^[a-z0-9_-]+\.[a-z0-9_-]+$/;
/** The longest task `description`. */
export const DESCRIPTION_CHARS = 500;

export const CronTrigger = z
  .strictObject({
    kind: z.literal('cron'),
    schedule: z.string().min(1),
    /** `skip` (default): no new run while one for this task is queued, running or waiting. */
    overlap: z.enum(['skip', 'allow']).default('skip'),
    /** Ticks missed while the daemon was down: `skip` (default) or `run_once` at startup. */
    missed: z.enum(['skip', 'run_once']).default('skip'),
    tz: z.string().optional(),
  })
  .superRefine((t, ctx) => {
    const tzError = validateTimezone(t.tz);
    if (tzError !== null) {
      ctx.addIssue({ code: 'custom', path: ['tz'], message: tzError });
      return;
    }
    const cronError = validateCron(t.schedule, t.tz);
    if (cronError !== null) {
      ctx.addIssue({ code: 'custom', path: ['schedule'], message: cronError });
    }
  });

export const EventTrigger = z
  .strictObject({
    kind: z.literal('event'),
    /** One event type pattern, or a list of them (any one matches); `type_any` is an older name. */
    type: z.union([z.string(), z.array(z.string()).min(1)]).optional(),
    /** JMESPath evaluated against the whole event (`payload.from == '…'`). */
    filter: z.string().optional(),
  })
  .superRefine((t, ctx) => {
    if (t.type === undefined) {
      ctx.addIssue({
        code: 'custom',
        path: ['type'],
        message: '"type" is required: an event type pattern, or a list of them',
      });
    } else if (typeof t.type === 'string') {
      const err = validateTypePattern(t.type);
      if (err !== null) {
        ctx.addIssue({ code: 'custom', path: ['type'], message: err });
      }
    } else {
      t.type.forEach((p, i) => {
        const err = validateTypePattern(p);
        if (err !== null) {
          ctx.addIssue({ code: 'custom', path: ['type', i], message: err });
        }
      });
    }
    if (t.filter !== undefined) {
      const err = validateJmespath(t.filter);
      if (err !== null) {
        ctx.addIssue({ code: 'custom', path: ['filter'], message: `invalid JMESPath: ${err}` });
      }
    }
  })
  // One shape for the rest of the core: the list of patterns. A list parses unchanged.
  .transform(({ type, ...t }) => ({
    ...t,
    type: typeof type === 'string' ? [type] : (type ?? []),
  }));

/** No automatic trigger. The task can still be started with `oa run <task>`. */
export const ManualTrigger = z.strictObject({
  kind: z.literal('manual'),
  /** The inputs `oa run` must supply as `event.payload.<name>`; checked before the run is queued. */
  params: ManualParams.optional(),
});

export const Trigger = z.discriminatedUnion('kind', [CronTrigger, EventTrigger, ManualTrigger]);

/** Each action kind is validated by the schema its runner exports. */
export const Action = z.discriminatedUnion('kind', [
  ShellAction,
  ConnectorAction,
  WaitAction,
  SequenceAction,
  LlmAction,
  DecideAction,
  AgentAction,
  ChatAction,
]);

/** docs/internal/actions.md: one domain event (or one per `each` item) after a successful run. */
export const EmitRule = z
  .strictObject({
    type: z.string().min(1),
    /** JMESPath over `{event, result, state, env, run}`; a falsy value skips the rule. */
    when: z.string().min(1).optional(),
    /** A whole `${…}` template that renders to an array; one event per `item`. */
    each: z.string().min(1).optional(),
    dedup_key: z.string().min(1).optional(),
    payload: z.unknown().optional(),
  })
  .superRefine((r, ctx) => {
    const typeErr = validateEventType(r.type);
    if (typeErr !== null) {
      ctx.addIssue({ code: 'custom', path: ['type'], message: typeErr });
    }
    if (r.when !== undefined) {
      const err = validateJmespath(r.when);
      if (err !== null) {
        ctx.addIssue({ code: 'custom', path: ['when'], message: `invalid JMESPath: ${err}` });
      }
    }
    if (r.each !== undefined) {
      const err = validateTemplate(r.each);
      if (err !== null) {
        ctx.addIssue({ code: 'custom', path: ['each'], message: err });
      } else if (!/^\s*\$\{[\s\S]*\}\s*$/.test(r.each)) {
        ctx.addIssue({
          code: 'custom',
          path: ['each'],
          message: 'each must be a single ${…} template that renders to an array',
        });
      }
    }
  });

/** docs/internal/architecture.md. Retries are attempts of the same run; `task.<name>.failed` fires after the last. */
export const Retry = z.strictObject({
  attempts: z.number().int().min(1).max(100).default(1),
  backoff: z.enum(['fixed', 'exponential']).default('exponential'),
  base: timerDuration({ hint: 'durations look like 30s, 15m, 24h', zero: true }).default('30s'),
  max: timerDuration({ hint: 'durations look like 30s, 15m, 24h', zero: true }).default('1h'),
});

export type RetryConfig = z.infer<typeof Retry>;

/** Adds issues for templates that reference `secrets` or do not compile. */
function checkTemplates(
  value: unknown,
  path: (string | number)[],
  ctx: z.RefinementCtx,
  opts: { secrets: boolean },
): void {
  const refs = collectTemplateRefs(value);
  for (const e of refs.errors) {
    ctx.addIssue({ code: 'custom', path, message: `${e.message} (in "${e.template}")` });
  }
  for (const t of refs.wholeSecrets) {
    ctx.addIssue({
      code: 'custom',
      path,
      message: `reference secrets by name (secrets.<name>), not as a whole (in "${t}")`,
    });
  }
  if (!opts.secrets && refs.roots.has('secrets')) {
    ctx.addIssue({
      code: 'custom',
      path,
      message: 'secrets cannot be used here: they would be written to the store or an event',
    });
  }
}

const TaskShape = z.strictObject({
  name: z.string().regex(NAME, 'task names are [a-z][a-z0-9_]*'),
  /** What people call the task (`config/display-name.ts`); the `name` stays its id everywhere else. */
  display_name: DisplayName.optional(),
  /** What the task does, in a sentence or two: shown by `oa tasks ls`, the API and `list_tasks`. */
  description: z.string().trim().min(1).max(DESCRIPTION_CHARS).optional(),
  trigger: Trigger,
  action: Action,
  concurrency: z.number().int().positive().default(1),
  /** Wall-clock limit per attempt of active work; time spent `waiting` does not count. */
  timeout: timerDuration({ hint: 'durations look like 30s, 15m, 24h', zero: false }).optional(),
  /** Overrides `defaults.retry` from agent.yaml. */
  retry: Retry.optional(),
  /**
   * The run's cap: binds every model call of every step, checked against the run's total.
   * An action's or a step's own `budget.max_usd` binds only its own calls; where both
   * bind, the smaller applies (docs/internal/model-actions.md, Run budgets).
   */
  budget: Budget.optional(),
  /** Not a policy: rejected below with a pointer to `task.<name>.failed`. */
  on_failure: z.unknown().optional(),
  emit: z.array(EmitRule).optional(),
  /** `<namespace>.<key>: <value or template>`, applied after a successful run. */
  state_updates: z.record(z.string(), z.unknown()).optional(),
  /**
   * `false`: no event whose chain began in chat starts a run of the task or ends one of
   * its waits, however many hops away (`bus/origin.ts`). `true` is the default.
   */
  chat: z.boolean().optional(),
});

/**
 * A task as written: older field names (`config/aliases.ts`) are moved to their new names
 * first, and both names in one place is an issue at the older one.
 */
const TaskInput = z.preprocess((raw, ctx) => {
  const { value, conflicts } = normaliseTask(raw);
  for (const c of conflicts) {
    ctx.addIssue({ code: 'custom', path: c.path, message: aliasConflict(c) });
  }
  return value;
}, TaskShape);

export const Task = TaskInput.superRefine((task, ctx) => {
  if (task.on_failure !== undefined) {
    ctx.addIssue({
      code: 'custom',
      path: ['on_failure'],
      message: `on_failure is not supported: trigger another task on the "task.${task.name}.failed" event instead`,
    });
  }
  checkTemplates(task.action, ['action'], ctx, { secrets: true });
  task.emit?.forEach((rule, i) => {
    checkTemplates(
      { each: rule.each, dedup_key: rule.dedup_key, payload: rule.payload },
      ['emit', i],
      ctx,
      { secrets: false },
    );
  });
  if (task.state_updates !== undefined) {
    for (const key of Object.keys(task.state_updates)) {
      if (!STATE_KEY.test(key)) {
        ctx.addIssue({
          code: 'custom',
          path: ['state_updates', key],
          message: 'state keys are <namespace>.<key>, each [a-z0-9_-]+',
        });
      } else if (key.startsWith(NOTES_PREFIX)) {
        ctx.addIssue({
          code: 'custom',
          path: ['state_updates', key],
          message: `"${NOTES_PREFIX}*" holds a chat's notes, which only its assistant writes`,
        });
      }
    }
    checkTemplates(task.state_updates, ['state_updates'], ctx, { secrets: false });
  }
  if (task.action.kind === 'chat') {
    checkChatTask(task, ctx);
  }
  if (task.trigger.kind !== 'event') {
    return;
  }
  const types = patternsOf(task.trigger.type);
  types.forEach((p, i) => {
    const m = OWN_LIFECYCLE.exec(p);
    if (m?.[1] === task.name) {
      ctx.addIssue({
        code: 'custom',
        path: ['trigger', ...typePath(types, i)],
        message: `a task never triggers on its own "${p}" event`,
      });
    }
  });
});

/**
 * The trigger's patterns while the task is refined: a refinement also runs when the trigger
 * itself had issues, before its `transform` made `type` a list.
 */
function patternsOf(type: unknown): readonly string[] {
  if (typeof type === 'string') {
    return [type];
  }
  return Array.isArray(type) ? type.filter((p): p is string => typeof p === 'string') : [];
}

/**
 * A `chat` task (docs/internal/chat-action.md): a person's `chat.message` opens a turn, one
 * turn at a time, and a crash mid-turn needs a second attempt to finish it.
 */
function checkChatTask(task: z.infer<typeof TaskShape>, ctx: z.RefinementCtx): void {
  const action = task.action;
  if (action.kind === 'chat' && action.tools !== undefined) {
    const known = CHAT_TOOL_NAMES;
    action.tools.forEach((name, i) => {
      if (!known.includes(name)) {
        ctx.addIssue({
          code: 'custom',
          path: ['action', 'tools', i],
          message: `unknown tool "${name}": the tools are ${known.join(', ')}`,
        });
      }
    });
  }
  if (task.concurrency !== 1) {
    ctx.addIssue({
      code: 'custom',
      path: ['concurrency'],
      message: 'a chat task runs one turn at a time: concurrency must be 1',
    });
  }
  if (task.retry !== undefined && task.retry.attempts < 2) {
    ctx.addIssue({
      code: 'custom',
      path: ['retry', 'attempts'],
      message:
        'a chat task needs retry.attempts of at least 2, so a turn a restart cut short is finished',
    });
  }
  const t = task.trigger;
  if (t.kind !== 'event') {
    ctx.addIssue({
      code: 'custom',
      path: ['trigger', 'kind'],
      message: 'a chat task is started by chat.message and other events: use trigger kind event',
    });
    return;
  }
  const types = patternsOf(t.type);
  const patterns = types.map((p, i) => ({ p, path: ['trigger', ...typePath(types, i)] }));
  // A person's `chat.message` opens a user turn, any other event an event turn. The chat
  // events the conversation reads as context never open one: `chat.sent` would start a turn
  // on every reply the task posts, `chat.reply` would start one on a person's answer to a
  // task's question, which is not addressed to the assistant.
  for (const { p, path } of patterns) {
    if (validateTypePattern(p) !== null || p === 'chat.message') {
      continue;
    }
    const matches = compileTypePattern(p);
    if (matches('chat.sent')) {
      ctx.addIssue({
        code: 'custom',
        path,
        message: `"${p}" matches chat.sent: every reply the chat task posts would start it again; name chat.message instead`,
      });
    } else if (matches('chat.reply')) {
      ctx.addIssue({
        code: 'custom',
        path,
        message: `"${p}" matches chat.reply: an answer to a task's question is part of the conversation as context and opens no turn; name chat.message instead`,
      });
    }
  }
}

/**
 * What people call an event type. Kept beside the tasks, not on an `emit` rule: a connector,
 * a chat or `oa emit` publishes types no rule names.
 */
export const EventName = z.strictObject({
  type: z.string().superRefine((type, ctx) => {
    const err = validateEventType(type);
    if (err !== null) {
      ctx.addIssue({ code: 'custom', message: err });
    }
  }),
  display_name: DisplayName,
});

const TasksFileShape = z.strictObject({
  tasks: z.array(Task).min(1),
  events: z.array(EventName).optional(),
});

export const TasksFile = TasksFileShape.superRefine((f, ctx) => {
  const seen = new Map<string, number>();
  const clashes = nameClashes();
  f.tasks.forEach((t, i) => {
    const first = seen.get(t.name);
    if (first !== undefined) {
      ctx.addIssue({
        code: 'custom',
        path: ['tasks', i, 'name'],
        message: `duplicate task name "${t.name}" (first defined at tasks[${String(first)}])`,
      });
    } else {
      seen.set(t.name, i);
      for (const { field, message } of clashes(t)) {
        ctx.addIssue({ code: 'custom', path: ['tasks', i, field], message });
      }
    }
  });
  const types = new Set<string>();
  f.events?.forEach(({ type }, i) => {
    if (types.has(type)) {
      ctx.addIssue({
        code: 'custom',
        path: ['events', i, 'type'],
        message: `event type "${type}" is named twice`,
      });
    }
    types.add(type);
  });
});

export type CronTriggerConfig = z.infer<typeof CronTrigger>;
export type EventTriggerConfig = z.infer<typeof EventTrigger>;
export type ManualTriggerConfig = z.infer<typeof ManualTrigger>;
export type TriggerConfig = z.infer<typeof Trigger>;
export type EmitRuleConfig = z.infer<typeof EmitRule>;
export type EventNameConfig = z.infer<typeof EventName>;
export type TaskConfig = z.infer<typeof Task>;
export type TasksFileConfig = z.infer<typeof TasksFile>;
