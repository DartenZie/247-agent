import { createChatRunner } from './chat.js';
import { actingExtension } from './chat-acting.js';
import { answering } from './chat-answer.js';
import { compaction } from './chat-compaction.js';
import type { ChatExtension } from './chat-extension.js';
import { chatInspect } from './chat-inspect.js';
import { chatMemory } from './chat-memory.js';
import { chatNames } from './chat-names.js';
import { skillsExtension } from './chat-skills.js';
import type { ActionRunner } from './types.js';

/**
 * The extensions of the daemon's `chat` runner, in the order their hooks run and their
 * system blocks appear (docs/internal/chat-action.md, "Extensions"). A feature is one module
 * exporting a `ChatExtension` and one line here.
 */
export const CHAT_EXTENSIONS: readonly ChatExtension[] = [
  chatInspect,
  chatNames,
  actingExtension,
  answering,
  skillsExtension,
  chatMemory,
  compaction,
];

/**
 * Every tool name the extensions declare, sorted: equal to `CHAT_TOOL_NAMES`
 * (`chat-tool-names.ts`), which validation reads (`chat-registry.test.ts`).
 */
export function chatToolNames(): string[] {
  return [...new Set(CHAT_EXTENSIONS.flatMap((e) => e.toolNames ?? []))].sort();
}

/** The `chat` runner the daemon registers. */
export const runChat: ActionRunner = createChatRunner({ extensions: CHAT_EXTENSIONS });
