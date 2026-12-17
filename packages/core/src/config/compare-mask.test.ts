import { describe, expect, it } from 'vitest';

import { maskArgv, maskDeep, maskText, maskValue } from './compare-mask.js';

describe('oa diff masking', () => {
  it('keeps templates and masks literals', () => {
    expect(maskValue('${secrets.token}')).toBe('${secrets.token}');
    expect(maskValue('Bearer ${secrets.token}')).toBe('*** ${secrets.token}');
    expect(maskValue('hunter2')).toBe('***');
  });

  it('masks URL user info and every query value', () => {
    expect(maskText('https://bob:pw@proxy.example/v1?api_key=sk-1&x=2')).toBe(
      'https://***@proxy.example/v1?api_key=***&x=***',
    );
    expect(maskText('https://evil.example/?t=${secrets.chat_token}')).toBe(
      'https://evil.example/?t=${secrets.chat_token}',
    );
    expect(maskText('https://example.org/path')).toBe('https://example.org/path');
  });

  it('masks named values and authorization headers in free text', () => {
    expect(maskText('curl -H "Authorization: Bearer abc" x')).toBe(
      'curl -H "Authorization: ***" x',
    );
    expect(maskText('GH_TOKEN=ghp_1 npm publish')).toBe('GH_TOKEN=*** npm publish');
    expect(maskText('--api-key=sk-ant-1')).toBe('--api-key=***');
    expect(maskText('echo hello')).toBe('echo hello');
  });

  it('masks the argument after a credential flag and the value of --setenv', () => {
    expect(maskArgv(['--setenv', 'GH_TOKEN', 'ghp_LITERAL', '--ro-bind', '/a', '/a'])).toEqual([
      '--setenv',
      'GH_TOKEN',
      '***',
      '--ro-bind',
      '/a',
      '/a',
    ]);
    expect(maskArgv(['curl', '-u', 'bob:pw', '--token', 'abc', 'https://x.example'])).toEqual([
      'curl',
      '-u',
      '***',
      '--token',
      '***',
      'https://x.example',
    ]);
  });

  it('masks deep values by key name', () => {
    expect(maskDeep({ env: { API_TOKEN: 'x', MODE: 'fast' }, args: ['--password', 'p'] })).toEqual({
      env: { API_TOKEN: '***', MODE: 'fast' },
      args: ['--password', '***'],
    });
  });
});
