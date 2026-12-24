/** The parts of Slack's Socket Mode envelopes and payloads the backend reads. */
import type { Block } from './render.js';

export interface SlackEnvelope {
  type?: string;
  /** On what must be acknowledged; absent on `hello` and `disconnect`. */
  envelope_id?: string;
  /** On `disconnect`: `warning`, `refresh_requested` or `link_disabled`. */
  reason?: string;
  payload?: unknown;
}

export interface SlackMessageEvent {
  type?: string;
  subtype?: string;
  channel?: string;
  user?: string;
  /** Set on whatever an app posted, this bot's own messages included. */
  bot_id?: string | null;
  text?: string;
  ts?: string;
  thread_ts?: string;
}

export interface SlackBlockActions {
  type?: string;
  user?: { id?: string };
  channel?: { id?: string };
  container?: { channel_id?: string; thread_ts?: string };
  actions?: { value?: string }[];
}

export interface SlackStoredMessage {
  ts?: string;
  text?: string;
  blocks?: Block[];
}

export interface SlackIdentity {
  user_id: string;
  user?: string;
  team?: string;
}
