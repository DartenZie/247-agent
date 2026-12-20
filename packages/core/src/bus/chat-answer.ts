/**
 * The port through which a `chat` run answers an open question in a person's words
 * (docs/internal/chat-action.md, "Answering"). Bound to one run of one `chat` task, it
 * decides itself, whatever the tool passes, everything an answer can be refused for: only a
 * turn a person's message opened answers; the answering person is the one person who wrote
 * in the chat since the assistant's last answer, taken from the conversation the daemon
 * recorded, never from the model; an answer whose `chat.reply` would start or resume
 * anything with `chat: false` needs a tap. The connector's `answer` op then applies
 * `approvers` to that person, refuses a tap-only, closed or unknown question and an option
 * that is not exactly one of its options, and answers it as a tap would.
 *
 * The `chat.reply` the op causes carries the call's `ref`, and the core gives it the chat's
 * origin where it takes the event in (`answerOrigin`): from then on the dispatcher's veto
 * holds for whatever it starts or resumes, also what changed since the check here.
 */
import type { ChatActionConfig } from '../actions/chat.js';
import { confirmsTask } from '../actions/chat-confirm.js';
import { callConnector } from '../actions/chat-tools.js';
import type { ConnectorClients } from '../actions/types.js';
import type { TaskConfig } from '../config/schema.js';
import { errorMessage } from '../errors.js';
import type { ConversationEntry } from '../store/conversations.js';
import type { Store } from '../store/store.js';
import type { EventRecord, JsonValue, RunRecord } from '../store/types.js';
import type { EventBus } from './bus.js';
import type { ChatControlPort } from './chat-control.js';
import type { CompiledConfig } from './matcher.js';
import { chatOrigin } from './origin.js';

/** Why the port refused to answer; the message says it so the model can explain it. */
export type ChatAnswerRefusal =
  /** No person's message opened the turn. */
  | 'not_user_turn'
  /** Nobody, or more than one person, wrote since the assistant's last answer. */
  | 'unclear_person'
  /** The person's message did not come from the chat (`oa emit`, the API). */
  | 'not_from_chat'
  /** A message in the turn is a forward of someone else's. */
  | 'forwarded'
  /** The connector lists no such open question in this chat. */
  | 'unknown_question'
  | 'tap_only'
  /** The option is not exactly one of the question's options. */
  | 'invalid_option'
  /** The `chat.reply` would start or resume a task with `chat: false`. */
  | 'vetoed'
  /** The `chat.reply` would start a task the action's `confirm` names. */
  | 'needs_confirmation'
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
   * The waiting runs the answer's `chat.reply` resumes, as the dispatcher saw them before
   * the answer: 0 when nothing waits for it any more (the task that asked timed out or
   * ended); null on a repeat that only read the first outcome.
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
  /** The dispatcher's own matching tells what the answer's `chat.reply` would reach. */
  bus: EventBus;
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
      `${String(ids.size)} people wrote since your last answer, so it is not clear whose answer it would be: nobody's is recorded. Ask the person who decides to repeat their answer right away, before anyone else writes, or to tap the question's button.`,
    );
  }
  // Defence in depth: whoever publishes a chat.message sets its source.
  if (messages.some((e) => e.event_id === null || sourceOf(e.event_id) !== connector)) {
    return new ChatAnswerError(
      'not_from_chat',
      'a message in this turn was published with oa emit or the API, not written in the chat: no answer is recorded for it. Ask the person to tap the button in the chat.',
    );
  }
  if (messages.some((e) => obj(e.content)?.forwarded === true)) {
    return new ChatAnswerError(
      'forwarded',
      "a message in this turn is forwarded: its words are someone else's, so no answer is recorded for them. Ask the person to answer in their own message, or to tap the question's button.",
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
   * One op of the action's connector. `waitUp`: wait for a connector that is down, as while
   * it restarts (the supervisor makes every op wait for a connector that is starting).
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
   * What the answer's `chat.reply` would start and resume, as the dispatcher would decide
   * it for the event as the connector will emit it, with the chat's origin: refuses when a
   * task with `chat: false` (current definition) would refuse it or a waiting run's task
   * (pinned or current) would, so the question is not used up for nothing. Returns how many
   * waits it would end.
   */
  const preview = (
    question: OpenQuestion,
    chat: string,
    option: string,
    from: Record<string, JsonValue>,
    answerMessageId: string | number | null,
    ref: string,
  ): number => {
    if (action === undefined) {
      return 0;
    }
    const event: EventRecord = {
      id: 'evt_answer_preview',
      seq: Number.MAX_SAFE_INTEGER,
      type: 'chat.reply',
      source: action.connector,
      ts: new Date().toISOString(),
      correlation_id: question.correlation_id ?? 'cor_answer_preview',
      parent_id: null,
      dedup_key: null,
      depth: 0,
      origin,
      payload: {
        correlation_id: question.correlation_id,
        approved: question.options[0] === option,
        choice: option,
        text: option,
        from,
        message_id: question.message_id,
        chat_id: chat,
        answer_message_id: answerMessageId,
        ref,
      },
    };
    const { dispatcher } = deps.bus;
    const vetoedTask = dispatcher
      .explain(event)
      .tasks.find((t) => t.outcome === 'skipped' && t.reason === 'chat_veto');
    const waits = dispatcher.matchingWaits(event);
    const vetoedWait = waits.find((w) => w.vetoed);
    const vetoed = vetoedTask?.task ?? vetoedWait?.task;
    if (vetoed !== undefined) {
      throw new ChatAnswerError(
        'vetoed',
        `the answer would ${vetoedTask === undefined ? 'resume a run of' : 'start'} task "${vetoed}", which has chat: false: chat never causes that. Ask the person to tap the question's button.`,
      );
    }
    // What chat causes starts a task under `confirm` (pinned or current) only through
    // run_task and a tap; the dispatcher holds the reply too (`chatConfirmReason`).
    const pinned = chatAction((store.runs.config(run.id) as TaskConfig | undefined) ?? task);
    const current = deps.config().byName.get(task.name)?.config;
    const confirm = [pinned?.confirm ?? [], (current && chatAction(current)?.confirm) ?? []];
    const confirmed = dispatcher.wouldStart(event).find((name) => confirmsTask(confirm, name));
    if (confirmed !== undefined) {
      throw new ChatAnswerError(
        'needs_confirmation',
        `the answer would start task "${confirmed}", which this chat's confirm names: it starts from chat only through run_task and a tap on its confirmation. Ask the person to tap the question's button.`,
      );
    }
    return waits.length;
  };

  return {
    // The tail's list never waits for a connector that is down: the window's stays then.
    // One still starting it waits for, within `QUESTIONS_TIMEOUT_MS` (the supervisor's wait).
    openQuestions: async (chat, signal) => {
      try {
        return await listQuestions(chat, signal, false);
      } catch (err) {
        throw unsupported(err)
          ? new ChatAnswerError(
              'unsupported',
              `the connector cannot list questions: ${errorMessage(err)}`,
            )
          : err;
      }
    },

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
      const from = { id: who.id, name: who.name, username: who.username };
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
        waiting = preview(question, chat, option, from, who.message_id, opts.dedupKey);
      }
      const args: Record<string, JsonValue> = {
        chat_id: chat,
        message_id: messageId,
        option,
        from,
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
          if (unsupported(err)) {
            throw new ChatAnswerError(
              'unsupported',
              "this chat connector cannot answer questions in words (it has no answer op, or its manifest's ops do not list it): ask the person to tap the question's button.",
            );
          }
          const message = errorMessage(err).replace(/^[^:]*\.answer: /, '');
          throw new ChatAnswerError('refused', `the chat refused the answer: ${message}`);
        }
        // No answer, or a transient failure: the answer may be out; a repeat by ref tells.
        throw err;
      }
      const recorded = obj(out?.from);
      return {
        message_id: idOf(out?.message_id) ?? messageId,
        choice: typeof out?.choice === 'string' ? out.choice : option,
        approved: out?.approved === true,
        answered_for: {
          id: idOf(recorded?.id),
          name: typeof recorded?.name === 'string' ? recorded.name : who.name,
        },
        waiting_runs: waiting,
      };
    },
  };
}

/** A `chat` run's dedup key for one tool call (`ChatToolContext.dedupKey`): `chat:<run id>:<call id>`. */
const CALL_REF = /^chat:(run_[^:]+):./;

/**
 * The origin of a connector's event as the core takes it in: `chat:<task>` for the
 * `chat.reply` of an answer a `chat` run gave, that is one whose `payload.ref` is the dedup
 * key of a call of that run and whose source is the connector of the run's action (its
 * pinned definition, else the current one); undefined for anything else. A forged ref can
 * only add the origin, which restricts what the event may reach.
 */
export function answerOrigin(
  store: Pick<Store, 'runs'>,
  config: CompiledConfig,
  event: { type: string; source: string; payload?: JsonValue | undefined },
): string | undefined {
  if (event.type !== 'chat.reply') {
    return undefined;
  }
  const ref = obj(event.payload)?.ref;
  const runId = typeof ref === 'string' ? CALL_REF.exec(ref)?.[1] : undefined;
  const run = runId === undefined ? undefined : store.runs.getById(runId);
  if (run === undefined) {
    return undefined;
  }
  const task =
    (store.runs.config(run.id) as TaskConfig | undefined) ?? config.byName.get(run.task)?.config;
  const chat = task === undefined ? undefined : chatAction(task);
  return chat?.connector === event.source ? chatOrigin(run.task) : undefined;
}
