/** The config keys every chat connector shares, with one meaning and one default. */
import { z } from 'zod';

export const commonConfig = {
  /** Questions remembered in state, so a late answer to an old one is recognised. */
  pending_limit: z.number().int().min(1).default(200),
  /** Timeout per API call in milliseconds. */
  timeout: z.number().int().min(1).default(30_000),
  /**
   * Emit `chat.sent` for every message `send` and `ask` post. Off by default: a task
   * triggered by `chat.*` that also posts would start itself again with every message.
   */
  emit_sent: z.boolean().default(false),
};

/** `ask_options`: what an `ask` offers when the op passes none; the first one means "approved". */
export const askOptions = (max: number) =>
  z.array(z.string().trim().min(1)).min(1).max(max).default(['Approve', 'Reject']);

/** Where a connector the service pushes to listens; put a TLS reverse proxy in front. */
export const listenConfig = z.strictObject({
  host: z.string().min(1).default('127.0.0.1'),
  /** 0 picks a free port (tests). */
  port: z.number().int().min(0).max(65_535),
});

/** Parses a connector's raw config; throws a readable error listing every problem. */
export function parseWith<S extends z.ZodType>(schema: S, name: string, raw: unknown): z.output<S> {
  const result = schema.safeParse(raw);
  if (!result.success) {
    const lines = result.error.issues.map(
      (i) => `${i.path.length > 0 ? i.path.join('.') + ': ' : ''}${i.message}`,
    );
    throw new Error(`invalid ${name} connector config:\n  ${lines.join('\n  ')}`);
  }
  return result.data;
}

/** The part of a connector's config the chat rules read. */
export interface ChatRules {
  /** The chat `send` and `ask` post to and whose messages become events. */
  chat_id: string;
  /** More chats that are relayed and that `send` and `ask` may target. */
  allowed_chat_ids: readonly string[];
  /** The users whose answer resolves an `ask`; unset, anyone in an allowed chat may answer. */
  approvers?: readonly string[] | undefined;
}

export function allowedChats(config: ChatRules): Set<string> {
  return new Set([config.chat_id, ...config.allowed_chat_ids]);
}

/** Whether `userId` may answer a question: anyone when `approvers` is unset. */
export function mayAnswer(config: ChatRules, userId: number | string | null): boolean {
  return (
    config.approvers === undefined || (userId !== null && config.approvers.includes(String(userId)))
  );
}
