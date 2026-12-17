import { parseArgs } from 'node:util';

import type { ConversationEntry, ConversationRecord, ModelInputRecord } from '@247-agent/core';

import { client, EXIT, reportApiError, UsageError, type Io } from '../io.js';

export const CHAT_USAGE = `usage: oa chat <ls|show <id>|log <id>|input <run>|compact <id>|reset <id>> [options]

ls            the conversations of chat tasks, most recently active first: id, connector,
              chat, last activity, the run that holds it, whether a compaction is asked for
show <id>     one conversation: its summary and the last entry it covers, the input size
              of its last model call, and its remembered notes (no open questions: the
              tail of a run's input shows those, oa chat input)
log <id>      the entries, oldest first, the summarised ones too: time, id, who (with the
              run of the assistant's), text. Entries retention.conversations deleted are
              gone from here; a summary they leave stays until all it covers is gone
input <run>   what each model call of a chat run was sent: system, messages and tools of
              each reply call, the prompt and input of a summary call (secrets redacted)
compact <id>  ask for a compaction; the conversation's next turn makes it before it
              calls the model
reset <id>    start the window afresh: no summary, and the next turn reads only what
              comes after; the entries stay. Refused while a turn holds the conversation

options:
  -n, --limit <n>       ls: how many (default 100); log: the oldest n entries (default 1000)
  --last <n>            log: the newest n entries instead
  --after <id>          log: entries after this entry id
  --call <name>         input: only this call (reply:1, summary:size, …)
  --json                print the response as JSON
  --socket <path>       daemon socket (default: $OA_CORE_SOCKET or /run/247-agent/core.sock)
`;

function positiveInt(flag: string, value: string): number {
  const n = Number(value);
  if (!Number.isInteger(n) || n <= 0) {
    throw new UsageError(`chat: ${flag} must be a positive integer`);
  }
  return n;
}

function conversationId(raw: string | undefined, sub: string): number {
  if (raw === undefined || !/^[1-9]\d*$/.test(raw)) {
    throw new UsageError(`chat ${sub} takes one conversation id (a number, from oa chat ls)`);
  }
  return Number(raw);
}

function conversationLine(c: ConversationRecord): string {
  const held = c.held_by === null ? '' : `  held_by=${c.held_by}`;
  const asked = c.compact_requested_at === null ? '' : '  compaction asked';
  return `${String(c.id).padStart(4)}  ${c.connector}  chat=${c.chat_id}  ${c.last_activity}${held}${asked}`;
}

/** Who an entry is from, as `oa chat log` prints it. */
function who(e: ConversationEntry): string {
  const c = (e.content ?? {}) as Record<string, unknown>;
  const from = (c.from ?? {}) as Record<string, unknown>;
  switch (e.role) {
    case 'user':
      return `${typeof from.name === 'string' ? from.name : 'person'}${e.kind === 'reply' ? ' (answer)' : ''}`;
    case 'assistant':
      return e.kind === 'tool_call'
        ? `assistant calls ${String(c.name)}`
        : `assistant${e.kind === 'notice' ? ` (${String(c.fixed)} message)` : ''}`;
    case 'tool':
      return `tool ${String(c.name)} (${String(c.outcome)})`;
    case 'daemon':
      return typeof c.sender === 'string' ? `daemon ${c.sender}` : `daemon ${e.kind}`;
  }
}

function entryLines(e: ConversationEntry): string[] {
  const run = e.role === 'assistant' && e.run_id !== null ? `  run=${e.run_id}` : '';
  const head = `${e.ts}  #${String(e.id)}  ${who(e)}${run}`;
  const c = (e.content ?? {}) as Record<string, unknown>;
  const text = e.text ?? (e.kind === 'tool_call' ? JSON.stringify(c.input ?? null) : '');
  return [head, ...(text === '' ? [] : text.split('\n').map((l) => `    ${l}`))];
}

function inputLines(r: ModelInputRecord): string[] {
  const i = r.input;
  const head = `${r.ts}  ${r.name}  ${i.provider}/${i.model}  max_tokens=${String(i.max_tokens)}${i.effort === undefined ? '' : `  effort=${i.effort}`}`;
  if (i.kind === 'call') {
    return [head, '  system:', ...indent(i.system ?? ''), '  input:', ...indent(i.input)];
  }
  return [
    `${head}  tool_choice=${i.tool_choice ?? '-'}`,
    '  system:',
    ...i.system.flatMap((b, n) => systemLines(b, n)),
    `  tools: ${i.tools.map((t) => String((t as { name?: unknown }).name)).join(', ') || '-'}`,
    '  messages:',
    ...i.messages.flatMap((m) => indent(JSON.stringify(m))),
  ];
}

const indent = (text: string): string[] => text.split('\n').map((l) => `    ${l}`);

/** A system block: a line saying which and whether cached, then its text as written. */
function systemLines(block: unknown, n: number): string[] {
  const b = (block ?? {}) as { text?: unknown; cache?: unknown };
  const text = typeof b.text === 'string' ? b.text : JSON.stringify(block);
  return [
    `    [block ${String(n + 1)}${b.cache === true ? ', cached' : ''}]`,
    ...indent(indent(text).join('\n')),
  ];
}

export async function chat(args: string[], io: Io): Promise<number> {
  const { values, positionals } = parseArgs({
    args,
    allowPositionals: true,
    options: {
      limit: { type: 'string', short: 'n' },
      after: { type: 'string' },
      last: { type: 'string' },
      call: { type: 'string' },
      json: { type: 'boolean', default: false },
      socket: { type: 'string' },
    },
  });
  const [sub, arg, ...extra] = positionals;
  if (extra.length > 0) {
    throw new UsageError('chat: too many arguments');
  }
  const api = client(values.socket);
  const out = (body: unknown, lines: () => string[]): void => {
    if (values.json) {
      io.out(JSON.stringify(body));
    } else {
      for (const l of lines()) {
        io.out(l);
      }
    }
  };
  try {
    switch (sub) {
      case 'ls': {
        if (arg !== undefined) {
          throw new UsageError('chat ls takes no argument');
        }
        const limit = values.limit === undefined ? undefined : positiveInt('--limit', values.limit);
        const list = await api.listConversations(limit);
        out({ conversations: list }, () =>
          list.length === 0 ? ['no conversations'] : list.map(conversationLine),
        );
        return EXIT.ok;
      }
      case 'show': {
        const body = await api.getConversation(conversationId(arg, 'show'));
        const c = body.conversation;
        out(body, () => [
          `conversation ${String(c.id)}  ${c.connector}  chat=${c.chat_id}`,
          `created     ${c.created_at}`,
          `active      ${c.last_activity}`,
          `held by     ${c.held_by ?? '-'}`,
          `input       ${c.input_tokens === null ? '-' : `${String(c.input_tokens)} tokens in the last call`}`,
          `compaction  ${c.compact_requested_at === null ? '-' : `asked at ${c.compact_requested_at}`}`,
          `summary     ${c.summary === null ? '-' : `up to entry #${String(c.summary_upto)}`}`,
          ...(c.summary === null ? [] : indent(c.summary)),
          `notes       ${body.notes.length === 0 ? '-' : `state namespace ${body.notes_namespace}`}`,
          ...body.notes.map((n) => `    ${n.key}: ${JSON.stringify(n.value)}`),
        ]);
        return EXIT.ok;
      }
      case 'log': {
        const id = conversationId(arg, 'log');
        if (values.last !== undefined && values.limit !== undefined) {
          throw new UsageError(
            'chat log: give --limit (the oldest) or --last (the newest), not both',
          );
        }
        const body = await api.getConversationEntries(id, {
          after: values.after === undefined ? undefined : positiveInt('--after', values.after),
          limit: values.limit === undefined ? undefined : positiveInt('--limit', values.limit),
          last: values.last === undefined ? undefined : positiveInt('--last', values.last),
        });
        if (values.json) {
          for (const e of body.entries) {
            io.out(JSON.stringify(e));
          }
          return EXIT.ok;
        }
        out(body, () =>
          body.entries.length === 0 ? ['no entries'] : body.entries.flatMap(entryLines),
        );
        return EXIT.ok;
      }
      case 'input': {
        if (arg === undefined) {
          throw new UsageError('chat input takes one run id');
        }
        const body = await api.getRunInputs(arg, { name: values.call });
        const inputs = body.inputs;
        if (values.call !== undefined && inputs.length === 0) {
          io.err(`run ${arg} has no model call named ${values.call}`);
          return EXIT.failed;
        }
        out({ run_id: body.run_id, inputs }, () =>
          inputs.length === 0 ? [`run ${arg} made no model call`] : inputs.flatMap(inputLines),
        );
        return EXIT.ok;
      }
      case 'compact': {
        const body = await api.compactConversation(conversationId(arg, 'compact'));
        out(body, () => [
          `conversation ${String(body.conversation.id)}: compaction asked; its next turn makes it`,
        ]);
        return EXIT.ok;
      }
      case 'reset': {
        const body = await api.resetConversation(conversationId(arg, 'reset'));
        const c = body.conversation;
        out(body, () => [
          `conversation ${String(c.id)}: window reset; the next turn starts after entry #${String(c.summary_upto ?? 0)}, with no summary`,
        ]);
        return EXIT.ok;
      }
      default:
        throw new UsageError(
          'chat: usage is oa chat <ls|show <id>|log <id>|input <run>|compact <id>|reset <id>>',
        );
    }
  } catch (err) {
    return reportApiError(err, io);
  }
}
