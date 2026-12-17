// The chat connector's Matrix backend against the Synapse of compose.yaml, for
// `npm run smoke:connectors` (test/smoke/connectors/README.md). Before the daemon starts,
// `prepare` registers the `bot` and `human` users and lets the human make two rooms and
// invite the bot; the bot's access token becomes the connector's `token`. Then this module
// is the human: it reads what `send` and `ask` put in the rooms, posts messages, reactions
// and replies, and checks the `chat.message`, `chat.reply` and `chat.sent` events they
// become, across connector restarts, the typing indicator `typing` shows, and questions
// answered for the human through `questions` and `answer`. Telegram has no server one can run, so that backend stays on its unit
// tests. Everything the bot says is read back over the Client-Server API as the human.
/* global fetch, AbortSignal */
import { randomBytes } from 'node:crypto';
import { setTimeout as sleep } from 'node:timers/promises';
import { URL } from 'node:url';

const HOMESERVER = 'http://127.0.0.1:38008';
const SERVER = 'smoke.local';
const PASSWORD = 'smoke-matrix-pass';
const BOT_ID = `@bot:${SERVER}`;
const HUMAN_ID = `@human:${SERVER}`;
const MAIN_ALIAS = `#smoke:${SERVER}`;
const SIDE_ALIAS = `#smoke-side:${SERVER}`;
const HISTORY = 'posted before the connector started: initial none must skip me';

/** Synapse answers /health once it serves. */
export const ports = [`${HOMESERVER}/health`];

let human;
let rooms = {};
/** How many chat.message events the human's posts should have produced so far. */
let expectedMessages = 0;

// --- the Client-Server API as the human ------------------------------------------------

class MatrixError extends Error {
  constructor(method, path, status, body) {
    super(`${method} ${path}: ${body.errcode ?? status} ${body.error ?? ''}`.trim());
    this.errcode = body.errcode;
  }
}

async function mx(method, path, { token, body, query } = {}) {
  const url = new URL(`${HOMESERVER}/_matrix/client/v3${path}`);
  for (const [k, v] of Object.entries(query ?? {})) {
    url.searchParams.set(k, String(v));
  }
  const res = await fetch(url, {
    method,
    headers: {
      ...(token === undefined ? {} : { authorization: `Bearer ${token}` }),
      ...(body === undefined ? {} : { 'content-type': 'application/json' }),
    },
    body: body === undefined ? undefined : JSON.stringify(body),
    signal: AbortSignal.timeout(15_000),
  });
  const text = await res.text();
  const json = text === '' ? null : JSON.parse(text);
  if (!res.ok) {
    throw new MatrixError(method, path, res.status, json ?? {});
  }
  return json;
}

const seg = encodeURIComponent;

/** Registers `user` (or logs in when a kept server already has them); sets the display name. */
async function account(user, displayname) {
  let session;
  try {
    session = await mx('POST', '/register', {
      body: {
        username: user,
        password: PASSWORD,
        auth: { type: 'm.login.dummy' },
        initial_device_display_name: 'smoke',
      },
    });
  } catch (err) {
    if (err.errcode !== 'M_USER_IN_USE') {
      throw err;
    }
    session = await mx('POST', '/login', {
      body: {
        type: 'm.login.password',
        identifier: { type: 'm.id.user', user },
        password: PASSWORD,
        initial_device_display_name: 'smoke',
      },
    });
  }
  const me = { userId: session.user_id, token: session.access_token };
  await mx('PUT', `/profile/${seg(me.userId)}/displayname`, {
    token: me.token,
    body: { displayname },
  });
  return me;
}

/** The human makes a room under `alias` with `invite`d, or finds it when it already exists. */
async function room(alias, name, invite) {
  try {
    const made = await mx('POST', '/createRoom', {
      token: human.token,
      body: { preset: 'private_chat', name, room_alias_name: alias, invite },
    });
    return made.room_id;
  } catch (err) {
    if (err.errcode !== 'M_ROOM_IN_USE') {
      throw err;
    }
    const { room_id } = await mx('GET', `/directory/room/${seg(`#${alias}:${SERVER}`)}`);
    for (const user_id of invite) {
      try {
        await mx('POST', `/rooms/${seg(room_id)}/invite`, {
          token: human.token,
          body: { user_id },
        });
      } catch (e) {
        if (e.errcode !== 'M_FORBIDDEN') {
          throw e; // already joined is M_FORBIDDEN ("already in the room")
        }
      }
    }
    return room_id;
  }
}

const txn = () => `smoke${Date.now().toString(36)}${randomBytes(4).toString('hex')}`;

/** The human posts `content` of `type` to `roomId`; returns the event id. */
async function post(roomId, content, type = 'm.room.message') {
  const r = await mx('PUT', `/rooms/${seg(roomId)}/send/${seg(type)}/${txn()}`, {
    token: human.token,
    body: content,
  });
  return r.event_id;
}

const text = (body) => ({ msgtype: 'm.text', body });
const replyTo = (eventId) => ({ 'm.relates_to': { 'm.in_reply_to': { event_id: eventId } } });

/** One event as the human sees it. */
const event = (roomId, eventId) =>
  mx('GET', `/rooms/${seg(roomId)}/event/${seg(eventId)}`, { token: human.token });

/** The newest `limit` events of a room, newest first. */
async function messages(roomId, limit = 40) {
  const page = await mx('GET', `/rooms/${seg(roomId)}/messages`, {
    token: human.token,
    query: { dir: 'b', limit },
  });
  return page.chunk ?? [];
}

/** The room's events matching `pred`, waiting up to `ms` for at least `n`. */
async function roomEventsUntil(roomId, pred, n = 1, ms = 5000) {
  const deadline = Date.now() + ms;
  for (;;) {
    const found = (await messages(roomId)).filter(pred);
    if (found.length >= n || Date.now() > deadline) {
      return found;
    }
    await sleep(200);
  }
}

/** The daemon's events of `type` matching `pred`, waiting up to `ms` for at least `n`. */
async function eventsUntil(rig, type, pred, n = 1, ms = 8000) {
  const deadline = Date.now() + ms;
  for (;;) {
    const found = rig.events(type).filter(pred);
    if (found.length >= n || Date.now() > deadline) {
      return found;
    }
    await sleep(200);
  }
}

const byMessageId = (id) => (e) => e.payload.message_id === id;

// --- the rig -----------------------------------------------------------------------------

export function setup(rig) {
  rig.connector({
    name: 'chat_matrix',
    exec: ['247-agent-connector-chat'],
    emits: ['chat.message', 'chat.reply', 'chat.sent'],
    ops: ['send', 'ask', 'typing', 'questions', 'answer'],
    config: {
      backend: 'matrix',
      homeserver: HOMESERVER,
      token: '${secrets.smoke_matrix_token}',
      chat_id: MAIN_ALIAS,
      allowed_chat_ids: [SIDE_ALIAS],
      poll_timeout: 5,
      initial: 'none',
      emit_sent: true,
      approvers: [HUMAN_ID],
    },
  });
  rig.op('chat_send', 'chat_matrix', 'send', ['text']);
  rig.op('chat_send_html', 'chat_matrix', 'send', ['text', 'parse_mode']);
  rig.op('chat_send_reply', 'chat_matrix', 'send', ['text', 'reply_to']);
  rig.op('chat_send_to', 'chat_matrix', 'send', ['text', 'chat_id']);
  rig.op('chat_ask', 'chat_matrix', 'ask', ['text', 'correlation_id', 'options']);
  rig.op('chat_ask_default', 'chat_matrix', 'ask', ['text', 'correlation_id']);
  rig.op('chat_send_ref', 'chat_matrix', 'send', ['text', 'ref', 'correlation_id']);
  rig.op('chat_ask_tap', 'chat_matrix', 'ask', ['text', 'correlation_id', 'tap_only', 'ref']);
  rig.op('chat_typing', 'chat_matrix', 'typing', []);
  rig.op('chat_questions', 'chat_matrix', 'questions', []);
  rig.op('chat_answer', 'chat_matrix', 'answer', [
    'message_id',
    'option',
    'from',
    'answer_message_id',
    'ref',
  ]);
  // What a crash between posting and storing the ref leaves: the core without the ref.
  // (A harmless op; the state update is the point.)
  rig.op('chat_forget_refs', 'chat_matrix', 'typing', [], {
    state_updates: { 'chat_matrix.refs': {} },
  });
}

/** Users, rooms and the bot's token: what the connector needs to join at start. */
export async function prepare(rig) {
  const bot = await account('bot', 'Smoke Bot');
  human = await account('human', 'Smoke Human');
  rooms = {
    main: await room('smoke', 'Smoke', [bot.userId]),
    side: await room('smoke-side', 'Smoke side room', [bot.userId]),
  };
  // Room history the connector must not deliver (`initial: none`).
  await post(rooms.main, text(HISTORY));
  rig.secret('smoke_matrix_token', bot.token);
}

async function sends(rig) {
  rig.section('chat_matrix: send (plain, HTML, reply, another room, refusals)');
  const call = (op, payload) => rig.call(`chat_${op}`, payload);
  const hello = rig.succeeded('send', call('send', { text: 'hello from the daemon' }));
  rig.check(
    'returns the event id and the room id (not the alias)',
    typeof hello.message_id === 'string' &&
      hello.message_id.startsWith('$') &&
      hello.chat_id === rooms.main,
    JSON.stringify(hello),
  );
  const ev = hello.message_id === undefined ? {} : await event(rooms.main, hello.message_id);
  rig.check(
    'the bot posted it as m.text',
    ev.sender === BOT_ID &&
      ev.type === 'm.room.message' &&
      ev.content?.msgtype === 'm.text' &&
      ev.content.body === 'hello from the daemon',
    JSON.stringify([ev.sender, ev.content]),
  );

  const html = rig.succeeded(
    'send with parse_mode HTML',
    call('send_html', { text: '<b>bold</b> and <i>italic</i>', parse_mode: 'HTML' }),
  );
  const h = html.message_id === undefined ? {} : await event(rooms.main, html.message_id);
  rig.check(
    'formatted_body carries the HTML, body the text',
    h.content?.format === 'org.matrix.custom.html' &&
      h.content.formatted_body === '<b>bold</b> and <i>italic</i>' &&
      h.content.body === 'bold and italic',
    JSON.stringify(h.content),
  );

  const reply = rig.succeeded(
    'send with reply_to',
    call('send_reply', { text: 'a reply', reply_to: hello.message_id }),
  );
  const r = reply.message_id === undefined ? {} : await event(rooms.main, reply.message_id);
  rig.check(
    'm.in_reply_to points at the first message',
    r.content?.['m.relates_to']?.['m.in_reply_to']?.event_id === hello.message_id,
    JSON.stringify(r.content?.['m.relates_to']),
  );

  const side = rig.succeeded(
    'send to the side room by alias',
    call('send_to', { text: 'to the side room', chat_id: SIDE_ALIAS }),
  );
  rig.check('chat_id is the side room id', side.chat_id === rooms.side, JSON.stringify(side));
  const s = side.message_id === undefined ? {} : await event(rooms.side, side.message_id);
  rig.check('it landed there', s.content?.body === 'to the side room', JSON.stringify(s.content));
  const sideById = rig.succeeded(
    'send to the side room by id',
    call('send_to', { text: 'by id', chat_id: rooms.side }),
  );
  rig.check('same room', sideById.chat_id === rooms.side, JSON.stringify(sideById));

  rig.failed(
    'send to a room not in allowed_chat_ids',
    call('send_to', { text: 'x', chat_id: `!nope:${SERVER}` }),
    /not the configured chat_id/,
  );
  rig.failed(
    'reply_to with a Telegram-style number',
    call('send_reply', { text: 'x', reply_to: 123 }),
    /Matrix event id/,
  );
  rig.failed(
    'ask with 11 options',
    call('ask', {
      text: 'x',
      correlation_id: 'cor_too_many',
      options: Array.from({ length: 11 }, (_, i) => `o${i}`),
    }),
    /at most 10/,
  );
  return hello.message_id;
}

async function incoming(rig, firstBotMessage) {
  rig.section(
    'chat_matrix: chat.message (text, reply fallback, the side room, ignored kinds, initial: none)',
  );
  const plainId = await post(rooms.main, text('please update the opening hours'));
  expectedMessages++;
  const [plain] = await eventsUntil(rig, 'chat.message', byMessageId(plainId));
  rig.check(
    'a message becomes chat.message',
    plain !== undefined,
    plain === undefined ? 'no event' : plain.id,
  );
  const p = plain?.payload ?? {};
  rig.check(
    'text, from (user id and display name), chat_id, reply_to',
    p.text === 'please update the opening hours' &&
      p.from?.id === HUMAN_ID &&
      p.from.name === 'Smoke Human' &&
      p.from.username === HUMAN_ID &&
      p.chat_id === rooms.main &&
      p.reply_to === null &&
      typeof p.date === 'string',
    JSON.stringify(p),
  );
  rig.check(
    'source and dedup_key',
    plain?.source === 'chat_matrix' && plain.dedup_key === `chat:message:${rooms.main}:${plainId}`,
    JSON.stringify([plain?.source, plain?.dedup_key]),
  );
  const skipped = rig.events('chat.message').every((e) => e.payload.text !== HISTORY);
  rig.check(
    'the room history before the start was skipped',
    skipped,
    skipped ? '' : 'it was delivered',
  );

  const replyId = await post(rooms.main, {
    ...text(`> <${BOT_ID}> hello from the daemon\n\nreplying to the bot`),
    ...replyTo(firstBotMessage),
  });
  expectedMessages++;
  const [reply] = await eventsUntil(rig, 'chat.message', byMessageId(replyId));
  rig.check(
    'a reply: fallback quote stripped, reply_to set',
    reply?.payload.text === 'replying to the bot' && reply.payload.reply_to === firstBotMessage,
    JSON.stringify([reply?.payload.text, reply?.payload.reply_to]),
  );

  const sideId = await post(rooms.side, text('from the side room'));
  expectedMessages++;
  const [side] = await eventsUntil(rig, 'chat.message', byMessageId(sideId));
  rig.check(
    'a message in an allowed room carries that room id',
    side?.payload.chat_id === rooms.side,
    JSON.stringify(side?.payload.chat_id),
  );

  const noticeId = await post(rooms.main, {
    msgtype: 'm.notice',
    body: 'a notice from another bot',
  });
  const editId = await post(rooms.main, {
    ...text('* edited'),
    'm.new_content': text('edited'),
    'm.relates_to': { rel_type: 'm.replace', event_id: plainId },
  });
  const markerId = await post(rooms.main, text('marker after the ignored ones'));
  expectedMessages++;
  await eventsUntil(rig, 'chat.message', byMessageId(markerId));
  const ignored = rig
    .events('chat.message')
    .filter((e) => [noticeId, editId].includes(e.payload.message_id));
  rig.check(
    'a notice and an edit are ignored',
    ignored.length === 0,
    JSON.stringify(ignored.map((e) => e.payload)),
  );
}

async function questions(rig) {
  rig.section(
    'chat_matrix: ask (keycap reactions, a tap, a text reply, a thread reply, answered once)',
  );
  const q1 = rig.succeeded(
    'ask with options',
    rig.call('chat_ask', {
      text: 'Deploy the site?',
      correlation_id: 'cor_smoke_1',
      options: ['Deploy now', 'Tomorrow', 'Cancel'],
    }),
  );
  rig.check(
    'returns the options and the room',
    JSON.stringify(q1.options) === '["Deploy now","Tomorrow","Cancel"]' &&
      q1.chat_id === rooms.main,
    JSON.stringify(q1),
  );
  const qe = q1.message_id === undefined ? {} : await event(rooms.main, q1.message_id);
  rig.check(
    'the question lists the options with keycaps',
    typeof qe.content?.body === 'string' &&
      qe.content.body.startsWith('Deploy the site?') &&
      qe.content.body.includes('1️⃣ Deploy now') &&
      qe.content.body.includes('3️⃣ Cancel'),
    JSON.stringify(qe.content?.body),
  );
  const reactions = await roomEventsUntil(
    rooms.main,
    (e) =>
      e.type === 'm.reaction' &&
      e.sender === BOT_ID &&
      e.content?.['m.relates_to']?.event_id === q1.message_id,
    3,
  );
  rig.check(
    'the bot reacted with 1️⃣ 2️⃣ 3️⃣',
    JSON.stringify(reactions.map((e) => e.content['m.relates_to'].key).sort()) ===
      JSON.stringify(['1️⃣', '2️⃣', '3️⃣']),
    JSON.stringify(reactions.map((e) => e.content['m.relates_to'].key)),
  );

  await post(
    rooms.main,
    { 'm.relates_to': { rel_type: 'm.annotation', event_id: q1.message_id, key: '2️⃣' } },
    'm.reaction',
  );
  const [tap] = await eventsUntil(rig, 'chat.reply', byMessageId(q1.message_id));
  rig.check(
    'a tap on 2️⃣ becomes chat.reply',
    tap !== undefined,
    tap === undefined ? 'no event' : tap.id,
  );
  const t = tap?.payload ?? {};
  rig.check(
    'choice Tomorrow, approved false, correlation_id, no answer_message_id',
    t.choice === 'Tomorrow' &&
      t.approved === false &&
      t.text === 'Tomorrow' &&
      t.correlation_id === 'cor_smoke_1' &&
      t.answer_message_id === null &&
      t.chat_id === rooms.main &&
      t.from?.id === HUMAN_ID,
    JSON.stringify(t),
  );
  rig.check(
    'the event itself carries the correlation_id',
    tap?.correlation_id === 'cor_smoke_1' &&
      tap.dedup_key === `chat:reply:${rooms.main}:${q1.message_id}`,
    JSON.stringify([tap?.correlation_id, tap?.dedup_key]),
  );
  const [recorded] = await roomEventsUntil(
    rooms.main,
    (e) =>
      e.sender === BOT_ID &&
      e.content?.msgtype === 'm.notice' &&
      e.content['m.relates_to']?.['m.in_reply_to']?.event_id === q1.message_id,
  );
  rig.check(
    'the bot confirmed with "Recorded: Tomorrow"',
    recorded?.content.body === 'Recorded: Tomorrow',
    JSON.stringify(recorded?.content),
  );
  // A second tap on an answered question must do nothing; checked after the next answer lands.
  await post(
    rooms.main,
    { 'm.relates_to': { rel_type: 'm.annotation', event_id: q1.message_id, key: '1️⃣' } },
    'm.reaction',
  );

  const q2 = rig.succeeded(
    'ask with the default options',
    rig.call('chat_ask_default', { text: 'Approve the change?', correlation_id: 'cor_smoke_2' }),
  );
  rig.check(
    'Approve, Reject',
    JSON.stringify(q2.options) === '["Approve","Reject"]',
    JSON.stringify(q2.options),
  );
  const answerId = await post(rooms.main, { ...text('approve'), ...replyTo(q2.message_id) });
  const [typed] = await eventsUntil(rig, 'chat.reply', byMessageId(q2.message_id));
  rig.check(
    'a text reply naming an option answers: approved, text as typed, answer_message_id',
    typed?.payload.approved === true &&
      typed.payload.choice === 'Approve' &&
      typed.payload.text === 'approve' &&
      typed.payload.answer_message_id === answerId &&
      typed.correlation_id === 'cor_smoke_2',
    JSON.stringify(typed?.payload),
  );

  const q3 = rig.succeeded(
    'ask once more',
    rig.call('chat_ask_default', { text: 'Publish?', correlation_id: 'cor_smoke_3' }),
  );
  await post(rooms.main, {
    ...text('2'),
    'm.relates_to': {
      rel_type: 'm.thread',
      event_id: q3.message_id,
      is_falling_back: true,
      'm.in_reply_to': { event_id: q3.message_id },
    },
  });
  const [threaded] = await eventsUntil(rig, 'chat.reply', byMessageId(q3.message_id));
  rig.check(
    '"2" in the question\'s thread picks the second option',
    threaded?.payload.choice === 'Reject' && threaded.payload.approved === false,
    JSON.stringify(threaded?.payload),
  );

  const lateId = await post(rooms.main, { ...text('Cancel'), ...replyTo(q1.message_id) });
  expectedMessages++;
  const [late] = await eventsUntil(rig, 'chat.message', byMessageId(lateId));
  rig.check(
    'a reply to an answered question is an ordinary chat.message with reply_to',
    late?.payload.text === 'Cancel' && late.payload.reply_to === q1.message_id,
    JSON.stringify(late?.payload),
  );
  rig.check(
    'the first question was answered exactly once',
    rig.events('chat.reply').filter(byMessageId(q1.message_id)).length === 1,
    String(rig.events('chat.reply').filter(byMessageId(q1.message_id)).length),
  );
  rig.check(
    'three chat.reply events in all',
    rig.events('chat.reply').length === 3,
    String(rig.events('chat.reply').length),
  );
}

async function restart(rig) {
  rig.section('chat_matrix: restart (the since cursor and the open questions live in the core)');
  const q4 = rig.succeeded(
    'ask before the restart',
    rig.call('chat_ask_default', {
      text: 'Still there after a restart?',
      correlation_id: 'cor_smoke_4',
    }),
  );
  const status = rig.restart('chat_matrix');
  rig.check(
    'oa connector restart brings it back up',
    status.state === 'up' && status.error === null,
    JSON.stringify(status),
  );
  const afterId = await post(rooms.main, text('after the restart'));
  expectedMessages++;
  const [after] = await eventsUntil(rig, 'chat.message', byMessageId(afterId), 1, 20_000);
  rig.check(
    'a message after the restart arrives',
    after?.payload.text === 'after the restart',
    JSON.stringify(after?.payload.text),
  );
  rig.check(
    `no message was replayed (${String(expectedMessages)} chat.message events in all)`,
    rig.events('chat.message').length === expectedMessages,
    String(rig.events('chat.message').length),
  );
  await post(
    rooms.main,
    { 'm.relates_to': { rel_type: 'm.annotation', event_id: q4.message_id, key: '1️⃣' } },
    'm.reaction',
  );
  const [answered] = await eventsUntil(rig, 'chat.reply', byMessageId(q4.message_id));
  rig.check(
    'the question asked before the restart is still answerable',
    answered?.payload.approved === true && answered.correlation_id === 'cor_smoke_4',
    JSON.stringify(answered?.payload),
  );
}

/** Whether the bot shows as typing in the main room, as the human's sync sees it. */
async function botTyping() {
  const filter = JSON.stringify({
    presence: { types: [] },
    account_data: { types: [] },
    room: {
      rooms: [rooms.main],
      timeline: { limit: 0 },
      state: { types: [] },
      ephemeral: { types: ['m.typing'] },
    },
  });
  const sync = await mx('GET', '/sync', { token: human.token, query: { timeout: 0, filter } });
  const ephemeral = sync.rooms?.join?.[rooms.main]?.ephemeral?.events ?? [];
  return ephemeral.some((e) => e.type === 'm.typing' && e.content.user_ids.includes(BOT_ID));
}

/** Until `pred()` holds or `ms` pass; returns its last value. */
async function eventually(pred, ms = 5000) {
  const deadline = Date.now() + ms;
  for (;;) {
    const ok = await pred();
    if (ok || Date.now() > deadline) {
      return ok;
    }
    await sleep(200);
  }
}

async function sent(rig, first) {
  rig.section(
    'chat_matrix: chat.sent, ref, a split message, tap_only and typing (emit_sent: true)',
  );
  const [hello] = await eventsUntil(rig, 'chat.sent', byMessageId(first));
  rig.check(
    'the first send already emitted chat.sent',
    hello?.payload.kind === 'message' &&
      hello.payload.text === 'hello from the daemon' &&
      hello.payload.ref === null &&
      hello.dedup_key === `chat:sent:${rooms.main}:${first}`,
    JSON.stringify(hello?.payload),
  );

  const body = 'sent once, whatever happens';
  const once = rig.succeeded(
    'send with a ref',
    rig.call('chat_send_ref', { text: body, ref: 'smoke-ref-1', correlation_id: 'cor_ref' }),
  );
  const [ev] = await eventsUntil(rig, 'chat.sent', byMessageId(once.message_id));
  rig.check(
    'chat.sent carries the ref, the correlation id and the part',
    ev?.payload.ref === 'smoke-ref-1' &&
      ev.correlation_id === 'cor_ref' &&
      ev.payload.correlation_id === 'cor_ref' &&
      ev.payload.part === 1 &&
      ev.payload.parts === 1,
    JSON.stringify(ev),
  );
  const again = rig.succeeded(
    'the same ref again',
    rig.call('chat_send_ref', { text: body, ref: 'smoke-ref-1', correlation_id: 'cor_ref' }),
  );
  rig.check(
    'returns the first result',
    again.message_id === once.message_id,
    JSON.stringify(again),
  );

  rig.succeeded('drop the remembered refs', rig.call('chat_forget_refs'));
  const status = rig.restart('chat_matrix');
  rig.check('restart after losing the refs', status.state === 'up', JSON.stringify(status));
  const replayed = rig.succeeded(
    'the same ref after the connector forgot it',
    rig.call('chat_send_ref', { text: body, ref: 'smoke-ref-1', correlation_id: 'cor_ref' }),
  );
  rig.check(
    'Synapse answered the ref-derived transaction id with the first event',
    replayed.message_id === once.message_id,
    JSON.stringify(replayed),
  );
  const copies = (await messages(rooms.main)).filter(
    (e) => e.sender === BOT_ID && e.content?.body === body,
  );
  rig.check('the room holds the message once', copies.length === 1, String(copies.length));

  // Near the limit (61,184 bytes of JSON string), one message, and Synapse takes the event.
  const whole = 'é'.repeat(30_590);
  const big = rig.succeeded(
    'send 61,182 bytes of JSON string',
    rig.call('chat_send_ref', { text: whole, ref: 'smoke-whole', correlation_id: 'cor_whole' }),
  );
  rig.check(
    'it went out whole',
    big.message_ids?.length === 1 &&
      (await event(rooms.main, big.message_id)).content?.body === whole,
    JSON.stringify(big.message_ids),
  );

  // 3 paragraphs of 25,000 two-byte characters: each fits in 61,184 bytes, two do not.
  const para = (c) => c.repeat(25_000);
  const long = rig.succeeded(
    'send a text over the size limit',
    rig.call('chat_send_ref', {
      text: [para('é'), para('ü'), para('ö')].join('\n\n'),
      ref: 'smoke-long',
      correlation_id: 'cor_long',
    }),
  );
  rig.check(
    'three parts, message_id the first',
    Array.isArray(long.message_ids) &&
      long.message_ids.length === 3 &&
      long.message_id === long.message_ids[0],
    JSON.stringify(long),
  );
  const partsInRoom = [];
  for (const id of long.message_ids ?? []) {
    partsInRoom.push((await event(rooms.main, id)).content?.body);
  }
  rig.check(
    'each part landed as its own message',
    JSON.stringify(partsInRoom) === JSON.stringify([para('é'), para('ü'), para('ö')]),
    partsInRoom.map((b) => `${String(b?.length)} chars`).join(', '),
  );
  const longEvents = await eventsUntil(rig, 'chat.sent', (e) => e.payload.ref === 'smoke-long', 3);
  rig.check(
    'one chat.sent per part, same ref, numbered',
    JSON.stringify(longEvents.map((e) => [e.payload.part, e.payload.parts])) ===
      '[[1,3],[2,3],[3,3]]',
    JSON.stringify(longEvents.map((e) => [e.payload.part, e.payload.parts])),
  );

  const q = rig.succeeded(
    'ask with tap_only',
    rig.call('chat_ask_tap', {
      text: 'Tap only?',
      correlation_id: 'cor_tap',
      tap_only: true,
      ref: 'smoke-tap',
    }),
  );
  const [qe] = await eventsUntil(rig, 'chat.sent', byMessageId(q.message_id));
  rig.check(
    'chat.sent says question, tap_only, the options',
    qe?.payload.kind === 'question' &&
      qe.payload.tap_only === true &&
      JSON.stringify(qe.payload.options) === '["Approve","Reject"]' &&
      qe.payload.text === 'Tap only?',
    JSON.stringify(qe?.payload),
  );
  await post(
    rooms.main,
    { 'm.relates_to': { rel_type: 'm.annotation', event_id: q.message_id, key: '1️⃣' } },
    'm.reaction',
  );
  const [tapped] = await eventsUntil(rig, 'chat.reply', byMessageId(q.message_id));
  rig.check(
    'a tap still answers a tap-only question',
    tapped?.payload.approved === true && tapped.correlation_id === 'cor_tap',
    JSON.stringify(tapped?.payload),
  );

  rig.succeeded('typing', rig.call('chat_typing'));
  rig.check('the human sees the bot typing', await eventually(botTyping), '');
  rig.succeeded('send after typing', rig.call('chat_send', { text: 'done typing' }));
  // Well inside the indicator's five seconds, so only the message can have cleared it.
  rig.check(
    'the message cleared the indicator',
    await eventually(async () => !(await botTyping()), 1500),
    '',
  );
}

/** The human's identity as the core's chat action passes it to `answer`. */
const HUMAN_FROM = { id: HUMAN_ID, name: 'Smoke Human', username: HUMAN_ID };

async function answers(rig) {
  rig.section(
    'chat_matrix: questions and answer (an answer in words, refusals, a repeat, a restart)',
  );
  const q = rig.succeeded(
    'ask the question to answer in words',
    rig.call('chat_ask', {
      text: 'Ship the release?',
      correlation_id: 'cor_words',
      options: ['Ship', 'Hold'],
    }),
  );
  const tap = rig.succeeded(
    'ask a tap-only one',
    rig.call('chat_ask_tap', {
      text: 'Tap to wipe the cache?',
      correlation_id: 'cor_words_tap',
      tap_only: true,
      ref: 'smoke-words-tap',
    }),
  );
  const listed = rig.succeeded('questions', rig.call('chat_questions')).questions ?? [];
  const mine = listed.find((x) => x.message_id === q.message_id);
  const tapListed = listed.find((x) => x.message_id === tap.message_id);
  rig.check(
    'questions lists both, with text, options, correlation_id and tap_only',
    mine?.text === 'Ship the release?' &&
      JSON.stringify(mine.options) === '["Ship","Hold"]' &&
      mine.tap_only === false &&
      mine.correlation_id === 'cor_words' &&
      mine.chat_id === rooms.main &&
      tapListed?.tap_only === true,
    JSON.stringify(listed),
  );

  const wordsId = await post(rooms.main, text('yes, ship it'));
  expectedMessages++;
  const [words] = await eventsUntil(rig, 'chat.message', byMessageId(wordsId));
  rig.check(
    'a message of its own is not marked forwarded',
    words?.payload.forwarded === false,
    JSON.stringify(words?.payload),
  );
  const answer = (fields) =>
    rig.call('chat_answer', {
      message_id: q.message_id,
      option: 'Ship',
      from: HUMAN_FROM,
      answer_message_id: wordsId,
      ref: 'smoke-words-1',
      ...fields,
    });
  rig.failed('an inexact option is refused', answer({ option: 'ship' }), /not an option/);
  rig.failed(
    'a user outside approvers is refused',
    answer({ from: { id: `@mallory:${SERVER}`, name: 'Mallory', username: null } }),
    /may not answer/,
  );
  rig.failed(
    'a tap-only question is refused',
    answer({ message_id: tap.message_id, ref: 'smoke-words-tap-1' }),
    /tap-only/,
  );
  rig.check(
    'no refusal answered anything',
    rig.events('chat.reply').filter((e) => e.correlation_id === 'cor_words').length === 0,
    '',
  );

  const first = rig.succeeded('answer for the human', answer({}));
  rig.check(
    'the result names the choice and the human',
    first.choice === 'Ship' &&
      first.approved === true &&
      first.correlation_id === 'cor_words' &&
      first.from?.id === HUMAN_ID,
    JSON.stringify(first),
  );
  const [reply] = await eventsUntil(rig, 'chat.reply', byMessageId(q.message_id));
  rig.check(
    'chat.reply as from a tap, with the words as answer_message_id',
    reply?.correlation_id === 'cor_words' &&
      reply.dedup_key === `chat:reply:${rooms.main}:${q.message_id}` &&
      reply.payload.choice === 'Ship' &&
      reply.payload.approved === true &&
      reply.payload.from?.id === HUMAN_ID &&
      reply.payload.answer_message_id === wordsId &&
      reply.payload.ref === 'smoke-words-1',
    JSON.stringify(reply?.payload),
  );
  const notices = () =>
    roomEventsUntil(
      rooms.main,
      (e) =>
        e.sender === BOT_ID &&
        e.content?.msgtype === 'm.notice' &&
        e.content['m.relates_to']?.['m.in_reply_to']?.event_id === q.message_id,
    );
  const [recorded] = await notices();
  rig.check(
    'the bot says whose answer it recorded',
    recorded?.content.body === `Recorded Smoke Human (${HUMAN_ID})'s answer: Ship`,
    JSON.stringify(recorded?.content),
  );

  const again = rig.succeeded('the same ref again', answer({}));
  rig.check(
    'returns the first outcome',
    JSON.stringify(again) === JSON.stringify(first),
    JSON.stringify(again),
  );
  rig.failed(
    'another answer to it is refused',
    answer({ option: 'Hold', ref: 'smoke-words-2' }),
    /already answered: Ship/,
  );
  await post(
    rooms.main,
    { 'm.relates_to': { rel_type: 'm.annotation', event_id: q.message_id, key: '2️⃣' } },
    'm.reaction',
  );
  const status = rig.restart('chat_matrix');
  rig.check('restart', status.state === 'up', JSON.stringify(status));
  // Events arrive in order: once this message is in, the tap before it was handled.
  const markId = await post(rooms.main, text('after the late tap'));
  expectedMessages++;
  await eventsUntil(rig, 'chat.message', byMessageId(markId), 1, 20_000);
  const afterRestart = rig.succeeded('the same ref after a restart', answer({}));
  rig.check(
    'still the first outcome',
    JSON.stringify(afterRestart) === JSON.stringify(first),
    JSON.stringify(afterRestart),
  );
  rig.check(
    'one chat.reply and one notice for the question, the tap after it ignored',
    rig.events('chat.reply').filter(byMessageId(q.message_id)).length === 1 &&
      (await notices()).length === 1,
    String(rig.events('chat.reply').filter(byMessageId(q.message_id)).length),
  );
  const open = rig.succeeded('questions again', rig.call('chat_questions')).questions ?? [];
  rig.check(
    'the answered question is gone, the tap-only one still open',
    !open.some((x) => x.message_id === q.message_id) &&
      open.some((x) => x.message_id === tap.message_id),
    JSON.stringify(open.map((x) => x.message_id)),
  );
}

export async function run(rig) {
  const first = await sends(rig);
  await incoming(rig, first);
  await questions(rig);
  await restart(rig);
  await sent(rig, first);
  await answers(rig);
}
