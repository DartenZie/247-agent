/**
 * What both backends share about the `answer` and `questions` ops: an open question as
 * state holds it, the checks an answer given in words must pass, and the record of an
 * answer the op gave.
 *
 * The op's answer is stored on the question itself (`answered`) before the `chat.reply`
 * goes out, in the same write of `pending` that closes the question to every tap. The
 * question then stays in `pending`, closed, until `pending_limit` drops it, so a repeat of
 * the op with the same `ref` finds what it did (`findByRef`), and a crash between the write
 * and the event is healed by whoever touches the question next: the repeat, or a tap
 * (`settle` in each backend), which emits the stored answer under the reply's `dedup_key`.
 */
import type { JsonValue } from '@247-agent/connector-sdk';

import type { From } from './types.js';

/** Characters of a question's text kept with it in `pending`, for the `questions` op. */
export const QUESTION_TEXT_CHARS = 500;

/** What the `answer` op recorded for a question: the outcome a repeat returns. */
export interface Answered {
  /** The op's `ref`; null without one. */
  ref: string | null;
  choice: string;
  from: From;
  /** The message whose words were the answer, as the caller named it; null when it named none. */
  answer_message_id: number | string | null;
  at: string;
  /** Whether the `chat.reply` went out; false only between the write and the event. */
  emitted: boolean;
  [key: string]: JsonValue;
}

/** The fields of a question in `pending` that both backends store alike. */
export interface QuestionState {
  correlation_id: string | null;
  options: string[];
  chat_id: string;
  /** Questions stored before `tap_only` existed lack it: read `=== true`. */
  tap_only?: boolean;
  asked_at: string;
  /** The question's text, cut at `QUESTION_TEXT_CHARS`; absent on questions stored before it was kept. */
  text?: string;
  /** Set by the `answer` op: the question is closed. */
  answered?: Answered;
  [key: string]: JsonValue | undefined;
}

/** The `answer` op's arguments, as `tools.ts` validates them. */
export interface AnswerArgs {
  /** The question's message id, as `ask` returned it. */
  message_id: number | string;
  /** One of the question's options, exactly. */
  option: string;
  /** Who answers: the caller vouches for it (see the README). */
  from: From;
  /** The configured chat when unset, or one of `allowed_chat_ids`. */
  chat_id?: string | number | undefined;
  /** The message whose words were the answer, carried in `chat.reply`. */
  answer_message_id?: number | string | undefined;
  /** Idempotency key: a repeat returns the first outcome and answers nothing. */
  ref?: string | undefined;
}

/** What `answer` returns, the first time and on every repeat of its `ref`. */
export interface AnswerResult {
  message_id: number | string;
  chat_id: string;
  choice: string;
  approved: boolean;
  correlation_id: string | null;
  from: From;
  [key: string]: JsonValue;
}

/** One open question, as the `questions` op lists it. */
export interface OpenQuestion {
  message_id: number | string;
  chat_id: string;
  /** Null for a question stored before its text was kept. */
  text: string | null;
  options: string[];
  tap_only: boolean;
  correlation_id: string | null;
  asked_at: string;
  [key: string]: JsonValue;
}

/** An answer the op refuses before it does anything: nothing was answered or stored. */
export class AnswerRefused extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'AnswerRefused';
  }
}

/** The question's text as `pending` keeps it. */
export function keptText(text: string): string {
  return text.length <= QUESTION_TEXT_CHARS ? text : `${text.slice(0, QUESTION_TEXT_CHARS)}…`;
}

/** The question `ref` answered, with its key in `pending`; undefined for an unknown ref. */
export function findByRef<Q extends QuestionState>(
  pending: Record<string, Q>,
  ref: string | undefined,
): [string, Q & { answered: Answered }] | undefined {
  if (ref === undefined) {
    return undefined;
  }
  for (const [key, q] of Object.entries(pending)) {
    if (q.answered?.ref === ref) {
      return [key, q as Q & { answered: Answered }];
    }
  }
  return undefined;
}

/** Whether the question is still open: in `pending`, and not answered by the `answer` op. */
export function isOpen<Q extends QuestionState>(q: Q | undefined): q is Q {
  return q !== undefined && q.answered === undefined;
}

/**
 * The option `args` answers `q` with, or why not. `q` is the question under the key the
 * backend derives from the op's chat and message id (undefined when there is none). Each
 * check refuses with a message the caller can show; no check has an effect.
 */
export function checkAnswer(
  q: QuestionState | undefined,
  chat: string,
  args: AnswerArgs,
  mayAnswer: (userId: number | string | null) => boolean,
): string {
  const id = String(args.message_id);
  if (q?.chat_id !== chat) {
    throw new AnswerRefused(
      `question ${id} is not open in this chat: it is unknown, was answered, or was dropped as too old`,
    );
  }
  if (q.answered !== undefined) {
    throw new AnswerRefused(`question ${id} was already answered: ${q.answered.choice}`);
  }
  if (q.tap_only === true) {
    throw new AnswerRefused(
      `question ${id} is tap-only: only a tap on its buttons or reactions answers it`,
    );
  }
  if (args.from.id === null) {
    throw new AnswerRefused('an answer needs the id of the user who gives it');
  }
  if (!mayAnswer(args.from.id)) {
    throw new AnswerRefused(
      `user ${String(args.from.id)} may not answer questions in this chat (not in approvers)`,
    );
  }
  const choice = q.options.find((o) => o === args.option);
  if (choice === undefined) {
    throw new AnswerRefused(
      `${JSON.stringify(args.option)} is not an option of question ${id}; its options are ${q.options.map((o) => JSON.stringify(o)).join(', ')}`,
    );
  }
  return choice;
}

/** What a repeat of the op returns for a question it answered. */
export function answerResult(
  messageId: number | string,
  q: QuestionState & { answered: Answered },
): AnswerResult {
  return {
    message_id: messageId,
    chat_id: q.chat_id,
    choice: q.answered.choice,
    approved: q.options[0] === q.answered.choice,
    correlation_id: q.correlation_id,
    from: q.answered.from,
  };
}

/** The open questions of `chat`, oldest first; `messageId` turns a `pending` key into an id. */
export function openQuestions<Q extends QuestionState>(
  pending: Record<string, Q>,
  chat: string,
  messageId: (key: string) => number | string,
): OpenQuestion[] {
  return Object.entries(pending)
    .filter(([, q]) => isOpen(q) && q.chat_id === chat)
    .sort(([, a], [, b]) => a.asked_at.localeCompare(b.asked_at))
    .map(([key, q]) => ({
      message_id: messageId(key),
      chat_id: q.chat_id,
      text: typeof q.text === 'string' ? q.text : null,
      options: [...q.options],
      tap_only: q.tap_only === true,
      correlation_id: q.correlation_id,
      asked_at: q.asked_at,
    }));
}

/** The confirmation the bot posts in reply to a question the `answer` op answered. */
export function recordedFor(choice: string, from: From): string {
  const who = from.name.trim() !== '' ? from.name.trim() : String(from.id);
  return `Recorded ${who}'s answer: ${choice}`;
}
