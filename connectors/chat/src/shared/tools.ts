import { z } from 'zod';

import { defineTool, toJson, type ToolDef } from '@247-agent/connector-sdk';

import type { Bot } from './types.js';

const parseMode = z.enum(['HTML', 'Markdown', 'MarkdownV2']).optional();
const chatId = z.union([z.string(), z.number()]).optional();
/** A message id, as `send` or a `chat.message` gave it. */
const replyTo = z.union([z.number().int(), z.string().min(1)]).optional();
/** Idempotency key: a repeat returns the first result and posts nothing. */
const ref = z.string().min(1).max(200).optional();

/** A question's message id, as `ask` returned it. */
const messageId = z.union([z.number().int(), z.string().min(1)]);

/** The ops this connector registers, in the order `tools/list` returns them. */
export function chatTools(b: Bot): ToolDef[] {
  return [
    defineTool({
      name: 'send',
      description:
        'Posts a message to the configured chat; plain text over the limit of the service goes out in parts. Returns {message_id, chat_id, message_ids}. reply_to quotes an earlier message (its message id); a repeated ref returns the first result and posts nothing.',
      input: {
        text: z.string().min(1),
        parse_mode: parseMode,
        reply_to: replyTo,
        chat_id: chatId,
        correlation_id: z.string().optional(),
        ref,
      },
      handler: async (args) => toJson(await b.send(args)),
    }),
    defineTool({
      name: 'ask',
      description:
        'Posts a question with its options (Approve/Reject unless given) as buttons, reactions or a numbered list, whichever the service has, and emits the answer as a chat.reply event carrying correlation_id. tap_only marks a question only a tap may answer. Returns {message_id, chat_id, options}; a repeated ref returns the first result and posts nothing.',
      input: {
        text: z.string().min(1),
        correlation_id: z.string().optional(),
        options: z.array(z.string().min(1)).min(1).max(20).optional(),
        tap_only: z.boolean().optional(),
        question_id: z.string().min(1).max(200).optional(),
        parse_mode: parseMode,
        reply_to: replyTo,
        chat_id: chatId,
        ref,
      },
      handler: async (args) => toJson(await b.ask(args)),
    }),
    defineTool({
      name: 'typing',
      description:
        'Shows a typing indicator in the configured chat, or an allowed chat_id, for about five seconds or until the next message. Returns {chat_id}.',
      input: { chat_id: chatId },
      handler: async (args) => toJson(await b.typing(args)),
    }),
    defineTool({
      name: 'questions',
      description:
        'Lists the open questions of the configured chat, or an allowed chat_id, oldest first: {chat_id, questions: [{message_id, chat_id, text, options, tap_only, correlation_id, asked_at}]}. text is null for a question asked before its text was kept.',
      input: { chat_id: chatId },
      handler: async (args) => toJson(await b.questions(args)),
    }),
    defineTool({
      name: 'answer',
      // Whoever calls it names the user: an agent gets it only by naming it in its grant.
      explicitGrant: true,
      description:
        "Answers an open question on behalf of the user in `from`, exactly as their tap on `option` would: the first answer wins, approvers applies to `from`, a tap_only question is refused, the buttons go, the bot posts which option it recorded, and chat.reply is emitted. option must equal one of the question's options. The caller vouches for `from`; an agent gets this op only when its task names it in `ops`. A repeated ref returns the first outcome and answers nothing. Returns {message_id, chat_id, choice, approved, correlation_id, from}.",
      input: {
        message_id: messageId,
        option: z.string().min(1),
        from: z.object({
          id: z.union([z.number().int(), z.string().min(1), z.null()]),
          name: z.string().default(''),
          username: z.string().nullable().default(null),
        }),
        chat_id: chatId,
        answer_message_id: messageId.optional(),
        ref,
      },
      handler: async (args) => toJson(await b.answer(args)),
    }),
    defineTool({
      name: 'close',
      // Ends a question nobody answered here: an agent gets it only by naming it.
      explicitGrant: true,
      description:
        'Closes the open question that was asked with question_id, because it was answered in another chat: its buttons go, it takes no more answers, no chat.reply is emitted, and text, when given, is posted in reply to it. The daemon calls it; an agent gets this op only when its task names it in `ops`. Returns {closed}, 0 when no such question is open.',
      input: { question_id: z.string().min(1).max(200), text: z.string().min(1).optional() },
      handler: async (args) => toJson(await b.close(args)),
    }),
  ];
}
