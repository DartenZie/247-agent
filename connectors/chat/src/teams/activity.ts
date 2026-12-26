/** Pure: what an activity Teams sent means to the connector. */
import type { From } from '../shared/types.js';

export interface TeamsActivity {
  type?: string;
  id?: string;
  name?: string;
  timestamp?: string;
  serviceUrl?: string;
  channelId?: string;
  from?: { id?: string; name?: string; aadObjectId?: string; role?: string };
  recipient?: { id?: string };
  conversation?: { id?: string; tenantId?: string };
  text?: string;
  value?: unknown;
  replyToId?: string;
  entities?: {
    type?: string;
    text?: string;
    mentioned?: { id?: string; name?: string };
    quotedReply?: { messageId?: string };
  }[];
  channelData?: {
    tenant?: { id?: string };
    chat?: { id?: string };
    replyChain?: { id?: string };
  };
}

export type Incoming =
  | {
      kind: 'message';
      message_id: string;
      text: string;
      from: From;
      date: string;
      reply_to: string | null;
    }
  | { kind: 'tap'; data: string; from: From; invoke: boolean }
  | { kind: 'ignored'; invoke: boolean };

/** A Teams message id: digits in a channel, `1:…`, `f:…` or `a:…` in a chat. */
const ID = '[A-Za-z0-9][\\w:.+=|~-]{0,511}';
const MESSAGE_ID = new RegExp(`^(?:(${ID});)?(${ID})$`);

/** The id of a message inside a thread is `<root>;<id>`, since posting there takes both. */
export function parseMessageId(id: string): { root: string | undefined; id: string } | undefined {
  const m = MESSAGE_ID.exec(id);
  return m?.[2] === undefined ? undefined : { root: m[1], id: m[2] };
}

export function messageIdOf(root: string | undefined, id: string): string {
  return root === undefined || root === id ? id : `${root};${id}`;
}

/** A channel message's conversation is `19:…@thread.tacv2;messageid=<root>`: the channel's part. */
export function chatOf(a: TeamsActivity): string {
  return (a.conversation?.id ?? '').replace(/;messageid=.*$/s, '');
}

export function isChannel(chatId: string): boolean {
  return /@thread\.(tacv2|skype)$/.test(chatId);
}

export function classifyActivity(a: TeamsActivity): Incoming {
  const invoke = a.type === 'invoke';
  const ignored: Incoming = { kind: 'ignored', invoke };
  const sender = a.from?.id ?? '';
  // Bots are `28:<app id>`, this one included.
  if (sender.startsWith('28:') || a.from?.role === 'bot') {
    return ignored;
  }
  const data = callbackData(a);
  if (data !== undefined) {
    return { kind: 'tap', data, from: fromOf(a), invoke };
  }
  if (a.type !== 'message' || a.id === undefined || !parseMessageId(a.id)) {
    return ignored;
  }
  const text = readText(a);
  if (text === '') {
    return ignored;
  }
  const root =
    a.channelData?.replyChain?.id ?? /;messageid=(\w+)$/.exec(a.conversation?.id ?? '')?.[1];
  const thread = root === undefined || root === a.id ? undefined : root;
  const quoted = a.entities?.find((e) => e.type === 'quotedReply')?.quotedReply?.messageId;
  // An opaque `replyToId` names no message this connector knows; the thread's root does.
  const replied = /^\d+$/.test(a.replyToId ?? '') ? a.replyToId : undefined;
  const target = quoted ?? replied ?? thread ?? a.replyToId;
  const replyTo = target === undefined ? undefined : messageIdOf(thread, target);
  const at = Date.parse(a.timestamp ?? '');
  return {
    kind: 'message',
    message_id: messageIdOf(thread, a.id),
    text,
    from: fromOf(a),
    date: new Date(Number.isNaN(at) ? Date.now() : at).toISOString(),
    reply_to: replyTo !== undefined && parseMessageId(replyTo) ? replyTo : null,
  };
}

/** What a button carried: an `Action.Execute` invoke, or an `Action.Submit` message. */
function callbackData(a: TeamsActivity): string | undefined {
  const value = a.value as
    { oa?: unknown; action?: { data?: { oa?: unknown } } } | null | undefined;
  const oa =
    a.type === 'invoke' && a.name === 'adaptiveCard/action'
      ? value?.action?.data?.oa
      : a.type === 'message'
        ? value?.oa
        : undefined;
  return typeof oa === 'string' ? oa : undefined;
}

/** `aadObjectId` is the user's Entra object id; `from.id` differs from bot to bot. */
function fromOf(a: TeamsActivity): From {
  const id = a.from?.aadObjectId?.toLowerCase() ?? null;
  return { id, name: a.from?.name ?? id ?? 'unknown', username: null };
}

/** The text without the bot's own mention and the quote's placeholder; other mentions as names. */
function readText(a: TeamsActivity): string {
  let text = a.text ?? '';
  for (const e of a.entities ?? []) {
    if (e.type === 'mention') {
      const name = e.mentioned?.name ?? '';
      const mention = e.text ?? `<at>${name}</at>`;
      const own = e.mentioned?.id !== undefined && e.mentioned.id === a.recipient?.id;
      text = text.replace(mention, () => (own ? '' : mention.replace(/<\/?at[^>]*>/g, '')));
    } else if (e.type === 'quotedReply') {
      text = text.replace(/<quoted messageId="[^"]*"\s*\/>/, '');
    }
  }
  return text.replace(/&nbsp;|\u00a0/g, ' ').trim();
}
