/**
 * How long a caller waits for a connector to come up: the supervisor for a start in flight
 * (an op, a tool list, an agent session; `supervisor.ts`, `untilStarted`), and a chat turn
 * for a connector that is down while it restarts (`actions/chat-tools.ts`,
 * `callConnector`). A start, and a restart, take a moment. A module of its own, without
 * imports, so the actions and the supervisor share it without an import cycle
 * (docs/internal/connectors.md).
 */
export const CONNECTOR_UP_MS = 30_000;
