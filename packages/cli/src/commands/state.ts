import { parseArgs } from 'node:util';

import type { JsonValue, StateEntry } from '@247-agent/core';

import { client, EXIT, reportApiError, UsageError, type Io } from '../io.js';

export const STATE_USAGE = `usage: oa state <ls <ns>|get <ns> <key>|set <ns> <key> <json>|rm <ns> <key>> [options]

ls <ns>                 the keys of a namespace with their values, one per line
get <ns> <key>          one value as JSON; exit 1 when the key is not set
set <ns> <key> <json>   write a value; a text that is not JSON is stored as a string
rm <ns> <key>           delete a key; exit 1 when it was not set

A value that starts with "-" goes last, after the options and "--":
  oa state set ns key --json -- -1
A chat conversation's remembered notes are the namespace chat_notes_<conversation id>;
the id is conversation.id in the result of a turn of the chat task (oa runs show <id>).

options:
  --json                print the response as JSON
  --socket <path>       daemon socket (default: $OA_CORE_SOCKET or /run/247-agent/core.sock)
`;

function line(e: StateEntry, width: number): string {
  return `${e.key.padEnd(width)}  ${JSON.stringify(e.value)}  updated=${e.updated_at}`;
}

/** `set`'s value: JSON when it parses, else the text as a string. */
function valueOf(text: string): JsonValue {
  try {
    return JSON.parse(text) as JsonValue;
  } catch {
    return text;
  }
}

export async function state(args: string[], io: Io): Promise<number> {
  const { values, positionals } = parseArgs({
    args,
    allowPositionals: true,
    options: {
      json: { type: 'boolean', default: false },
      socket: { type: 'string' },
    },
  });
  const [sub, ns, key, value, ...extra] = positionals;
  const want = (n: number, form: string): void => {
    if (positionals.length !== n + 1 || extra.length > 0) {
      throw new UsageError(`state ${form}`);
    }
  };
  const api = client(values.socket);
  try {
    switch (sub) {
      case 'ls': {
        want(1, 'ls takes a namespace');
        const entries = await api.listState(ns ?? '');
        if (values.json) {
          io.out(JSON.stringify({ entries }));
        } else if (entries.length === 0) {
          io.out(`no state in ${ns ?? ''}`);
        } else {
          const width = Math.max(...entries.map((e) => e.key.length));
          for (const e of entries) {
            io.out(line(e, width));
          }
        }
        return EXIT.ok;
      }
      case 'get': {
        want(2, 'get takes a namespace and a key');
        const e = await api.getState(ns ?? '', key ?? '');
        if (e === undefined) {
          io.err(`no state for ${ns ?? ''}/${key ?? ''}`);
          return EXIT.failed;
        }
        io.out(values.json ? JSON.stringify(e) : JSON.stringify(e.value));
        return EXIT.ok;
      }
      case 'set': {
        want(3, 'set takes a namespace, a key and a value');
        const e = await api.putState(ns ?? '', key ?? '', valueOf(value ?? ''));
        io.out(values.json ? JSON.stringify(e) : line(e, e.key.length));
        return EXIT.ok;
      }
      case 'rm': {
        want(2, 'rm takes a namespace and a key');
        const deleted = await api.deleteState(ns ?? '', key ?? '');
        if (values.json) {
          io.out(JSON.stringify({ deleted }));
        } else if (!deleted) {
          io.err(`no state for ${ns ?? ''}/${key ?? ''}`);
        } else {
          io.out(`deleted ${ns ?? ''}/${key ?? ''}`);
        }
        return deleted ? EXIT.ok : EXIT.failed;
      }
      default:
        throw new UsageError(
          sub === undefined ? 'state needs a subcommand' : `unknown subcommand "${sub}"`,
        );
    }
  } catch (err) {
    if (err instanceof UsageError) {
      throw err;
    }
    return reportApiError(err, io);
  }
}
