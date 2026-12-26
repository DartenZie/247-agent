import type { JsonValue } from '../store/types.js';
import { CHAT_GROUP, GROUP_OPS } from '../connectors/chat-group.js';
import { errorMessage } from '../errors.js';
import {
  isRetryable,
  NonRetryableError,
  OutcomeUnknownError,
  type ActionContext,
  type ConnectorClients,
} from './types.js';

type Args = Record<string, JsonValue>;
type CallOptions = Parameters<ConnectorClients['call']>[3];

/** Arguments that name something in one chat, so the call goes to that chat alone. */
const ONE_CHAT_ARGS = ['chat_id', 'reply_to'] as const;

/**
 * A `connector` action on the chat group (docs/internal/chat-group.md): `send`, `ask` or
 * `typing` in every member. Resolves `{delivered: [{connector, …result}], failed:
 * [{connector, error}]}`.
 *
 * Each call carries a `ref` made from the run and the step, so a repeat posts only what is
 * missing: that is what lets a `send` that reached some chats be retried for the others.
 * On the last attempt what was delivered counts, and so does a question asked anywhere.
 */
export async function callChatGroup(
  members: readonly string[],
  op: string,
  args: Args,
  ctx: ActionContext,
  opts: CallOptions,
): Promise<JsonValue> {
  const connectors = ctx.connectors;
  if (connectors === undefined) {
    throw new NonRetryableError('no connector supervisor is configured');
  }
  if (!GROUP_OPS.includes(op)) {
    throw new NonRetryableError(
      `connector: ${CHAT_GROUP} serves ${GROUP_OPS.join(', ')}; "${op}" is about one chat: name its connector`,
    );
  }
  const targets = oneChat(args) ? [sourceChat(members, ctx)] : members;
  // Unique in the run: a sequence has one result per step before this one.
  const steps = ctx.scope.steps;
  const call = `${ctx.run.id}:${String(Array.isArray(steps) ? steps.length : 0)}`;
  const questionId = op === 'ask' && targets.length > 1 ? call : undefined;
  const full: Args = {
    ...args,
    ...(op === 'typing' || args.ref !== undefined ? {} : { ref: `group:${call}` }),
    ...(questionId === undefined ? {} : { question_id: questionId }),
  };
  const settled = await Promise.allSettled(
    targets.map((connector) => connectors.call(connector, op, full, opts)),
  );
  opts.signal.throwIfAborted();
  const delivered: JsonValue[] = [];
  const failed: { connector: string; error: string }[] = [];
  const errors: unknown[] = [];
  settled.forEach((r, i) => {
    const connector = targets[i] ?? '';
    if (r.status === 'fulfilled') {
      const v = r.value;
      delivered.push({
        connector,
        ...(v !== null && typeof v === 'object' && !Array.isArray(v) ? v : { result: v }),
      });
    } else {
      failed.push({ connector, error: errorMessage(r.reason) });
      errors.push(r.reason);
    }
  });
  for (const f of failed) {
    ctx.log.warn('chat.group_failed', { connector: f.connector, op, error: f.error });
  }
  // The ref makes a repeat safe even when no answer came.
  const again = errors.some((e) => isRetryable(e) || e instanceof OutcomeUnknownError);
  const lastAttempt = ctx.run.attempt >= (ctx.attempts ?? 1);
  if (errors.length > 0 && (delivered.length === 0 || (op === 'send' && again && !lastAttempt))) {
    const text = failed.map((f) => `${f.connector}: ${f.error}`).join('; ');
    const message = `${op} failed in ${String(failed.length)} of ${String(targets.length)} chats: ${text}`;
    throw again
      ? new Error(message, { cause: errors[0] })
      : new NonRetryableError(message, { cause: errors[0] });
  }
  if (questionId !== undefined) {
    // One chat may have answered while another was still being asked.
    await ctx.chatGroup?.closeIfAnswered(questionId);
  }
  return { delivered, failed };
}

function oneChat(args: Args): boolean {
  return ONE_CHAT_ARGS.some((k) => args[k] !== undefined && args[k] !== null);
}

/** The member the run's event came from: the only chat a `chat_id` or `reply_to` can mean. */
function sourceChat(members: readonly string[], ctx: ActionContext): string {
  const source = ctx.event.source;
  if (!members.includes(source)) {
    throw new NonRetryableError(
      `chat_id and reply_to belong to one chat, and the event is from "${source}", not from one of ${members.join(', ')}: name the connector instead of ${CHAT_GROUP}`,
    );
  }
  return source;
}
