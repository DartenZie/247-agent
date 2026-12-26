/**
 * The Google Chat backend: a `ChatDriver` over the Chat API, and the loop that pulls the
 * Chat app's events from a Pub/Sub subscription. The subscription is the cursor: an event
 * is acknowledged once the engine took it, so one the core could not take comes again.
 */
import { createHash } from 'node:crypto';

import {
  ChatEngine,
  type ChatDriver,
  type ClosedQuestion,
  type PostMessage,
  type PostQuestion,
} from '../shared/engine.js';
import { decodeCallback, encodeCallback } from '../shared/options.js';
import { utf8Bytes } from '../shared/split.js';
import { coreUnreachable, errorText } from '../shared/state.js';
import type { CoreLike, ParseMode } from '../shared/types.js';
import { MAX_OPTIONS, type GoogleChatConfig } from './config.js';
import { BUTTON_PARAMETER, classifyEvent, type GoogleMessage } from './events.js';
import { CHAT_API, GoogleError, PUBSUB_API, type GoogleApi } from './google.js';
import { escapeHtml, escapeMarkdown, htmlToMarkdown } from './markup.js';

/** State key: the thread a question was posted in → the question's message name. */
export const STATE_THREADS = 'threads';

/**
 * Google allows 32,000 bytes for a message with everything in it. The rest is for the
 * message's other fields.
 */
export const TEXT_LIMIT = 30_000;
/** "Writes per second" in one space, shared by all Chat apps in it: 1. */
const WRITE_INTERVAL_MS = 1000;
/** Google sends no `retry-after` with a 429 but asks for a backoff. */
const RATE_LIMIT_WAIT_MS = 5000;

const PULL_BATCH = 10;
/** Pub/Sub holds an empty pull open for a while it does not document. */
const PULL_TIMEOUT_MS = 120_000;
/** The least time between two pulls when the first came back empty at once. */
const EMPTY_PULL_MS = 1000;
const BACKOFF_MIN_MS = 1000;
const BACKOFF_MAX_MS = 30_000;
/** An event that keeps failing is given up after this many attempts. */
const MAX_ATTEMPTS = 3;
/** Events and messages remembered in memory. */
const REMEMBERED = 1000;

const MESSAGE_NAME = /^spaces\/[\w-]+\/messages\/[\w-][\w.-]*$/;

export interface GoogleChatDeps {
  api: GoogleApi;
  core: CoreLike;
  log: (line: string) => void;
  sleep: (ms: number) => Promise<void>;
  now?: (() => number) | undefined;
}

/** Where a message is and when it last changed: what quoting it takes. */
interface Quotable {
  thread: string | undefined;
  updated: string | undefined;
}

interface Shared {
  /** Messages people wrote, for one the app may not read back. */
  seen: Map<string, Quotable>;
  /** Called with the thread of every question posted. */
  asked: (thread: string, messageId: string) => Promise<void>;
}

export function googleChatDriver(deps: GoogleChatDeps, shared: Shared): ChatDriver {
  const { api, log } = deps;
  const now = deps.now ?? Date.now;
  const nextWrite = new Map<string, number>();

  /** Waits for the space's turn, since a write too early is refused. */
  const turn = async (space: string): Promise<void> => {
    const at = Math.max(now(), nextWrite.get(space) ?? 0);
    nextWrite.set(space, at + WRITE_INTERVAL_MS);
    if (at > now()) {
      await deps.sleep(at - now());
    }
  };

  const quotable = async (messageId: string): Promise<Quotable | undefined> => {
    try {
      const m = await api.request<GoogleMessage>('spaces.messages.get', {
        method: 'GET',
        url: `${CHAT_API}/${messageId}`,
        idempotent: true,
      });
      return { thread: m.thread?.name, updated: m.lastUpdateTime ?? m.createTime };
    } catch (err) {
      if (err instanceof GoogleError && (err.status === 403 || err.status === 404)) {
        return shared.seen.get(messageId);
      }
      throw err;
    }
  };

  const create = async (
    m: PostMessage,
    extra: Record<string, unknown> = {},
  ): Promise<GoogleMessage & { name: string }> => {
    const replyTo = m.reply_to === undefined ? undefined : String(m.reply_to);
    if (replyTo !== undefined && !replyTo.startsWith(`${m.chat_id}/`)) {
      throw new Error('reply_to is a message of another space');
    }
    const target = replyTo === undefined ? undefined : await quotable(replyTo);
    if (replyTo !== undefined && target === undefined) {
      log(`chat: message ${replyTo} cannot be read, so the reply goes out without a quote`);
    }
    const requestId = requestIdOf(m);
    const post = async (quote: boolean): Promise<GoogleMessage> => {
      await turn(m.chat_id);
      return api.request<GoogleMessage>('spaces.messages.create', {
        method: 'POST',
        url: `${CHAT_API}/${m.chat_id}/messages`,
        query: {
          requestId,
          messageReplyOption:
            target?.thread === undefined ? undefined : 'REPLY_MESSAGE_FALLBACK_TO_NEW_THREAD',
        },
        body: {
          text: toMarkdown(m.text, m.parse_mode),
          markupSyntax: 'MARKUP_SYNTAX_MARKDOWN',
          ...(target?.thread === undefined ? {} : { thread: { name: target.thread } }),
          ...(quote
            ? { quotedMessageMetadata: { name: replyTo, lastUpdateTime: target?.updated } }
            : {}),
          ...extra,
        },
        idempotent: requestId !== undefined,
      });
    };
    let sent: GoogleMessage;
    const quote = target?.updated !== undefined;
    try {
      sent = await post(quote);
    } catch (err) {
      if (!quote || !(err instanceof GoogleError) || err.status !== 400) {
        throw err;
      }
      // Edited since it was read, or a quote this space does not allow: keep the thread.
      log(`chat: posting without the quote: ${err.message}`);
      sent = await post(false);
    }
    if (sent.name === undefined) {
      throw new Error('spaces.messages.create: the answer names no message');
    }
    return { ...sent, name: sent.name };
  };

  return {
    textLimit: TEXT_LIMIT,
    measure: (text) => utf8Bytes(escapeMarkdown(text)),
    maxOptions: MAX_OPTIONS,
    taps: true,
    numbered: false,
    threads: true,
    idName: 'a Google Chat message name (spaces/…/messages/…)',
    messageId: (id) => (typeof id === 'string' && MESSAGE_NAME.test(id) ? id : undefined),
    post: async (m) => (await create(m)).name,
    postQuestion: async (q) => {
      const sent = await create(q, { cardsV2: buttonCard(q) });
      if (sent.thread?.name !== undefined) {
        await shared.asked(sent.thread.name, sent.name);
      }
      return sent.name;
    },
    // Google Chat has no typing indicator for apps.
    typing: () => Promise.resolve(),
    closeQuestion: async (q) => {
      await turn(q.chat_id);
      await api.request('spaces.messages.patch', {
        method: 'PATCH',
        url: `${CHAT_API}/${String(q.message_id)}`,
        query: { updateMask: 'cardsV2' },
        body: { cardsV2: closedCard(q) },
        idempotent: true,
      });
    },
    rateLimitMs: (err) =>
      err instanceof GoogleError && err.status === 429
        ? err.retryAfter === undefined
          ? RATE_LIMIT_WAIT_MS
          : err.retryAfter * 1000
        : undefined,
  };
}

function toMarkdown(text: string, mode: ParseMode | undefined): string {
  return mode === undefined ? escapeMarkdown(text) : mode === 'HTML' ? htmlToMarkdown(text) : text;
}

/**
 * The same id for every repeat of one message. It covers the content too: Google answers a
 * known id with the old message and posts nothing, which other content must not run into.
 */
function requestIdOf(m: PostMessage & { options?: string[] }): string | undefined {
  if (m.idempotency_key === undefined) {
    return undefined;
  }
  const hex = createHash('sha256')
    .update(
      JSON.stringify([
        m.idempotency_key,
        m.chat_id,
        m.text,
        m.parse_mode ?? null,
        m.options ?? null,
      ]),
    )
    .digest('hex');
  return hex.replace(/^(.{8})(.{4}).(.{3}).(.{3})(.{12}).*$/, '$1-$2-4$3-8$4-$5');
}

/** Up to three options side by side, more one under the other. */
function buttonCard(q: PostQuestion): unknown[] {
  const buttons = q.options.map((text, index) => ({
    text,
    onClick: {
      action: {
        function: 'answer',
        parameters: [{ key: BUTTON_PARAMETER, value: encodeCallback(q.nonce, index) }],
      },
    },
  }));
  const rows = buttons.length <= 3 ? [buttons] : buttons.map((b) => [b]);
  return card(rows.map((row) => ({ buttonList: { buttons: row } })));
}

/** Takes the place of the buttons; Chat shows no other sign that a tap counted. */
function closedCard(q: ClosedQuestion): unknown[] {
  const text = q.choice === null ? 'Closed' : `Recorded: <b>${escapeHtml(q.choice)}</b>`;
  return card([{ textParagraph: { text } }]);
}

function card(widgets: unknown[]): unknown[] {
  return [{ cardId: 'question', card: { sections: [{ widgets }] } }];
}

interface ReceivedMessage {
  ackId?: string;
  message?: { data?: string; messageId?: string; publishTime?: string };
}

export class GoogleChatBot extends ChatEngine {
  private stopped = false;
  private readonly now: () => number;
  private readonly seen: Map<string, Quotable>;
  /** Events taken already: Pub/Sub delivers at least once, and an acknowledgement may fail. */
  private readonly taken = new Map<string, true>();
  private readonly attempts = new Map<string, number>();
  private threads: Map<string, string> | undefined;

  constructor(
    private readonly config: GoogleChatConfig,
    private readonly deps: GoogleChatDeps,
  ) {
    const seen = new Map<string, Quotable>();
    const asked: { fn?: Shared['asked'] } = {};
    super({
      config,
      driver: googleChatDriver(deps, {
        seen,
        asked: async (thread, id) => asked.fn?.(thread, id),
      }),
      core: deps.core,
      log: deps.log,
      sleep: deps.sleep,
    });
    this.seen = seen;
    this.now = deps.now ?? Date.now;
    asked.fn = (thread, id) => this.rememberThread(thread, id);
  }

  /** Checks the credential, the space and the subscription, each with a cheap call. */
  async verify(): Promise<string> {
    const { api } = this.deps;
    const space = await api.request<{ displayName?: string; spaceType?: string }>(
      `chat_id ${this.config.chat_id}`,
      { method: 'GET', url: `${CHAT_API}/${this.config.chat_id}`, idempotent: true },
    );
    const { permissions } = await api.request<{ permissions?: string[] }>(
      `subscription ${this.config.subscription}`,
      {
        method: 'POST',
        url: `${PUBSUB_API}/${this.config.subscription}:testIamPermissions`,
        body: { permissions: ['pubsub.subscriptions.consume'] },
        idempotent: true,
      },
    );
    if (permissions?.includes('pubsub.subscriptions.consume') !== true) {
      throw new Error(
        `the service account may not pull from ${this.config.subscription}: the subscription does not exist, or the account lacks the Pub/Sub Subscriber role on it`,
      );
    }
    return space.displayName ?? space.spaceType ?? this.config.chat_id;
  }

  /** Runs the pull loop until `stop()`; every failure is logged and backed off, never thrown. */
  async start(): Promise<void> {
    let backoff = BACKOFF_MIN_MS;
    while (!this.stopped) {
      try {
        await this.pullOnce();
        backoff = BACKOFF_MIN_MS;
      } catch (err) {
        const wait =
          err instanceof GoogleError && err.retryAfter !== undefined
            ? Math.max(err.retryAfter * 1000, BACKOFF_MIN_MS)
            : backoff;
        this.log(
          `chat: pull failed: ${errorText(err)}; retrying in ${String(Math.round(wait / 1000))}s`,
        );
        await this.sleepFn(wait);
        backoff = Math.min(backoff * 2, BACKOFF_MAX_MS);
      }
    }
  }

  stop(): void {
    this.stopped = true;
  }

  /**
   * One pull: hands every event in and acknowledges it. One that fails is given back and
   * does not hold up the others; the failure is thrown at the end, for the backoff.
   */
  async pullOnce(): Promise<number> {
    const started = this.now();
    const received = await this.pull();
    if (received.length === 0) {
      const early = EMPTY_PULL_MS - (this.now() - started);
      if (early > 0) {
        await this.sleepFn(early);
      }
      return 0;
    }
    // Pub/Sub promises no order; within a batch the publish time gives one.
    received.sort((a, b) => publishedOf(a).localeCompare(publishedOf(b)));
    let failure: Error | undefined;
    for (const [i, item] of received.entries()) {
      const id = item.message?.messageId ?? '';
      try {
        if (!this.taken.has(id)) {
          await this.handle(item);
        }
      } catch (err) {
        if (coreUnreachable(err)) {
          // Not the events' fault, so no attempt is counted: the core comes back.
          await this.release(received.slice(i));
          throw new Error(`event ${id} waits, core unreachable: ${errorText(err)}`, { cause: err });
        }
        const attempts = (this.attempts.get(id) ?? 0) + 1;
        if (attempts < MAX_ATTEMPTS) {
          remember(this.attempts, id, attempts);
          await this.release([item]);
          failure ??= new Error(
            `event ${id} failed (attempt ${String(attempts)}): ${errorText(err)}`,
            { cause: err },
          );
          continue;
        }
        this.log(
          `chat: giving up on event ${id} after ${String(attempts)} attempts: ${errorText(err)}`,
        );
      }
      this.attempts.delete(id);
      remember(this.taken, id, true);
      await this.acknowledge(item);
    }
    if (failure !== undefined) {
      throw failure;
    }
    return received.length;
  }

  private async pull(): Promise<ReceivedMessage[]> {
    try {
      const { receivedMessages } = await this.deps.api.request<{
        receivedMessages?: ReceivedMessage[];
      }>('pubsub pull', {
        method: 'POST',
        url: `${PUBSUB_API}/${this.config.subscription}:pull`,
        body: { maxMessages: PULL_BATCH },
        idempotent: true,
        timeoutMs: PULL_TIMEOUT_MS,
      });
      return receivedMessages ?? [];
    } catch (err) {
      if (err instanceof GoogleError && err.timedOut) {
        return [];
      }
      throw err;
    }
  }

  private async handle(item: ReceivedMessage): Promise<void> {
    let event: unknown;
    try {
      event = JSON.parse(Buffer.from(item.message?.data ?? '', 'base64').toString('utf8'));
    } catch {
      this.log(`chat: ignoring event ${item.message?.messageId ?? ''}, which is not JSON`);
      return;
    }
    const incoming = classifyEvent(event, publishedOf(item));
    if (incoming.kind === 'tap') {
      const option = decodeCallback(incoming.data);
      if (option !== undefined) {
        await this.tap({ ...option, ...incoming });
      }
    } else if (incoming.kind === 'message' && this.accepts(incoming.chat_id)) {
      const { kind: _, quotes, thread_reply, thread, updated, ...message } = incoming;
      remember(this.seen, message.message_id, { thread, updated });
      const question =
        quotes === null && thread_reply !== null
          ? (await this.loadThreads()).get(thread_reply)
          : undefined;
      await this.message({ ...message, reply_to: quotes ?? question ?? null });
    }
  }

  /** A failure is only logged: the event comes again and is known by then. */
  private async acknowledge(item: ReceivedMessage): Promise<void> {
    try {
      await this.deps.api.request('pubsub acknowledge', {
        method: 'POST',
        url: `${PUBSUB_API}/${this.config.subscription}:acknowledge`,
        body: { ackIds: [item.ackId] },
        idempotent: true,
      });
    } catch (err) {
      this.log(`chat: could not acknowledge an event: ${errorText(err)}`);
    }
  }

  /** Gives events back at once; when that fails, their acknowledgement deadline does it. */
  private async release(items: ReceivedMessage[]): Promise<void> {
    try {
      await this.deps.api.request('pubsub modifyAckDeadline', {
        method: 'POST',
        url: `${PUBSUB_API}/${this.config.subscription}:modifyAckDeadline`,
        body: { ackIds: items.map((i) => i.ackId), ackDeadlineSeconds: 0 },
        idempotent: true,
      });
    } catch (err) {
      this.log(`chat: could not give events back: ${errorText(err)}`);
    }
  }

  /**
   * A reply in a question's thread names the thread, not the question. Never throws: the
   * question is posted, and failing would make a retry post it again.
   */
  private async rememberThread(thread: string, messageId: string): Promise<void> {
    try {
      const threads = await this.loadThreads();
      remember(threads, thread, messageId, this.config.pending_limit);
      await this.core.putState(STATE_THREADS, Object.fromEntries(threads));
    } catch (err) {
      this.log(`chat: could not store the thread of question ${messageId}: ${errorText(err)}`);
    }
  }

  private async loadThreads(): Promise<Map<string, string>> {
    if (this.threads === undefined) {
      const stored = await this.core.getState(STATE_THREADS);
      const entries =
        stored !== null && typeof stored === 'object' && !Array.isArray(stored)
          ? Object.entries(stored)
          : [];
      this.threads ??= new Map(
        entries.filter((e): e is [string, string] => typeof e[1] === 'string'),
      );
    }
    return this.threads;
  }
}

function publishedOf(item: ReceivedMessage): string {
  return item.message?.publishTime ?? '';
}

/** Sets `key` as the newest entry and drops the oldest over `limit`. */
function remember<V>(map: Map<string, V>, key: string, value: V, limit = REMEMBERED): void {
  map.delete(key);
  map.set(key, value);
  for (const oldest of map.keys()) {
    if (map.size <= limit) {
      break;
    }
    map.delete(oldest);
  }
}
