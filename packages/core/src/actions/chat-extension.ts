import type { ConversationEntry, ConversationKey } from '../store/conversations.js';
import { isPersonSource } from '../store/conversations.js';
import type { EventRecord, JsonValue } from '../store/types.js';
import type { ChatActionConfig } from './chat.js';
import type { ChatTool } from './chat-tools.js';
import type { ActionContext } from './types.js';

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

/** What a turn is about; handed to every hook and to every tool call. */
export interface ChatTurn {
  /** `user`: a person's `chat.message` opened the turn. */
  readonly kind: 'user';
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
   * messages that arrived mid-turn.
   */
  people(): readonly ChatPerson[];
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
 * What a run's trigger starts: a user turn on a conversation, nothing (the run succeeds
 * with `reply: null, skipped`), or a configuration error (the run fails without retry).
 */
export type TurnStart =
  | { readonly kind: 'user'; readonly key: ConversationKey }
  | { readonly kind: 'none'; readonly reason: string }
  | { readonly kind: 'invalid'; readonly reason: string };

function idText(value: JsonValue | undefined): string | undefined {
  return typeof value === 'string' || typeof value === 'number' ? String(value) : undefined;
}

/**
 * Decides what the run's trigger starts: the one place that maps a trigger to a conversation
 * and a turn kind. A person's `chat.message` with a `chat_id`, as published, opens a user
 * turn on the action's connector; a `chat.message` a task posted opens none (it is the daemon's, read as
 * context by the next turn). Anything else is a configuration error. #319 adds event turns
 * here.
 */
export function resolveTurn(ctx: ActionContext, action: ChatActionConfig): TurnStart {
  const event = ctx.event;
  const p = event.payload;
  const chatId =
    p !== null && typeof p === 'object' && !Array.isArray(p) ? idText(p.chat_id) : undefined;
  if (event.type !== 'chat.message' || chatId === undefined) {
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
