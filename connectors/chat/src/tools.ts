import { z } from 'zod';

import { defineTool, toJson, type ToolDef } from '@247-agent/connector-sdk';

import type { AskArgs, SendArgs, SentMessage, SentText, TypingArgs } from './bot.js';

const parseMode = z.enum(['HTML', 'Markdown', 'MarkdownV2']).optional();
const chatId = z.union([z.string(), z.number()]).optional();
/** A Telegram message id, or a Matrix event id. */
const replyTo = z.union([z.number().int(), z.string().min(1)]).optional();
/** Idempotency key: a repeat returns the first result and posts nothing. */
const ref = z.string().min(1).max(200).optional();

/** What the ops need from either backend. */
export interface Bot {
  send(args: SendArgs): Promise<SentText>;
  ask(args: AskArgs): Promise<SentMessage & { options: string[] }>;
  typing(args: TypingArgs): Promise<{ chat_id: string }>;
}

/** The ops this connector registers, in the order `tools/list` returns them. */
export function chatTools(b: Bot): ToolDef[] {
  return [
    defineTool({
      name: 'send',
      description:
        'Posts a message to the configured chat; plain text over the backend limit goes out in parts. Returns {message_id, chat_id, message_ids}. reply_to quotes an earlier message (a Telegram message id, or a Matrix event id); a repeated ref returns the first result and posts nothing.',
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
        'Posts a question with its options (Approve/Reject unless given) as inline buttons on Telegram or keycap reactions on Matrix, and emits the answer as a chat.reply event carrying correlation_id. tap_only marks a question only a tap may answer. Returns {message_id, chat_id, options}; a repeated ref returns the first result and posts nothing.',
      input: {
        text: z.string().min(1),
        correlation_id: z.string().optional(),
        options: z.array(z.string().min(1)).min(1).max(20).optional(),
        tap_only: z.boolean().optional(),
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
  ];
}
