/**
 * `config/schema.ts` loaded first and alone, as `oa validate` and the config loader load
 * it: an import cycle through the `chat` runner or an extension would leave a binding
 * uninitialised here and fail this file before any other test of it could.
 */
import { describe, expect, it } from 'vitest';

import { TasksFile } from './schema.js';

describe('the schema module on its own', () => {
  it('loads and judges a chat task with a tools list', () => {
    const parse = (tools: string[]) =>
      TasksFile.safeParse({
        tasks: [
          {
            name: 'assistant',
            trigger: { kind: 'event', type: 'chat.message' },
            action: { kind: 'chat', connector: 'chat', tools },
          },
        ],
      }).success;
    expect(parse(['list_tasks'])).toBe(true);
    expect(parse(['no_such_tool'])).toBe(false);
  });
});
