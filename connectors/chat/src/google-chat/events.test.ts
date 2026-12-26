import { describe, expect, it } from 'vitest';

import { classifyEvent } from './events.js';
import { chatMessage, clickEvent, messageEvent, SPACE, USER } from './test-helpers.js';

const AT = '2026-06-01T09:00:00Z';

describe('classifyEvent', () => {
  it('reads the same message from both event formats', () => {
    const message = chatMessage('@Ops deploy it', { argumentText: ' deploy it' });
    const classic = classifyEvent(messageEvent(message), AT);
    const addOn = classifyEvent(
      {
        commonEventObject: { hostApp: 'CHAT' },
        chat: { user: message.sender, messagePayload: { message, space: { name: SPACE } } },
      },
      AT,
    );
    expect(classic).toMatchObject({
      kind: 'message',
      chat_id: SPACE,
      message_id: message.name,
      text: 'deploy it',
      from: { id: USER, name: 'Miro P', username: null },
      date: '2026-06-01T08:00:00.123Z',
      quotes: null,
      thread_reply: null,
      forwarded: false,
    });
    expect(addOn).toEqual(classic);
  });

  it('reads the same tap from both event formats', () => {
    const name = `${SPACE}/messages/a.b`;
    const classic = clickEvent(name, 'oa:n:1');
    const expected = { kind: 'tap', chat_id: SPACE, message_id: name, data: 'oa:n:1' };
    expect(classifyEvent(classic, AT)).toMatchObject(expected);
    const payload = { message: { name }, space: { name: SPACE } };
    const addOn = {
      commonEventObject: { parameters: { oa: 'oa:n:1' } },
      chat: { user: classic.user, buttonClickedPayload: payload },
    };
    expect(classifyEvent(addOn, AT)).toEqual(classifyEvent(classic, AT));
  });

  it('tells a quote, a thread reply and a forward apart', () => {
    const quoted = `${SPACE}/messages/q.q`;
    const quote = chatMessage('yes', { quotedMessageMetadata: { name: quoted } });
    expect(classifyEvent(messageEvent(quote), AT)).toMatchObject({ quotes: quoted });
    const reply = chatMessage('yes', { threadReply: true });
    expect(classifyEvent(messageEvent(reply), AT)).toMatchObject({
      thread_reply: reply.thread.name,
    });
    const forward = chatMessage('', {
      quotedMessageMetadata: {
        name: quoted,
        quoteType: 'FORWARD',
        quotedMessageSnapshot: { text: 'their words' },
      },
    });
    expect(classifyEvent(messageEvent(forward), AT)).toMatchObject({
      text: 'their words',
      forwarded: true,
      quotes: null,
    });
  });

  it('takes the message an app was added with', () => {
    const event = { ...messageEvent(chatMessage('hi')), type: 'ADDED_TO_SPACE' };
    expect(classifyEvent(event, AT)).toMatchObject({ kind: 'message', text: 'hi' });
  });

  it.each([
    ['another app', messageEvent(chatMessage('x', { sender: { name: 'users/1', type: 'BOT' } }))],
    ['a mention alone', messageEvent(chatMessage('@Ops', { argumentText: ' ' }))],
    ['being added', { type: 'ADDED_TO_SPACE', space: { name: SPACE } }],
    ['being removed', { type: 'REMOVED_FROM_SPACE', space: { name: SPACE } }],
    ['being added, as an add-on', { chat: { addedToSpacePayload: { space: { name: SPACE } } } }],
    ['a button of another card', { ...clickEvent('m', 'x'), action: { parameters: [] } }],
    ['a dialog', { ...clickEvent('m', 'oa:n:0'), isDialogEvent: true }],
    ['something else on the topic', { hello: 1 }],
    ['no object', 'text'],
    ['null', null],
  ])('ignores %s', (_, event) => {
    expect(classifyEvent(event, AT)).toEqual({ kind: 'ignored' });
  });
});
