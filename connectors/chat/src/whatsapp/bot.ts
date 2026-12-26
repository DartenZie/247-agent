/**
 * The WhatsApp backend: a `ChatDriver` over the Cloud API and the webhook handler that
 * hands messages and taps to the engine. Meta repeats a webhook until it gets a 200, so an
 * event the core did not take ends in a 503 and comes again.
 */
import { CoreApiError } from '@247-agent/connector-sdk';

import { allowedChats } from '../shared/config.js';
import { ChatEngine, tapNotice, type ChatDriver, type PostMessage } from '../shared/engine.js';
import { jsonBody, type HookRequest, type HookResponse } from '../shared/http.js';
import { decodeCallback } from '../shared/options.js';
import { utf16Length } from '../shared/split.js';
import { errorText } from '../shared/state.js';
import type { CoreLike, From } from '../shared/types.js';
import type { WhatsAppConfig } from './config.js';
import { interactive, MAX_ROWS, render, templateText, TEXT_LIMIT } from './format.js';
import { Received } from './received.js';
import {
  checkSignature,
  readNotification,
  verifyUrl,
  writtenText,
  type WaContact,
  type WaMessage,
} from './webhook.js';
import { describeError, WhatsAppError, WINDOW_HINT, type WhatsAppApi } from './whatsapp.js';

/** Webhook message ids kept in memory, so a repeated tap gets no "already answered". */
const HANDLED_LIMIT = 1000;

/** Posting on WhatsApp. The API has no idempotency key and cannot edit, so buttons stay. */
export function whatsappDriver(
  config: Pick<WhatsAppConfig, 'template'>,
  api: WhatsAppApi,
  received: Received,
): ChatDriver {
  const { template } = config;
  /** Free-form inside the 24-hour window, else the template, else an error. */
  const deliver = async (
    m: PostMessage,
    options: string[],
    freeForm: (text: string) => Record<string, unknown>,
  ): Promise<string> => {
    const text = render(m.text, m.parse_mode);
    const { state } = await received.window(m.chat_id);
    if (state !== 'open' && template !== undefined) {
      return api.send(m.chat_id, {
        type: 'template',
        template: {
          name: template.name,
          language: { code: template.language },
          components: [
            { type: 'body', parameters: [{ type: 'text', text: templateText(text, options) }] },
          ],
        },
      });
    }
    if (state === 'closed') {
      // The API would accept the message and report the failure later, in a webhook.
      throw new Error(`nothing was sent, the 24-hour window is closed: ${WINDOW_HINT}`);
    }
    return api.send(m.chat_id, {
      ...freeForm(text),
      ...(m.reply_to === undefined ? {} : { context: { message_id: m.reply_to } }),
    });
  };
  return {
    textLimit: TEXT_LIMIT,
    measure: utf16Length,
    maxOptions: MAX_ROWS,
    taps: true,
    numbered: false,
    idName: 'a WhatsApp message id (wamid.…) on the whatsapp backend',
    messageId: (id) => (typeof id === 'string' && /^wamid\.[\w+/=-]+$/.test(id) ? id : undefined),
    post: (m) => deliver(m, [], (body) => ({ type: 'text', text: { body } })),
    postQuestion: (q) =>
      deliver(q, q.options, (text) => ({
        type: 'interactive',
        interactive: interactive(text, q.options, q.nonce),
      })),
    typing: async (chat) => {
      const { state, id } = await received.window(chat);
      if (state === 'open' && id !== undefined) {
        await api.typing(id);
      }
    },
    rateLimitMs: (err) => (err instanceof WhatsAppError ? err.retryAfterMs : undefined),
  };
}

export class WhatsAppBot extends ChatEngine {
  private readonly driverPost: ChatDriver['post'];
  private readonly received: Received;
  private readonly handled = new Map<string, Promise<void>>();

  constructor(
    private readonly config: WhatsAppConfig,
    api: WhatsAppApi,
    core: CoreLike,
    log: (line: string) => void,
    opts: { sleep?: (ms: number) => Promise<void>; now?: () => number } = {},
  ) {
    const received = new Received(core, opts.now);
    const driver = whatsappDriver(config, api, received);
    super({ config, driver, core, log, sleep: opts.sleep });
    this.received = received;
    this.driverPost = (m) => driver.post(m);
  }

  /** Answers one request of the webhook; throws `HookRefused` for one Meta did not sign. */
  async webhook(req: HookRequest): Promise<HookResponse> {
    if (req.method === 'GET') {
      return verifyUrl(req, this.config.verify_token);
    }
    checkSignature(req, this.config.app_secret);
    const { messages, failed, unread } = readNotification(
      jsonBody(req.raw),
      this.config.phone_number_id,
    );
    for (const s of failed) {
      const to = s.recipient_id ?? s.recipient_user_id ?? 'unknown';
      const why = s.errors.map(describeError).join('; ') || 'no reason given';
      this.log(`chat: message ${s.id} to ${to} was not delivered: ${why}`);
    }
    if (unread > 0) {
      this.log(`chat: ${String(unread)} message(s) in a webhook had an unknown shape`);
    }
    for (const { message, contact } of messages) {
      await this.once(message, contact);
    }
    return { status: 200 };
  }

  /**
   * Handles a message once, however often Meta delivers it; throws when it should be sent
   * again. A repeat that comes while the first is at work shares its outcome, so it is not
   * confirmed before the message is taken.
   */
  private once(m: WaMessage, contact: WaContact | undefined): Promise<void> {
    const known = this.handled.get(m.id);
    if (known !== undefined) {
      return known;
    }
    const run = this.take(m, contact);
    this.handled.set(m.id, run);
    run.catch(() => this.handled.delete(m.id));
    for (const oldest of this.handled.keys()) {
      if (this.handled.size <= HANDLED_LIMIT) {
        break;
      }
      this.handled.delete(oldest);
    }
    return run;
  }

  private async take(m: WaMessage, contact: WaContact | undefined): Promise<void> {
    try {
      await this.handle(m, contact);
    } catch (err) {
      if (err instanceof CoreApiError && err.status >= 400 && err.status < 500) {
        // The core would refuse it again; the rest of the batch must still get in.
        this.log(`chat: the core refused message ${m.id}: ${errorText(err)}`);
        return;
      }
      throw err;
    }
  }

  private async handle(m: WaMessage, contact: WaContact | undefined): Promise<void> {
    if (m.group_id !== undefined) {
      // Never the sender's own chat, even when the sender is allowed; logs the group once.
      this.accepts(m.group_id);
      return;
    }
    const ids = [m.from, m.from_user_id, m.from_parent_user_id].filter((v) => v !== undefined);
    const allowed = allowedChats(this.config);
    // The configured form of the person's id, so a chat keeps one id whatever a webhook carries.
    const chat_id = ids.find((id) => allowed.has(id)) ?? ids[0];
    if (chat_id === undefined || !this.accepts(chat_id)) {
      return;
    }
    if (m.type === 'system') {
      this.log(
        `chat: WhatsApp reports ${m.system?.type ?? 'a change'} for chat ${chat_id}; check chat_id, allowed_chat_ids and approvers`,
      );
      return;
    }
    const at = Number(m.timestamp) * 1000;
    await this.received.note(chat_id, m.id, at);
    const from: From = {
      id: ids.find((id) => this.config.approvers?.includes(id)) ?? chat_id,
      name: contact?.profile?.name ?? '',
      username: contact?.profile?.username ?? null,
      user_id: m.from_user_id ?? null,
    };
    const tapped = m.interactive?.button_reply ?? m.interactive?.list_reply;
    const callback = tapped === undefined ? undefined : decodeCallback(tapped.id);
    if (callback !== undefined) {
      // By its nonce alone: that needs no assumption about the form of `context.id`.
      const result = await this.tap({ chat_id, ...callback, from });
      if (result.status !== 'recorded') {
        // The person sees their tap as a message; only one that did not count needs a word.
        void this.driverPost({
          chat_id,
          text: tapNotice(result),
          parse_mode: undefined,
          reply_to: m.id,
          idempotency_key: undefined,
        }).catch((err: unknown) => {
          this.log(`chat: could not answer a tap: ${errorText(err)}`);
        });
      }
      return;
    }
    const text = writtenText(m);
    if (text.trim() === '') {
      return;
    }
    await this.message({
      chat_id,
      message_id: m.id,
      text,
      from,
      date: new Date(at).toISOString(),
      reply_to: m.context?.id ?? null,
      forwarded: m.context?.forwarded === true || m.context?.frequently_forwarded === true,
    });
  }
}
