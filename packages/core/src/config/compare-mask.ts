/**
 * What `oa diff` hides of a value it shows (docs/internal/config.md, "Comparing two
 * configurations"): a command, an `exec`, a URL or sandbox arguments are shown so a person
 * can judge them, with every literal part that may be a credential replaced by `***`.
 * Masking never hides what a command does: a `${…}` template, a command substitution
 * (`$(…)`, backticks), a variable (`$X`) and the redirections and pipes between them stay
 * visible; only the literal runs around them are masked. Best effort: a literal credential
 * does not belong in a configuration, and one in an unusual shape can still show.
 */

/** A name that may hold a credential: a key, a token, a secret, a password, a PAT, authorization. */
const SECRET_NAME = /pass|secret|token|auth|credential|cookie|key|(?:^|[^a-z])pat(?:[^a-z]|$)/i;

/**
 * Flags whose next argument (or, for a short flag, the rest of the argument) is a
 * credential, by the command that takes them: `curl -u user:pw`, `mysql -pSECRET`.
 */
const CREDENTIAL_FLAGS: Readonly<Record<string, readonly string[]>> = {
  curl: ['-u', '--user', '--proxy-user', '-U'],
  wget: ['--password', '--http-password', '--ftp-password', '--proxy-password'],
  mysql: ['-p', '--password'],
  mysqldump: ['-p', '--password'],
  mariadb: ['-p', '--password'],
  'mariadb-dump': ['-p', '--password'],
  mysqladmin: ['-p', '--password'],
  sshpass: ['-p'],
  'redis-cli': ['-a', '--pass'],
  smbclient: ['-U', '--user', '--password'],
};

/** Tokens whose shape gives them away, wherever they appear. */
const TOKEN_SHAPES: readonly RegExp[] = [
  /\b(?:ghp|gho|ghu|ghs|ghr)_[A-Za-z0-9]{8,}/g,
  /\bgithub_pat_[A-Za-z0-9_]{8,}/g,
  /\bglpat-[A-Za-z0-9_-]{8,}/g,
  /\bxox[abposre]-[A-Za-z0-9-]{8,}/g,
  /\bxapp-[A-Za-z0-9-]{8,}/g,
  /\bsk-[A-Za-z0-9_-]{8,}/g,
  /\b(?:AKIA|ASIA)[A-Z0-9]{12,}/g,
  /\bAIza[0-9A-Za-z_-]{20,}/g,
  /\bya29\.[A-Za-z0-9_-]{8,}/g,
  /\bnpm_[A-Za-z0-9]{20,}/g,
  /\beyJ[A-Za-z0-9_-]{8,}\.[A-Za-z0-9_-]{8,}\.[A-Za-z0-9_-]{8,}/g,
];

export const MASK = '***';

/**
 * The parts of `value` that say what it does: templates, command substitutions, backticks,
 * variables, redirections, pipes and command separators. An unclosed one runs to the end.
 */
function activeParts(value: string): { start: number; end: number }[] {
  const out: { start: number; end: number }[] = [];
  let i = 0;
  while (i < value.length) {
    const c = value[i] ?? '';
    const next = value[i + 1] ?? '';
    let end = -1;
    if (c === '$' && (next === '(' || next === '{')) {
      const open = next;
      const close = open === '(' ? ')' : '}';
      let depth = 0;
      end = value.length;
      for (let j = i + 1; j < value.length; j += 1) {
        if (value[j] === open) {
          depth += 1;
        } else if (value[j] === close) {
          depth -= 1;
          if (depth === 0) {
            end = j + 1;
            break;
          }
        }
      }
    } else if (c === '`') {
      const j = value.indexOf('`', i + 1);
      end = j === -1 ? value.length : j + 1;
    } else if (c === '$' && /[A-Za-z_0-9@*#?$!-]/.test(next)) {
      const m = /^\$(?:[A-Za-z_][A-Za-z0-9_]*|.)/.exec(value.slice(i));
      end = i + (m?.[0].length ?? 1);
    } else if ('<>|;&'.includes(c)) {
      end = i + 1;
    }
    if (end === -1) {
      i += 1;
    } else {
      out.push({ start: i, end });
      i = end;
    }
  }
  return out;
}

/** A literal with its text, not its surrounding blanks, replaced by `***`. */
function hide(literal: string): string {
  return literal.replace(/\S(?:[\s\S]*\S)?/, MASK);
}

/** `value` with every literal run replaced by `***`; what makes it a command stays. */
export function maskValue(value: string): string {
  const parts: string[] = [];
  let last = 0;
  for (const p of activeParts(value)) {
    parts.push(hide(value.slice(last, p.start)), value.slice(p.start, p.end));
    last = p.end;
  }
  parts.push(hide(value.slice(last)));
  return parts.join('');
}

/** URLs: user info, every query value, and path segments that carry a token. */
const URL_RE =
  /\b([a-z][a-z0-9+.-]*:\/\/)([^/?#\s"'@]*@)?([^\s?#"'/]*)([^\s?#"']*)(\?[^\s#"']*)?/gi;

/** A path with its token segments masked: Telegram's `/bot<token>/`, Slack's `/services/…`, long random ones. */
function maskUrlPath(path: string): string {
  const segs = path.split('/');
  let hideRest = false;
  return segs
    .map((s, i) => {
      if (s === '' || s.includes('$')) {
        return s;
      }
      if (hideRest) {
        return MASK;
      }
      if (/^bot\d+:[A-Za-z0-9_-]+$/.test(s)) {
        return `bot${MASK}`;
      }
      const prev = segs[i - 1] ?? '';
      if (prev === 'services' || (prev === 'webhooks' && segs[i - 2] === 'api')) {
        hideRest = true;
        return MASK;
      }
      return s.length >= 24 && /[0-9]/.test(s) && /[A-Za-z]/.test(s) && /^[A-Za-z0-9_-]+$/.test(s)
        ? MASK
        : s;
    })
    .join('/');
}

/** `name=value` and `name: value` where the name looks like a credential's. */
const NAMED_RE =
  /([A-Za-z0-9_.-]*(?:pass|secret|token|auth|credential|cookie|key|pat)[A-Za-z0-9_.-]*)(\s*[:=]\s*)("[^"]*"|'[^']*'|(?:\$\([^)]*\)?|`[^`]*`?|[^\s"',;&|<>])+)/gi;

/** An `Authorization:` header: everything after the colon is the credential. */
const AUTH_HEADER_RE = /((?:proxy-)?authorization\s*:\s*)([^"'\n]+)/gi;

/** Shell words of a script, with what separates them kept. */
const WORD_SPLIT = /(\s+|&&|\|\||[;|&()])/;

/** A script's words with the credential flags of the commands in it masked. */
function maskScriptFlags(text: string): string {
  if (!/\s/.test(text)) {
    return text;
  }
  const words = text.split(WORD_SPLIT);
  const argv: string[] = [];
  const at: number[] = [];
  words.forEach((w, i) => {
    if (w !== '' && !WORD_SPLIT.test(w)) {
      argv.push(w);
      at.push(i);
    } else if (/[;|&()]/.test(w)) {
      argv.push(';');
      at.push(-1);
    }
  });
  const masked = maskFlags(argv);
  masked.forEach((w, k) => {
    const i = at[k] ?? -1;
    if (i !== -1) {
      words[i] = w;
    }
  });
  return words.join('');
}

/** Free text with what may be a credential masked: token shapes, URLs, named values, auth headers, flags. */
export function maskText(text: string): string {
  let t = text;
  for (const re of TOKEN_SHAPES) {
    t = t.replace(re, MASK);
  }
  t = t
    .replace(AUTH_HEADER_RE, (_m, head: string, value: string) => `${head}${maskValue(value)}`)
    .replace(
      URL_RE,
      (
        _m,
        scheme: string,
        user: string | undefined,
        host: string,
        path: string,
        query: string | undefined,
      ) =>
        `${scheme}${user === undefined ? '' : `${MASK}@`}${host}${maskUrlPath(path)}${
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
      !SECRET_NAME.test(name) || maskValue(value) === value
        ? m
        : `${name}${sep}${maskValue(value)}`,
    );
  return maskScriptFlags(t);
}

/** The command a word list runs: its first word's base name. */
function commandOf(word: string): string {
  return word.slice(word.lastIndexOf('/') + 1);
}

/** An argument list with the credential flags of each command in it masked (`;` separates commands). */
function maskFlags(argv: readonly string[]): string[] {
  const out = [...argv];
  let cmd = '';
  let first = true;
  for (let i = 0; i < out.length; i += 1) {
    const a = out[i] ?? '';
    if (a === ';') {
      first = true;
      continue;
    }
    if (first && a.startsWith('-')) {
      // Arguments to a program, not a command line: `extra_args`, an `exec` tail.
      first = false;
      cmd = '';
    } else if (first) {
      cmd = commandOf(a);
      first = ['sudo', 'env', 'exec', 'nice', 'timeout'].includes(cmd) || a.includes('=');
      continue;
    }
    const flags = CREDENTIAL_FLAGS[cmd] ?? [];
    const short = flags.find((f) => /^-[A-Za-z]$/.test(f) && a.startsWith(f) && a.length > 2);
    if (short !== undefined && !a.startsWith('--')) {
      out[i] = `${short}${maskValue(a.slice(2))}`;
      continue;
    }
    const isFlag = /^--?[A-Za-z][A-Za-z0-9_-]*$/.test(a);
    if (!isFlag || i + 1 >= out.length || out[i + 1] === ';') {
      continue;
    }
    if (a === '--setenv' && i + 2 < out.length) {
      out[i + 2] = maskValue(out[i + 2] ?? '');
      i += 2;
    } else if (flags.includes(a) || (a.startsWith('--') && SECRET_NAME.test(a.slice(2)))) {
      out[i + 1] = maskValue(out[i + 1] ?? '');
      i += 1;
    }
  }
  return out;
}

/**
 * An argument list (a `cmd`, an `exec`, `extra_args`) with what may be a credential masked:
 * each argument by `maskText`, the argument after a flag whose name looks like a
 * credential's (`--token x`, `curl -u user:pw`, `mysql -pSECRET`), and the value of
 * `--setenv NAME VALUE`.
 */
export function maskArgv(argv: readonly string[]): string[] {
  const flagged = maskFlags(argv);
  return flagged.map((a, i) => (a === argv[i] ? maskText(a) : a));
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
