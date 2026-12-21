import { z } from 'zod';

import { currentAction } from '../config/aliases.js';
import { validateJmespath } from '../config/validators.js';
import { evaluateExpr } from '../expr/template.js';
import { isJmesTruthy } from '../expr/jmespath.js';
import type { JsonValue } from '../store/types.js';
import { AgentAction, runAgent } from './agent.js';
import { ConnectorAction, runConnector } from './connector.js';
import { DecideAction, runDecide } from './decide.js';
import { LlmAction, runLlm } from './llm.js';
import { runShell, ShellAction } from './shell.js';
import { NonRetryableError, withScope, type ActionContext, type ActionRunner } from './types.js';
import { runWait, WaitAction, waitResult } from './wait.js';

/** JMESPath over the scope (`steps[1].payload.approved`); a falsy value skips the step. */
const WHEN = z.string().min(1).optional();

export const SequenceStep = z
  .discriminatedUnion('kind', [
    ShellAction.extend({ when: WHEN }),
    ConnectorAction.extend({ when: WHEN }),
    WaitAction.extend({ when: WHEN }),
    // Refined schemas cannot `extend`; `safeExtend` keeps their refinements.
    LlmAction.safeExtend({ when: WHEN }),
    DecideAction.safeExtend({ when: WHEN }),
    AgentAction.safeExtend({ when: WHEN }),
  ])
  .superRefine((s, ctx) => {
    if (s.when !== undefined) {
      const err = validateJmespath(s.when);
      if (err !== null) {
        ctx.addIssue({ code: 'custom', path: ['when'], message: `invalid JMESPath: ${err}` });
      }
    }
  });

/**
 * docs/internal/actions.md: a few steps in one run. `steps[i]` in later steps' templates and
 * `when` is the result of step i (`null` when skipped). The run result is `{steps: [...]}`.
 * A `wait` step suspends the whole run; on resume the sequence continues from that step
 * with the earlier results restored. Each finished step is saved as progress, so a retry
 * continues after the last step that finished and never repeats a connector op or a model
 * call. A step that suspends itself (a batched `llm`) gets back what it stored on resume. At
 * most one `agent` step: its workspace, branch and transcript are named after the run.
 */
export const SequenceAction = z
  .strictObject({
    kind: z.literal('sequence'),
    steps: z.array(SequenceStep).min(1),
  })
  .superRefine((a, ctx) => {
    const agents = a.steps.flatMap((s, i) => (s.kind === 'agent' ? [i] : []));
    if (agents.length > 1) {
      ctx.addIssue({
        code: 'custom',
        path: ['steps', agents[1] ?? 0, 'kind'],
        message:
          'a sequence takes at most one agent step (its workspace and transcript belong to the run); split the work into tasks joined by events',
      });
    }
  });

export type SequenceActionConfig = z.infer<typeof SequenceAction>;
export type SequenceStepConfig = z.infer<typeof SequenceStep>;

const STEP_RUNNERS: Record<SequenceStepConfig['kind'], ActionRunner> = {
  shell: runShell,
  connector: runConnector,
  wait: runWait,
  llm: runLlm,
  decide: runDecide,
  agent: runAgent,
};

interface Checkpoint {
  step: number;
  steps: JsonValue[];
  /** What the suspended step itself stored (a batched `llm`'s batch id); absent for a `wait`. */
  data?: JsonValue;
}

function checkpointOf(data: JsonValue, what: string): Checkpoint {
  if (
    data !== null &&
    typeof data === 'object' &&
    !Array.isArray(data) &&
    typeof data.step === 'number' &&
    Array.isArray(data.steps)
  ) {
    return data.data === undefined
      ? { step: data.step, steps: data.steps }
      : { step: data.step, steps: data.steps, data: data.data };
  }
  throw new NonRetryableError(`sequence ${what} data is corrupt`);
}

/** A step as it runs: its `when` already evaluated and removed. */
export type SequenceStepAction = SequenceStepConfig extends infer S
  ? S extends unknown
    ? Omit<S, 'when'>
    : never
  : never;

/** Runs one step of a sequence; `index` is its position in `steps`. */
export type StepRunner = (
  step: SequenceStepAction,
  index: number,
  ctx: ActionContext,
) => Promise<JsonValue>;

const runStepForReal: StepRunner = (step, _index, ctx) => STEP_RUNNERS[step.kind](step, ctx);

export const runSequence: ActionRunner = createSequenceRunner(runStepForReal);

/**
 * A sequence runner whose steps run through `runStep`: the built-in runners for the daemon,
 * stubs for `oa dry-run` (`dry-run.ts`).
 */
export function createSequenceRunner(runStep: StepRunner): ActionRunner {
  return (action, ctx) => sequence(action, ctx, runStep);
}

async function sequence(
  action: unknown,
  ctx: ActionContext,
  runStep: StepRunner,
): Promise<JsonValue> {
  // A run pinned by an older build may hold older field names in its steps.
  const cfg = SequenceAction.parse(currentAction(action));
  let start = 0;
  let results: JsonValue[] = [];
  let resume = ctx.resume;
  const waited = resume === undefined ? undefined : checkpointOf(resume.resume, 'resume');
  const saved = ctx.progress === undefined ? undefined : checkpointOf(ctx.progress, 'progress');
  // Progress past the wait means an earlier attempt already took the wait's outcome.
  const cp =
    saved !== undefined && (waited === undefined || saved.step > waited.step) ? saved : waited;
  if (cp !== undefined) {
    if (cp === saved) {
      resume = undefined;
    }
    start = cp.step;
    // Attempts share `ctx.resume` and `ctx.progress`; a copy keeps this one's steps out.
    results = [...cp.steps];
  }
  for (let i = start; i < cfg.steps.length; i++) {
    const step = cfg.steps[i];
    if (step === undefined) {
      break;
    }
    const index = i;
    const stepCtx: ActionContext = {
      ...withScope(ctx, { steps: results }),
      log: ctx.log.child({ step: index, step_kind: step.kind }),
      suspend: (spec, data) =>
        ctx.suspend(spec, {
          step: index,
          steps: results,
          ...(step.kind === 'wait' ? {} : { data }),
        }),
      // The step gets back what it stored, not the checkpoint around it.
      resume:
        resume !== undefined && waited !== undefined && i === start
          ? { ...resume, resume: waited.data ?? null }
          : undefined,
      // The sequence owns the run's progress; a step must not overwrite it.
      saveProgress: () => undefined,
      progress: undefined,
    };
    // A resumed wait already passed its `when` before it suspended.
    if (stepCtx.resume === undefined && step.when !== undefined) {
      if (!isJmesTruthy(evaluateExpr(step.when, stepCtx.scope))) {
        stepCtx.log.info('step.skipped');
        results.push(null);
        ctx.saveProgress({ step: index + 1, steps: results });
        continue;
      }
    }
    const { when: _when, ...stepAction } = step;
    const result =
      stepCtx.resume !== undefined && step.kind === 'wait'
        ? waitResult(WaitAction.parse(stepAction), stepCtx.resume)
        : await runStep(stepAction, index, stepCtx);
    results.push(result);
    ctx.saveProgress({ step: index + 1, steps: results });
    resume = undefined;
  }
  return { steps: results };
}
