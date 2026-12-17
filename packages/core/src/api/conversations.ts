import { z } from 'zod';

import { planFold } from '../actions/chat-compaction.js';
import { issuesFromZod } from '../config/load.js';
import { toJson } from '../json.js';
import { notesNamespace } from '../store/chat-notes.js';
import {
  ConversationBusyError,
  type ConversationEntry,
  type ConversationRecord,
} from '../store/conversations.js';
import type { ModelInputRecord } from '../store/model-inputs.js';
import type { StateEntry } from '../store/state.js';
import { ApiError, type ApiRequest, type ApiResponse, type RouteContext } from './routes.js';

/**
 * The conversation routes (docs/reference/api.md, "Conversations"): what was said in a chat
 * conversation, its summary and notes, what each model call of a turn was sent, and the two
 * operator actions on the window, a forced compaction and a reset.
 */

/** `GET /v1/conversations`: most recently active first. */
export interface ConversationListBody {
  conversations: ConversationRecord[];
}

/** `GET /v1/conversations/{id}`: the conversation, with its summary, and its remembered notes. */
export interface ConversationBody {
  conversation: ConversationRecord;
  /** The state namespace the notes live in, for `oa state`. */
  notes_namespace: string;
  notes: StateEntry[];
}

/** `GET /v1/conversations/{id}/entries`: oldest first, every entry, the summarised ones too. */
export interface ConversationEntriesBody {
  conversation_id: number;
  entries: ConversationEntry[];
}

/** `GET /v1/runs/{id}/inputs`: what each model call of the run was sent, oldest first. */
export interface RunInputsBody {
  run_id: string;
  inputs: ModelInputRecord[];
}

/** `POST /v1/conversations/{id}/compact` and `/reset`. */
export interface ConversationChangeBody {
  conversation: ConversationRecord;
  /** For a compaction: it is made by the conversation's next turn, not by the request. */
  applies?: 'next_turn' | undefined;
}

const ListQuery = z.strictObject({
  limit: z.coerce.number().int().positive().max(1000).optional(),
});

const EntriesQuery = z
  .strictObject({
    after: z.coerce.number().int().nonnegative().optional(),
    limit: z.coerce.number().int().positive().max(5000).optional(),
    /** The newest `last` entries (after `after`), still oldest first. */
    last: z.coerce.number().int().positive().max(5000).optional(),
  })
  .refine((q) => q.limit === undefined || q.last === undefined, {
    message: 'give limit (the oldest) or last (the newest), not both',
  });

const InputsQuery = z.strictObject({
  /** Only the call of this name: `reply:1`, `summary:size`, … */
  name: z.string().min(1).max(100).optional(),
});

const CONVERSATION_PATH = /^\/v1\/conversations\/([^/]+)(?:\/(entries|compact|reset))?$/;
const RUN_INPUTS_PATH = /^\/v1\/runs\/([^/]+)\/inputs$/;

function parse<T extends z.ZodType>(schema: T, query: URLSearchParams): z.output<T> {
  const r = schema.safeParse(Object.fromEntries(query));
  if (!r.success) {
    throw new ApiError(400, 'invalid query', issuesFromZod(r.error));
  }
  return r.data;
}

function method(req: ApiRequest, allowed: 'GET' | 'POST'): void {
  if (req.method !== allowed) {
    throw new ApiError(405, `method ${req.method} not allowed; use ${allowed}`);
  }
}

function conversation(ctx: RouteContext, raw: string): ConversationRecord {
  const id = /^[1-9]\d*$/.test(raw) ? Number(raw) : undefined;
  const conv = id === undefined ? undefined : ctx.core.store.conversations.getById(id);
  if (conv === undefined) {
    throw new ApiError(404, `unknown conversation "${raw}"`);
  }
  return conv;
}

/** The response for a conversation route, or undefined when the path is none of them. */
export function conversationRoute(ctx: RouteContext, req: ApiRequest): ApiResponse | undefined {
  if (req.path === '/v1/conversations') {
    method(req, 'GET');
    const q = parse(ListQuery, req.query);
    const body: ConversationListBody = {
      conversations: ctx.core.store.conversations.list(q.limit ?? 100),
    };
    return { status: 200, body: toJson(body) };
  }
  const inputs = RUN_INPUTS_PATH.exec(req.path);
  if (inputs?.[1] !== undefined) {
    method(req, 'GET');
    const id = decodeURIComponent(inputs[1]);
    const q = parse(InputsQuery, req.query);
    if (ctx.core.store.runs.getById(id) === undefined) {
      throw new ApiError(404, `unknown run "${id}"`);
    }
    const body: RunInputsBody = {
      run_id: id,
      inputs: ctx.core.store.modelInputs.forRun(id, q.name),
    };
    return { status: 200, body: toJson(body) };
  }
  const m = CONVERSATION_PATH.exec(req.path);
  if (m?.[1] === undefined) {
    return undefined;
  }
  const conv = conversation(ctx, decodeURIComponent(m[1]));
  switch (m[2]) {
    case undefined: {
      method(req, 'GET');
      const ns = notesNamespace(conv.id);
      const body: ConversationBody = {
        conversation: conv,
        notes_namespace: ns,
        notes: ctx.core.store.state.list(ns),
      };
      return { status: 200, body: toJson(body) };
    }
    case 'entries': {
      method(req, 'GET');
      const q = parse(EntriesQuery, req.query);
      const body: ConversationEntriesBody = {
        conversation_id: conv.id,
        entries: ctx.core.store.conversations.entries(
          conv.id,
          q.last === undefined
            ? { after: q.after, limit: q.limit ?? 1000 }
            : { after: q.after, last: q.last },
        ),
      };
      return { status: 200, body: toJson(body) };
    }
    case 'compact': {
      method(req, 'POST');
      const body: ConversationChangeBody = {
        conversation: ctx.core.store.conversations.requestCompaction(
          conv.id,
          ctx.clock.now().toISOString(),
        ),
        applies: 'next_turn',
      };
      return { status: 202, body: toJson(body) };
    }
    default: {
      method(req, 'POST');
      return reset(ctx, conv);
    }
  }
}

/**
 * Starts the window afresh: no summary, and it opens after the newest entry it may leave
 * out, so the next turn reads only what follows. A person's message nobody answered yet
 * stays in, with what follows it, and so does a tool result whose call would be left out.
 * Refused (409) while a turn holds the conversation; the entries stay either way.
 */
function reset(ctx: RouteContext, conv: ConversationRecord): ApiResponse {
  const store = ctx.core.store.conversations;
  const after = conv.summary_upto ?? 0;
  const newest = store.entries(conv.id, { after, last: 5000 });
  const upto = newest.at(-1)?.id ?? after;
  const plan = planFold(newest, {
    keepTokens: 0,
    maxFoldTokens: Number.POSITIVE_INFINITY,
    minFoldTokens: 0,
    undelivered: new Set(store.undelivered(conv.id, after + 1, upto, '')),
  });
  try {
    const body: ConversationChangeBody = {
      conversation: store.reset(conv.id, plan?.upto ?? null),
    };
    return { status: 200, body: toJson(body) };
  } catch (err) {
    if (err instanceof ConversationBusyError) {
      throw new ApiError(409, err.message);
    }
    throw err;
  }
}
