/** What a chat service's folder gives `backends.ts`. */
import type { ConnectorRuntime } from '@247-agent/connector-sdk';
import type { z } from 'zod';

import { parseWith } from './config.js';
import type { Bot } from './types.js';

export interface Backend {
  /** The value of `backend:` in the manifest's config. */
  readonly name: string;
  /**
   * Checks the config, signs in and starts receiving. Throws on a bad config or a bad
   * credential: the process then exits non-zero and the supervisor backs off.
   */
  start(raw: unknown, rt: ConnectorRuntime): Promise<Bot>;
}

/** A backend from its config schema and its start on a checked config. */
export function defineBackend<S extends z.ZodType>(def: {
  name: string;
  schema: S;
  start: (config: z.output<S>, rt: ConnectorRuntime) => Promise<Bot>;
}): Backend {
  return {
    name: def.name,
    start: (raw, rt) => def.start(parseWith(def.schema, 'chat', raw), rt),
  };
}
