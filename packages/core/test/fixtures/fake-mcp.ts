/**
 * A generic fake connector for supervisor tests: `echo` returns its args, `fail` returns an
 * MCP error (marked transient with `transient: true`), `fail_env` one that quotes the values of
 * the variables of its own environment it names, as a connector that puts its token in an
 * error does, `crash` exits the process after answering, `die` exits without answering,
 * `env` reports what the core passed in, `slow` takes a while (writing its pid to `mark`
 * first, when given), `freeze` blocks the event
 * loop (so pings go unanswered). With `FAKE_START_GATE=<file>` in its environment it answers
 * `initialize` only once that file exists, so a test holds it in `starting` for as long as it
 * needs. With `FAKE_ECHO_ENV=<NAME>,<NAME>…` it writes `echo <NAME>=<value>` to stderr for each
 * at start, as a program that prints its config does. Run with `node fake-mcp.ts` (Node strips
 * the types).
 */
import { existsSync, writeFileSync } from 'node:fs';
import { setTimeout as sleep } from 'node:timers/promises';

import { z } from 'zod';

import {
  connectorEnv,
  createConnectorServer,
  defineTool,
  serveStdio,
  TransientError,
} from '../../../connector-sdk/src/index.ts';

const env = connectorEnv();
process.stderr.write(`fake-mcp ${env.name} starting\n`);
for (const name of (process.env.FAKE_ECHO_ENV ?? '').split(',').filter((n) => n !== '')) {
  process.stderr.write(`echo ${name}=${process.env[name] ?? ''}\n`);
}

const server = createConnectorServer({
  name: env.name,
  tools: [
    defineTool({
      name: 'echo',
      input: { value: z.unknown() },
      handler: (args) => ({ echoed: args.value as never }),
    }),
    defineTool({
      name: 'fail',
      input: { message: z.string(), transient: z.boolean().optional() },
      handler: (args) => {
        throw args.transient === true ? new TransientError(args.message) : new Error(args.message);
      },
    }),
    defineTool({
      name: 'fail_env',
      input: { names: z.array(z.string()) },
      handler: (args) => {
        throw new Error(
          `refused: ${args.names.map((n) => `${n}=${process.env[n] ?? ''}`).join(' ')}`,
        );
      },
    }),
    defineTool({
      name: 'crash',
      handler: () => {
        setTimeout(() => process.exit(3), 10);
        return { crashing: true };
      },
    }),
    defineTool({
      name: 'die',
      handler: () => process.exit(3),
    }),
    defineTool({
      name: 'env',
      handler: () => ({
        name: env.name,
        socket: env.socket,
        config: env.config,
        extra: process.env.FAKE_EXTRA ?? null,
      }),
    }),
    defineTool({
      name: 'slow',
      // `mark`: a file written once the call is in the handler, for a test to wait on.
      input: { ms: z.number(), mark: z.string().optional() },
      handler: async (args) => {
        if (args.mark !== undefined) {
          writeFileSync(args.mark, String(process.pid));
        }
        await sleep(args.ms);
        return { slept: args.ms };
      },
    }),
    defineTool({ name: 'text', handler: () => 'plain text, not JSON' }),
    defineTool({
      name: 'freeze',
      input: { ms: z.number() },
      handler: (args) => {
        // Answer first, then block the whole process: a health check cannot get through.
        setTimeout(() => {
          Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, args.ms);
        }, 10);
        return { freezing: args.ms };
      },
    }),
  ],
});

const gate = process.env.FAKE_START_GATE;
while (gate !== undefined && !existsSync(gate)) {
  await sleep(10);
}
await serveStdio(server);
