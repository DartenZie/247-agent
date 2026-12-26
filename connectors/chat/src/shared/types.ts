/** The shapes every chat connector shares: op arguments and results, and the event payloads. */
import type { EmitInput, EmitResult, JsonValue } from '@247-agent/connector-sdk';

import type { AnswerArgs, AnswerResult, OpenQuestion } from './answers.js';

/** A message's id as the service gives it: a number on Telegram, a string elsewhere. */
export type MessageId = number | string;

/** What a chat connector needs from the core: the SDK's `CoreClient` or a fake in tests. */
export interface CoreLike {
  emitEvent(input: EmitInput): Promise<EmitResult>;
  getState(key: string): Promise<JsonValue | undefined>;
  putState(key: string, value: JsonValue): Promise<void>;
}

/** `from` as the events carry it: the service's own user id, which `approvers` lists. */
export interface From {
  id: number | string | null;
  name: string;
  username: string | null;
  [key: string]: JsonValue;
}

export type ParseMode = 'HTML' | 'Markdown' | 'MarkdownV2';

export interface SendArgs {
  text: string;
  parse_mode?: ParseMode | undefined;
  /** The id of an earlier message of the same chat, to quote. */
  reply_to?: MessageId | undefined;
  chat_id?: string | number | undefined;
  /** Carried in `chat.sent`, which threads under it. */
  correlation_id?: string | undefined;
  /** Idempotency key: a repeat returns the first result and posts nothing (`outbox.ts`). */
  ref?: string | undefined;
}

export interface AskArgs extends SendArgs {
  options?: string[] | undefined;
  /** Stored with the question and carried in `chat.sent`; the `answer` op refuses it. */
  tap_only?: boolean | undefined;
  /**
   * Set by the core on a question it posts to several chats: the same id in each, so the
   * first `chat.reply` is the only one the core takes, and `close` finds the others.
   */
  question_id?: string | undefined;
}

export interface TypingArgs {
  chat_id?: string | number | undefined;
}

export interface QuestionsArgs {
  chat_id?: string | number | undefined;
}

export interface CloseArgs {
  question_id: string;
  /** Posted in reply to the question it closes; nothing is posted without it. */
  text?: string | undefined;
}

/** The `questions` op's result: the chat's open questions, oldest first. */
export interface QuestionList {
  chat_id: string;
  questions: OpenQuestion[];
  [key: string]: JsonValue;
}

export interface SentMessage {
  message_id: MessageId;
  chat_id: string;
  [key: string]: JsonValue;
}

/** `send`'s result: `message_id` is the first part's, `message_ids` every part's. */
export interface SentText extends SentMessage {
  message_ids: MessageId[];
}

/** What the ops (`tools.ts`) need from a connector. */
export interface Bot {
  send(args: SendArgs): Promise<SentText>;
  ask(args: AskArgs): Promise<SentMessage & { options: string[] }>;
  typing(args: TypingArgs): Promise<{ chat_id: string }>;
  questions(args: QuestionsArgs): Promise<QuestionList>;
  answer(args: AnswerArgs): Promise<AnswerResult>;
  close(args: CloseArgs): Promise<{ closed: number }>;
}

/** Payload of a `chat.message` event. */
export interface ChatMessagePayload {
  text: string;
  from: From;
  message_id: MessageId;
  chat_id: string;
  date: string;
  /** The message this one replies to, when it does. */
  reply_to: MessageId | null;
  /**
   * The `correlation_id` of the open question this message replies to without naming
   * one of its options; `null` otherwise, when the question has no `correlation_id`, and
   * when the sender is not in `approvers`.
   * The question stays open.
   */
  reply_to_question: string | null;
  /** Whether the message is a forward of someone else's; false where the service marks none. */
  forwarded: boolean;
  [key: string]: unknown;
}

/** Payload of a `chat.reply` event: the answer to an `ask`. */
export interface ChatReplyPayload {
  correlation_id: string | null;
  /** True when the chosen option is the first one (`Approve` by default). */
  approved: boolean;
  /** The chosen option's label. */
  choice: string;
  /** The option's label, or the typed text when the answer was a text reply. */
  text: string;
  from: From;
  /** The question's message id, as `ask` returned it. */
  message_id: MessageId;
  chat_id: string;
  /** The answering message's id for a text reply; null for a tap or a reaction. */
  answer_message_id: MessageId | null;
  /** The `ref` of the `answer` op that gave the answer; null for a tap, a reaction or a reply. */
  ref: string | null;
  /** The `question_id` of a question posted to several chats; absent on any other. */
  question_id?: string;
  [key: string]: unknown;
}

/**
 * Payload of a `chat.sent` event: one message the connector posted through `send` or
 * `ask`, one event per part of a split message. Emitted only with `emit_sent: true`.
 */
export interface ChatSentPayload {
  /** `question` for an `ask`, `message` for a `send`. */
  kind: 'message' | 'question';
  /** This part's text; for a question, the text `ask` received, without the option list. */
  text: string;
  message_id: MessageId;
  chat_id: string;
  /** The question's options; null for a message. */
  options: string[] | null;
  /** Whether the question may be answered only by a tap; false for a message. */
  tap_only: boolean;
  correlation_id: string | null;
  /** The `ref` the op received, unchanged; null without one. */
  ref: string | null;
  /** What the message quotes; only the first part of a split message quotes. */
  reply_to: MessageId | null;
  /** This part's number, from 1, and how many parts the message has. */
  part: number;
  parts: number;
  /** When the first part went out. */
  date: string;
  [key: string]: unknown;
}
