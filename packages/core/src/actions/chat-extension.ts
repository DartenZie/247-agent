import type { ConversationEntry, ConversationKey } from '../store/conversations.js';
import { CONVERSATION_EVENT_TYPES, isPersonSource } from '../store/conversations.js';
import type { EventRecord, JsonValue } from '../store/types.js';
import type { ChatActionConfig } from './chat.js';
import { MANUAL_RUN } from '../bus/matcher.js';
import { callConnector, type ChatTool } from './chat-tools.js';
import { NonRetryableError, type ActionContext } from './types.js';

/**
 * How features plug into a `chat` turn without editing the runner
 * (docs/internal/chat-action.md, "Extensions"). An extension is one module; the default
 * runner is built from the list in `chat-registry.ts`, so adding one is that module and one
 * line there. Every hook is optional, and every hook gets the turn, the action and the run's
 * context (its ports, signal, log).
 */

/** A person whose message this turn answers. */
export interface ChatPerson {
  /** The chat's user id, as text; null when the message carried none. */
  readonly id: string | null;
  readonly name: string | null;
  readonly username: string | null;
  /** Their message's entry (the newest one, when they wrote several). */
  readonly entry: ConversationEntry;
}

/**
 * What opened a turn: `user`, a person's `chat.message` to the assistant, the only kind
 * that may act; `event`, any other event the task's trigger takes, which the turn reports.
 */
export type ChatTurnKind = 'user' | 'event';

/** What a turn is about; handed to every hook and to every tool call. */
export interface ChatTurn {
  /**
   * `user`: a person's `chat.message` opened the turn. `event`: another event did; the turn
   * reads no person's message that arrives meanwhile, answers nobody and acts on nothing.
   * Treat anything but `user` as a turn that offers no acting tool.
   */
  readonly kind: ChatTurnKind;
  readonly conversation: {
    readonly id: number;
    readonly connector: string;
    readonly chat_id: string;
  };
  /** The event that started the run. Only the first of the messages the turn answers. */
  readonly trigger: EventRecord;
  /**
   * The people whose messages this turn answers: every person's message addressed to the
   * assistant after its last answer, as read so far. Read it again after a model call to see
   * messages that arrived mid-turn. Empty in an event turn.
   */
  people(): readonly ChatPerson[];
  /**
   * Marks kept with the run (`runs.progress`) across its attempts and the parks of a tool:
   * what an extension did once in this turn and must not do again after a resume, where a
   * new `ChatTurn` object is made. Absent where a test builds a turn by hand.
   */
  readonly marks?: {
    has(key: string): boolean;
    add(key: string): void;
  };
}

/** What `beforeTurn` may decide: end the turn here, without a model call and without a reply. */
export interface EndTurn {
  /** Why, for the log and the run's result (`ended_by`, `reason`). */
  readonly end: string;
}

export interface ChatExtension {
  /** Names the extension in logs and in a result it ended (`ended_by`). */
  readonly name: string;
  /**
   * The name of every tool `tools` can offer, in any turn. What a `chat` action's `tools`
   * list is validated against; `chat-registry.test.ts` checks it covers what `tools` offers.
   */
  readonly toolNames?: readonly string[];
  /**
   * Tools offered to the model. Called on every attempt and resume of the turn, so the
   * runner can run calls; what the model is shown is frozen when the frame is made, and a
   * tool gone by a later call answers with an `unknown` error result. The action's `tools`
   * list, when set, keeps only the tools it names (applied by the runner).
   */
  tools?(turn: ChatTurn, action: ChatActionConfig, ctx: ActionContext): readonly ChatTool[];
  /**
   * Static system text, called once when the frame is made. Each string becomes one system
   * block, after the author's prompt and before the conversation summary, in registration
   * order.
   */
  system?(turn: ChatTurn, action: ChatActionConfig, ctx: ActionContext): readonly string[];
  /**
   * Fields for the volatile tail (`{from: 'context', now, time_zone, weekday,
   * open_questions}`), called once when the frame is made. A field of the same name replaces
   * the built-in one (`from` excepted); later extensions win.
   */
  tail?(
    turn: ChatTurn,
    action: ChatActionConfig,
    ctx: ActionContext,
  ): Record<string, JsonValue> | Promise<Record<string, JsonValue>>;
  /**
   * Under the hold, after the chat is read and before the frame is made: once per turn, but
   * again when a crash came before the frame was saved, so it must be safe to repeat.
   * Returning `{end}` ends the turn: no model call, no reply, the hold released, the run
   * succeeds with `reply: null, ended_by, reason`.
   */
  beforeTurn?(
    turn: ChatTurn,
    action: ChatActionConfig,
    ctx: ActionContext,
  ): EndTurn | undefined | Promise<EndTurn | undefined>;
  /**
   * After the reply (or the refusal message) is sent and before the hold is released. It may
   * run again after a crash, so it must be safe to repeat; a failure is logged and never
   * fails the turn.
   */
  afterReply?(
    turn: ChatTurn,
    action: ChatActionConfig,
    ctx: ActionContext,
    reply: { readonly text: string; readonly entry: ConversationEntry },
  ): void | Promise<void>;
}

/**
 * What a run's trigger starts: a user turn or an event turn on a conversation, nothing (the
 * run succeeds with `reply: null, skipped`), or a configuration error (the run fails without
 * retry).
 */
export type TurnStart =
  | { readonly kind: ChatTurnKind; readonly key: ConversationKey }
  | { readonly kind: 'none'; readonly reason: string }
  | { readonly kind: 'invalid'; readonly reason: string };

function idText(value: JsonValue | undefined): string | undefined {
  return typeof value === 'string' || typeof value === 'number' ? String(value) : undefined;
}

/** The chat events a conversation reads as context: they never open a turn of their own. */
const READ_ONLY_CHAT_EVENTS: readonly string[] = ['chat.sent', 'chat.reply'];

/**
 * Decides what the run's trigger starts: the one place that maps a trigger to a conversation
 * and a turn kind.
 *
 * - A person's `chat.message` with a `chat_id`, as published, opens a user turn on the
 *   action's connector; a `chat.message` a task posted opens none (it is the daemon's, read
 *   as context by the next turn).
 * - `chat.sent` and `chat.reply` open none: the conversation reads them as context.
 * - Any other event opens an event turn, unless it is a chat task's outcome, follows from a
 *   `chat.sent` or from what an event turn published (`ChatControlPort.eventTurnRefusal`),
 *   which opens none. Its conversation is the one whose chat event is the root of the
 *   event's chain. A chain whose root is a chat event of another chat opens none; one whose
 *   root is no chat event goes to the connector's default chat: the chat its `typing` op
 *   targets without a `chat_id`.
 * - `manual.run` (`oa run`) is a configuration error, whatever it carries.
 */
export async function resolveTurn(
  ctx: ActionContext,
  action: ChatActionConfig,
): Promise<TurnStart> {
  const event = ctx.event;
  if (event.type === 'chat.message') {
    return userTurn(ctx, action);
  }
  const control = ctx.chatControl;
  if (control === undefined) {
    return { kind: 'invalid', reason: 'event turns need the chat control port' };
  }
  // `oa run --event` hands the runner the event it carries; the log holds the `manual.run`.
  if (event.type === MANUAL_RUN || control.trigger()?.type !== event.type) {
    return {
      kind: 'invalid',
      reason:
        event.type === MANUAL_RUN
          ? 'oa run does not start a chat turn: publish the event with oa emit instead, a chat.message to replay a message'
          : `oa run does not start a chat turn: publish the ${event.type} with oa emit instead`,
    };
  }
  if (READ_ONLY_CHAT_EVENTS.includes(event.type)) {
    return {
      kind: 'none',
      reason: `${event.type} is part of the conversation as context: it opens no turn`,
    };
  }
  const refused = control.eventTurnRefusal(event);
  if (refused !== undefined) {
    return { kind: 'none', reason: refused };
  }
  const rooted = ctx.conversations?.keyFor(event.id, action.connector);
  if (rooted !== undefined) {
    return { kind: 'event', key: rooted };
  }
  // A chain that began in a chat this connector does not hold (another connector's, or a
  // chat it may not post to) stays there: its news could be private to that chat.
  const root = control.chainRoot(event);
  if ((CONVERSATION_EVENT_TYPES as readonly string[]).includes(root.type)) {
    return {
      kind: 'none',
      reason: `the chain of ${event.type} began in a chat of ${root.source}, not one of connector "${action.connector}": it is not reported in another chat`,
    };
  }
  const connectors = ctx.connectors;
  if (connectors === undefined) {
    throw new NonRetryableError('no connector supervisor is configured');
  }
  // The connector answers `typing` with the chat it targets: its default one, unasked.
  const out = await callConnector(
    connectors,
    action.connector,
    'typing',
    {},
    { signal: ctx.signal, timeoutMs: DEFAULT_CHAT_MS },
  );
  const chatId =
    out !== null && typeof out === 'object' && !Array.isArray(out)
      ? idText(out.chat_id)
      : undefined;
  if (chatId === undefined) {
    throw new NonRetryableError(
      `connector "${action.connector}" did not name its default chat (typing returned no chat_id)`,
    );
  }
  return { kind: 'event', key: { connector: action.connector, chat_id: chatId } };
}

/** How long asking the connector for its default chat may take. */
const DEFAULT_CHAT_MS = 10_000;

function userTurn(ctx: ActionContext, action: ChatActionConfig): TurnStart {
  const event = ctx.event;
  const p = event.payload;
  const chatId =
    p !== null && typeof p === 'object' && !Array.isArray(p) ? idText(p.chat_id) : undefined;
  if (chatId === undefined) {
    return {
      kind: 'invalid',
      reason:
        'a chat turn starts from a chat.message event with a chat_id; to replay one, publish it with oa emit chat.message',
    };
  }
  if (!isPersonSource(event.source, action.connector)) {
    return {
      kind: 'none',
      reason: `a chat.message from ${event.source} is not a person's in this conversation: it opens no turn`,
    };
  }
  const key = { connector: action.connector, chat_id: chatId };
  // `oa run --event` hands the runner a chat.message, but the event in the log is the
  // `manual.run`, which no conversation reads: the turn would answer a message it never saw.
  const logged = ctx.conversations?.keyFor(event.id, action.connector);
  if (logged?.chat_id !== chatId) {
    return {
      kind: 'invalid',
      reason:
        'the run was not started by a chat.message in the event log (oa run does not replay one); publish it with oa emit chat.message',
    };
  }
  return { kind: 'user', key };
}
