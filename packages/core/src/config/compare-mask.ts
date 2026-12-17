/**
 * What `oa diff` hides of a value it shows (docs/internal/config.md, "Comparing two
 * configurations"): a command, an `exec`, a URL or sandbox arguments are shown so a person
 * can judge them, with every part that may be a credential replaced by `***`. A `${…}`
 * template is a name, not a value, and stays visible: `${secrets.token}` says which secret
 * goes where.
 */

/** A name that may hold a credential: a key, a token, a secret, a password, authorization. */
const SECRET_NAME = /pass|secret|token|auth|credential|cookie|key/i;

/** Flags whose next argument is a credential whatever it is called: curl's `-u user:pw`. */
const CREDENTIAL_FLAGS = new Set(['-u', '--user', '--proxy-user', '-p', '--password']);

const TEMPLATE = /\$\{[^}]*\}/g;

export const MASK = '***';

/** A literal with its text, not its surrounding blanks, replaced by `***`. */
function hide(literal: string): string {
  return literal.replace(/\S(?:[\s\S]*\S)?/, MASK);
}

/** `value` with every literal part replaced by `***`; templates stay. */
export function maskValue(value: string): string {
  const parts: string[] = [];
  let last = 0;
  for (const m of value.matchAll(TEMPLATE)) {
    parts.push(hide(value.slice(last, m.index)), m[0]);
    last = m.index + m[0].length;
  }
  parts.push(hide(value.slice(last)));
  return parts.join('');
}

/** URLs: user info and every query value. */
const URL_RE = /\b([a-z][a-z0-9+.-]*:\/\/)([^/?#\s"'@]*@)?([^\s?#"']*)(\?[^\s#"']*)?/gi;

/** `name=value` and `name: value` where the name looks like a credential's. */
const NAMED_RE =
  /([A-Za-z0-9_.-]*(?:pass|secret|token|auth|credential|cookie|key)[A-Za-z0-9_.-]*)(\s*[:=]\s*)("[^"]*"|'[^']*'|[^\s"',;&]+)/gi;

/** An `Authorization:` header: everything after the colon is the credential. */
const AUTH_HEADER_RE = /((?:proxy-)?authorization\s*:\s*)([^"'\n]+)/gi;

/** Free text with what may be a credential masked: URLs, named values, auth headers. */
export function maskText(text: string): string {
  return text
    .replace(AUTH_HEADER_RE, (_m, head: string, value: string) => `${head}${maskValue(value)}`)
    .replace(
      URL_RE,
      (_m, scheme: string, user: string | undefined, rest: string, query: string | undefined) =>
        `${scheme}${user === undefined ? '' : `${MASK}@`}${rest}${
          query === undefined
            ? ''
            : `?${query
                .slice(1)
                .split('&')
                .map((kv) => {
                  const eq = kv.indexOf('=');
                  return eq === -1 ? kv : `${kv.slice(0, eq)}=${maskValue(kv.slice(eq + 1))}`;
                })
                .join('&')}`
        }`,
    )
    .replace(NAMED_RE, (m, name: string, sep: string, value: string) =>
      value.includes(MASK) && value.replaceAll(MASK, '').replace(TEMPLATE, '').trim() === ''
        ? m
        : `${name}${sep}${maskValue(value)}`,
    );
}

/**
 * An argument list (a `cmd`, an `exec`, `extra_args`) with what may be a credential masked:
 * each argument by `maskText`, the argument after a flag whose name looks like a
 * credential's (`--token x`, `-u user:pw`), and the value of `--setenv NAME VALUE`.
 */
export function maskArgv(argv: readonly string[]): string[] {
  const out: string[] = [];
  for (let i = 0; i < argv.length; i += 1) {
    const a = argv[i] ?? '';
    out.push(maskText(a));
    const flag = /^--?[A-Za-z][A-Za-z0-9_-]*$/.test(a) ? a : undefined;
    if (flag === undefined || i + 1 >= argv.length) {
      continue;
    }
    if (flag === '--setenv' && i + 2 < argv.length) {
      out.push(maskText(argv[i + 1] ?? ''), maskValue(argv[i + 2] ?? ''));
      i += 2;
    } else if (CREDENTIAL_FLAGS.has(flag) || SECRET_NAME.test(flag.replace(/^-+/, ''))) {
      out.push(maskValue(argv[i + 1] ?? ''));
      i += 1;
    }
  }
  return out;
}

/** Whether a config key names a value that may be a credential. */
export function secretName(name: string): boolean {
  return SECRET_NAME.test(name);
}

/** Any JSON-like value with its strings masked and credential-named keys' values hidden. */
export function maskDeep(value: unknown): unknown {
  if (typeof value === 'string') {
    return maskText(value);
  }
  if (Array.isArray(value)) {
    return value.every((x) => typeof x === 'string') ? maskArgv(value) : value.map(maskDeep);
  }
  if (value !== null && typeof value === 'object') {
    return Object.fromEntries(
      Object.entries(value as Record<string, unknown>).map(([k, v]) => [
        k,
        secretName(k) && typeof v === 'string' ? maskValue(v) : maskDeep(v),
      ]),
    );
  }
  return value;
}
