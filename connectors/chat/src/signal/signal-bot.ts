/**
 * The Signal backend: a `ChatDriver` over signal-cli's JSON-RPC and the loop that reads
 * its event stream.
 *
 * Signal has no buttons, and one account can hold only one reaction per message, so unlike
 * on Matrix the bot cannot offer the keycaps itself: `ask` lists the options with a keycap
 * each and a person picks that emoji, or replies.
 *
 * signal-cli takes a message off Signal's server before the connector sees it, and then
 * keeps the newest 1000 events in memory. The connector stores the id of the last event it
 * handled (`cursor`) and asks for what came after it on every connection.
 */
import { ChatEngine, type ChatDriver } from '../shared/engine.js';
import { untilTaken } from '../shared/retry.js';
import { utf8Bytes } from '../shared/split.js';
import { errorText, loadPendingState } from '../shared/state.js';
import type { CoreLike, ParseMode } from '../shared/types.js';
import type { SignalConfig } from './config.js';
import { OPTION_KEYS, readEnvelope, receivedAt, type Envelope, type Self } from './events.js';
import { htmlToStyled, type StyledText } from './format.js';
import { formatMessageId, parseMessageId, target } from './ids.js';
import { METHOD_NOT_FOUND, SignalError, type SendResult, type SignalApi } from './signal.js';
import type { SseEvent } from './sse.js';

export const STATE_CURSOR = 'cursor';

/** The longest text a message carries inline; signal-cli attaches the rest as a file. */
export const SIGNAL_TEXT_LIMIT = 2000;
/** An id signal-cli never gives: it answers an unknown one with every event it still has. */
const NO_EVENT = '0';
/** The bot's reaction to a question it has an answer to. */
const RECORDED = '✅';

const BACKOFF_MIN_MS = 1000;
const BACKOFF_MAX_MS = 30_000;
/** A connection this old counts as good: the next failure starts the backoff over. */
const STABLE_MS = 30_000;

export function signalDriver(api: SignalApi, self: Self, log: (line: string) => void): ChatDriver {
  const post = async (
    chatId: string,
    { text, styles }: StyledText,
    replyTo: number | string | undefined,
  ): Promise<string> => {
    const quote = replyTo === undefined ? undefined : parseMessageId(replyTo);
    const sent = (await api.call('send', {
      ...target(chatId),
      message: text,
      ...(styles.length === 0 ? {} : { textStyle: styles }),
      ...(quote === undefined
        ? {}
        : { quoteTimestamp: quote.timestamp, quoteAuthor: quote.author }),
    })) as { timestamp?: number; results?: SendResult[] } | null | undefined;
    if (typeof sent?.timestamp !== 'number') {
      throw new Error('signal-cli send: the result has no timestamp');
    }
    const missed = (sent.results ?? []).filter((r) => r.type !== 'SUCCESS');
    if (missed.length > 0) {
      const why = [...new Set(missed.map((r) => r.type))].join(', ');
      log(
        `chat: a message to ${chatId} did not reach ${String(missed.length)} recipient(s): ${why}`,
      );
    }
    return formatMessageId({ timestamp: sent.timestamp, author: self.aci });
  };
  return {
    textLimit: SIGNAL_TEXT_LIMIT,
    measure: utf8Bytes,
    maxOptions: OPTION_KEYS.length,
    taps: true,
    numbered: true,
    idName: 'a Signal message id (<timestamp>:<author>)',
    messageId: (id) => {
      const ref = parseMessageId(id);
      return ref === undefined ? undefined : formatMessageId(ref);
    },
    post: (m) => post(m.chat_id, styled(m.text, m.parse_mode), m.reply_to),
    postQuestion: (q) => {
      const { text, styles } = styled(q.text, q.parse_mode);
      const list = q.options.map((o, i) => `${OPTION_KEYS[i] ?? ''} ${o}`).join('\n');
      return post(q.chat_id, { text: `${text}\n\n${list}`, styles }, q.reply_to);
    },
    typing: async (chatId) => {
      await api.call('sendTyping', target(chatId));
    },
    // Nothing to take away; the reaction shows people that the answer counted.
    closeQuestion: async (q) => {
      const ref = parseMessageId(q.message_id);
      if (q.choice !== null && ref !== undefined) {
        await api.call('sendReaction', {
          ...target(q.chat_id),
          emoji: RECORDED,
          targetAuthor: ref.author,
          targetTimestamp: ref.timestamp,
        });
      }
    },
    rateLimitMs: (err) =>
      err instanceof SignalError && err.retryAfter !== undefined
        ? err.retryAfter * 1000
        : undefined,
  };
}

/** Signal does not read markup in a text, so everything but HTML goes out as typed. */
function styled(text: string, parseMode: ParseMode | undefined): StyledText {
  return parseMode === 'HTML' ? htmlToStyled(text) : { text, styles: [] };
}

/** Checks that signal-cli runs with the configured account; throws a readable error if not. */
export async function findAccount(api: SignalApi, account: string): Promise<Self> {
  let accounts: { number?: string | null; aci?: string | null }[];
  try {
    accounts = (await api.call('listAccounts')) as typeof accounts;
  } catch (err) {
    if (err instanceof SignalError && err.code === METHOD_NOT_FOUND) {
      throw new Error('signal-cli runs for a single account: start its daemon without -a', {
        cause: err,
      });
    }
    throw err;
  }
  const found = accounts.find((a) => a.number === account || a.aci === account);
  if (found === undefined) {
    // An old signal-cli lists no account ids, so one given as `account` is not found either.
    throw new Error(`signal-cli has no account ${account}: register or link it first`);
  }
  if (found.aci == null) {
    throw new Error('signal-cli is too old: version 0.14.9 or later is needed');
  }
  return { aci: found.aci, number: found.number ?? null };
}

/** One event's data. */
interface Received {
  envelope?: Envelope;
  /** Why signal-cli could not read the message. */
  exception?: { type?: string; message?: string };
}

interface Cursor {
  /** Older messages are the backlog of the first start; ms since the epoch. */
  since: number;
  last_event: string;
}

export class SignalBot extends ChatEngine {
  private cursor: Cursor | undefined;
  private readonly stopping = new AbortController();

  constructor(
    private readonly config: SignalConfig,
    private readonly api: SignalApi,
    private readonly self: Self,
    core: CoreLike,
    log: (line: string) => void,
    sleepFn?: (ms: number) => Promise<void>,
  ) {
    super({ config, driver: signalDriver(api, self, log), core, log, sleep: sleepFn });
  }

  /** Reads the event stream until `stop()`, connecting again whenever it ends. */
  async start(): Promise<void> {
    let backoff = BACKOFF_MIN_MS;
    while (!this.stopping.signal.aborted) {
      const started = Date.now();
      let why = 'signal-cli events: the connection ended';
      try {
        const cursor = await this.loadCursor();
        await this.api.events(
          cursor.last_event,
          (event) => this.handleEvent(event, cursor),
          this.stopping.signal,
        );
      } catch (err) {
        why = errorText(err);
      }
      if (this.isStopped()) {
        return;
      }
      if (Date.now() - started >= STABLE_MS) {
        backoff = BACKOFF_MIN_MS;
      }
      this.log(`chat: ${why}; reconnecting in ${String(backoff / 1000)}s`);
      await this.sleepFn(backoff);
      backoff = Math.min(backoff * 2, BACKOFF_MAX_MS);
    }
  }

  stop(): void {
    this.stopping.abort();
  }

  private isStopped(): boolean {
    return this.stopping.signal.aborted;
  }

  /**
   * One event. The cursor is stored only after an event that mattered: handing receipts and
   * typing in again after a restart changes nothing, and a write for each would be waste.
   */
  private async handleEvent(event: SseEvent, cursor: Cursor): Promise<void> {
    const seen = { taken: false };
    if (event.event === 'receive') {
      const envelope = this.parse(event.data);
      if (envelope !== undefined && receivedAt(envelope) >= cursor.since) {
        await untilTaken(
          'a message',
          async () => {
            seen.taken = await this.handleEnvelope(envelope);
          },
          this.log,
          this.sleepFn,
        );
      }
    }
    if (event.id === undefined) {
      return;
    }
    cursor.last_event = event.id;
    if (seen.taken) {
      // Apart from the message: repeating that because the cursor was not stored could
      // relay an answer a second time, as an ordinary message.
      await untilTaken(
        'the event cursor',
        () => this.core.putState(STATE_CURSOR, { ...cursor }),
        this.log,
        this.sleepFn,
      );
    }
  }

  private parse(data: string): Envelope | undefined {
    let parsed: unknown;
    try {
      parsed = JSON.parse(data);
    } catch {
      // Reported below.
    }
    // A throw here would end the connection, and the next one would bring the event again.
    if (typeof parsed !== 'object' || parsed === null) {
      this.log('chat: ignoring an event of signal-cli that is not a JSON object');
      return undefined;
    }
    const received = parsed as Received;
    if (received.exception !== undefined) {
      const who = received.envelope?.sourceUuid ?? received.envelope?.sourceNumber ?? 'unknown';
      this.log(
        `chat: signal-cli could not read a message from ${who}: ${received.exception.type ?? ''} ${received.exception.message ?? ''}`,
      );
    }
    return received.envelope;
  }

  /** Whether the envelope was a person's message or tap in a chat the connector listens to. */
  private async handleEnvelope(envelope: Envelope): Promise<boolean> {
    const incoming = readEnvelope(envelope, this.self);
    if (incoming === undefined) {
      return false;
    }
    const chat_id = incoming.chats.find((c) => this.allowed.has(c)) ?? incoming.chats[0];
    if (!this.accepts(chat_id, incoming.kind)) {
      return false;
    }
    const { from, message_id } = incoming;
    if (incoming.kind === 'message') {
      const { text, date, reply_to } = incoming;
      // Signal does not mark a forwarded message for signal-cli.
      await this.message({ chat_id, message_id, text, from, date, reply_to, forwarded: false });
      return true;
    }
    // A reaction carries no payload: the nonce a button would send comes from the question.
    const pending = await loadPendingState<{ nonce: string }>(this.core);
    const nonce = pending[`${chat_id}:${message_id}`]?.nonce;
    if (nonce !== undefined) {
      await this.tap({ chat_id, message_id, nonce, index: incoming.index, from });
    }
    return true;
  }

  private async loadCursor(): Promise<Cursor> {
    if (this.cursor !== undefined) {
      return this.cursor;
    }
    const stored = (await this.core.getState(STATE_CURSOR)) as Partial<Cursor> | null | undefined;
    if (typeof stored?.since === 'number' && typeof stored.last_event === 'string') {
      this.cursor = { since: stored.since, last_event: stored.last_event };
    } else {
      const first = {
        since: this.config.initial === 'all' ? 0 : Date.now(),
        last_event: NO_EVENT,
      };
      await this.core.putState(STATE_CURSOR, { ...first });
      this.cursor = first;
    }
    return this.cursor;
  }
}
