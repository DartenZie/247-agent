import { describe, expect, it } from 'vitest';

import { mergeMeta, withoutConflict, withoutMeta } from './acp-meta.js';

const CLAUDE = {
  execute: { claudeCode: { options: { disallowedTools: ['Bash', 'Monitor'] } } },
  fetch: { claudeCode: { options: { disallowedTools: ['WebFetch', 'WebSearch'] } } },
};

describe('mergeMeta', () => {
  it('merges objects key by key and concatenates arrays without duplicates', () => {
    expect(
      mergeMeta(
        { a: { list: ['x', 'y'], keep: 1 }, same: true },
        { a: { list: ['y', 'z'], add: 'n' }, same: true, b: null },
      ),
    ).toEqual({
      ok: true,
      value: { a: { list: ['x', 'y', 'z'], keep: 1, add: 'n' }, same: true, b: null },
    });
  });

  it('keeps one copy of an equal object item in an array', () => {
    expect(mergeMeta({ l: [{ k: 1 }] }, { l: [{ k: 1 }, { k: 2 }] })).toEqual({
      ok: true,
      value: { l: [{ k: 1 }, { k: 2 }] },
    });
  });

  it('refuses two different scalars, or a scalar against an object or an array, naming the path', () => {
    expect(mergeMeta({ a: { b: 1 } }, { a: { b: 2 } })).toEqual({ ok: false, at: 'a.b' });
    expect(mergeMeta({ a: { b: 'x' } }, { a: { b: ['x'] } })).toEqual({ ok: false, at: 'a.b' });
    expect(mergeMeta({ a: [] }, { a: {} })).toEqual({ ok: false, at: 'a' });
    expect(mergeMeta({ a: null }, { a: { b: 1 } })).toEqual({ ok: false, at: 'a' });
  });

  it('does not change its inputs', () => {
    const a = { o: { l: ['x'] } };
    const b = { o: { l: ['y'] } };
    mergeMeta(a, b);
    expect(a).toEqual({ o: { l: ['x'] } });
    expect(b).toEqual({ o: { l: ['y'] } });
  });
});

describe('withoutMeta', () => {
  it('merges the entry of every kind the task does not grant, in TOOL_KINDS order', () => {
    expect(withoutMeta(CLAUDE, ['read', 'edit', 'delete', 'move', 'search', 'think'])).toEqual({
      kinds: ['execute', 'fetch'],
      meta: {
        claudeCode: { options: { disallowedTools: ['Bash', 'Monitor', 'WebFetch', 'WebSearch'] } },
      },
    });
  });

  it('takes away only what is not granted', () => {
    expect(withoutMeta(CLAUDE, ['read', 'execute'])).toEqual({
      kinds: ['fetch'],
      meta: { claudeCode: { options: { disallowedTools: ['WebFetch', 'WebSearch'] } } },
    });
  });

  it('sends nothing when every kind with an entry is granted, or there are no entries', () => {
    expect(withoutMeta(CLAUDE, ['read', 'execute', 'fetch'])).toEqual({
      kinds: [],
      meta: undefined,
    });
    expect(withoutMeta(undefined, ['read'])).toEqual({ kinds: [], meta: undefined });
    expect(withoutMeta({}, ['read'])).toEqual({ kinds: [], meta: undefined });
  });
});

describe('withoutConflict', () => {
  it('finds a scalar that two entries set differently, whichever kinds a task withholds', () => {
    expect(withoutConflict(CLAUDE)).toBeUndefined();
    expect(
      withoutConflict({
        execute: { agent: { shell: false } },
        fetch: { agent: { shell: true } },
      }),
    ).toBe('agent.shell');
  });
});
