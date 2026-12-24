/**
 * The Slack backend: a `ChatDriver` over the Web API, and the Socket Mode connection that
 * hands messages and button taps to the engine.
 */
import { ChatEngine, tapNotice, type ChatDriver, type TapResult } from '../shared/engine.js';
import { decodeCallback } from '../shared/options.js';
import { untilTaken } from '../shared/retry.js';
import { SocketLoop, type LiveSocket } from '../shared/socket.js';
import { errorText } from '../shared/state.js';
import type { CoreLike, From, MessageId } from '../shared/types.js';
import { SlackError, type SlackApi } from './api.js';
import { SLACK_MAX_OPTIONS, type SlackConfig } from './config.js';
import { dateOf, formatId, parseId, threadOf } from './ids.js';
import {
  closedBlocks,
  escapeText,
  messageBody,
  questionBody,
  readText,
  SLACK_TEXT_LIMIT,
  slackLength,
} from './render.js';
import type {
  SlackBlockActions,
  SlackEnvelope,
  SlackIdentity,
  SlackMessageEvent,
  SlackStoredMessage,
} from './types.js';

/** Subtypes that are still a person's words; every other one is an edit, a join or a bot. */
const SPOKEN = new Set([undefined, 'file_share', 'me_message', 'thread_broadcast']);
/** Messages remembered as taken, so a redelivered one is only acknowledged. */
const TAKEN_LIMIT = 1000;
const NAMES_LIMIT = 1000;

/** Posting on Slack. `chat.postMessage` has no idempotency key, so `idempotency_key` is unused. */
export function slackDriver(api: SlackApi): ChatDriver {
  const post = async (
    channel: string,
    replyTo: MessageId | undefined,
    body: Record<string, unknown>,
  ): Promise<MessageId> => {
    const thread = replyTo === undefined ? undefined : threadOf(replyTo);
    const sent = await api.call<{ ts: string }>('chat.postMessage', {
      channel,
      ...body,
      ...(thread === undefined ? {} : { thread_ts: thread }),
    });
    return formatId(sent.ts, thread);
  };
  return {
    textLimit: SLACK_TEXT_LIMIT,
    measure: slackLength,
    maxOptions: SLACK_MAX_OPTIONS,
    taps: true,
    threads: true,
    numbered: false,
    idName: 'a Slack message id (a quoted "1700000000.000100") on the slack backend',
    messageId: (id) => {
      const parsed = parseId(id);
      return parsed === undefined ? undefined : formatId(parsed.ts, parsed.thread);
    },
    post: (m) => post(m.chat_id, m.reply_to, messageBody(m.text, m.parse_mode)),
    postQuestion: (q) => post(q.chat_id, q.reply_to, questionBody(q)),
    // Slack shows apps typing only in its assistant threads; there is no call for a chat.
    typing: () => Promise.resolve(),
    closeQuestion: async (q) => {
      const id = parseId(q.message_id);
      if (id === undefined) {
        throw new Error(`${String(q.message_id)} is not a Slack message id`);
      }
      // An edit replaces the whole message, and the engine keeps only the start of its text.
      const { messages } = await api.call<{ messages?: SlackStoredMessage[] }>(
        'conversations.replies',
        {
          channel: q.chat_id,
          ts: id.thread ?? id.ts,
          oldest: id.ts,
          latest: id.ts,
          inclusive: true,
          limit: 10,
        },
      );
      const message = messages?.find((m) => m.ts === id.ts);
      if (message === undefined) {
        throw new Error('the question is no longer in the chat');
      }
      await api.call('chat.update', {
        channel: q.chat_id,
        ts: id.ts,
        text: message.text ?? escapeText(q.text),
        blocks: closedBlocks(message.blocks ?? [], q.choice),
      });
    },
    rateLimitMs: (err) =>
      err instanceof SlackError && err.retryAfter !== undefined ? err.retryAfter * 1000 : undefined,
  };
}

export class SlackBot extends ChatEngine {
  private loop: SocketLoop | undefined;
  /** Messages and taps are handled one at a time, in the order they came. */
  private work: Promise<unknown> = Promise.resolve();
  /** Messages by channel and `ts`; each resolves to whether the core took it. */
  private readonly taken = new Map<string, Promise<boolean>>();
  private readonly names = new Map<string, From>();

  constructor(
    config: SlackConfig,
    private readonly api: SlackApi,
    private readonly me: SlackIdentity,
    core: CoreLike,
    log: (line: string) => void,
    sleepFn?: (ms: number) => Promise<void>,
  ) {
    super({ config, driver: slackDriver(api), core, log, sleep: sleepFn });
  }

  /**
   * Stays connected until `stop()`, starting with `firstUrl`. Rejects only when Slack
   * refuses the app token.
   */
  async start(firstUrl?: string): Promise<void> {
    let first = firstUrl;
    let refuse: (err: Error) => void = () => undefined;
    const refused = new Promise<never>((_, reject) => (refuse = reject));
    const loop = new SocketLoop({
      url: async () => {
        const url = first;
        first = undefined;
        try {
          return url ?? (await this.api.openConnection());
        } catch (err) {
          if (err instanceof SlackError && err.tokenRefused) {
            refuse(err);
          }
          throw err;
        }
      },
      onMessage: (frame, socket) => {
        this.receive(frame as SlackEnvelope | null, socket);
      },
      log: this.log,
      sleep: this.sleepFn,
    });
    this.loop = loop;
    try {
      await Promise.race([loop.run(), refused]);
    } finally {
      loop.stop();
    }
  }

  stop(): void {
    this.loop?.stop();
  }

  /**
   * One frame. It returns at once and never waits for the core, so that a `disconnect` is
   * seen and the connection renewed while messages wait.
   */
  receive(frame: SlackEnvelope | null, socket: LiveSocket): void {
    if (frame?.type === 'disconnect') {
      this.log(`chat: slack ends the connection (${frame.reason ?? 'no reason given'})`);
      socket.reconnect();
      return;
    }
    const envelope_id = frame?.envelope_id;
    if (envelope_id === undefined) {
      return; // `hello`
    }
    const ack = (): void => {
      socket.send({ envelope_id });
    };
    if (frame?.type === 'events_api') {
      const event = (frame.payload as { event?: SlackMessageEvent } | undefined)?.event;
      this.receiveMessage(event, ack);
      return;
    }
    // Slack shows the person an error when a tap is not acknowledged within three seconds,
    // and documents no second delivery: acknowledged first, then handed in until taken.
    ack();
    if (frame?.type === 'interactive') {
      const payload = frame.payload as SlackBlockActions | undefined;
      void this.enqueue('a tap', () => this.receiveTap(payload));
    }
  }

  /**
   * An event is acknowledged only once the core has it. Slack redelivers after three
   * seconds, one minute and five minutes; the attempt goes on here meanwhile, and a
   * redelivery joins it instead of being handled twice. If this process dies, the
   * redelivery is what brings the message back.
   */
  private receiveMessage(event: SlackMessageEvent | undefined, ack: () => void): void {
    const { channel, ts, user, text } = event ?? {};
    if (
      event?.type !== 'message' ||
      !SPOKEN.has(event.subtype) ||
      (event.bot_id ?? null) !== null ||
      channel === undefined ||
      ts === undefined ||
      user === undefined ||
      user === this.me.user_id ||
      user === 'USLACKBOT' ||
      text === undefined ||
      text.trim() === '' ||
      !this.accepts(channel)
    ) {
      ack();
      return;
    }
    const key = `${channel}:${ts}`;
    let done = this.taken.get(key);
    if (done === undefined) {
      done = this.enqueue(`message ${ts}`, () =>
        this.takeMessage({ channel, ts, user, text, thread: event.thread_ts }),
      );
      this.taken.set(key, done);
      dropOldest(this.taken, TAKEN_LIMIT);
    }
    void done.then((ok) => {
      if (ok) {
        ack();
      } else {
        this.taken.delete(key); // Not acknowledged: Slack's next delivery is another attempt.
      }
    });
  }

  private async takeMessage(m: {
    channel: string;
    ts: string;
    user: string;
    text: string;
    thread: string | undefined;
  }): Promise<void> {
    const from = await this.who(m.user);
    const inThread = m.thread !== undefined && m.thread !== m.ts;
    await this.message({
      chat_id: m.channel,
      message_id: formatId(m.ts, m.thread),
      text: readText(m.text, (id) => this.nameOf(id)),
      from,
      date: dateOf(m.ts),
      reply_to:
        inThread && m.thread !== undefined ? await this.repliedTo(m.channel, m.thread) : null,
      // A shared message is an attachment; `text` is always the sender's own.
      forwarded: false,
    });
  }

  /**
   * Slack knows only the thread a message is in, not which message it answers: taken as the
   * newest open question of that thread, else its first message.
   */
  private async repliedTo(channel: string, thread: string): Promise<MessageId> {
    const { questions } = await this.questions({ chat_id: channel });
    return questions.findLast((q) => threadOf(q.message_id) === thread)?.message_id ?? thread;
  }

  private async receiveTap(payload: SlackBlockActions | undefined): Promise<void> {
    const channel = payload?.channel?.id ?? payload?.container?.channel_id;
    const user = payload?.user?.id;
    const button = payload?.actions?.map((a) => decodeCallback(a.value ?? '')).find((b) => b);
    if (
      payload?.type !== 'block_actions' ||
      channel === undefined ||
      user === undefined ||
      button === undefined ||
      !this.accepts(channel, 'callback')
    ) {
      return;
    }
    const result = await this.tap({ chat_id: channel, ...button, from: await this.who(user) });
    await this.tellTapper(result, channel, user, payload.container?.thread_ts);
  }

  /** An answer that counted shows on the question; any other outcome only to who tapped. */
  private async tellTapper(
    result: TapResult,
    channel: string,
    user: string,
    thread: string | undefined,
  ): Promise<void> {
    if (result.status !== 'refused' && result.status !== 'closed') {
      return;
    }
    try {
      await this.api.call('chat.postEphemeral', {
        channel,
        user,
        text: tapNotice(result),
        ...(thread === undefined ? {} : { thread_ts: thread }),
      });
    } catch (err) {
      this.log(`chat: could not answer a tap: ${errorText(err)}`);
    }
  }

  /** Runs `fn` after what came before it; resolves to whether it succeeded, never rejects. */
  private enqueue(what: string, fn: () => Promise<void>): Promise<boolean> {
    const run = this.work.then(async () => {
      let ok = false;
      await untilTaken(
        what,
        async () => {
          await fn();
          ok = true;
        },
        this.log,
        this.sleepFn,
      );
      return ok;
    });
    this.work = run;
    return run;
  }

  /** The person behind a member id; events carry no name. Without one, the id is the name. */
  private async who(id: string): Promise<From> {
    const known = this.names.get(id);
    if (known !== undefined) {
      return known;
    }
    let from: From = { id, name: id, username: null };
    try {
      const { user } = await this.api.call<{
        user?: { name?: string; real_name?: string; profile?: { display_name?: string } };
      }>('users.info', { user: id });
      const name = [user?.profile?.display_name, user?.real_name, user?.name].find(
        (n) => n !== undefined && n !== '',
      );
      from = { id, name: name ?? id, username: user?.name ?? null };
    } catch (err) {
      this.log(`chat: could not look up the name of ${id}: ${errorText(err)}`);
      if (err instanceof SlackError && err.transient) {
        return from; // Asked again with the next message.
      }
    }
    this.names.set(id, from);
    dropOldest(this.names, NAMES_LIMIT);
    return from;
  }

  private nameOf(id: string): string | undefined {
    return id === this.me.user_id ? this.me.user : this.names.get(id)?.name;
  }
}

function dropOldest(map: Map<string, unknown>, limit: number): void {
  for (const key of map.keys()) {
    if (map.size <= limit) {
      return;
    }
    map.delete(key);
  }
}
