/**
 * The Microsoft Teams backend: a `ChatDriver` over the Bot Connector API and the handler of
 * the activities Teams posts to the messaging endpoint.
 */
import type { FetchLike } from '@247-agent/connector-sdk';

import { QUESTION_TEXT_CHARS } from '../shared/answers.js';
import { ChatEngine, tapNotice, type ChatDriver, type TapResult } from '../shared/engine.js';
import {
  header,
  HookRefused,
  jsonBody,
  type HookRequest,
  type HookResponse,
} from '../shared/http.js';
import { decodeCallback } from '../shared/options.js';
import { coreUnreachable, errorText } from '../shared/state.js';
import type { CoreLike, MessageId } from '../shared/types.js';
import {
  chatOf,
  classifyActivity,
  isChannel,
  messageIdOf,
  parseMessageId,
  type Incoming,
  type TeamsActivity,
} from './activity.js';
import { TeamsError, type Destination, type TeamsApi } from './api.js';
import { checkActivity, KeyStore, verifyToken } from './auth.js';
import { MAX_OPTIONS, trustedServiceUrl, type TeamsConfig } from './config.js';
import {
  cardBody,
  closedActivity,
  messageBytes,
  questionActivity,
  textActivity,
} from './format.js';
import { TeamsMemory } from './memory.js';

/**
 * Bytes of one text at most. Teams refuses a message over 100 KB of UTF-16 and asks to stay
 * within 80 KB; the rest is for the envelope around the text.
 */
export const TEXT_LIMIT = 64_000;
/** Taking a card's buttons away must not use up Teams' 25 s for an answer. */
const CLOSE_TIMEOUT_MS = 10_000;
/** How long one delivery waits for the core, within the same 25 s. */
const CORE_WAIT_MS = 12_000;
const CORE_RETRY_MS = 1000;

export interface TeamsBotOptions {
  config: TeamsConfig;
  api: TeamsApi;
  core: CoreLike;
  log: (line: string) => void;
  /** For the signing keys. */
  fetch?: FetchLike | undefined;
  sleep?: ((ms: number) => Promise<void>) | undefined;
  now?: (() => number) | undefined;
}

/** Posting on Teams. The API has no idempotency key, so `idempotency_key` is unused. */
export function teamsDriver(config: TeamsConfig, api: TeamsApi, memory: TeamsMemory): ChatDriver {
  /**
   * Where a message goes. A reply in a channel goes to the thread it answers, as does one to
   * a message in a personal chat's thread; any other reply in a chat quotes.
   */
  const route = async (
    chatId: string,
    replyTo: MessageId | undefined,
  ): Promise<{ to: Destination; root?: string; quote?: string }> => {
    const known = await memory.chat(chatId);
    const serviceUrl = known?.service_url ?? config.service_url;
    const to = { serviceUrl, conversation: chatId };
    const target = replyTo === undefined ? undefined : parseMessageId(String(replyTo));
    if (target === undefined) {
      return { to };
    }
    if (isChannel(chatId)) {
      return { to, root: target.root ?? target.id };
    }
    const threads = chatId.startsWith('19:') ? chatId : known?.thread_id;
    if (target.root !== undefined && typeof threads === 'string') {
      return { to: { serviceUrl, conversation: threads }, root: target.root };
    }
    return { to, quote: target.id };
  };
  const cardKey = (chatId: string, id: MessageId): string => `${chatId}:${String(id)}`;
  return {
    textLimit: TEXT_LIMIT,
    measure: messageBytes,
    maxOptions: MAX_OPTIONS,
    taps: true,
    threads: true,
    numbered: false,
    idName: 'a Teams message id, as an event or an op gave it',
    messageId: (id) => (parseMessageId(String(id)) === undefined ? undefined : String(id)),
    post: async (m) => {
      const { to, root, quote } = await route(m.chat_id, m.reply_to);
      return messageIdOf(root, await api.post(to, textActivity(m.text, m.parse_mode, quote), root));
    },
    postQuestion: async (q) => {
      // A card has no place for a quote.
      const { to, root } = await route(q.chat_id, q.reply_to);
      const body = cardBody(q.text, q.parse_mode);
      const sent = await api.post(to, questionActivity(body, q.options, q.nonce, q.text), root);
      const id = messageIdOf(root, sent);
      // The engine keeps the text as typed and cut: not enough to show this card again.
      if (q.parse_mode !== undefined || q.text.length > QUESTION_TEXT_CHARS) {
        await memory.keepCard(cardKey(q.chat_id, id), body);
      }
      return id;
    },
    typing: async (chatId) => {
      await api.typing((await route(chatId, undefined)).to);
    },
    closeQuestion: async (q) => {
      const target = parseMessageId(String(q.message_id));
      if (target === undefined) {
        return;
      }
      const key = cardKey(q.chat_id, q.message_id);
      const body = (await memory.card(key)) ?? cardBody(q.text, undefined);
      const { to } = await route(q.chat_id, target.root === undefined ? undefined : q.message_id);
      const timeout = Math.min(config.timeout, CLOSE_TIMEOUT_MS);
      await api.update(to, target.id, closedActivity(body, q), timeout);
      await memory.dropCard(key);
    },
    rateLimitMs: (err) => (err instanceof TeamsError ? err.retryAfterMs : undefined),
  };
}

export class TeamsBot extends ChatEngine {
  private readonly config: TeamsConfig;
  private readonly keys: KeyStore;
  private readonly memory: TeamsMemory;
  private readonly now: () => number;

  constructor(opts: TeamsBotOptions) {
    const memory = new TeamsMemory(opts.core, opts.log);
    super({
      config: opts.config,
      driver: teamsDriver(opts.config, opts.api, memory),
      core: opts.core,
      log: opts.log,
      sleep: opts.sleep,
    });
    this.config = opts.config;
    this.memory = memory;
    this.now = opts.now ?? Date.now;
    this.keys = new KeyStore({
      timeoutMs: Math.min(opts.config.timeout, CLOSE_TIMEOUT_MS),
      log: opts.log,
      fetch: opts.fetch,
      now: opts.now,
    });
  }

  /** Fetches the signing keys ahead of the first request; a failure is only logged. */
  prefetchKeys(): Promise<void> {
    return this.keys.prefetch();
  }

  /** One request to the messaging endpoint. The token's signature comes before any parsing. */
  async handle(req: HookRequest): Promise<HookResponse> {
    if (req.method !== 'POST') {
      throw new HookRefused(405, 'only Teams posts here');
    }
    const token = await verifyToken(
      header(req.headers, 'authorization'),
      this.config.app_id,
      this.keys,
      this.now(),
    );
    const activity = jsonBody(req.raw) as TeamsActivity;
    checkActivity(
      {
        channelId: activity.channelId,
        serviceUrl: activity.serviceUrl,
        tenants: [activity.conversation?.tenantId, activity.channelData?.tenant?.id],
      },
      token,
      this.config.tenant_id,
    );
    const serviceUrl = trustedServiceUrl(activity.serviceUrl ?? '');
    if (serviceUrl === undefined) {
      throw new HookRefused(
        403,
        `refused an activity: unknown service URL ${String(activity.serviceUrl)}`,
      );
    }
    let incoming: Incoming;
    let chatId: string;
    try {
      incoming = classifyActivity(activity);
      chatId = chatOf(activity);
    } catch (err) {
      // Its shape would be no better the next time.
      throw new HookRefused(400, `unexpected activity: ${errorText(err)}`);
    }
    // Also for an installation, so the log names the chat the bot was just added to.
    if (chatId !== '' && this.accepts(chatId, activity.type)) {
      await this.memory.heardFrom(chatId, serviceUrl, activity.channelData?.chat?.id);
    }
    return this.take(chatId, incoming);
  }

  private async take(chatId: string, incoming: Incoming): Promise<HookResponse> {
    if (incoming.kind === 'message') {
      await this.untilCore(() =>
        this.message({
          chat_id: chatId,
          message_id: incoming.message_id,
          text: incoming.text,
          from: incoming.from,
          date: incoming.date,
          reply_to: incoming.reply_to,
          forwarded: false,
        }),
      );
      return { status: 200 };
    }
    if (incoming.kind === 'tap') {
      const { nonce, index } = decodeCallback(incoming.data) ?? { nonce: '', index: -1 };
      // By nonce: in a chat, `replyToId` may be another form of the id the post returned.
      const result = await this.untilCore(() =>
        this.recordTap(chatId, { nonce, index, from: incoming.from }),
      );
      return incoming.invoke
        ? {
            status: 200,
            body: {
              statusCode: 200,
              type: 'application/vnd.microsoft.activity.message',
              value: tapNotice(result),
            },
          }
        : { status: 200 };
    }
    return { status: incoming.invoke ? 501 : 200 };
  }

  /** The outcome of a tap as soon as it is recorded; the buttons go while Teams shows it. */
  private recordTap(
    chat_id: string,
    tap: { nonce: string; index: number; from: Extract<Incoming, { kind: 'tap' }>['from'] },
  ): Promise<TapResult> {
    return new Promise((resolve, reject) => {
      let answered = false;
      this.tap({ chat_id, ...tap }, (result) => {
        answered = true;
        resolve(result);
        return Promise.resolve();
      }).then(resolve, (err: unknown) => {
        if (answered) {
          this.log(`chat: after a recorded answer: ${errorText(err)}`);
        }
        reject(err instanceof Error ? err : new Error(String(err)));
      });
    });
  }

  /**
   * Repeats `fn` while the core restarts, as long as Teams waits: Microsoft documents no
   * repeat of a failed delivery, so the 503 after it may be the end of the message.
   */
  private async untilCore<T>(fn: () => Promise<T>): Promise<T> {
    for (let waited = 0; ; waited += CORE_RETRY_MS) {
      try {
        return await fn();
      } catch (err) {
        if (!coreUnreachable(err) || waited >= CORE_WAIT_MS) {
          throw err;
        }
        await this.sleepFn(CORE_RETRY_MS);
      }
    }
  }
}
