/**
 * The Mattermost backend's receive side: the WebSocket for what happens now, the REST API
 * for what happened while it was down.
 *
 * The WebSocket replays nothing. So on every connection, before its events are handled,
 * each channel's posts since the stored cursor are fetched and handled oldest first, then
 * the reactions on the open questions are read. `cursors` in the core's state holds, per
 * channel, the newest handled post's time and the posts handled in the minute before it:
 * two posts can carry the same time or arrive out of order, so time alone would lose one.
 *
 * Buttons on Mattermost call a URL the server must reach, so `ask` uses keycap reactions.
 */
import type { JsonValue } from '@247-agent/connector-sdk';

import { isOpen, type QuestionState } from '../shared/answers.js';
import { allowedChats } from '../shared/config.js';
import { ChatEngine, type IncomingMessage } from '../shared/engine.js';
import { untilTaken } from '../shared/retry.js';
import { SocketLoop, type LiveSocket } from '../shared/socket.js';
import { errorText, loadPendingState } from '../shared/state.js';
import type { AskArgs, CoreLike, From, SentMessage } from '../shared/types.js';
import type { MattermostConfig } from './config.js';
import { notFound, type MattermostDriver, type Session } from './driver.js';
import {
  MattermostError,
  type MattermostApi,
  type MmPost,
  type MmPostList,
  type MmReaction,
  type MmUser,
} from './mattermost.js';
import { KEYCAPS } from './text.js';

export const STATE_CURSORS = 'cursors';
/** The most the server gives per page. */
export const PAGE_SIZE = 200;
/** Pages fetched per channel after a gap; anything older is skipped with a log line. */
export const PAGES_MAX = 10;
/** How far behind the newest handled post one may still turn up. */
const OVERLAP_MS = 60_000;
const USER_TTL_MS = 3_600_000;

interface Cursor {
  /** `create_at` of the newest handled post; 0 when there was none. */
  at: number;
  /** The posts handled within `OVERLAP_MS` before `at`: id → `create_at`. */
  seen: Record<string, number>;
}

interface Frame {
  event?: string;
  data?: Record<string, unknown> | null;
  broadcast?: { channel_id?: string } | null;
  seq?: number;
  error?: { message?: string } | null;
}

type OpenQuestion = QuestionState & { nonce: string };

export class MattermostBot extends ChatEngine {
  private readonly loop: SocketLoop;
  private readonly users = new Map<string, { user: MmUser; at: number }>();
  private cursors: Record<string, Cursor> | undefined;
  /** Whether this connection has caught up, so its events may move the cursor. */
  private synced = false;
  private nextSeq = 0;
  private fatal: Error | undefined;

  constructor(
    private readonly config: MattermostConfig,
    private readonly api: MattermostApi,
    private readonly session: Session,
    private readonly poster: MattermostDriver,
    core: CoreLike,
    log: (line: string) => void,
    sleepFn?: (ms: number) => Promise<void>,
  ) {
    super({ config, driver: poster, core, log, sleep: sleepFn });
    this.loop = new SocketLoop({
      url: () => this.socketUrl(),
      onOpen: (socket) => {
        this.synced = false;
        socket.send({
          seq: 1,
          action: 'authentication_challenge',
          data: { token: this.config.token },
        });
      },
      onMessage: (message, socket) => this.frame(message as Frame | null, socket),
      log,
      sleep: this.sleepFn,
    });
  }

  /** Receives until `stop()`; rejects only when the server no longer takes the token. */
  async start(): Promise<void> {
    await this.loop.run();
    if (this.fatal !== undefined) {
      throw this.fatal;
    }
  }

  stop(): void {
    this.loop.stop();
  }

  /** As the engine's, then the keycaps: a tap on one must find the question stored. */
  override async ask(args: AskArgs): Promise<SentMessage & { options: string[] }> {
    const asked = await super.ask(args);
    const id = String(asked.message_id);
    // A repeat of an answered question gets none; one of an open question gets those missing.
    const open = await this.openQuestions(asked.chat_id).catch(
      () => new Map<string, unknown>([[id, 0]]),
    );
    if (open.has(id)) {
      await this.poster.addKeycaps(id, asked.options.length);
    }
    return asked;
  }

  /** The WebSocket's address. Checks the token first: the socket only hangs up on a bad one. */
  private async socketUrl(): Promise<string> {
    try {
      await this.api.call('sign in', 'GET', '/users/me');
    } catch (err) {
      if (err instanceof MattermostError && err.status === 401) {
        this.fatal = err;
        this.loop.stop();
      }
      throw err;
    }
    return `${this.config.url.replace(/^http/i, 'ws')}/api/v4/websocket`;
  }

  private async frame(frame: Frame | null, socket: LiveSocket): Promise<void> {
    if (frame === null || typeof frame !== 'object') {
      return;
    }
    if (frame.event === undefined) {
      if (frame.error !== undefined && frame.error !== null) {
        this.log(`chat: the server refused a request: ${frame.error.message ?? 'unknown error'}`);
      }
      return;
    }
    if (frame.event === 'hello') {
      this.nextSeq = (frame.seq ?? 0) + 1;
      try {
        await this.catchUp();
        this.synced = true;
      } catch (err) {
        // Handling newer posts now would move the cursor past the ones not fetched.
        this.log(`chat: could not fetch what was missed: ${errorText(err)}`);
        socket.reconnect();
      }
      return;
    }
    if (!this.synced) {
      return;
    }
    if (frame.seq !== undefined && frame.seq !== this.nextSeq) {
      this.log('chat: the server skipped an event; reconnecting to fetch it');
      this.synced = false;
      socket.reconnect();
      return;
    }
    this.nextSeq += 1;
    if (frame.event === 'posted') {
      const post = parse(frame.data?.post) as MmPost | undefined;
      if (post !== undefined && this.fromPerson(post) && !this.accepts(post.channel_id)) {
        return;
      }
      if (post !== undefined && this.allowed.has(post.channel_id)) {
        await this.handlePost(post);
      }
    } else if (frame.event === 'reaction_added') {
      const reaction = parse(frame.data?.reaction) as MmReaction | undefined;
      const chat = frame.broadcast?.channel_id;
      if (reaction !== undefined && chat !== undefined && this.allowed.has(chat)) {
        await this.handleReaction(chat, reaction);
      }
    }
  }

  /** Handles what happened in every channel since its cursor, then the taps. */
  private async catchUp(): Promise<void> {
    const cursors = await this.loadCursors();
    for (const chat of allowedChats(this.config)) {
      try {
        for (const post of await this.missed(chat, cursors)) {
          await this.handlePost(post);
        }
        for (const [id, question] of await this.openQuestions(chat)) {
          await this.missedTaps(chat, id, question);
        }
      } catch (err) {
        if (!notFound(err)) {
          throw err;
        }
        this.log(`chat: cannot read channel ${chat}, is the bot in it? ${errorText(err)}`);
      }
    }
  }

  /**
   * The posts of a channel not handled yet, oldest first. Paged from the newest, because
   * `?since=` returns an arbitrary 1000 of the posts changed since then when there are more.
   */
  private async missed(chat: string, cursors: Record<string, Cursor>): Promise<MmPost[]> {
    const cursor = cursors[chat];
    if (cursor === undefined && this.config.initial === 'none') {
      const fresh: Cursor = { at: 0, seen: {} };
      (await this.page(chat, 0)).forEach((p) => {
        advance(fresh, p);
      });
      cursors[chat] = fresh;
      await this.saveCursors();
      return [];
    }
    const from = (cursor?.at ?? 0) - OVERLAP_MS;
    const found = new Map<string, MmPost>();
    for (let page = 0; ; page += 1) {
      if (page === PAGES_MAX) {
        this.log(
          `chat: channel ${chat} has more than ${String(PAGES_MAX * PAGE_SIZE)} new posts; skipping the older ones`,
        );
        break;
      }
      const posts = await this.page(chat, page);
      posts.filter((p) => p.create_at >= from).forEach((p) => found.set(p.id, p));
      if (posts.length === 0 || posts.some((p) => p.create_at < from)) {
        break;
      }
    }
    return [...found.values()]
      .filter((p) => cursor?.seen[p.id] === undefined)
      .sort((a, b) => a.create_at - b.create_at);
  }

  private async page(chat: string, page: number): Promise<MmPost[]> {
    const list = await this.api.call<MmPostList>('get posts', 'GET', `/channels/${chat}/posts`, {
      query: { page, per_page: PAGE_SIZE },
    });
    return list.order.flatMap((id) => list.posts[id] ?? []);
  }

  /** Relays one post of an allowed channel, once, and moves the cursor. */
  private async handlePost(post: MmPost): Promise<void> {
    const cursors = await this.loadCursors();
    const cursor = (cursors[post.channel_id] ??= { at: 0, seen: {} });
    if (cursor.seen[post.id] !== undefined) {
      return;
    }
    this.poster.remember(post);
    if (this.fromPerson(post)) {
      const from = await this.person(post.user_id);
      if (from !== undefined) {
        await untilTaken(
          `message ${post.id}`,
          async () => {
            await this.message(await this.incoming(post, from));
          },
          this.log,
          this.sleepFn,
        );
      }
    }
    advance(cursor, post);
    // Apart from the message: repeating that would relay an answer as a message.
    await untilTaken('the cursor', () => this.saveCursors(), this.log, this.sleepFn);
  }

  /** Whether a person wrote this text: not the bot, another bot, a webhook, a plugin or the system. */
  private fromPerson(post: MmPost): boolean {
    const props = post.props ?? {};
    return (
      post.user_id !== this.session.me.id &&
      (post.type === undefined || post.type === '' || post.type === 'me') &&
      (post.delete_at ?? 0) === 0 &&
      !['from_bot', 'from_webhook', 'from_plugin'].some((p) => String(props[p]) === 'true') &&
      post.message.trim() !== ''
    );
  }

  private async incoming(post: MmPost, from: From): Promise<IncomingMessage> {
    const root = post.root_id === undefined || post.root_id === '' ? null : post.root_id;
    return {
      chat_id: post.channel_id,
      message_id: post.id,
      text: post.message,
      from,
      date: new Date(post.create_at).toISOString(),
      reply_to: root === null ? null : await this.repliesTo(post.channel_id, root),
      forwarded: false,
    };
  }

  /**
   * What a post in the thread of `root` replies to. Mattermost only says which thread, so
   * it is the thread's one open question, wherever in the thread that was asked, else the
   * first post. With several open questions in the thread it is never one of them: an
   * "approve" must not approve the wrong one.
   */
  private async repliesTo(chat: string, root: string): Promise<string | null> {
    const here: string[] = [];
    for (const id of (await this.openQuestions(chat)).keys()) {
      try {
        if (id === root || (await this.poster.rootOf(id)) === root) {
          here.push(id);
        }
      } catch (err) {
        this.log(`chat: could not look up the thread of question ${id}: ${errorText(err)}`);
      }
    }
    if (here.length > 1) {
      this.log(
        `chat: a reply in thread ${root} answers none of its ${String(here.length)} open questions`,
      );
      return here.includes(root) ? null : root;
    }
    return here[0] ?? root;
  }

  /** The taps on a question that came while nobody listened, the earliest first. */
  private async missedTaps(chat: string, id: string, question: OpenQuestion): Promise<void> {
    let reactions: MmReaction[] | null;
    try {
      reactions = await this.api.call('get reactions', 'GET', `/posts/${id}/reactions`);
    } catch (err) {
      if (notFound(err)) {
        return; // the question was deleted
      }
      throw err;
    }
    for (const reaction of reactions ?? []) {
      await this.handleReaction(chat, reaction, question);
    }
  }

  private async handleReaction(
    chat_id: string,
    reaction: MmReaction,
    known?: OpenQuestion,
  ): Promise<void> {
    const index = KEYCAPS.indexOf(reaction.emoji_name);
    if (index < 0 || reaction.user_id === this.session.me.id) {
      return;
    }
    await untilTaken(
      `a reaction to ${reaction.post_id}`,
      async () => {
        const question = known ?? (await this.openQuestions(chat_id)).get(reaction.post_id);
        if (question === undefined || index >= question.options.length) {
          return;
        }
        const from = await this.person(reaction.user_id);
        if (from !== undefined) {
          const { nonce } = question;
          await this.tap({ chat_id, message_id: reaction.post_id, nonce, index, from });
        }
      },
      this.log,
      this.sleepFn,
    );
  }

  /** The channel's open questions by post id, oldest first. */
  private async openQuestions(chat: string): Promise<Map<string, OpenQuestion>> {
    const pending = await loadPendingState<OpenQuestion>(this.core);
    return new Map(
      Object.entries(pending)
        .filter(([, q]) => q.chat_id === chat && isOpen(q))
        .map(([key, q]) => [key.slice(chat.length + 1), q]),
    );
  }

  /** `from` for a user id; undefined for a bot. Without the user's name when it cannot be read. */
  private async person(id: string): Promise<From | undefined> {
    let known = this.users.get(id);
    if (known === undefined || Date.now() - known.at > USER_TTL_MS) {
      try {
        const user = await this.api.call<MmUser>('get a user', 'GET', `/users/${id}`);
        known = { user, at: Date.now() };
        this.users.set(id, known);
      } catch (err) {
        this.log(`chat: could not read the name of user ${id}: ${errorText(err)}`);
        if (known === undefined) {
          return { id, name: '', username: null };
        }
      }
    }
    const { user } = known;
    if (user.is_bot === true) {
      return undefined;
    }
    const full = [user.first_name, user.last_name].filter((s) => s !== undefined && s !== '');
    const names = [full.join(' '), user.nickname, user.username];
    const name = names.find((s) => s !== undefined && s !== '') ?? '';
    return { id, name, username: user.username };
  }

  private async loadCursors(): Promise<Record<string, Cursor>> {
    if (this.cursors === undefined) {
      const stored = await this.core.getState(STATE_CURSORS);
      this.cursors =
        stored !== null && typeof stored === 'object' && !Array.isArray(stored)
          ? (stored as unknown as Record<string, Cursor>)
          : {};
    }
    return this.cursors;
  }

  private async saveCursors(): Promise<void> {
    await this.core.putState(STATE_CURSORS, (this.cursors ?? {}) as unknown as JsonValue);
  }
}

/** Counts a post as handled and drops what is too old to turn up again. */
function advance(cursor: Cursor, post: MmPost): void {
  cursor.at = Math.max(cursor.at, post.create_at);
  cursor.seen = Object.fromEntries(
    Object.entries({ ...cursor.seen, [post.id]: post.create_at }).filter(
      ([, at]) => at >= cursor.at - OVERLAP_MS,
    ),
  );
}

/** An event carries its post or reaction as a JSON string. */
function parse(json: unknown): object | undefined {
  try {
    const value: unknown = typeof json === 'string' ? JSON.parse(json) : json;
    return typeof value === 'object' && value !== null ? value : undefined;
  } catch {
    return undefined;
  }
}
