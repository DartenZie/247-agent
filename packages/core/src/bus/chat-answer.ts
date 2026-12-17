/**
 * The port through which a `chat` run answers an open question in a person's words
 * (docs/internal/chat-action.md, "Answering"). Bound to one run of one `chat` task, it
 * decides itself, whatever the tool passes, everything an answer can be refused for: only a
 * turn a person's message opened answers; the answering person is the one person who wrote
 * in the chat since the assistant's last answer, taken from the conversation the daemon
 * recorded, never from the model; a question a run of a task with `chat: false` waits on
 * needs a tap. The connector's `answer` op then applies `approvers` to that person, refuses
 * a tap-only, closed or unknown question and an option that is not exactly one of its
 * options, and answers it as a tap would. The tool is a convenience over it.
 */
import type { ChatActionConfig } from '../actions/chat.js';
import { callConnector } from '../actions/chat-tools.js';
import type { ConnectorClients } from '../actions/types.js';
import type { TaskConfig } from '../config/schema.js';
import { errorMessage } from '../errors.js';
import type { ConversationEntry } from '../store/conversations.js';
import type { Store } from '../store/store.js';
import type { JsonValue, RunRecord } from '../store/types.js';
import type { ChatControlPort } from './chat-control.js';
import type { CompiledConfig } from './matcher.js';
import { chatOrigin, runVetoesChat } from './origin.js';

/** Why the port refused to answer; the message says it so the model can explain it. */
export type ChatAnswerRefusal =
  /** No person's message opened the turn. */
  | 'not_user_turn'
  /** Nobody, or more than one person, wrote since the assistant's last answer. */
  | 'unclear_person'
  /** The person's message did not come from the chat (`oa emit`, the API). */
  | 'not_from_chat'
  /** The connector lists no such open question in this chat. */
  | 'unknown_question'
  | 'tap_only'
  /** The option is not exactly one of the question's options. */
  | 'invalid_option'
  /** A run of a task with `chat: false` has the question's correlation id. */
  | 'vetoed'
  /** The connector refused (approvers, answered meanwhile, …). */
  | 'refused'
  /** The connector has no `questions` or `answer` op, or its manifest does not list it. */
  | 'unsupported';

export class ChatAnswerError extends Error {
  constructor(
    readonly reason: ChatAnswerRefusal,
    message: string,
  ) {
    super(message);
    this.name = 'ChatAnswerError';
  }
}

/** An open question as the connector's `questions` op lists it. */
export interface OpenQuestion {
  message_id: number | string;
  /** Null for a question the connector stored before it kept the text. */
  text: string | null;
  options: string[];
  tap_only: boolean;
  correlation_id: string | null;
  asked_at: string;
}

/** The person an answer is given for. */
export interface AnsweringPerson {
  id: string | number;
  name: string;
  username: string | null;
  /** Their newest message in the chat, addressed to the assistant when they wrote one. */
  message_id: string | number | null;
}

/** What an answer did, the first time and on a repeat of its dedup key. */
export interface ChatAnswerOutcome {
  message_id: number | string;
  choice: string;
  approved: boolean;
  /** The person the connector recorded the answer for. */
  answered_for: { id: string | number | null; name: string };
  /**
   * The active runs with the question's correlation id when it was answered: 0 when the
   * task that asked no longer waits (its wait timed out, it ended); null when the question
   * has no correlation id, or on a repeat that only read the first outcome.
   */
  waiting_runs: number | null;
}

export interface ChatAnswerPort {
  /**
   * The open questions of `chatId` as the connector lists them, oldest first. Throws when
   * it cannot say (no `questions` op, down, slow), within `QUESTIONS_TIMEOUT_MS`.
   */
  openQuestions(chatId: string, signal: AbortSignal): Promise<OpenQuestion[]>;
  /**
   * Answers the question `messageId` with `option` for the person this turn answers. Under
   * `dedupKey` (the connector's `ref`) a repeat returns the first outcome. `repeat` says an
   * earlier attempt of the call may have reached the connector: a question no longer open
   * is then asked about by its `ref` only. Throws `ChatAnswerError`.
   */
  answer(
    messageId: string | number,
    option: string,
    opts: { dedupKey: string; repeat: boolean; signal: AbortSignal },
  ): Promise<ChatAnswerOutcome>;
}

export interface ChatAnswerDeps {
  store: Store;
  /** The active configuration, read on every call. */
  config(): CompiledConfig;
  /** Connector ops; absent when the core runs without a supervisor. */
  connectors?: ConnectorClients | undefined;
}

/** How long the open questions may take: they are one field of the turn's context. */
export const QUESTIONS_TIMEOUT_MS = 5000;
/** How long the `answer` op may take. */
const ANSWER_TIMEOUT_MS = 30_000;
/** Entries read back to find who wrote since the assistant's last answer. */
const PEOPLE_WINDOW = 500;

function obj(value: JsonValue | null | undefined): Record<string, JsonValue> | undefined {
  return value !== null && value !== undefined && typeof value === 'object' && !Array.isArray(value)
    ? value
    : undefined;
}

function idOf(value: JsonValue | undefined): string | number | null {
  return typeof value === 'string' || typeof value === 'number' ? value : null;
}

/**
 * Who answers in this turn, from the conversation's entries (oldest first): every person's
 * `chat.message` after the last final answer of another run, whether it was addressed to the
 * assistant or not, since any of them is in the model's input. Exactly one person must have
 * written, under a user id, and every one of their messages must have come from the chat
 * itself (`sourceOf` gives an entry's event source); otherwise nobody answers, so no one
 * gains from another person's message.
 */
export function answeringPerson(
  entries: readonly ConversationEntry[],
  runId: string,
  connector: string,
  sourceOf: (eventId: string) => string | undefined,
): AnsweringPerson | ChatAnswerError {
  const last = entries.findLastIndex(
    (e) => e.role === 'assistant' && e.run_id !== runId && obj(e.content)?.final === true,
  );
  const messages = entries.slice(last + 1).filter((e) => e.role === 'user' && e.kind === 'message');
  if (messages.length === 0) {
    return new ChatAnswerError(
      'unclear_person',
      "no person's message in this turn: nobody to answer for. Ask the person to tap the question's button.",
    );
  }
  const ids = new Set<string>();
  for (const e of messages) {
    const id = idOf(obj(obj(e.content)?.from)?.id);
    if (id === null) {
      return new ChatAnswerError(
        'unclear_person',
        "a message in this turn has no sender id, so it is not clear whose answer it would be: nobody's is recorded. Ask the person to tap the question's button.",
      );
    }
    ids.add(String(id));
  }
  if (ids.size > 1) {
    return new ChatAnswerError(
      'unclear_person',
      `${String(ids.size)} people wrote since your last answer, so it is not clear whose answer it would be: nobody's is recorded. Ask the person who decides to tap the question's button, or to reply to the question with the option.`,
    );
  }
  if (messages.some((e) => e.event_id === null || sourceOf(e.event_id) !== connector)) {
    return new ChatAnswerError(
      'not_from_chat',
      'a message in this turn was published with oa emit or the API, not written in the chat: no answer is recorded for it. Ask the person to tap the button in the chat.',
    );
  }
  const newest = messages.at(-1);
  const addressed = messages.findLast((e) => e.addressed !== false) ?? newest;
  const from = obj(obj(newest?.content)?.from);
  const id = idOf(from?.id);
  if (id === null) {
    throw new Error('unreachable: the person has an id');
  }
  return {
    id,
    name: typeof from?.name === 'string' ? from.name : '',
    username: typeof from?.username === 'string' ? from.username : null,
    message_id:
      idOf(obj(addressed?.content)?.message_id) ?? idOf(addressed?.message_id ?? undefined),
  };
}

/** Whether `err` says the connector does not have the op or may not be asked for it. */
function unsupported(err: unknown): boolean {
  const message = errorMessage(err);
  return (
    message.includes("not in the manifest's ops") ||
    /tool\b.*\bnot found|unknown tool|method not found/i.test(message)
  );
}

/** A connector's refusal: it answered that the op failed, and it did nothing (not transient). */
function refusedByConnector(err: unknown): boolean {
  return (
    (err as Error | null)?.name === 'ConnectorOpError' &&
    (err as { retryable?: boolean }).retryable === false
  );
}

function chatAction(task: TaskConfig): ChatActionConfig | undefined {
  return task.action.kind === 'chat' ? task.action : undefined;
}

/** The port for one run of the `chat` task `task` (its pinned definition). */
export function bindChatAnswer(
  deps: ChatAnswerDeps,
  run: RunRecord,
  task: TaskConfig,
  control: ChatControlPort,
): ChatAnswerPort {
  const { store } = deps;
  const action = chatAction(task);
  const origin = chatOrigin(task.name);

  /** The chat of the run's trigger: the conversation a user turn answers in. */
  const chatId = (): string | undefined => {
    const id = obj(control.trigger()?.payload)?.chat_id;
    return typeof id === 'string' || typeof id === 'number' ? String(id) : undefined;
  };

  /**
   * One op of the action's connector. `waitUp`: wait for a connector that is down, as at a
   * start, where the executor resumes a turn before the supervisor has spawned it.
   */
  const call = async (
    op: string,
    args: Record<string, JsonValue>,
    opts: { signal: AbortSignal; timeoutMs: number; waitUp: boolean },
  ): Promise<JsonValue> => {
    if (deps.connectors === undefined || action === undefined) {
      throw new ChatAnswerError('unsupported', 'no connector supervisor is configured');
    }
    const callOpts = { signal: opts.signal, timeoutMs: opts.timeoutMs };
    return opts.waitUp
      ? callConnector(deps.connectors, action.connector, op, args, callOpts)
      : deps.connectors.call(action.connector, op, args, callOpts);
  };

  const listQuestions = async (
    chat: string,
    signal: AbortSignal,
    waitUp: boolean,
  ): Promise<OpenQuestion[]> => {
    const out = obj(
      await call(
        'questions',
        { chat_id: chat },
        { signal, timeoutMs: QUESTIONS_TIMEOUT_MS, waitUp },
      ),
    );
    const list = Array.isArray(out?.questions) ? out.questions : [];
    return list.flatMap((q): OpenQuestion[] => {
      const o = obj(q);
      const id = idOf(o?.message_id);
      if (o === undefined || id === null || !Array.isArray(o.options)) {
        return [];
      }
      return [
        {
          message_id: id,
          text: typeof o.text === 'string' ? o.text : null,
          options: o.options.filter((x): x is string => typeof x === 'string'),
          tap_only: o.tap_only === true,
          correlation_id: typeof o.correlation_id === 'string' ? o.correlation_id : null,
          asked_at: typeof o.asked_at === 'string' ? o.asked_at : '',
        },
      ];
    });
  };

  const person = (chat: string): AnsweringPerson => {
    if (action === undefined) {
      throw new ChatAnswerError('not_user_turn', 'only a chat task answers questions');
    }
    const conversation = store.conversations.find({ connector: action.connector, chat_id: chat });
    const entries =
      conversation === undefined
        ? []
        : store.conversations.entries(conversation.id, { last: PEOPLE_WINDOW });
    const found = answeringPerson(
      entries,
      run.id,
      action.connector,
      (id) => store.events.getById(id)?.source,
    );
    if (found instanceof ChatAnswerError) {
      throw found;
    }
    return found;
  };

  /**
   * Marks every active run with the question's correlation id with the chat's origin before
   * the answer goes out, so what such a run publishes after the answer resumed it counts as
   * chat's; refuses when one of them belongs to a vetoed task. Returns the active runs and
   * those it marked, so a refusal can take the marks back.
   */
  const markWaiting = (correlationId: string | null): { active: number; marked: string[] } => {
    if (correlationId === null) {
      return { active: 0, marked: [] };
    }
    const runs = store.runs.listActiveByCorrelation(correlationId).filter((r) => r.id !== run.id);
    const config = deps.config();
    const vetoed = runs.find((r) => runVetoesChat(store, config, r));
    if (vetoed !== undefined) {
      throw new ChatAnswerError(
        'vetoed',
        `the question belongs to a run of task "${vetoed.task}", which has chat: false: chat never answers it. Ask the person to tap the question's button.`,
      );
    }
    const marked: string[] = [];
    for (const r of runs) {
      if (store.runs.waitOrigin(r.id) === undefined) {
        store.runs.setWaitOrigin(r.id, origin);
        marked.push(r.id);
      }
    }
    return { active: runs.length, marked };
  };

  return {
    // The tail's list never waits for a connector that is down: the window's stays then.
    openQuestions: (chat, signal) => listQuestions(chat, signal, false),

    async answer(messageId, option, opts) {
      const why = control.actRefusal();
      if (why !== undefined) {
        throw new ChatAnswerError('not_user_turn', why);
      }
      const chat = chatId();
      if (chat === undefined) {
        throw new ChatAnswerError('not_user_turn', 'the turn has no chat');
      }
      const who = person(chat);
      let questions: OpenQuestion[];
      try {
        questions = await listQuestions(chat, opts.signal, true);
      } catch (err) {
        if (unsupported(err)) {
          throw new ChatAnswerError(
            'unsupported',
            "this chat connector cannot answer questions in words (it has no questions or answer op, or its manifest's ops do not list them): ask the person to tap the question's button.",
          );
        }
        throw err;
      }
      const question = questions.find((q) => String(q.message_id) === String(messageId));
      let marked: string[] = [];
      let waiting: number | null = null;
      if (question === undefined) {
        // A repeat whose first attempt answered it: the connector knows the outcome by its ref.
        if (!opts.repeat) {
          throw new ChatAnswerError(
            'unknown_question',
            `question ${String(messageId)} is not open in this chat: it was answered, is unknown, or belongs to another chat. Only the questions in open_questions can be answered.`,
          );
        }
      } else {
        if (question.tap_only) {
          throw new ChatAnswerError(
            'tap_only',
            `question ${String(messageId)} is tap-only: only the person's tap on its button answers it. Ask them to tap it.`,
          );
        }
        if (!question.options.includes(option)) {
          throw new ChatAnswerError(
            'invalid_option',
            `${JSON.stringify(option)} is not one of the options of question ${String(messageId)}: ${question.options.map((o) => JSON.stringify(o)).join(', ')}. Pass one of them exactly, or ask the person which they mean.`,
          );
        }
        const runs = markWaiting(question.correlation_id);
        marked = runs.marked;
        waiting = question.correlation_id === null ? null : runs.active;
      }
      const args: Record<string, JsonValue> = {
        chat_id: chat,
        message_id: messageId,
        option,
        from: { id: who.id, name: who.name, username: who.username },
        ref: opts.dedupKey,
        ...(who.message_id === null ? {} : { answer_message_id: who.message_id }),
      };
      let out: Record<string, JsonValue> | undefined;
      try {
        out = obj(
          await call('answer', args, {
            signal: opts.signal,
            timeoutMs: ANSWER_TIMEOUT_MS,
            waitUp: true,
          }),
        );
      } catch (err) {
        if (refusedByConnector(err) || unsupported(err)) {
          // Nothing was answered: the runs are not resumed by chat after all.
          for (const id of marked) {
            store.runs.clearWaitOrigin(id, origin);
          }
          if (unsupported(err)) {
            throw new ChatAnswerError(
              'unsupported',
              "this chat connector cannot answer questions in words (it has no answer op, or its manifest's ops do not list it): ask the person to tap the question's button.",
            );
          }
          const message = errorMessage(err).replace(/^[^:]*\.answer: /, '');
          throw new ChatAnswerError('refused', `the chat refused the answer: ${message}`);
        }
        // No answer, or a transient failure: the answer may be out, and the marks stay.
        throw err;
      }
      const from = obj(out?.from);
      return {
        message_id: idOf(out?.message_id) ?? messageId,
        choice: typeof out?.choice === 'string' ? out.choice : option,
        approved: out?.approved === true,
        answered_for: {
          id: idOf(from?.id),
          name: typeof from?.name === 'string' ? from.name : who.name,
        },
        waiting_runs: waiting,
      };
    },
  };
}
