/**
 * A fake chat connector with the real one's op and event shapes (connectors/chat). By
 * default: `ask` answers itself after `config.delay_ms` by emitting `chat.reply`
 * (approved, i.e. the first option, unless `config.approve` is false) and records the
 * question in the `asked` state key; `send` appends the text to the `sent` state key;
 * `typing` does nothing visible.
 *
 * Switched on by config, as on the real connector:
 * - `emit_sent: true` emits `chat.sent` for every message `send` and `ask` post, with the
 *   real payload and `dedup_key`.
 * - `split_at: <n>` splits plain text over `n` characters with the real connector's
 *   splitter, one message id and one `chat.sent` per part.
 * Always, as on the real connector: a repeated `ref` returns the first result, posts
 * nothing and emits the `chat.sent` events again (the core drops the duplicates).
 *
 * To inspect: `calls` in state lists every op call in order as `{op, args, result}`, a
 * repeated `ref` and `typing` included; `refs` holds what each ref returned. Message ids
 * count up from 1 across restarts (`next_message_id`), so dedup keys never collide.
 */
import { setTimeout as sleep } from 'node:timers/promises';

import { z } from 'zod';

import { splitText } from '../../../../connectors/chat/src/split.ts';
import { defineTool, runConnector, type JsonValue } from '../../../connector-sdk/src/index.ts';

const parseMode = z.enum(['HTML', 'Markdown', 'MarkdownV2']).optional();
const replyTo = z.union([z.number().int(), z.string().min(1)]).optional();
const chatIdArg = z.union([z.string(), z.number()]).optional();

await runConnector({
  tools: (rt) => {
    const config = rt.env.config;
    const approve = config.approve !== false;
    const delayMs = typeof config.delay_ms === 'number' ? config.delay_ms : 50;
    const chatId = String(config.chat_id ?? '1');
    const emitSent = config.emit_sent === true;
    const splitAt = typeof config.split_at === 'number' ? config.split_at : undefined;
    const from = { id: 7, name: 'Fake Human', username: 'fake' };

    /** One op at a time, so the read-modify-writes of state never lose an update. */
    let queue: Promise<unknown> = Promise.resolve();
    const serial = <T>(fn: () => Promise<T>): Promise<T> => {
      const run = queue.then(fn);
      queue = run.catch(() => undefined);
      return run;
    };

    let nextMessageId: number | undefined;
    const newMessageId = async (): Promise<number> => {
      if (nextMessageId === undefined) {
        const stored = await rt.core.getState('next_message_id');
        nextMessageId = typeof stored === 'number' ? stored : 1;
      }
      const id = nextMessageId;
      nextMessageId += 1;
      await rt.core.putState('next_message_id', nextMessageId);
      return id;
    };

    const append = async (key: string, value: JsonValue): Promise<void> => {
      const list = ((await rt.core.getState(key)) ?? []) as JsonValue[];
      list.push(value);
      await rt.core.putState(key, list);
    };

    const refs = async (): Promise<Record<string, JsonValue>> =>
      ((await rt.core.getState('refs')) ?? {}) as Record<string, JsonValue>;

    interface Sent {
      kind: 'message' | 'question';
      parts: string[];
      ids: number[];
      options: string[] | null;
      tap_only: boolean;
      correlation_id: string | undefined;
      ref: string | undefined;
      reply_to: number | string | undefined;
      date: string;
    }
    const emitAll = async (m: Sent): Promise<void> => {
      if (!emitSent) {
        return;
      }
      for (const [i, id] of m.ids.entries()) {
        await rt.core.emitEvent({
          type: 'chat.sent',
          correlation_id: m.correlation_id,
          dedup_key: `chat:sent:${chatId}:${String(id)}`,
          payload: {
            kind: m.kind,
            text: m.parts[i] ?? '',
            message_id: id,
            chat_id: chatId,
            options: m.options,
            tap_only: m.tap_only,
            correlation_id: m.correlation_id ?? null,
            ref: m.ref ?? null,
            reply_to: i === 0 ? (m.reply_to ?? null) : null,
            part: i + 1,
            parts: m.ids.length,
            date: m.date,
          },
        });
      }
    };

    return [
      defineTool({
        name: 'ask',
        input: {
          text: z.string(),
          correlation_id: z.string().optional(),
          options: z.array(z.string()).optional(),
          tap_only: z.boolean().optional(),
          parse_mode: parseMode,
          reply_to: replyTo,
          chat_id: chatIdArg,
          ref: z.string().optional(),
        },
        handler: (args) =>
          serial(async () => {
            const options = args.options ?? ['Approve', 'Reject'];
            const known = args.ref === undefined ? undefined : (await refs())[args.ref];
            if (known !== undefined) {
              const stored = known as { message_id: number; options: string[]; date: string };
              await emitAll({
                kind: 'question',
                parts: [args.text],
                ids: [stored.message_id],
                options: stored.options,
                tap_only: args.tap_only === true,
                correlation_id: args.correlation_id,
                ref: args.ref,
                reply_to: args.reply_to,
                date: stored.date,
              });
              const result = { message_id: stored.message_id, chat_id: chatId, options };
              await append('calls', { op: 'ask', args, result } as JsonValue);
              return result;
            }
            const message_id = await newMessageId();
            const date = new Date().toISOString();
            await append('asked', args.text);
            if (args.ref !== undefined) {
              await rt.core.putState('refs', {
                ...(await refs()),
                [args.ref]: { message_id, options, date },
              });
            }
            await emitAll({
              kind: 'question',
              parts: [args.text],
              ids: [message_id],
              options,
              tap_only: args.tap_only === true,
              correlation_id: args.correlation_id,
              ref: args.ref,
              reply_to: args.reply_to,
              date,
            });
            void (async () => {
              await sleep(delayMs);
              const choice = approve ? options[0] : (options[1] ?? options[0]);
              await rt.core.emitEvent({
                type: 'chat.reply',
                correlation_id: args.correlation_id,
                dedup_key: `chat:reply:${chatId}:${String(message_id)}`,
                payload: {
                  correlation_id: args.correlation_id ?? null,
                  approved: approve,
                  choice: choice ?? '',
                  text: choice ?? '',
                  from,
                  message_id,
                  chat_id: chatId,
                  answer_message_id: null,
                },
              });
            })().catch((err: unknown) => {
              rt.log(`reply failed: ${err instanceof Error ? err.message : String(err)}`);
            });
            const result = { message_id, chat_id: chatId, options };
            await append('calls', { op: 'ask', args, result } as JsonValue);
            return result;
          }),
      }),
      defineTool({
        name: 'send',
        input: {
          text: z.string(),
          parse_mode: parseMode,
          reply_to: replyTo,
          chat_id: chatIdArg,
          correlation_id: z.string().optional(),
          ref: z.string().optional(),
        },
        handler: (args) =>
          serial(async () => {
            const parts =
              splitAt === undefined || args.parse_mode !== undefined
                ? [args.text]
                : splitText(args.text, splitAt);
            const message = {
              kind: 'message' as const,
              parts,
              options: null,
              tap_only: false,
              correlation_id: args.correlation_id,
              ref: args.ref,
              reply_to: args.reply_to,
            };
            const known = args.ref === undefined ? undefined : (await refs())[args.ref];
            if (known !== undefined) {
              const stored = known as { message_ids: number[]; date: string };
              await emitAll({ ...message, ids: stored.message_ids, date: stored.date });
              const result = {
                message_id: stored.message_ids[0] ?? 0,
                chat_id: chatId,
                message_ids: stored.message_ids,
              };
              await append('calls', { op: 'send', args, result } as JsonValue);
              return result;
            }
            const ids: number[] = [];
            while (ids.length < parts.length) {
              ids.push(await newMessageId());
            }
            const date = new Date().toISOString();
            await append('sent', args.text);
            if (args.ref !== undefined) {
              await rt.core.putState('refs', {
                ...(await refs()),
                [args.ref]: { message_ids: ids, date },
              });
            }
            await emitAll({ ...message, ids, date });
            const result = { message_id: ids[0] ?? 0, chat_id: chatId, message_ids: ids };
            await append('calls', { op: 'send', args, result } as JsonValue);
            return result;
          }),
      }),
      defineTool({
        name: 'typing',
        input: { chat_id: chatIdArg },
        handler: (args) =>
          serial(async () => {
            const result = { chat_id: chatId };
            await append('calls', { op: 'typing', args, result } as JsonValue);
            return result;
          }),
      }),
    ];
  },
});
