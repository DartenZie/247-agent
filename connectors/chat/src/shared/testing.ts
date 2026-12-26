/** The core's state and event endpoints in memory, for the backends' tests. */
import type { EmitInput, EmitResult, JsonValue } from '@247-agent/connector-sdk';

import type { CoreLike } from './types.js';

/** In-memory state and an event list; `emitEvent` honours `dedup_key` like the core. */
export class FakeCore implements CoreLike {
  readonly state = new Map<string, JsonValue>();
  readonly events: EmitInput[] = [];
  private seq = 0;

  emitEvent(input: EmitInput): Promise<EmitResult> {
    const { dedup_key } = input;
    const n =
      dedup_key === undefined ? -1 : this.events.findIndex((e) => e.dedup_key === dedup_key);
    if (dedup_key !== undefined && n >= 0) {
      const event = {
        id: `evt_${String(n + 1)}`,
        source: 'chat',
        payload: this.events[n]?.payload ?? null,
      };
      return Promise.resolve({ status: 'duplicate', dedup_key, event });
    }
    this.events.push(input);
    this.seq += 1;
    return Promise.resolve({
      status: 'inserted',
      event: {
        id: `evt_${String(this.seq)}`,
        correlation_id: input.correlation_id ?? `cor_${String(this.seq)}`,
      },
    });
  }

  getState(key: string): Promise<JsonValue | undefined> {
    // A copy, as over the socket: changing it changes nothing stored.
    return Promise.resolve(structuredClone(this.state.get(key)));
  }

  putState(key: string, value: JsonValue): Promise<void> {
    this.state.set(key, structuredClone(value));
    return Promise.resolve();
  }

  ofType(type: string): EmitInput[] {
    return this.events.filter((e) => e.type === type);
  }
}
