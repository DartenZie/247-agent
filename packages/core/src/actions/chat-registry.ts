import { createChatRunner } from './chat.js';
import { actingExtension } from './chat-acting.js';
import type { ChatExtension } from './chat-extension.js';
import type { ActionRunner } from './types.js';

/**
 * The extensions of the daemon's `chat` runner, in the order their hooks run and their
 * system blocks appear (docs/internal/chat-action.md, "Extensions"). A feature is one module
 * exporting a `ChatExtension` and one line here.
 */
export const CHAT_EXTENSIONS: readonly ChatExtension[] = [actingExtension];

/** The `chat` runner the daemon registers. */
export const runChat: ActionRunner = createChatRunner({ extensions: CHAT_EXTENSIONS });
