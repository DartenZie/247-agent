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
 * - `allowed_chat_ids: [...]` are the other chats `chat_id` may name; any other is refused.
 * - `auto_reply: false` never answers a question: it stays open.
 * - `fail_send_containing: [...]` makes `send` fail, posting nothing, for a text that
 *   contains any of these strings: the chat is down for those messages.
 * - `fail_send_transient: true` marks that failure as one a retry may cure.
 * - `fail_send_after_parts: <n>` makes `send` of a text split into more than `n` parts
 *   post the first `n` and then fail, every time: the chat goes down halfway.
 * - `exit_after_ask: <n>` makes the process exit after `ask` did its work (a first one
 *   posted, a repeat found its ref) and before it answers, `n` times in all: the core
 *   never learns the outcome.
 * - `approvers: [...]` are the user ids `answer` and `tap` accept; unset, anyone.
 * - `answer_ops: false` registers neither `questions` nor `answer`: an older connector.
 * - `first_message_id: <n>` starts the message ids at `n`, so two fakes never share one.
 *
 * A question `ask` leaves open (`auto_reply: false`) is kept in the `pending` state key as
 * the real connector keeps it (`connectors/chat/src/shared/answers.ts`): `questions` lists the open
 * ones of a chat, `answer` answers one with the real checks, a repeated `ref` returning the
 * first outcome, and records its confirmation in the `recorded` state key. The test-only op
 * `tap {message_id, option, from?, chat_id?}` is a person's tap: it answers an open question
 * (approvers apply) and emits its `chat.reply`, or returns `{answered: false}`.
 *
 * Always, as on the real connector: the op's `chat_id` (the configured one when unset) is
 * the chat of its result, its events and their dedup keys. A repeated `ref` with the same
 * message returns the first result, posts nothing and emits its `chat.sent` again (the
 * core drops the duplicates); with another message it returns the first result and does
 * nothing else; a `ref` used by the other op is refused.
 *
 * `question_id` on `ask` and the op `close {question_id, text?}` work as on the real one.
 *
 * To inspect: `calls` in state lists every op call in order as `{op, args, result}`, a
 * repeated `ref` and `typing` included; `refs` holds what each ref did. Message ids
 * count up from 1 across restarts (`next_message_id`), so dedup keys never collide.
 */
import { setTimeout as sleep } from 'node:timers/promises';

import { z } from 'zod';

import {
  answerResult,
  checkAnswer,
  findByRef,
  isOpen,
  keptText,
  openQuestions,
  recordedFor,
  replyDedupKey,
  type QuestionState,
} from '../../../../connectors/chat/src/shared/answers.ts';
import { splitText } from '../../../../connectors/chat/src/shared/split.ts';
import { defineTool, runConnector, type JsonValue } from '../../../connector-sdk/src/index.ts';

const parseMode = z.enum(['HTML', 'Markdown', 'MarkdownV2']).optional();
const replyTo = z.union([z.number().int(), z.string().min(1)]).optional();
const chatIdArg = z.union([z.string(), z.number()]).optional();

interface Sent {
  kind: 'message' | 'question';
  chat_id: string;
  parts: string[];
  options: string[] | null;
  tap_only: boolean;
  correlation_id: string | undefined;
  ref: string | undefined;
  reply_to: number | string | undefined;
  parse_mode: string | undefined;
}

interface Stored {
  op: 'send' | 'ask';
  chat_id: string;
  message_ids: number[];
  options: string[] | null;
  hash: string;
  date: string;
}

/** What makes two calls under one ref the same message, as the real connector judges. */
const hashOf = (m: Sent): string =>
  JSON.stringify([
    m.kind,
    m.chat_id,
    m.parts,
    m.options,
    m.tap_only,
    m.correlation_id ?? null,
    m.reply_to ?? null,
    m.parse_mode ?? null,
  ]);

await runConnector({
  tools: (rt) => {
    const config = rt.env.config;
    const approve = config.approve !== false;
    const autoReply = config.auto_reply !== false;
    const delayMs = typeof config.delay_ms === 'number' ? config.delay_ms : 50;
    const chatId = String(config.chat_id ?? '1');
    const allowed = new Set([
      chatId,
      ...(Array.isArray(config.allowed_chat_ids) ? config.allowed_chat_ids.map(String) : []),
    ]);
    const emitSent = config.emit_sent === true;
    const splitAt = typeof config.split_at === 'number' ? config.split_at : undefined;
    const failSend = Array.isArray(config.fail_send_containing)
      ? config.fail_send_containing.map(String)
      : [];
    const failAfterParts =
      typeof config.fail_send_after_parts === 'number' ? config.fail_send_after_parts : undefined;
    const from = { id: 7, name: 'Fake Human', username: 'fake' };
    const approvers = Array.isArray(config.approvers) ? config.approvers.map(String) : undefined;
    const mayAnswer = (id: number | string | null): boolean =>
      approvers === undefined || (id !== null && approvers.includes(String(id)));
    const answerOps = config.answer_ops !== false;
    const exitAfterAsk = typeof config.exit_after_ask === 'number' ? config.exit_after_ask : 0;
    /** `exit_after_ask`: dies before answering while the count in state allows. */
    const maybeExit = async (): Promise<void> => {
      const exits = ((await rt.core.getState('exits_after_ask')) ?? 0) as number;
      if (exits < exitAfterAsk) {
        await rt.core.putState('exits_after_ask', exits + 1);
        process.exit(1);
      }
    };

    const target = (arg: string | number | undefined): string => {
      if (arg === undefined) {
        return chatId;
      }
      if (!allowed.has(String(arg))) {
        throw new Error('chat_id is not the configured chat_id or one of allowed_chat_ids');
      }
      return String(arg);
    };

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
        nextMessageId =
          typeof stored === 'number'
            ? stored
            : typeof config.first_message_id === 'number'
              ? config.first_message_id
              : 1;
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

    const pendingOf = async (): Promise<Record<string, QuestionState>> =>
      ((await rt.core.getState('pending')) ?? {}) as unknown as Record<string, QuestionState>;
    const savePending = (pending: Record<string, QuestionState>): Promise<void> =>
      rt.core.putState('pending', pending as unknown as JsonValue);
    const idOfKey = (key: string): number | string => {
      const id = key.slice(key.lastIndexOf(':') + 1);
      return /^\d+$/.test(id) ? Number(id) : id;
    };
    const emitReply = async (
      key: string,
      q: QuestionState,
      choice: string,
      by: { id: number | string | null; name: string; username: string | null },
      answerMessageId: number | string | null,
      ref: string | null,
    ): Promise<void> => {
      await rt.core.emitEvent({
        type: 'chat.reply',
        correlation_id: q.correlation_id ?? undefined,
        dedup_key: replyDedupKey(q, idOfKey(key)),
        payload: {
          correlation_id: q.correlation_id,
          approved: q.options[0] === choice,
          choice,
          text: choice,
          from: by,
          message_id: idOfKey(key),
          chat_id: q.chat_id,
          answer_message_id: answerMessageId,
          ref,
          ...(q.question_id === undefined ? {} : { question_id: q.question_id }),
        },
      });
    };

    const refs = async (): Promise<Record<string, Stored>> =>
      ((await rt.core.getState('refs')) ?? {}) as unknown as Record<string, Stored>;

    /** What a ref stored for this op, `'other'` for another message under it. */
    const lookup = async (m: Sent, op: Stored['op']): Promise<Stored | 'other' | undefined> => {
      if (m.ref === undefined) {
        return undefined;
      }
      const stored = (await refs())[m.ref];
      if (stored === undefined) {
        return undefined;
      }
      if (stored.op !== op) {
        throw new Error(`ref "${m.ref}" was used by ${stored.op}`);
      }
      return stored.hash === hashOf(m) ? stored : 'other';
    };

    const remember = async (m: Sent, stored: Stored): Promise<void> => {
      if (m.ref !== undefined) {
        await rt.core.putState('refs', { ...(await refs()), [m.ref]: stored } as JsonValue);
      }
    };

    const emitAll = async (m: Sent, ids: number[], date: string): Promise<void> => {
      if (!emitSent) {
        return;
      }
      for (const [i, id] of ids.entries()) {
        await rt.core.emitEvent({
          type: 'chat.sent',
          correlation_id: m.correlation_id,
          dedup_key: `chat:sent:${m.chat_id}:${String(id)}`,
          payload: {
            kind: m.kind,
            text: m.parts[i] ?? '',
            message_id: id,
            chat_id: m.chat_id,
            options: m.options,
            tap_only: m.tap_only,
            correlation_id: m.correlation_id ?? null,
            ref: m.ref ?? null,
            reply_to: i === 0 ? (m.reply_to ?? null) : null,
            part: i + 1,
            parts: ids.length,
            date,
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
          question_id: z.string().optional(),
          parse_mode: parseMode,
          reply_to: replyTo,
          chat_id: chatIdArg,
          ref: z.string().optional(),
        },
        handler: (args) =>
          serial(async () => {
            const question: Sent = {
              kind: 'question',
              chat_id: target(args.chat_id),
              parts: [args.text],
              options: args.options ?? ['Approve', 'Reject'],
              tap_only: args.tap_only === true,
              correlation_id: args.correlation_id,
              ref: args.ref,
              reply_to: args.reply_to,
              parse_mode: args.parse_mode,
            };
            const known = await lookup(question, 'ask');
            if (known !== undefined) {
              const stored = known === 'other' ? (await refs())[args.ref ?? ''] : known;
              if (stored === undefined) {
                throw new Error('fake-chat: the ref vanished');
              }
              if (known !== 'other') {
                await emitAll(question, stored.message_ids, stored.date);
              }
              const result = {
                message_id: stored.message_ids[0] ?? 0,
                chat_id: stored.chat_id,
                options: stored.options ?? [],
              };
              await append('calls', { op: 'ask', args, result } as JsonValue);
              await maybeExit();
              return result;
            }
            const message_id = await newMessageId();
            const date = new Date().toISOString();
            const options = question.options ?? [];
            await append('asked', args.text);
            await remember(question, {
              op: 'ask',
              chat_id: question.chat_id,
              message_ids: [message_id],
              options,
              hash: hashOf(question),
              date,
            });
            await emitAll(question, [message_id], date);
            if (!autoReply) {
              const pending = await pendingOf();
              pending[`${question.chat_id}:${String(message_id)}`] = {
                correlation_id: args.correlation_id ?? null,
                options,
                chat_id: question.chat_id,
                tap_only: question.tap_only,
                asked_at: date,
                text: keptText(args.text),
                ...(args.question_id === undefined ? {} : { question_id: args.question_id }),
              };
              await savePending(pending);
            }
            if (autoReply) {
              void (async () => {
                await sleep(delayMs);
                const choice = approve ? options[0] : (options[1] ?? options[0]);
                await rt.core.emitEvent({
                  type: 'chat.reply',
                  correlation_id: args.correlation_id,
                  dedup_key: `chat:reply:${question.chat_id}:${String(message_id)}`,
                  payload: {
                    correlation_id: args.correlation_id ?? null,
                    approved: approve,
                    choice: choice ?? '',
                    text: choice ?? '',
                    from,
                    message_id,
                    chat_id: question.chat_id,
                    answer_message_id: null,
                    ref: null,
                  },
                });
              })().catch((err: unknown) => {
                rt.log(`reply failed: ${err instanceof Error ? err.message : String(err)}`);
              });
            }
            const result = { message_id, chat_id: question.chat_id, options };
            await append('calls', { op: 'ask', args, result } as JsonValue);
            await maybeExit();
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
            if (failSend.some((t) => args.text.includes(t))) {
              await append('calls', { op: 'send', args, result: 'failed' } as JsonValue);
              throw Object.assign(new Error('fake-chat: the chat is down'), {
                transient: config.fail_send_transient === true,
              });
            }
            const message: Sent = {
              kind: 'message',
              chat_id: target(args.chat_id),
              parts:
                splitAt === undefined || args.parse_mode !== undefined
                  ? [args.text]
                  : splitText(args.text, splitAt),
              options: null,
              tap_only: false,
              correlation_id: args.correlation_id,
              ref: args.ref,
              reply_to: args.reply_to,
              parse_mode: args.parse_mode,
            };
            if (failAfterParts !== undefined && message.parts.length > failAfterParts) {
              const ids: number[] = [];
              while (ids.length < failAfterParts) {
                ids.push(await newMessageId());
              }
              await emitAll(message, ids, new Date().toISOString());
              await append('calls', { op: 'send', args, result: 'partial' } as JsonValue);
              throw new Error(
                `fake-chat: the chat went down after ${String(failAfterParts)} parts`,
              );
            }
            const known = await lookup(message, 'send');
            if (known !== undefined) {
              const stored = known === 'other' ? (await refs())[args.ref ?? ''] : known;
              if (stored === undefined) {
                throw new Error('fake-chat: the ref vanished');
              }
              if (known !== 'other') {
                await emitAll(message, stored.message_ids, stored.date);
              }
              const result = {
                message_id: stored.message_ids[0] ?? 0,
                chat_id: stored.chat_id,
                message_ids: stored.message_ids,
              };
              await append('calls', { op: 'send', args, result } as JsonValue);
              return result;
            }
            const ids: number[] = [];
            while (ids.length < message.parts.length) {
              ids.push(await newMessageId());
            }
            const date = new Date().toISOString();
            await append('sent', args.text);
            await remember(message, {
              op: 'send',
              chat_id: message.chat_id,
              message_ids: ids,
              options: null,
              hash: hashOf(message),
              date,
            });
            await emitAll(message, ids, date);
            const result = { message_id: ids[0] ?? 0, chat_id: message.chat_id, message_ids: ids };
            await append('calls', { op: 'send', args, result } as JsonValue);
            return result;
          }),
      }),
      defineTool({
        name: 'typing',
        input: { chat_id: chatIdArg },
        handler: (args) =>
          serial(async () => {
            const result = { chat_id: target(args.chat_id) };
            await append('calls', { op: 'typing', args, result } as JsonValue);
            return result;
          }),
      }),
      defineTool({
        name: 'tap',
        input: {
          message_id: z.union([z.number().int(), z.string()]),
          option: z.string(),
          chat_id: chatIdArg,
          from: z
            .object({
              id: z.union([z.number(), z.string(), z.null()]),
              name: z.string(),
              username: z.string().nullable(),
            })
            .optional(),
        },
        handler: (args) =>
          serial(async () => {
            const chat = target(args.chat_id);
            const by = args.from ?? from;
            const key = `${chat}:${String(args.message_id)}`;
            const pending = await pendingOf();
            const q = pending[key];
            let result: JsonValue = { answered: false };
            if (q?.answered !== undefined && !q.answered.emitted) {
              await emitReply(
                key,
                q,
                q.answered.choice,
                q.answered.from,
                q.answered.answer_message_id,
                q.answered.ref,
              );
              q.answered.emitted = true;
              await savePending(pending);
            } else if (isOpen(q) && q.options.includes(args.option) && mayAnswer(by.id)) {
              await emitReply(key, q, args.option, by, null, null);
              // eslint-disable-next-line @typescript-eslint/no-dynamic-delete
              delete pending[key];
              await savePending(pending);
              result = { answered: true, choice: args.option };
            }
            await append('calls', { op: 'tap', args, result } as JsonValue);
            return result;
          }),
      }),
      defineTool({
        name: 'close',
        input: { question_id: z.string(), text: z.string().optional() },
        handler: (args) =>
          serial(async () => {
            const pending = await pendingOf();
            const open = Object.entries(pending).filter(
              ([, q]) => q.question_id === args.question_id && isOpen(q),
            );
            await savePending(
              Object.fromEntries(
                Object.entries(pending).filter(([k]) => !open.some(([o]) => o === k)),
              ),
            );
            const result = { closed: open.length };
            await append('calls', { op: 'close', args, result } as JsonValue);
            return result;
          }),
      }),
      ...(answerOps
        ? [
            defineTool({
              name: 'questions',
              input: { chat_id: chatIdArg },
              handler: (args) =>
                serial(async () => {
                  const chat = target(args.chat_id);
                  const result = {
                    chat_id: chat,
                    questions: openQuestions(await pendingOf(), chat, idOfKey),
                  };
                  await append('calls', { op: 'questions', args, result } as JsonValue);
                  return result;
                }),
            }),
            defineTool({
              name: 'answer',
              input: {
                message_id: z.union([z.number().int(), z.string().min(1)]),
                option: z.string().min(1),
                from: z.object({
                  id: z.union([z.number().int(), z.string().min(1), z.null()]),
                  name: z.string().default(''),
                  username: z.string().nullable().default(null),
                }),
                chat_id: chatIdArg,
                answer_message_id: z.union([z.number().int(), z.string().min(1)]).optional(),
                ref: z.string().optional(),
              },
              handler: (args) =>
                serial(async () => {
                  const chat = target(args.chat_id);
                  const pending = await pendingOf();
                  const known = findByRef(pending, args.ref);
                  if (known !== undefined) {
                    const [key, q] = known;
                    if (!q.answered.emitted) {
                      await emitReply(
                        key,
                        q,
                        q.answered.choice,
                        q.answered.from,
                        q.answered.answer_message_id,
                        q.answered.ref,
                      );
                      q.answered.emitted = true;
                      await savePending(pending);
                    }
                    const result = answerResult(idOfKey(key), q);
                    await append('calls', {
                      op: 'answer',
                      args,
                      result,
                      repeat: true,
                    } as JsonValue);
                    return result;
                  }
                  const key = `${chat}:${String(args.message_id)}`;
                  const q = pending[key];
                  let choice: string;
                  try {
                    choice = checkAnswer(q, chat, args, mayAnswer);
                  } catch (err) {
                    await append('calls', {
                      op: 'answer',
                      args,
                      result: `refused: ${(err as Error).message}`,
                    } as JsonValue);
                    throw err;
                  }
                  if (q === undefined) {
                    throw new Error('unreachable');
                  }
                  const answered = {
                    ref: args.ref ?? null,
                    choice,
                    from: args.from,
                    answer_message_id: args.answer_message_id ?? null,
                    at: new Date().toISOString(),
                    emitted: false,
                  };
                  q.answered = answered;
                  await savePending(pending);
                  await emitReply(
                    key,
                    q,
                    choice,
                    args.from,
                    answered.answer_message_id,
                    answered.ref,
                  );
                  answered.emitted = true;
                  await savePending(pending);
                  await append('recorded', recordedFor(choice, args.from));
                  const result = answerResult(idOfKey(key), { ...q, answered });
                  await append('calls', { op: 'answer', args, result } as JsonValue);
                  return result;
                }),
            }),
          ]
        : []),
    ];
  },
});
