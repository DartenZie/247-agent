/**
 * The Discord backend: a `ChatDriver` over the REST API, and the Gateway events handed to
 * the engine. Discord repeats nothing that happened outside a session, so the bot keeps the
 * newest handled message per channel (`cursors`) and reads back what it missed whenever a
 * new session starts.
 */
import { createHash } from 'node:crypto';

import {
  ChatEngine,
  tapNotice,
  type ChatDriver,
  type PostMessage,
  type TapResult,
} from '../shared/engine.js';
import { decodeCallback } from '../shared/options.js';
import { untilTaken } from '../shared/retry.js';
import { errorText } from '../shared/state.js';
import type { CoreLike } from '../shared/types.js';
import { DiscordError, type DiscordApi } from './api.js';
import { MAX_OPTIONS, type DiscordConfig } from './config.js';
import { escapeMarkdown, htmlToDiscord } from './format.js';
import { Gateway } from './gateway.js';
import { buttonRows, fromOf, newer, readMessage, snowflakeAt } from './messages.js';
import type { DcInteraction, DcMessage, DcUser } from './types.js';

/** State key: channel id → id of the newest message handled there. */
export const STATE_CURSORS = 'cursors';
export const DISCORD_TEXT_LIMIT = 2000;

/** How far back messages missed while the bot was away are read, and how many per channel. */
const BACKLOG_MS = 24 * 3600 * 1000;
const BACKLOG_LIMIT = 1000;
const PAGE = 100;
/** Messages remembered as handled, for one that comes both live and read back. */
const HANDLED_LIMIT = 2000;
const BACKOFF_MIN_MS = 1000;
const BACKOFF_MAX_MS = 30_000;

const MESSAGE_COMPONENT = 3;
const DEFERRED_UPDATE_MESSAGE = 6;
const EPHEMERAL = 1 << 6;
/** A tap must be acknowledged within three seconds. */
const ACK_TIMEOUT_MS = 3000;

/** Nobody is pinged by what the bot posts, `@everyone` included. */
const NO_MENTIONS = { parse: [] as string[] };

/**
 * Posting on Discord. With a `nonce` Discord returns the first message for a repeat "in the
 * past few minutes". A task's retry can come later than that, so a post that timed out is not
 * called safe to repeat (`idempotent`).
 */
export function discordDriver(api: DiscordApi): ChatDriver {
  const post = (m: PostMessage, extra: Record<string, unknown> = {}): Promise<DcMessage> =>
    api.call<DcMessage>({
      method: 'POST',
      path: `/channels/${m.chat_id}/messages`,
      what: 'create message',
      body: {
        content: content(m),
        allowed_mentions: NO_MENTIONS,
        ...(m.reply_to === undefined
          ? {}
          : { message_reference: { message_id: m.reply_to, fail_if_not_exists: false } }),
        ...(m.idempotency_key === undefined
          ? {}
          : { nonce: nonceOf(m.chat_id, m.idempotency_key), enforce_nonce: true }),
        ...extra,
      },
    });
  const setButtons = async (chatId: string, id: string, components: unknown[]): Promise<void> => {
    await api.call({
      method: 'PATCH',
      path: `/channels/${chatId}/messages/${id}`,
      what: 'edit message',
      body: { components, allowed_mentions: NO_MENTIONS },
    });
  };
  return {
    textLimit: DISCORD_TEXT_LIMIT,
    // The limit counts the escapes too.
    measure: (text) => escapeMarkdown(text).length,
    maxOptions: MAX_OPTIONS,
    taps: true,
    numbered: false,
    idName: 'a Discord message id (a string of 17 to 20 digits) on the discord backend',
    // A number has already lost the id's last digits.
    messageId: (id) => (typeof id === 'string' && /^\d{17,20}$/.test(id) ? id : undefined),
    post: async (m) => (await post(m)).id,
    postQuestion: async (q) => (await post(q, { components: buttonRows(q.options, q.nonce) })).id,
    typing: async (chatId) => {
      await api.call({ method: 'POST', path: `/channels/${chatId}/typing`, what: 'typing' });
    },
    closeQuestion: (q) => setButtons(q.chat_id, String(q.message_id), []),
    rateLimitMs: (err) =>
      err instanceof DiscordError && err.retryAfter !== undefined
        ? Math.ceil(err.retryAfter * 1000)
        : undefined,
  };
}

function content(m: PostMessage): string {
  switch (m.parse_mode) {
    case undefined:
      return escapeMarkdown(m.text);
    case 'HTML':
      return htmlToDiscord(m.text);
    default:
      return m.text;
  }
}

/** Discord compares nonces per author, over at most 25 characters. */
function nonceOf(chatId: string, key: string): string {
  return createHash('sha256').update(`${chatId}\n${key}`).digest('base64url').slice(0, 25);
}

export class DiscordBot extends ChatEngine {
  private readonly api: DiscordApi;
  private readonly gateway: Gateway;
  private stopped = false;
  private cursors: Record<string, string> | undefined;
  private readonly handled = new Set<string>();
  /** Messages are handled one at a time, in order; taps do not wait for them. */
  private queue: Promise<void> = Promise.resolve();

  constructor(
    config: DiscordConfig,
    api: DiscordApi,
    core: CoreLike,
    log: (line: string) => void,
    sleepFn?: (ms: number) => Promise<void>,
  ) {
    super({ config, driver: discordDriver(api), core, log, sleep: sleepFn });
    this.api = api;
    this.gateway = new Gateway({
      api,
      token: config.token,
      log,
      sleep: sleepFn,
      onDispatch: (type, data) => {
        this.dispatch(type, data);
      },
    });
  }

  /** Receives until `stop()`; rejects when Discord will not take this bot. */
  run(): Promise<void> {
    return this.gateway.run();
  }

  stop(): void {
    this.stopped = true;
    this.gateway.stop();
  }

  private dispatch(type: string, data: unknown): void {
    if (type === 'READY') {
      this.log('chat: connected to Discord');
      this.enqueue('missed messages', () => this.catchUp());
    } else if (type === 'MESSAGE_CREATE') {
      this.enqueue('a message', () => this.receive(data as DcMessage));
    } else if (type === 'INTERACTION_CREATE') {
      this.interaction(data as DcInteraction).catch((err: unknown) => {
        this.log(`chat: could not handle a tap: ${errorText(err)}`);
      });
    }
  }

  private enqueue(what: string, fn: () => Promise<void>): void {
    this.queue = this.queue
      .then(() => (this.stopped ? undefined : fn()))
      .catch((err: unknown) => {
        this.log(`chat: could not handle ${what}: ${errorText(err)}`);
      });
  }

  /** One message, live or read back. The Gateway never repeats it, so it is kept until taken. */
  private async receive(raw: DcMessage): Promise<void> {
    const incoming = readMessage(raw);
    if (incoming === undefined || !this.accepts(raw.channel_id) || this.handled.has(raw.id)) {
      return;
    }
    await this.taken(`message ${raw.id}`, () => this.message(incoming));
    this.handled.add(raw.id);
    const oldest = this.handled.values().next().value;
    if (this.handled.size > HANDLED_LIMIT && oldest !== undefined) {
      this.handled.delete(oldest);
    }
    await this.advance(raw.channel_id, raw.id);
  }

  /** Reads back what was written since the newest handled message, in every allowed channel. */
  private async catchUp(): Promise<void> {
    for (const channel of this.allowed) {
      try {
        await this.catchUpChannel(channel);
      } catch (err) {
        this.log(`chat: cannot read channel ${channel}: ${errorText(err)}`);
      }
    }
  }

  private async catchUpChannel(channel: string): Promise<void> {
    const cursor = (await this.loadCursors())[channel];
    if (cursor === undefined) {
      // The first start: nothing written before it is relayed.
      const [newest] = await this.history(channel, { limit: 1 });
      await this.advance(channel, newest?.id ?? '0');
      return;
    }
    const oldest = snowflakeAt(Date.now() - BACKLOG_MS);
    const since = newer(cursor, oldest) ? cursor : oldest;
    const missed: DcMessage[] = [];
    let before: string | undefined;
    for (;;) {
      const page = await this.history(channel, {
        limit: PAGE,
        ...(before === undefined ? {} : { before }),
      });
      const fresh = page.filter((m) => newer(m.id, since));
      missed.push(...fresh);
      before = page[page.length - 1]?.id;
      if (page.length < PAGE || fresh.length < page.length) {
        break;
      }
      if (missed.length >= BACKLOG_LIMIT) {
        this.log(
          `chat: more than ${String(BACKLOG_LIMIT)} messages were missed in channel ${channel}; the older ones are skipped`,
        );
        break;
      }
    }
    for (const message of missed.reverse()) {
      await this.receive(message);
    }
  }

  /** A page of messages, newest first; waits out whatever a later try can get over. */
  private async history(
    channel: string,
    query: { limit: number; before?: string },
  ): Promise<DcMessage[]> {
    let delay = BACKOFF_MIN_MS;
    for (;;) {
      try {
        return await this.api.call<DcMessage[]>({
          method: 'GET',
          path: `/channels/${channel}/messages`,
          what: 'get messages',
          query,
        });
      } catch (err) {
        if (!(err instanceof DiscordError) || !err.transient || this.stopped) {
          throw err;
        }
        const wait = err.retryAfter === undefined ? delay : Math.ceil(err.retryAfter * 1000);
        this.log(`chat: ${err.message}; retrying in ${String(wait / 1000)}s`);
        await this.sleepFn(wait);
        delay = Math.min(delay * 2, BACKOFF_MAX_MS);
      }
    }
  }

  private async loadCursors(): Promise<Record<string, string>> {
    if (this.cursors === undefined) {
      await this.taken('the stored cursors', async () => {
        const stored = await this.core.getState(STATE_CURSORS);
        this.cursors =
          stored !== null && typeof stored === 'object' && !Array.isArray(stored)
            ? (stored as Record<string, string>)
            : {};
      });
    }
    if (this.cursors === undefined) {
      throw new Error('the stored cursors could not be read');
    }
    return this.cursors;
  }

  private async advance(channel: string, id: string): Promise<void> {
    const cursors = await this.loadCursors();
    const known = cursors[channel];
    if (known !== undefined && !newer(id, known)) {
      return;
    }
    cursors[channel] = id;
    await this.taken('storing a cursor', () => this.core.putState(STATE_CURSORS, { ...cursors }));
  }

  /**
   * A tap. Discord drops its token unless it is acknowledged within three seconds, which the
   * core may not manage, so the acknowledgement goes first and the outcome follows in a
   * message only that person sees. Discord does not repeat a tap: it is kept until taken.
   */
  private async interaction(i: DcInteraction): Promise<void> {
    const user = i.member?.user ?? i.user;
    const callback = decodeCallback(i.data?.custom_id ?? '');
    if (
      i.type !== MESSAGE_COMPONENT ||
      callback === undefined ||
      user === undefined ||
      i.channel_id === undefined ||
      i.message === undefined ||
      !this.accepts(i.channel_id, 'tap')
    ) {
      return;
    }
    const tap = {
      chat_id: i.channel_id,
      message_id: i.message.id,
      ...callback,
      from: fromOf(user, i.member),
    };
    const acked = this.respond(i, `/interactions/${i.id}/${i.token}/callback`, {
      type: DEFERRED_UPDATE_MESSAGE,
    });
    let result: TapResult | undefined;
    await this.taken(`a tap on question ${i.message.id}`, async () => {
      result = await this.tap(tap);
    });
    if ((await acked) && result !== undefined) {
      await this.respond(i, `/webhooks/${i.application_id}/${i.token}`, {
        content: escapeMarkdown(tapNotice(result)),
        flags: EPHEMERAL,
        allowed_mentions: NO_MENTIONS,
      });
    }
  }

  /** Best effort: the answer counts whether or not the person sees that it did. */
  private async respond(i: DcInteraction, path: string, body: unknown): Promise<boolean> {
    try {
      await this.api.call({
        method: 'POST',
        path,
        what: 'answer tap',
        body,
        timeoutMs: ACK_TIMEOUT_MS,
        secret: i.token,
      });
      return true;
    } catch (err) {
      this.log(`chat: ${errorText(err)}`);
      return false;
    }
  }

  private taken(what: string, fn: () => Promise<unknown>): Promise<void> {
    return untilTaken(what, fn, this.log, this.sleepFn);
  }
}

/** The bot's own identity, for the startup log line; fails on a bad token. */
export async function whoAmI(api: DiscordApi): Promise<string> {
  try {
    return (await api.call<DcUser>({ method: 'GET', path: '/users/@me', what: 'sign in' }))
      .username;
  } catch (err) {
    if (err instanceof DiscordError && err.status === 401) {
      throw new Error('Discord refused the bot token (401)', { cause: err });
    }
    throw err;
  }
}
