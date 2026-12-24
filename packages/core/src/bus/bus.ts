/**
 * The event bus: publish = append to the store + wake the dispatcher. The executor
 * (`executor/executor.ts`) subscribes with `onQueued` and publishes lifecycle events back.
 */
import type { Clock } from '../clock.js';
import type { Logger } from '../log.js';
import { Metrics } from '../metrics.js';
import type { Store } from '../store/store.js';
import type { EventRecord, NewEvent } from '../store/types.js';
import { Dispatcher, type DispatcherOptions, type QueuedListener } from './dispatcher.js';
import { labelledEventTypes, OTHER_EVENT_TYPE, type CompiledConfig } from './matcher.js';
import { publishEvent, type PublishResult } from './publish.js';

export interface EventBus {
  publish(input: NewEvent): PublishResult;
  readonly dispatcher: Dispatcher;
  /**
   * Activates a task config (start and reload): hands it to the dispatcher and rebuilds
   * the event types that keep their own `type` label on `oa_events_published_total`.
   */
  setConfig(config: CompiledConfig): void;
  onQueued(listener: QueuedListener): () => void;
  /** Calls `listener` after each new event is stored, never for a duplicate. */
  onInserted(listener: (event: EventRecord) => void): void;
}

export interface BusOptions extends Pick<
  DispatcherOptions,
  'batchSize' | 'maxDepth' | 'maxChainRuns'
> {
  store: Store;
  clock: Clock;
  log: Logger;
  metrics?: Metrics | undefined;
}

export function createBus(opts: BusOptions): EventBus {
  const metrics = opts.metrics ?? new Metrics();
  let labelled = labelledEventTypes({ tasks: [], byName: new Map() });
  const inserted: ((event: EventRecord) => void)[] = [];
  const publish = (input: NewEvent): PublishResult => {
    const result = publishEvent(opts.store, opts.clock, opts.log, input);
    const type = labelled.has(input.type) ? input.type : OTHER_EVENT_TYPE;
    metrics.eventsPublished.inc({ type, result: result.status });
    if (result.status === 'inserted') {
      dispatcher.wake();
      for (const listener of inserted) {
        listener(result.event);
      }
    }
    return result;
  };
  // The dispatcher publishes `loop.detected` through the same path.
  const dispatcher = new Dispatcher({ ...opts, metrics, publish });
  return {
    dispatcher,
    setConfig: (config) => {
      dispatcher.setConfig(config);
      labelled = labelledEventTypes(config);
    },
    publish,
    onQueued: (listener) => dispatcher.onQueued(listener),
    onInserted: (listener) => {
      inserted.push(listener);
    },
  };
}
