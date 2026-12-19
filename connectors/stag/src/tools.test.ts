import { readFileSync } from 'node:fs';

import { listTools } from '@247-agent/connector-sdk/testing';
import { describe, expect, it } from 'vitest';
import { parse } from 'yaml';

import type { StagOps } from './ops.js';
import { stagTools } from './tools.js';

const example = parse(
  readFileSync(new URL('../../../docs/examples/connectors.d/stag.yaml', import.meta.url), 'utf8'),
) as { ops: string[] };

describe('stag tool registrations', () => {
  it('lists exactly the example manifest ops over MCP', async () => {
    const tools = await listTools(stagTools({} as StagOps));
    expect(tools.map((t) => t.name).sort()).toEqual([...example.ops].sort());
    for (const tool of tools) {
      expect(tool.description, tool.name).toBeTruthy();
      expect(tool.inputSchema.type, tool.name).toBe('object');
    }
  });
});
