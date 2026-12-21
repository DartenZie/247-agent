import { chmodSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { afterEach, beforeEach, describe, expect, it } from 'vitest';

import {
  createSecretsBackend,
  scrubEnv,
  SecretError,
  SecretsConfig,
  staticSecrets,
} from './secrets.js';

let dir: string;
beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), 'oa-sec-'));
});
afterEach(() => {
  rmSync(dir, { recursive: true, force: true });
});

describe('secrets backends', () => {
  it('env: reads OA_SECRET_<NAME> and fails on a missing one without echoing values', () => {
    const b = createSecretsBackend(SecretsConfig.parse({ backend: 'env' }), dir, {
      OA_SECRET_FTP_PASS: 'hunter2',
    });
    expect(b.resolve(['ftp_pass'])).toEqual({ ftp_pass: 'hunter2' });
    expect(b.resolve([])).toEqual({});
    expect(() => b.resolve(['ftp_pass', 'other'])).toThrow(SecretError);
    expect(() => b.resolve(['other'])).toThrow(/"other" is not set \(OA_SECRET_OTHER\)/);
    expect(() => b.resolve(['bad-name'])).toThrow(/invalid secret name/);
  });

  it('file: reads a YAML mapping relative to the config dir on every call', () => {
    writeFileSync(join(dir, 'secrets.yaml'), 'ftp_pass: one\nn: 5\n', { mode: 0o600 });
    const b = createSecretsBackend(
      SecretsConfig.parse({ backend: 'file', path: 'secrets.yaml' }),
      dir,
    );
    expect(b.resolve(['ftp_pass'])).toEqual({ ftp_pass: 'one' });
    writeFileSync(join(dir, 'secrets.yaml'), 'ftp_pass: two\n');
    expect(b.resolve(['ftp_pass'])).toEqual({ ftp_pass: 'two' });
    expect(() => b.resolve(['n'])).toThrow(/not a string/);
    expect(() => b.resolve(['missing'])).toThrow(/"missing" is not a string/);
    const gone = createSecretsBackend(
      SecretsConfig.parse({ backend: 'file', path: 'nope.yaml' }),
      dir,
    );
    expect(() => gone.resolve(['x'])).toThrow(/cannot read secrets file/);
  });

  it('file: names the line and column of a syntax error, never the file content (#341)', () => {
    const canary = 'canary-value-123';
    writeFileSync(join(dir, 'secrets.yaml'), `api_key: ${canary}: [oops\n`, { mode: 0o600 });
    const b = createSecretsBackend(
      SecretsConfig.parse({ backend: 'file', path: 'secrets.yaml' }),
      dir,
    );
    let err: unknown;
    try {
      b.resolve(['api_key']);
    } catch (e) {
      err = e;
    }
    expect(err).toBeInstanceOf(SecretError);
    expect((err as Error).message).toMatch(
      /^cannot read secrets file .*secrets\.yaml: YAML syntax error at line 1, column 10: /,
    );
    expect(
      [(err as Error).message, (err as Error).stack, JSON.stringify(err)].join(),
    ).not.toContain(canary);
    expect((err as Error).cause).toBeUndefined();
  });

  it.skipIf(process.platform === 'win32')('file: refuses a file readable by others', () => {
    writeFileSync(join(dir, 'secrets.yaml'), 'ftp_pass: one\n');
    const b = createSecretsBackend(
      SecretsConfig.parse({ backend: 'file', path: 'secrets.yaml' }),
      dir,
    );
    chmodSync(join(dir, 'secrets.yaml'), 0o640);
    expect(() => b.resolve(['ftp_pass'])).toThrow(/mode must be 0600/);
    expect(() => b.resolve(['ftp_pass'])).not.toThrow(/one/);
    chmodSync(join(dir, 'secrets.yaml'), 0o600);
    expect(b.resolve(['ftp_pass'])).toEqual({ ftp_pass: 'one' });
  });

  it('systemd-credentials: one file per secret, trailing newline stripped', () => {
    writeFileSync(join(dir, 'imap_pass'), 'p@ss\n');
    const b = createSecretsBackend(SecretsConfig.parse({ backend: 'systemd-credentials' }), dir, {
      CREDENTIALS_DIRECTORY: dir,
    });
    expect(b.resolve(['imap_pass'])).toEqual({ imap_pass: 'p@ss' });
    expect(() => b.resolve(['nope'])).toThrow(/"nope" is not available/);
    const unset = createSecretsBackend(
      SecretsConfig.parse({ backend: 'systemd-credentials' }),
      dir,
      {},
    );
    expect(() => unset.resolve(['imap_pass'])).toThrow(/CREDENTIALS_DIRECTORY/);
    const explicit = createSecretsBackend(
      SecretsConfig.parse({ backend: 'systemd-credentials', dir: '.' }),
      dir,
      {},
    );
    expect(explicit.resolve(['imap_pass'])).toEqual({ imap_pass: 'p@ss' });
  });

  it('staticSecrets serves tests', () => {
    expect(staticSecrets({ a: '1' }).resolve(['a'])).toEqual({ a: '1' });
    expect(() => staticSecrets({}).resolve(['a'])).toThrow(SecretError);
  });
});

describe('scrub', () => {
  const env: NodeJS.ProcessEnv = {
    PATH: '/bin',
    OA_SECRET_TOK: 't',
    T_TOK: 'u',
    CREDENTIALS_DIRECTORY: '/run/credentials/x',
    UNSET: undefined,
  };
  const backend = (config: unknown) =>
    createSecretsBackend(SecretsConfig.parse(config), '/etc/247-agent', env);

  it('env: refuses a prefix that would strip more than its secrets', () => {
    for (const prefix of ['', 'P', 'PATH', 'OA_SECRET', 'oa secret_', '_']) {
      expect(SecretsConfig.safeParse({ backend: 'env', prefix }).success, prefix).toBe(false);
    }
    expect(SecretsConfig.parse({ backend: 'env' })).toEqual({
      backend: 'env',
      prefix: 'OA_SECRET_',
    });
    expect(SecretsConfig.parse({ backend: 'env', prefix: 'T_' })).toEqual({
      backend: 'env',
      prefix: 'T_',
    });
  });

  it('env: removes the variables with its prefix and nothing else', () => {
    expect(backend({ backend: 'env' }).scrub(env)).toEqual({
      PATH: '/bin',
      T_TOK: 'u',
      CREDENTIALS_DIRECTORY: '/run/credentials/x',
    });
    expect(backend({ backend: 'env', prefix: 'T_' }).scrub(env)).toEqual({
      PATH: '/bin',
      OA_SECRET_TOK: 't',
      CREDENTIALS_DIRECTORY: '/run/credentials/x',
    });
  });

  it('systemd-credentials: removes CREDENTIALS_DIRECTORY only when it reads from it', () => {
    expect(backend({ backend: 'systemd-credentials' }).scrub(env)).toEqual({
      PATH: '/bin',
      OA_SECRET_TOK: 't',
      T_TOK: 'u',
    });
    expect(backend({ backend: 'systemd-credentials', dir: 'creds' }).scrub(env)).toEqual({
      PATH: '/bin',
      OA_SECRET_TOK: 't',
      T_TOK: 'u',
      CREDENTIALS_DIRECTORY: '/run/credentials/x',
    });
  });

  it('file: removes nothing; staticSecrets removes the defaults', () => {
    expect(backend({ backend: 'file', path: 's.yaml' }).scrub(env)).toEqual({
      PATH: '/bin',
      OA_SECRET_TOK: 't',
      T_TOK: 'u',
      CREDENTIALS_DIRECTORY: '/run/credentials/x',
    });
    expect(staticSecrets({}).scrub(env)).toEqual({ PATH: '/bin', T_TOK: 'u' });
    expect(scrubEnv(env)).toEqual({ PATH: '/bin', T_TOK: 'u' });
  });
});
