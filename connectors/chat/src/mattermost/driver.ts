/** Posting on Mattermost: the `ChatDriver` over the REST API. */
import { createHash } from 'node:crypto';

import type { ChatDriver, ClosedQuestion, PostMessage, PostQuestion } from '../shared/engine.js';
import { errorText } from '../shared/state.js';
import type { MessageId } from '../shared/types.js';
import { MATTERMOST_ID, type MattermostConfig } from './config.js';
import { MattermostError, type MattermostApi, type MmPost, type MmUser } from './mattermost.js';
import { KEYCAPS, postLength, questionText, toMarkdown } from './text.js';

/** The limit of a server whose database was never widened; every server takes this much. */
const TEXT_LIMIT_MIN = 4000;
/** A server may take far more, but a longer message reads better in parts. */
const TEXT_LIMIT_MAX = 16_383;
/** Posts whose thread is remembered, so quoting one costs no call. */
const ROOTS_KEPT = 1000;

export interface Session {
  me: MmUser;
  textLimit: number;
}

/** Checks the token and the bot's place in the channels, and reads the server's post limit. */
export async function signIn(
  api: MattermostApi,
  config: MattermostConfig,
  log: (line: string) => void,
): Promise<Session> {
  const me = await api.call<MmUser>('sign in', 'GET', '/users/me');
  // Without membership no event arrives, even from a public channel the bot can read.
  const member = (chat: string) =>
    api.call('channel membership', 'GET', `/channels/${chat}/members/${me.id}`);
  try {
    await member(config.chat_id);
  } catch (err) {
    if (notFound(err)) {
      throw new Error(
        `the bot @${me.username} is not a member of the channel chat_id, or there is no such channel: ${errorText(err)}`,
        { cause: err },
      );
    }
    throw err;
  }
  for (const chat of config.allowed_chat_ids) {
    try {
      await member(chat);
    } catch (err) {
      log(`chat: no messages from channel ${chat}, add the bot to it: ${errorText(err)}`);
    }
  }
  return { me, textLimit: await textLimit(api, log) };
}

async function textLimit(api: MattermostApi, log: (line: string) => void): Promise<number> {
  try {
    const client = await api.call<{ MaxPostSize?: string } | null>(
      'client config',
      'GET',
      '/config/client',
      { query: { format: 'old' } },
    );
    const size = Number(client?.MaxPostSize);
    if (Number.isInteger(size) && size > 0) {
      return Math.min(size, TEXT_LIMIT_MAX);
    }
  } catch (err) {
    log(
      `chat: could not read the server's post limit, using ${String(TEXT_LIMIT_MIN)}: ${errorText(err)}`,
    );
  }
  return TEXT_LIMIT_MIN;
}

/** Whether what was asked for is not there, or not for the bot. */
export function notFound(err: unknown): boolean {
  return err instanceof MattermostError && [400, 403, 404].includes(err.status);
}

export class MattermostDriver implements ChatDriver {
  readonly textLimit: number;
  readonly measure = postLength;
  readonly maxOptions = KEYCAPS.length;
  readonly taps = true;
  readonly threads = true;
  readonly numbered = true;
  readonly idName = 'a Mattermost post id (26 letters and digits) on the mattermost backend';
  /** Post id → the id of its thread's first post. */
  private readonly roots = new Map<string, string>();
  /** Questions getting their keycaps now; true once closed meanwhile. */
  private readonly adding = new Map<string, boolean>();

  constructor(
    private readonly api: MattermostApi,
    private readonly session: Session,
    private readonly log: (line: string) => void,
    private readonly sleep: (ms: number) => Promise<void>,
  ) {
    this.textLimit = session.textLimit;
  }

  messageId(id: MessageId): MessageId | undefined {
    return typeof id === 'string' && MATTERMOST_ID.test(id) ? id : undefined;
  }

  post(m: PostMessage): Promise<MessageId> {
    return this.create(m, toMarkdown(m.text, m.parse_mode));
  }

  postQuestion(q: PostQuestion): Promise<MessageId> {
    return this.create(q, questionText(toMarkdown(q.text, q.parse_mode), q.options));
  }

  async typing(chatId: string): Promise<void> {
    await this.api.call('typing', 'POST', `/users/${this.session.me.id}/typing`, {
      body: { channel_id: chatId },
      idempotent: true,
    });
  }

  async closeQuestion(q: ClosedQuestion): Promise<void> {
    const id = String(q.message_id);
    if (this.adding.has(id)) {
      this.adding.set(id, true); // addKeycaps takes away what it added
      return;
    }
    await this.removeKeycaps(id, q.options.length);
  }

  rateLimitMs(err: unknown): number | undefined {
    return err instanceof MattermostError && err.status === 429 && err.retryAfter !== undefined
      ? err.retryAfter * 1000
      : undefined;
  }

  /**
   * Reacts to the question with a keycap per option; best effort, since a reply answers
   * too. Repeating a reaction changes nothing.
   */
  async addKeycaps(id: string, count: number): Promise<void> {
    this.adding.set(id, false);
    let added = 0;
    try {
      for (const emoji_name of KEYCAPS.slice(0, count)) {
        if (this.adding.get(id) === true) {
          break;
        }
        await this.react(id, emoji_name);
        added += 1;
      }
    } catch (err) {
      this.log(`chat: could not add the reactions to question ${id}: ${errorText(err)}`);
    }
    const closed = this.adding.get(id) === true;
    this.adding.delete(id);
    if (closed) {
      try {
        await this.removeKeycaps(id, added);
      } catch (err) {
        this.log(`chat: could not remove the reactions of question ${id}: ${errorText(err)}`);
      }
    }
  }

  private async react(post_id: string, emoji_name: string): Promise<void> {
    const call = () =>
      this.api.call('add a reaction', 'POST', '/reactions', {
        body: { user_id: this.session.me.id, post_id, emoji_name },
        idempotent: true,
      });
    try {
      await call();
    } catch (err) {
      const wait = this.rateLimitMs(err);
      if (wait === undefined || wait > 5000) {
        throw err;
      }
      await this.sleep(wait);
      await call();
    }
  }

  private async removeKeycaps(id: string, count: number): Promise<void> {
    for (const name of KEYCAPS.slice(0, count)) {
      await this.api.call(
        'remove a reaction',
        'DELETE',
        `/users/${this.session.me.id}/posts/${id}/reactions/${name}`,
      );
    }
  }

  /**
   * The first post of the thread `id` is in: a reply must name that one, and the server
   * refuses the id of another reply.
   */
  async rootOf(id: string): Promise<string> {
    const known = this.roots.get(id);
    if (known !== undefined) {
      return known;
    }
    return this.remember(await this.api.call<MmPost>('get a post', 'GET', `/posts/${id}`));
  }

  /** Keeps which thread a post is in; returns the thread's first post. */
  remember(post: MmPost): string {
    const root = post.root_id === undefined || post.root_id === '' ? post.id : post.root_id;
    this.roots.delete(post.id);
    this.roots.set(post.id, root);
    for (const oldest of this.roots.keys()) {
      if (this.roots.size <= ROOTS_KEPT) {
        break;
      }
      this.roots.delete(oldest);
    }
    return root;
  }

  private async create(m: PostMessage, message: string): Promise<MessageId> {
    const root_id = m.reply_to === undefined ? undefined : await this.rootOf(String(m.reply_to));
    const post = await this.api.call<MmPost>('post a message', 'POST', '/posts', {
      body: {
        channel_id: m.chat_id,
        message,
        ...(root_id === undefined ? {} : { root_id }),
        // The server answers a repeat with the first post, but only for 30 seconds. That is
        // too short to call a post that timed out safe to retry, so it is not `idempotent`.
        ...(m.idempotency_key === undefined
          ? {}
          : { pending_post_id: this.pendingId(m.chat_id, m.idempotency_key) }),
      },
    });
    this.remember(post);
    return post.id;
  }

  /** The server keeps one list for all users, so the id must be this bot's alone. */
  private pendingId(chat: string, key: string): string {
    const hash = createHash('sha256').update(`${chat}\n${key}`).digest('hex').slice(0, 32);
    return `${this.session.me.id}:${hash}`;
  }
}
