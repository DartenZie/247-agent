import { readFileSync } from 'node:fs';

import { describe, expect, it } from 'vitest';

import { BACKENDS, pickBackend } from './backends.js';

describe('pickBackend', () => {
  it('takes the backend the config names, telegram when it names none', () => {
    for (const b of BACKENDS) {
      expect(pickBackend({ backend: b.name })).toBe(b);
    }
    expect(pickBackend({ token: 't' }).name).toBe('telegram');
  });

  it('refuses an unknown one, naming those there are', () => {
    expect(() => pickBackend({ backend: 'irc' })).toThrow(
      /backend: must be one of telegram, matrix/,
    );
  });

  it('has one backend per name', () => {
    expect(new Set(BACKENDS.map((b) => b.name)).size).toBe(BACKENDS.length);
  });

  it('has an example manifest and a line on the user page for each', () => {
    const docs = new URL('../../../docs/', import.meta.url);
    const read = (path: string): string => readFileSync(new URL(path, docs), 'utf8');
    const page = read('connectors/chat.md');
    for (const { name } of BACKENDS) {
      expect(page).toContain(`| \`${name}\``);
      if (name !== 'telegram' && name !== 'matrix') {
        expect(read(`examples/connectors.d/chat-${name}.yaml`)).toContain(`backend: ${name}`);
        expect(page).toContain(`(chat/${name}.md)`);
      }
    }
  });
});
