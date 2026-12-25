#!/usr/bin/env node
// <What it does, and for which task.>   stdin {…}   stdout {…}   Node built-ins only.
import process from 'node:process';
import { json } from 'node:stream/consumers';

async function main() {
  // Only when the task has `stdin:`; without it this waits until the task's timeout.
  // Keep the asynchronous read: readFileSync(0) can fail with EAGAIN when the data is late or
  // large, and '/dev/stdin' cannot be opened. Empty input fails here; `stdin` that renders to
  // null arrives as null.
  const input = await json(process.stdin);
  // Throw when something the script needs is missing: an empty result reads as "nothing to do".
  return { received: Object.keys(input ?? {}) };
}

try {
  // The only write to stdout is the result; diagnostics go to stderr.
  process.stdout.write(`${JSON.stringify(await main())}\n`);
} catch (err) {
  process.stderr.write(`${err instanceof Error ? err.message : String(err)}\n`);
  process.exitCode = 1; // not process.exit(): it cuts off output that is still being written
}
