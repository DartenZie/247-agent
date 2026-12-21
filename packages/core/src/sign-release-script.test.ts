import { spawnSync } from 'node:child_process';
import { generateKeyPairSync, verify } from 'node:crypto';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';

import { afterEach, beforeEach, describe, expect, it } from 'vitest';

const script = fileURLToPath(new URL('../../../scripts/sign-release.sh', import.meta.url));

let root: string;
beforeEach(() => {
  root = mkdtempSync(join(tmpdir(), 'oa-sign-'));
});
afterEach(() => {
  rmSync(root, { recursive: true, force: true });
});

/** A throwaway P-256 pair as PEM files, the formats `openssl genpkey` and `pkey -pubout` write. */
function keyPair(name: string): { key: string; pub: string; pubPem: string } {
  const { privateKey, publicKey } = generateKeyPairSync('ec', { namedCurve: 'prime256v1' });
  const key = join(root, `${name}.key`);
  const pub = join(root, `${name}.pub`);
  const pubPem = publicKey.export({ type: 'spki', format: 'pem' }).toString();
  writeFileSync(key, privateKey.export({ type: 'pkcs8', format: 'pem' }), { mode: 0o600 });
  writeFileSync(pub, pubPem);
  return { key, pub, pubPem };
}

/** A dist-release/ as the two build scripts leave it, with the installer copied in. */
function distRelease(): string {
  const dir = join(root, 'dist-release');
  mkdirSync(dir);
  for (const name of [
    '247-agent-9.9.9-linux-x64.tar.gz',
    '247-agent_9.9.9-1_amd64.deb',
    '247-agent-9.9.9-1.x86_64.rpm',
  ]) {
    writeFileSync(join(dir, name), `contents of ${name}\n`);
    writeFileSync(join(dir, `${name}.sha256`), `0000  ${name}\n`);
  }
  writeFileSync(join(dir, 'install.sh'), '#!/bin/sh\n');
  return dir;
}

const sign = (...args: string[]) => spawnSync('sh', [script, ...args], { encoding: 'utf8' });

describe.skipIf(process.platform === 'win32')('sign-release.sh', { timeout: 30_000 }, () => {
  it('signs every tarball and package, and only those, with a signature openssl verifies', () => {
    const { key, pub, pubPem } = keyPair('throwaway');
    const dir = distRelease();
    const run = sign('--pubkey', pub, key, dir);
    expect(run.stderr).toBe('');
    expect(run.status).toBe(0);
    expect(run.stdout).toContain(`signed 3 artifacts in ${dir}, each verified against ${pub}`);
    for (const name of [
      '247-agent-9.9.9-linux-x64.tar.gz',
      '247-agent_9.9.9-1_amd64.deb',
      '247-agent-9.9.9-1.x86_64.rpm',
    ]) {
      const artifact = readFileSync(join(dir, name));
      const sig = readFileSync(join(dir, `${name}.sig`));
      // DER over the artifact itself, as `openssl dgst -sha256 -sign` writes it.
      expect(verify('sha256', artifact, pubPem, sig), name).toBe(true);
      const check = spawnSync('openssl', [
        'dgst',
        '-sha256',
        '-verify',
        pub,
        '-signature',
        join(dir, `${name}.sig`),
        join(dir, name),
      ]);
      expect(check.status, name).toBe(0);
    }
    expect(existsSync(join(dir, '247-agent-9.9.9-linux-x64.tar.gz.sha256.sig'))).toBe(false);
    expect(existsSync(join(dir, 'install.sh.sig'))).toBe(false);
  });

  it('checks against the committed public key by default, so a key that does not match fails', () => {
    // What the release workflow relies on: a secret that is not the project key never
    // gets a release published.
    const { key } = keyPair('throwaway');
    const dir = distRelease();
    const run = sign(key, dir);
    expect(run.status).toBe(1);
    expect(run.stderr).toContain('does not verify against');
    expect(run.stderr).toContain('packaging/release-signing.pub.pem');
    // Nothing a later step could publish by mistake.
    expect(existsSync(join(dir, '247-agent-9.9.9-linux-x64.tar.gz.sig'))).toBe(false);
  });

  it('fails when the key does not match the --pubkey it is checked against', () => {
    const { key } = keyPair('one');
    const { pub } = keyPair('other');
    const dir = distRelease();
    const run = sign('--pubkey', pub, key, dir);
    expect(run.status).toBe(1);
    expect(run.stderr).toContain(
      `the signature of ${join(dir, '247-agent-9.9.9-linux-x64.tar.gz')} does not verify against ${pub}`,
    );
    expect(existsSync(join(dir, '247-agent_9.9.9-1_amd64.deb.sig'))).toBe(false);
  });

  it.each([
    ['a missing key file', (dir: string) => [join(root, 'none.key'), dir], 'no signing key'],
    [
      'an empty key file',
      (dir: string) => {
        writeFileSync(join(root, 'empty.key'), '');
        return [join(root, 'empty.key'), dir];
      },
      'no signing key',
    ],
    [
      'a directory with nothing to sign',
      () => {
        mkdirSync(join(root, 'empty'));
        return [keyPair('k').key, join(root, 'empty')];
      },
      'nothing to sign',
    ],
  ])('refuses %s', (_name, args, message) => {
    const run = sign(...args(distRelease()));
    expect(run.status).toBe(1);
    expect(run.stderr).toContain(message);
  });
});
