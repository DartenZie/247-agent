import { z } from 'zod';

import { ChatAnswerError, type OpenQuestion } from '../bus/chat-answer.js';
import { errorMessage } from '../errors.js';
import type { JsonValue } from '../store/types.js';
import type { ChatExtension, ChatTurn } from './chat-extension.js';
import { ANSWER_TOOLS } from './chat-tool-names.js';
import { capText, ChatToolError, defineChatTool, type ChatTool } from './chat-tools.js';
import { OutcomeUnknownError, type ActionContext } from './types.js';

/**
 * Answering an open question in a person's own words (docs/internal/chat-action.md,
 * "Answering"): the `answer_question` tool over `ctx.chatAnswer`, which decides whose answer
 * it is and checks everything else before the connector's `answer` op answers the question
 * as a tap would; and the open questions in the tail, from the connector's own list.
 */

/** How many open questions the tail lists, the newest. */
export const TAIL_QUESTIONS = 20;

/** Characters of a question's text in the tail. */
const QUESTION_CHARS = 2000;

/**
 * Connectors that said they cannot list questions (an older connector, or ops that leave it
 * out): logged once per process and connector, not on every turn.
 */
const unsupportedLogged = new Set<string>();

const NOT_USER_TURN =
  "this turn was not opened by a person's message to the assistant: no question can be answered in it";

/** A question as the tail shows it; its text from the conversation when the connector has none. */
function shown(q: OpenQuestion, turn: ChatTurn, ctx: ActionContext): JsonValue {
  const text =
    q.text ?? ctx.conversations?.quote(turn.conversation.id, String(q.message_id))?.text ?? null;
  return {
    message_id: q.message_id,
    text: text === null ? null : capText(text, QUESTION_CHARS),
    options: q.options,
    tap_only: q.tap_only,
    asked_at: q.asked_at,
  };
}

const answerQuestion: ChatTool = defineChatTool({
  name: 'answer_question',
  description:
    "Answer an open question (open_questions in the context) for the person who wrote to you, when their message clearly answers it, such as \"yes, publish it\". option must be exactly one of the question's options. The daemon records the answer under that person's name, and the chat shows which option was recorded. It refuses a tap_only question, which only a person's tap on its button answers (the confirmation run_task posts is one), a person who may not answer, a question that guards a task chat may not touch, and a turn in which several people wrote: then tell the person to tap the question's button. When the message could mean more than one option, ask instead of answering.",
  input: z.strictObject({
    message_id: z
      .union([z.number().int(), z.string().min(1).max(200)])
      .describe("The question's message_id, as open_questions gives it."),
    option: z
      .string()
      .min(1)
      .max(200)
      .describe("One of the question's options, written exactly as listed."),
  }),
  execute: async (input, t) => {
    if (t.turn.kind !== 'user') {
      throw new ChatToolError(NOT_USER_TURN);
    }
    const port = t.action.chatAnswer;
    if (port === undefined) {
      throw new ChatToolError('answering questions is not available in this daemon');
    }
    try {
      const out = await port.answer(input.message_id, input.option, {
        dedupKey: t.dedupKey,
        repeat: t.repeat,
        signal: t.action.signal,
      });
      return {
        answered: true,
        message_id: out.message_id,
        choice: out.choice,
        answered_for: out.answered_for.name,
        note:
          out.waiting_runs === 0
            ? 'The chat shows the recorded option, but no task was waiting for this answer any more: the one that asked timed out or ended. Tell the person that nothing follows from it.'
            : 'The chat shows the recorded option; the task that asked goes on with it.',
      };
    } catch (err) {
      if (err instanceof ChatAnswerError) {
        t.action.log.info('chat.act_refused', { tool: 'answer_question', reason: err.reason });
        throw new ChatToolError(err.message);
      }
      if (err instanceof OutcomeUnknownError) {
        if (t.action.run.attempt >= (t.action.attempts ?? 1)) {
          // No attempt is left to repeat the call: say what is not known.
          throw new ChatToolError(
            `the chat did not reply, so it is not known whether the answer was recorded: ${errorMessage(err)}. Tell the person to look at the question in the chat, and to tap its button if it is still open.`,
          );
        }
        // The ref makes a repeat safe: the connector returns the first outcome.
        throw new Error(`answer got no reply; repeated with its ref: ${errorMessage(err)}`, {
          cause: err,
        });
      }
      throw err;
    }
  },
});

export const answering: ChatExtension = {
  name: 'answering',
  toolNames: ANSWER_TOOLS,
  // Only a user turn answers; an event turn is never shown the tool.
  tools: (turn, _action, ctx) =>
    turn.kind === 'user' && ctx.chatAnswer !== undefined ? [answerQuestion] : [],
  // The connector's list is the authority: a question older than the window is still open,
  // and one a tap answered is not. When it cannot say, the window's own list stays.
  tail: async (turn, action, ctx) => {
    const port = ctx.chatAnswer;
    if (port === undefined) {
      return {};
    }
    try {
      const open = await port.openQuestions(turn.conversation.chat_id, ctx.signal);
      return { open_questions: open.slice(-TAIL_QUESTIONS).map((q) => shown(q, turn, ctx)) };
    } catch (err) {
      const unsupported = err instanceof ChatAnswerError && err.reason === 'unsupported';
      if (!unsupported || !unsupportedLogged.has(action.connector)) {
        if (unsupported) {
          unsupportedLogged.add(action.connector);
        }
        ctx.log.warn('chat.questions_unavailable', {
          connector: action.connector,
          error: errorMessage(err),
        });
      }
      return {};
    }
  },
};
