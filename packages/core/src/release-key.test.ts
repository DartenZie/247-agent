import { createHash, createPublicKey } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';

import { describe, expect, it } from 'vitest';

const repo = (path: string) => fileURLToPath(new URL(`../../../${path}`, import.meta.url));
const keyFile = readFileSync(repo('packaging/release-signing.pub.pem'), 'utf8');

/** SHA-256 of the key's DER (SubjectPublicKeyInfo) form, the fingerprint the docs print. */
function fingerprint(pem: string): string {
  const der = createPublicKey(pem).export({ type: 'spki', format: 'der' });
  return createHash('sha256').update(der).digest('hex');
}

// The installer trusts the key embedded in it; the release workflow checks every signature
// against the committed file. A rotation changes both in one commit (howto/release.md).
describe('the release signing key', () => {
  it('is an ECDSA P-256 public key', () => {
    const key = createPublicKey(keyFile);
    expect(key.asymmetricKeyType).toBe('ec');
    expect(key.asymmetricKeyDetails?.namedCurve).toBe('prime256v1');
  });

  it('is embedded in install.sh byte for byte', () => {
    const script = readFileSync(repo('scripts/install.sh'), 'utf8');
    const embedded =
      /^release_key='(-----BEGIN PUBLIC KEY-----\n[^']*\n-----END PUBLIC KEY-----)'$/m.exec(script);
    expect(embedded, 'install.sh has no release_key=…').not.toBeNull();
    expect(`${embedded?.[1] ?? ''}\n`).toBe(keyFile);
  });

  it('is the key and the fingerprint the production page prints', () => {
    // The page is where an operator copies the key from to check a release by hand.
    const page = readFileSync(repo('docs/operations/production.md'), 'utf8');
    expect(page).toContain(`\`\`\`\n${keyFile}\`\`\`\n`);
    expect(fingerprint(keyFile)).toBe(
      'ea07614c233407c43b6dc585255a36c9e4ac1bcca5ac73cd904cd35cb4f204f3',
    );
    expect(page).toContain(`\`${fingerprint(keyFile)}\``);
    expect(page).toContain(`${fingerprint(keyFile)}  -`);
  });
});
