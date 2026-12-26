/**
 * The chat group (docs/internal/chat-group.md): what `connector: chat` means when no
 * connector has that name. It stands for every chat connector, or for those that
 * `chat.connectors` of agent.yaml lists, so a task says "tell the user" and the
 * configuration says where. Pure, but for `ChatGroup.answered`.
 */
import type { ConfigIssue } from '../config/load.js';
import type { ConnectorConfig } from '../config/connector.js';
import type { TaskConfig } from '../config/schema.js';
import { CONVERSATION_EVENT_TYPES, PERSON_SOURCES } from '../store/conversations.js';
import type { EventRecord, JsonValue } from '../store/types.js';

/** The connector name a task uses for the group. A connector with this name takes it. */
export const CHAT_GROUP = 'chat';

/** The ops a task may call on the group. The others are about one chat's own messages. */
export const GROUP_OPS: readonly string[] = ['send', 'ask', 'typing'];

/** Whether a manifest is a chat's: it says it emits `chat.message` and it serves `send`. */
export function isChatConnector(m: ConnectorConfig): boolean {
  return (
    m.builtin === undefined &&
    m.transport === 'stdio' &&
    m.emits.includes('chat.message') &&
    (m.ops.length === 0 || m.ops.includes('send'))
  );
}

/** Whether the core may call `close` on it; a chat without it keeps showing the question. */
export function allowsClose(m: ConnectorConfig): boolean {
  return m.ops.length === 0 || m.ops.includes('close');
}

/**
 * The connectors `connector: chat` stands for, in order; undefined when a connector is
 * named `chat` (the name means that one, as before there were groups) or there is no chat
 * connector. `selected` is `chat.connectors`, unset for all of them.
 */
export function chatGroupMembers(
  manifests: readonly ConnectorConfig[],
  selected: readonly string[] | undefined,
): readonly string[] | undefined {
  if (manifests.some((m) => m.name === CHAT_GROUP)) {
    return undefined;
  }
  const chats = manifests.filter(isChatConnector).map((m) => m.name);
  const members = selected === undefined ? chats : selected.filter((n) => chats.includes(n));
  return members.length === 0 ? undefined : members;
}

/** What is wrong with `chat.connectors`, by its path in agent.yaml. */
export function checkChatGroup(
  manifests: readonly ConnectorConfig[],
  selected: readonly string[] | undefined,
): ConfigIssue[] {
  if (selected === undefined) {
    return [];
  }
  const issues: ConfigIssue[] = [];
  const own = manifests.find((m) => m.name === CHAT_GROUP);
  if (own !== undefined) {
    issues.push({
      path: 'chat.connectors',
      message: `a connector is named "${CHAT_GROUP}" (${own.file}), so connector: ${CHAT_GROUP} in a task means that one and this list has no effect: give the connector another name, such as its service's`,
    });
  }
  selected.forEach((name, i) => {
    const path = `chat.connectors[${String(i)}]`;
    const m = manifests.find((x) => x.name === name);
    if (m === undefined) {
      issues.push({ path, message: `unknown connector "${name}"` });
    } else if (!isChatConnector(m)) {
      issues.push({
        path,
        message: `connector "${name}" (${m.file}) is not a chat connector: its manifest needs chat.message in emits, transport stdio and the op send`,
      });
    }
  });
  return issues;
}

/**
 * The task a run is pinned to: a `chat` action on the group gets the one connector its
 * conversation lives on. That is the chat the event, or the first event of its chain, came
 * from; for any other event the first member, and `report_to` names the others, which get
 * the report too. Everything after this sees an ordinary chat action on one connector.
 *
 * A `chat.message` replayed by hand (`oa emit`) names no chat: it goes to the one member
 * that holds a conversation with its `chat_id` (`holds`). When that is not exactly one, the
 * task comes back unresolved, and the runner fails it before any model call.
 */
export function resolveChatTask(
  task: TaskConfig,
  members: readonly string[] | undefined,
  event: EventRecord,
  root: EventRecord,
  holds: (connector: string, chatId: string) => boolean = () => false,
): TaskConfig {
  const a = task.action;
  const first = members?.[0];
  if (
    a.kind !== 'chat' ||
    a.connector !== CHAT_GROUP ||
    members === undefined ||
    first === undefined
  ) {
    return task;
  }
  const isChatEvent = (e: EventRecord): boolean =>
    (CONVERSATION_EVENT_TYPES as readonly string[]).includes(e.type);
  const chatOf = (e: EventRecord): string | undefined => {
    if (!isChatEvent(e)) {
      return undefined;
    }
    if (members.includes(e.source)) {
      return e.source;
    }
    const chatId = PERSON_SOURCES.includes(e.source) ? chatIdOf(e) : undefined;
    const holding = chatId === undefined ? [] : members.filter((m) => holds(m, chatId));
    return holding.length === 1 ? holding[0] : undefined;
  };
  const from = chatOf(event) ?? chatOf(root);
  if (
    from === undefined &&
    members.length > 1 &&
    event.type === 'chat.message' &&
    PERSON_SOURCES.includes(event.source) &&
    chatIdOf(event) !== undefined
  ) {
    return task;
  }
  const connector = from ?? first;
  return {
    ...task,
    action: {
      ...a,
      connector,
      report_to: a.report_to ?? members.filter((m) => m !== connector),
    },
  };
}

function chatIdOf(event: EventRecord): string | undefined {
  const p = event.payload;
  const id = p !== null && typeof p === 'object' && !Array.isArray(p) ? p.chat_id : undefined;
  return typeof id === 'string' || typeof id === 'number' ? String(id) : undefined;
}

/** Question ids remembered as answered, so a chat asked too late is closed at once. */
const ANSWERED_LIMIT = 1000;

/** The group as an action uses it (`ctx.chatGroup`). */
export interface ChatGroupPort {
  members(): readonly string[] | undefined;
  /**
   * Closes the question in every member but the one that answered it, when it was answered
   * before the last member had posted it.
   */
  closeIfAnswered(questionId: string): Promise<void>;
}

export interface ChatGroupDeps {
  /** Every chat connector, chosen or not: a question may outlive a changed choice. */
  chats: () => readonly string[];
  /** Those of `chats` whose manifest allows `close`. An answer counts from the others too. */
  closable: () => readonly string[];
  members: () => readonly string[] | undefined;
  call: (connector: string, op: string, args: Record<string, JsonValue>) => Promise<JsonValue>;
  log: (connector: string, err: unknown) => void;
}

/** Closes a question in the other chats once one of them answered it. */
export class ChatGroup implements ChatGroupPort {
  /** Question id → the event that answered it, oldest first. */
  private readonly answers = new Map<string, { source: string; choice: string }>();

  constructor(private readonly deps: ChatGroupDeps) {}

  members(): readonly string[] | undefined {
    return this.deps.members();
  }

  /** Told of every new event: the `chat.reply` of a question asked in several chats closes it. */
  async onEvent(event: EventRecord): Promise<void> {
    if (event.type !== 'chat.reply' || !this.deps.chats().includes(event.source)) {
      return;
    }
    const p = event.payload;
    if (p === null || typeof p !== 'object' || Array.isArray(p)) {
      return;
    }
    if (typeof p.question_id !== 'string' || typeof p.choice !== 'string') {
      return;
    }
    this.answers.set(p.question_id, { source: event.source, choice: p.choice });
    for (const oldest of this.answers.keys()) {
      if (this.answers.size <= ANSWERED_LIMIT) {
        break;
      }
      this.answers.delete(oldest);
    }
    await this.closeIfAnswered(p.question_id);
  }

  async closeIfAnswered(questionId: string): Promise<void> {
    const answer = this.answers.get(questionId);
    if (answer === undefined) {
      return;
    }
    const others = this.deps.closable().filter((c) => c !== answer.source);
    await Promise.all(
      others.map(async (connector) => {
        try {
          await this.deps.call(connector, 'close', {
            question_id: questionId,
            text: `Answered in ${answer.source}: ${answer.choice}`,
          });
        } catch (err) {
          // The question stays tappable there; the answer is still taken only once.
          this.deps.log(connector, err);
        }
      }),
    );
  }
}
