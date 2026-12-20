/**
 * The connector's config, as the core passes it in `OA_CONFIG_JSON` (secrets already
 * rendered). One IS/STAG installation, one way to log in, optionally the student role.
 */
import { z } from 'zod';

const secret = z.string().min(1, 'empty (is the secret set in the backend?)');

const schema = z
  .strictObject({
    /**
     * The REST root of the web services, `https://stag-ws.zcu.cz/ws/services/rest2`.
     * `https://stag-ws.zcu.cz/ws` or the bare host work too: the rest is appended.
     */
    base_url: z.url().transform(restRoot),
    /** HTTP Basic with the university login (at ZČU the Orion account). */
    username: z.string().min(1).optional(),
    password: secret.optional(),
    /**
     * Instead of a password: a user ticket from `/ws/login` (with `longTicket=1` it lives
     * up to 90 days), sent as the Basic user name with an empty password.
     */
    ticket: secret.optional(),
    /**
     * The student's personal number (`osCislo`), to pick one study when the account has
     * several student roles. Default: the one active student role of the account.
     */
    os_cislo: z.string().trim().min(1).optional(),
    /** Language of the names IS/STAG returns (subject names, kinds of term). */
    lang: z.enum(['cs', 'en']).default('cs'),
    /** Timeout per request in milliseconds. */
    timeout: z.number().int().min(1).default(30_000),
  })
  .superRefine((c, ctx) => {
    const password = c.username !== undefined || c.password !== undefined;
    if (password === (c.ticket !== undefined)) {
      ctx.addIssue({
        code: 'custom',
        path: [],
        message: 'set exactly one of: username + password, or ticket',
      });
      return;
    }
    if ((c.username === undefined) !== (c.password === undefined)) {
      ctx.addIssue({
        code: 'custom',
        path: ['password'],
        message: 'username and password go together',
      });
    }
  });

export type StagConfig = z.infer<typeof schema>;

/** Parses the raw config object; throws a readable error listing every problem. */
export function parseConfig(raw: unknown): StagConfig {
  const result = schema.safeParse(raw);
  if (!result.success) {
    const lines = result.error.issues.map(
      (i) => `${i.path.length > 0 ? i.path.join('.') + ': ' : ''}${i.message}`,
    );
    throw new Error(`invalid stag connector config:\n  ${lines.join('\n  ')}`);
  }
  return result.data;
}

/** `https://host[/ws[/services/rest2]]` → `https://host/ws/services/rest2`. */
function restRoot(url: string): string {
  const u = url.replace(/\/+$/, '');
  if (u.endsWith('/services/rest2')) {
    return u;
  }
  return u.endsWith('/ws') ? `${u}/services/rest2` : `${u}/ws/services/rest2`;
}

/** The `Authorization` header value: Basic with the password, or the ticket and no password. */
export function authorization(c: StagConfig): string {
  const pair = c.ticket !== undefined ? `${c.ticket}:` : `${c.username ?? ''}:${c.password ?? ''}`;
  return `Basic ${Buffer.from(pair).toString('base64')}`;
}

/** Every credential in the config, for scrubbing error messages. */
export function credentials(c: StagConfig): string[] {
  return [c.password, c.ticket, authorization(c).split(' ')[1]].filter(
    (s): s is string => s !== undefined && s !== '',
  );
}
