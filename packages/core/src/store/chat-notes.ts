import type { StateStore } from './state.js';
import type { JsonValue } from './types.js';

/**
 * The remembered notes of `chat` conversations (docs/internal/chat-action.md, "Notes"):
 * small keyed texts in the state KV, one namespace per conversation, so the state API reads
 * and edits them like any other state. A runner reaches them only through `NotesPort`
 * (`ctx.notes`), never through the store.
 */

/**
 * What every notes namespace starts with. No task's `state_updates` may write there
 * (`oa validate`): a template would put an event's text in front of the model as a note.
 */
export const NOTES_PREFIX = 'chat_notes_';

/** The state namespace of a conversation's notes. */
export function notesNamespace(conversationId: number): string {
  return `${NOTES_PREFIX}${String(conversationId)}`;
}

/** One note as stored: any JSON, since a person may have edited it through the API. */
export interface StoredNote {
  key: string;
  value: JsonValue;
}

/** `ctx.notes`: a conversation's notes, read fresh at every call. */
export interface NotesPort {
  /** Every note of the conversation, by key. */
  list(conversationId: number): StoredNote[];
  /** Writes a note; nothing when it already holds `text`, so a repeat leaves it unchanged. */
  put(conversationId: number, key: string, text: string): void;
  /** Deletes a note; false when there was none. */
  delete(conversationId: number, key: string): boolean;
}

/** The port over the state KV, stamping writes with `now()`. */
export function bindNotes(state: StateStore, now: () => string): NotesPort {
  return {
    list: (id) => state.list(notesNamespace(id)).map((e) => ({ key: e.key, value: e.value })),
    put: (id, key, text) => {
      const ns = notesNamespace(id);
      if (state.get(ns, key)?.value !== text) {
        state.put(ns, key, text, now());
      }
    },
    delete: (id, key) => state.delete(notesNamespace(id), key),
  };
}
