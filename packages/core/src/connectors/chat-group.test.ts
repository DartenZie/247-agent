import { describe, expect, it } from 'vitest';

import { parseManifest, type ConnectorConfig } from '../config/connector.js';
import {
  chatGroupWarnings,
  chatTaskWarnings,
  checkConnectorActions,
} from '../config/crosscheck.js';
import { Task, type TaskConfig } from '../config/schema.js';
import type { EventRecord, JsonValue } from '../store/types.js';
import {
  ChatGroup,
  chatGroupMembers,
  checkChatGroup,
  isChatConnector,
  resolveChatTask,
} from './chat-group.js';

const manifest = (name: string, over: Record<string, unknown> = {}): ConnectorConfig => {
  const r = parseManifest(
    { name, exec: ['247-agent-connector-chat'], emits: ['chat.message'], ...over },
    `/etc/247-agent/connectors.d/${name}.yaml`,
  );
  if (!r.ok) {
    throw new Error(JSON.stringify(r.issues));
  }
  return r.config;
};

const telegram = manifest('telegram');
const slack = manifest('slack', { ops: ['send', 'ask', 'typing'] });
const email = manifest('email', { emits: ['email.received'] });
const all = [email, telegram, slack];

const event = (over: Partial<EventRecord>): EventRecord => ({
  id: 'evt_1',
  seq: 1,
  type: 'chat.message',
  source: 'slack',
  ts: '2026-01-01T00:00:00.000Z',
  correlation_id: 'cor_1',
  parent_id: null,
  dedup_key: null,
  depth: 0,
  origin: null,
  payload: null,
  ...over,
});

describe('chatGroupMembers', () => {
  it('is every chat connector, or the chosen ones in their order', () => {
    expect(chatGroupMembers(all, undefined)).toEqual(['telegram', 'slack']);
    expect(chatGroupMembers(all, ['slack', 'telegram'])).toEqual(['slack', 'telegram']);
  });

  it('is nothing without a chat, or when a connector has the name', () => {
    expect(chatGroupMembers([email], undefined)).toBeUndefined();
    expect(chatGroupMembers([...all, manifest('chat')], undefined)).toBeUndefined();
  });

  it('leaves out a connector that serves no send', () => {
    expect(isChatConnector(manifest('x', { ops: ['ask'] }))).toBe(false);
    expect(isChatConnector(manifest('x', { transport: 'none' }))).toBe(false);
  });
});

describe('checkChatGroup', () => {
  it('names what is unknown, not a chat, or has no effect', () => {
    expect(checkChatGroup(all, undefined)).toEqual([]);
    expect(checkChatGroup(all, ['slack'])).toEqual([]);
    expect(checkChatGroup(all, ['nope', 'email']).map((i) => i.path)).toEqual([
      'chat.connectors[0]',
      'chat.connectors[1]',
    ]);
    expect(checkChatGroup([...all, manifest('chat')], ['slack'])[0]?.message).toContain(
      'a connector is named "chat"',
    );
  });
});

describe('checks of a task on the group', () => {
  const call = (op: string): TaskConfig =>
    Task.parse({
      name: 't',
      trigger: { kind: 'manual' },
      action: { kind: 'connector', connector: 'chat', op },
    });

  it('judges the op by every member', () => {
    const group = ['telegram', 'slack'];
    expect(checkConnectorActions([call('send')], all, group)).toEqual([]);
    expect(checkConnectorActions([call('answer')], all, group)[0]?.message).toContain(
      'name one of them',
    );
    const noAsk = [telegram, manifest('slack', { ops: ['send'] })];
    expect(checkConnectorActions([call('ask')], noAsk, group)[0]?.message).toContain(
      'not in the ops of connector "slack"',
    );
    expect(checkConnectorActions([call('send')], [email], undefined)[0]?.message).toContain(
      'none is a chat',
    );
  });

  it('warns about a member that cannot close an answered question', () => {
    const group = ['telegram', 'slack'];
    expect(chatGroupWarnings([call('ask')], all, group)).toHaveLength(1);
    expect(chatGroupWarnings([call('send')], all, group)).toEqual([]);
    expect(chatGroupWarnings([call('ask')], all, ['slack'])).toEqual([]);
  });

  it('warns about each member of a chat task', () => {
    const task = Task.parse({
      name: 'a',
      trigger: { kind: 'event', type: 'chat.message' },
      action: { kind: 'chat', connector: 'chat', system: 'x' },
    });
    const about = chatTaskWarnings([task], all, ['telegram', 'slack']).map((w) => w.message);
    expect(about.filter((m) => m.includes('emit_sent'))).toHaveLength(2);
  });
});

describe('resolveChatTask', () => {
  const task = (over: Record<string, unknown> = {}): TaskConfig =>
    Task.parse({
      name: 'a',
      trigger: { kind: 'event', type: 'chat.message' },
      action: { kind: 'chat', connector: 'chat', system: 'x', ...over },
    });
  const members = ['telegram', 'slack'];
  const resolved = (t: TaskConfig, e: EventRecord, root = e): unknown =>
    resolveChatTask(t, members, e, root).action;

  it('takes the chat the event came from', () => {
    expect(resolved(task(), event({}))).toMatchObject({ connector: 'slack' });
  });

  it('takes the chat the chain began in', () => {
    const later = event({ type: 'task.x.failed', source: 'task:x' });
    expect(resolved(task(), later, event({}))).toMatchObject({ connector: 'slack' });
  });

  it('sends a replayed message to the chat that knows its chat_id, or leaves it', () => {
    const replay = event({ source: 'api', payload: { chat_id: 'C1', text: 'hi' } });
    const held = (...by: string[]) =>
      resolveChatTask(task(), members, replay, replay, (m, id) => id === 'C1' && by.includes(m))
        .action;
    expect(held('slack')).toMatchObject({ connector: 'slack', report_to: ['telegram'] });
    expect(held()).toMatchObject({ connector: 'chat' });
    expect(held('slack', 'telegram')).toMatchObject({ connector: 'chat' });
    expect(resolveChatTask(task(), ['slack'], replay, replay).action).toMatchObject({
      connector: 'slack',
    });
  });

  it('takes the first chat for any other event and reports to the rest', () => {
    const news = event({ type: 'news', source: 'slack' });
    expect(resolved(task(), news)).toMatchObject({
      connector: 'telegram',
      report_to: ['slack'],
    });
    expect(resolved(task({ report_to: [] }), news)).toMatchObject({ report_to: [] });
  });

  it('leaves a task that names a connector, or has no group, as it is', () => {
    const named = task({ connector: 'slack' });
    expect(resolveChatTask(named, members, event({}), event({}))).toBe(named);
    const t = task();
    expect(resolveChatTask(t, undefined, event({}), event({}))).toBe(t);
  });
});

describe('ChatGroup', () => {
  const build = (): { group: ChatGroup; closed: [string, JsonValue][]; errors: string[] } => {
    const closed: [string, JsonValue][] = [];
    const errors: string[] = [];
    const group = new ChatGroup({
      chats: () => ['telegram', 'slack', 'signal', 'old'],
      closable: () => ['telegram', 'slack', 'signal'],
      members: () => ['telegram', 'slack'],
      call: (connector, _op, args) => {
        if (connector === 'signal') {
          return Promise.reject(new Error('down'));
        }
        closed.push([connector, args]);
        return Promise.resolve(null);
      },
      log: (connector) => errors.push(connector),
    });
    return { group, closed, errors };
  };
  const answered = event({ type: 'chat.reply', payload: { question_id: 'q', choice: 'Yes' } });

  it('closes the question in every other chat; one that fails does not stop the rest', async () => {
    const { group, closed, errors } = build();
    await group.onEvent(answered);
    expect(closed).toEqual([['telegram', { question_id: 'q', text: 'Answered in slack: Yes' }]]);
    expect(errors).toEqual(['signal']);
  });

  it('takes the answer of a chat that does not allow close itself', async () => {
    const { group, closed } = build();
    await group.onEvent({ ...answered, source: 'old' });
    expect(closed.map(([c]) => c)).toEqual(['telegram', 'slack']);
  });

  it('closes again for a chat that was still being asked', async () => {
    const { group, closed } = build();
    await group.closeIfAnswered('q');
    expect(closed).toEqual([]);
    await group.onEvent(answered);
    await group.closeIfAnswered('q');
    expect(closed).toHaveLength(2);
  });

  it('ignores a reply without question_id or from no chat connector', async () => {
    const { group, closed } = build();
    await group.onEvent({ ...answered, payload: { choice: 'Yes' } });
    await group.onEvent({ ...answered, source: 'api' });
    expect(closed).toEqual([]);
  });
});
