/**
 * The name of every tool a `chat` extension can offer, as constants with no imports: what
 * `config/schema.ts` checks an action's `tools` list against without loading the
 * extensions (which would close an import cycle through the runner). Each extension
 * declares its own list here and uses it as its `toolNames`; `chat-registry.test.ts`
 * keeps this file and the registry equal.
 */

/** `chat-inspect.ts`. */
export const INSPECT_TOOLS = ['list_tasks', 'list_runs', 'get_run'] as const;
/** `chat-memory.ts`. */
export const MEMORY_TOOLS = ['remember', 'forget', 'search_history'] as const;

/** `chat-acting.ts`. */
export const ACTING_TOOLS = ['run_task', 'emit_event', 'cancel_run'] as const;
/** `chat-answer.ts`. */
export const ANSWER_TOOLS = ['answer_question'] as const;
/** `chat-skills.ts`. */
export const SKILL_TOOLS = ['load_skill', 'read_skill_file'] as const;

/** Every tool name, sorted. */
export const CHAT_TOOL_NAMES: readonly string[] = [
  ...INSPECT_TOOLS,
  ...MEMORY_TOOLS,
  ...ACTING_TOOLS,
  ...ANSWER_TOOLS,
  ...SKILL_TOOLS,
].sort();
