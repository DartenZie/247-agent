import { describe, expect, it } from 'vitest';

import { parseManifest, type ConnectorConfig } from '../config/connector.js';
import { redact } from '../secrets/redact.js';
import { staticSecrets } from '../secrets/secrets.js';
import { connectorRedactions } from './child-env.js';

function manifest(over: Record<string, unknown>): ConnectorConfig {
  const r = parseManifest({ name: 'fake', exec: ['fake'], ...over }, '/x/connectors.d/fake.yaml');
  if (!r.ok) {
    throw new Error(JSON.stringify(r.issues));
  }
  return r.config;
}

describe('connectorRedactions (#358)', () => {
  const key = '-----BEGIN KEY-----\nAAAAsecretline\n-----END KEY-----';
  const pairs = connectorRedactions({
    manifest: manifest({
      config: { token: 'Bearer ${secrets.tok}', key: '${secrets.key}' },
      env: { REGION: 'eu-internal-7' },
    }),
    secrets: staticSecrets({ tok: 'tok-not-real', key }),
    baseEnv: { PATH: '/usr/bin:/bin', HOME: '/home/daemon', HTTPS_PROXY: 'http://u:pw@proxy:3128' },
    templateEnv: {},
    socketPath: '/run/247-agent/core.sock',
    extraEnv: { LC_ALL: 'C.UTF-8', BWRAP_ONLY: 'from-bwrap-env' },
  });
  const shown = (text: string): string => redact(text, pairs);

  it('replaces every secret the manifest names, by name, and each line of a multi-line one', () => {
    expect(shown('auth tok-not-real failed')).toBe('auth [secret:tok] failed');
    expect(shown('bad line AAAAsecretline')).toBe('bad line [secret:key]');
  });

  it("replaces the program's and bwrap's environment values, the configured ones too", () => {
    expect(shown('region eu-internal-7 via http://u:pw@proxy:3128')).toBe(
      'region [env:REGION] via [env:HTTPS_PROXY]',
    );
    expect(shown('seen from-bwrap-env')).toBe('seen [env:BWRAP_ONLY]');
    expect(shown('config was not JSON')).toBe('config was not JSON');
  });

  it('keeps paths and names that explain a failure', () => {
    expect(shown("bwrap: Can't find source path /home/daemon/x: No such file or directory")).toBe(
      "bwrap: Can't find source path /home/daemon/x: No such file or directory",
    );
    expect(shown('cannot reach /run/247-agent/core.sock as fake with C.UTF-8')).toBe(
      'cannot reach /run/247-agent/core.sock as fake with C.UTF-8',
    );
  });
});
