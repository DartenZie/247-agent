# Connectors

The connector protocol, the manifest contract, the supervisor that runs connectors, the
built-in poller, the SDK and the bundled connectors. Open this when touching
`packages/core/src/connectors/`, `packages/connector-sdk/`, a manifest schema, or a
connector under `connectors/`. What the sandboxes hide is in [`security.md`](security.md);
the agent session on top of an `acp` connector is in [`agent-action.md`](agent-action.md).

## The protocol

A connector is any executable with a manifest. It may do one or both halves:

- **Events out**: `POST /v1/events` on the core socket with `{type, source, payload?,
  dedup_key?, parent_id?, correlation_id?}`; 201 inserted, 200 duplicate (with the stored `event` that holds the key). The body is a
  strict schema (`EmitBody` in `api/routes.ts`): any other key is a 400, including the
  keys the core assigns (`id`, `seq`, `ts`, `depth`), so a connector cannot post a
  whole event record. `source` is whatever the connector sends, `api` when it sends
  none; the SDK sends its manifest name. Push-style connectors
  (a chat bot, a webhook receiver) use this. Poll-style ones do not: a cron task calls
  their op and fans the result out with `emit … each`, which keeps polling, dedup and
  routing in the core where they are observable.
- **Ops in**: the connector is an MCP server on stdio (`tools/list`, `tools/call`). The
  core holds one client connection per connector for the daemon's lifetime and calls
  only the ops the manifest's `ops` allows (`[]` = whatever the server lists). A result
  is `structuredContent`, else one text block parsed as JSON when it parses, else the
  string; several texts become an array; `isError` becomes `ConnectorOpError`
  (`<connector>.<op>: <text>`, the connector's values replaced, below), non-retryable unless the result carries
  `_meta: {"oa/transient": true}` (`TRANSIENT_META_KEY`). The mark is the connector's
  claim that a later call may succeed and that repeating the op is safe (it did not take
  effect, or it can run twice), the same line the core draws for an op that got no
  answer (`ConnectorNoAnswerError`, never retried); the core never infers it
  from the text, so an off-the-shelf MCP server's errors stay final. The same tools reach
  an agent session through the bridge in [`agent-action.md`](agent-action.md), which
  passes the result on unchanged.
- **State**: `GET|PUT|DELETE /v1/state/<name>/<key>`, so a connector keeps nothing on
  disk and can be restarted at any time.

A manifest with `transport: acp` is a third kind: an Agent Client Protocol agent the
core opens sessions on. It serves no ops and emits no events; the supervisor gives it
the same lifecycle (spawn, backoff, `oa connector restart`, `connector.output` from its
stderr) and nothing else.

## The manifest contract

`config/connector.ts` (`ConnectorManifest`, strict). The user table is
`docs/reference/manifest.md`; the refinements that shape the code paths:

- Exactly one of `exec` (argv, no shell) or `builtin: poller`. The effective `transport`
  is `stdio` for a process and `none` for a built-in when unset; `parseManifest` fills it
  in, and fills a poller's `emits` with its `config.event`, so the core never sees an
  unset transport.
- `ops` only with an effective `stdio`; `emits` and `ops` empty on `acp`; `config`
  refused on an `acp` process (configure the agent program through `env`); `cwd`, `env`
  and `health` refused on a built-in.
- `health` only on an effective `stdio` process (a `managed_by: systemd` stdio connector
  included); `none` and `acp` are watched by process exit.
- `sandbox` with a backend other than `none` only on `acp`: every other connector needs
  the core socket, which the sandbox hides. `network` needs `backend: bwrap` and refuses
  `--share-net` in `extra_args`.
- `session` only on `acp`. `session.without` maps a tool kind (`TOOL_KINDS`) to a JSON
  object; `withoutConflict` (`connectors/acp-meta.ts`) merges every entry at once and
  refuses a key two entries set to different values, so no task's set of withheld kinds
  can conflict at run time. The supervisor reads it from the current manifest at each
  `open`, so a reload applies it from the next session (a changed manifest respawns the
  program, as for any field). What it sends is in [`agent-action.md`](agent-action.md).
- `managed_by: systemd` not on a built-in (no process) nor on `acp` (confine the agent
  with `sandbox` instead); `socket` only with it and only on `stdio`, default
  `/run/247-agent-connector/<name>/mcp.sock`.
- `emits` is documentation, but for `chat.message`, which puts a connector in the chat
  group ([`chat-group.md`](chat-group.md)). Its entries must be concrete event types, and a
  poller's list, when given, must include its `config.event`. The core does not check
  the events a connector posts against it: `POST /v1/events` accepts any well-formed
  `type` and any `source` from any process that reaches the socket (see
  [the trust model](security.md#the-trust-model)).
- `config` and `env` values may use `${secrets.<name>}` and `${env.<VAR>}` only, and
  `secrets` never as a whole. Names are unique across files and inline entries.

## The supervisor

`connectors/supervisor.ts` owns every connector process and the clients on top of them:
its lifecycle, restart backoff and health checks. Starting one is the job of a launcher
per transport behind one interface (`connectors/launchers/index.ts`, `Launcher`), picked
from the manifest by `launcherKind`: `stdio.ts`, `socket.ts` (`managed_by: systemd`),
`acp.ts` and `process.ts` (`transport: none`). A launcher resolves the process and its
client as a `Launched` (`pid`, `client` or `acp`, `ended`, `stop`), or rejects with the
reason the connector is `down`; the supervisor alone decides what an end means.

**Spawn.** A `stdio` connector is started through `ProcessClientTransport`
(`connectors/stdio-transport.ts`, the MCP stdio framing over the child's pipes) with its
stderr piped; a `none` connector through `execa` with `extendEnv: false`; an `acp`
connector through `AcpAgent.spawn` (`connectors/acp.ts`), inside `bwrap` when the
manifest says so. Each process leads a process group of its own, and every signal the
supervisor sends goes to the whole group, so a stop also reaches a program that a
wrapper in `exec` (`sh -c "node server.js; true"`) started as its child. Once the
process exits, whatever is left of the group gets SIGKILL (`sweepGroupAfter` on
`exitOf`, `process-group.ts`), and only then does the supervisor wait for the pipes to
close: a helper the wrapper started in the background can hold them open, and the
connector would stay `up` with nothing behind it. A helper that left the group, such as
one started with `setsid`, survives the SIGKILL, so the pipes get one second to drain
and then the core destroys its ends of them (`releasePipes`). If the daemon exits
without stopping a connector, such as a crash stop past its deadline or a second
SIGTERM or SIGINT (`daemon.stop_forced`), `signal-exit` SIGKILLs every group still
running. Stderr lines
(and stdout of a `none` process) are logged as `connector.output` by `pipeLines`
(`connectors/output.ts`), bounded so that a chatty or broken connector cannot flood the
log or the core's memory (#91): a line keeps its first 2000 characters, and a longer one
gets `truncated: true` and its full length in `chars`, so an unterminated line holds
no more than that, plus the longest redacted value, in memory; and every process gets one `OutputLimiter`, shared by its
streams, that logs 100 lines per 10-second window and drops the rest. The dropped count
goes to `oa_connector_output_dropped_total` at once and to the log as one `warn`
`connector.output_dropped` (`lines`, `limit`, `window_ms`) before the next line
that fits, at the end of the window, or when the stream ends. The lines carry the
connector's name and no run id: a connector process is not part of a run.

**What connector output never shows** (#372). Every line `pipeLines` logs, from every
launcher (`stdio`, `acp`, sandboxed `acp`, `none`) and from `247-agent-connector-host`,
has every secret the manifest names replaced by `[secret:<name>]`, each line of a
multi-line one too, and every value of the program's environment, and for a sandboxed
`acp` program of bwrap's own (the daemon's base environment), replaced by `[env:<NAME>]`,
except the names and paths that explain a failure (`PATH`, `HOME`, the locale, the user,
`OA_HOME`, `OA_CONNECTOR_NAME`, `OA_CORE_SOCKET`, the CA paths). Values shorter than 4
characters stay, as in run output. The list is built once per spawn by `connectorChild`
(`child-env.ts`), from the same resolution of the secrets that rendered the environment,
so a restart, which resolves the secrets again, rebuilds it; a secret that cannot be
resolved stops the spawn (`cannot prepare environment: …`), so no line is ever logged
without a list. Replacement comes before the 2000-character cut: the reader holds the
longest value less one character past the cut, and a value that starts past the cut is
dropped before replacing (`redactLine`), so neither a value cut in two nor a fragment
pulled forward by a shorter replacement reaches the log. A line the rate limit drops is
never redacted, so the cost per logged line is a few microseconds with 30 values and
the cost per process is bounded by the limit. Two cases stay out of reach: a value split
across two lines the program wrote (the multi-line rule covers a multi-line secret
printed as it is), and a value the program transforms, such as base64 or URL-encoding.
A line on a `stdio` connector's stdout that is not JSON is logged as a
`connector.transport_error` with a fixed message, since `JSON.parse` would quote the
start of the line; any other transport error has the same values replaced.

**What an op error never shows** (#375). The error the supervisor makes of a
connector's answer gets the same list, the one built at the spawn of the process that
answered (`Launched.redactions`, read together with the client, so a restart in between
cannot mix two lists): the text of an `isError` result, both in `ConnectorOpError`
(`toolResultToJson`, for `call`: a `connector` action, a chat's tools and its answer
port) and in the result the tool bridge hands an agent (`callTool`, its `text` content),
and a JSON-RPC error the connector answered an op, `tools/list` or a health ping with
(`send`, `listTools`, `checkHealth`). The client's own error object
keeps its class, changed in place by `redactError` (`secrets/redact.ts`), so the retry
policy reads it as before. Its `data` (`McpError.data`, `RequestError.data`: whatever the
program sent along, or for an ACP answer the SDK finds malformed, the whole answer) is
deleted, with or without a list: nothing reads or shows it, the code and the message
stay, and a JSON-RPC error the bridge passes on to an agent cannot carry it. For an `acp` agent the list covers the error it answers
`session/new`, `session/set_config_option` or `session/prompt` with (`connectors/acp.ts`,
`goneOr`), and the error it answers `initialize` with (`startError`, above). Without
it, that text would reach `run.error`, the run log and a chat's or agent's tool result
masked only with the secrets the run resolved, not with the connector's own; through
the bridge it would reach the agent, which can quote it into its transcript. A result
that is not an error is the connector's deliberate output and passes unchanged, through
the bridge too. A `managed_by: systemd` connector with ops has no list in the daemon: its unit
spawned the process and resolved its secrets, so its op errors are masked only with the
run's secrets.

**What the ACP SDK prints** (#375). `@agentclientprotocol/sdk` reads an agent's stdout
itself and reports three kinds of message it cannot use with `console.error`, the
agent's words in the arguments after a fixed first one: an object with neither `method`
nor `id` (`Invalid message`, then the object), a response whose `id` no request has
(`Got response to unknown request`, then the id), and a notification whose params fail
its schema (`Error handling notification`, then the message and the error). The daemon
passes the agent's stdout to the SDK as it is, since filtering these would mean tracking
the SDK's request ids and checking its schemas in front of it. In the daemon process
`console` is replaced (`dependency-console.ts`, [`security.md`](security.md#secrets)), so
each becomes one `dependency.console` line with the method, the first argument and the
count of the others, and the agent's words reach neither stderr nor the log.
`acp.test.ts` pins the three calls and their first arguments with a canary in the rest,
so an SDK upgrade that changes them fails there. A JSON array never gets that far: the
SDK's client connection refuses batches (`allowBatches: false`) and closes, which
`acp.test.ts` pins too.

**A start that fails** (#358). A `stdio` or `acp` program that dies, or never answers,
before it completes `initialize` leaves the connector `down` with `cannot start: <why>`
as its `error` (`oa connector list`, `GET /v1/connectors`, the `connector.failed` log
line). When the program wrote to stderr, `; stderr: <its last lines>` follows, so the
cause shows where the operator looks first: bwrap's message for a sandbox that cannot
start, a missing login, a bad config (`launchers/index.ts`, `startError`). The lines come
from `pipeLines` through `LastLines` (`output.ts`), so they are only lines the log
showed, each already cut at 2000 characters and past the rate limit; blank lines are
skipped and the lines joined with ` | `, then cut to their last 300 characters
(`START_ERROR_TAIL_CHARS`). The lines were redacted as they were logged (above), and
`<why>`, which can quote the program (the error it answered `initialize` with), gets the
same list, because the API shows the error to whoever holds the socket and the log line
goes wherever the journal goes. A start the supervisor aborted carries no tail. Spawn happens at start, after a crash, on `oa connector restart`, and on a
reload that changed the manifest. `core.start()` does not wait for the spawns: a
connector that hangs in setup shows as `starting` while the API, pollers, retention and
batch polling run (#195). It calls `supervisor.start()` before `executor.start()`, and
`start()` has marked every connector `starting` by the time it returns its promise, so
no run is resumed or started before its connector's start is in flight.

**Waiting for a start** (`untilStarted`). A call that reaches a connector whose start is
in flight (`starting`, with `Managed.starting` set) waits for that start to settle, then
finds the connector as it is: up, and the call goes ahead; anything else, and
`ConnectorDownError` as before, the op never sent. This covers an op (`callTool`, which
serves `call` and the tool bridge, bounded by the op's timeout, which the time waited
counts against), a tool list (`listTools`, bounded by the call timeout: the bridge lists
the tools before it calls an op of an `ops: []` grant) and an agent session (`open`, for
the agent and every granted connector). Every wait is also bounded by `CONNECTOR_UP_MS`,
30 s (`connectors/up.ts`, the supervisor's `startWaitMs`), so a start that hangs holds a
worker for 30 s at most, not for a 60 s op timeout. The caller's
signal ends the wait with its abort reason, the op never sent. A wait logs
`connector.waiting` once (`op`, `null` for a session or a tool list); the op metrics count
the call once, after the wait, and the duration histogram measures the call alone. A
connector that is `down` waiting out its backoff, or `stopped`, is not waited for, and
nothing waits once a stop has begun (`beginStop()` ends every wait): the call fails at
once with `ConnectorDownError`, which the executor gives back during a stop
([`architecture.md`](architecture.md)). From then on that error has `stopping: true`, which
tells a caller that polls a connector that is down (`callConnector`,
[`chat-action.md`](chat-action.md)) that nothing will bring it back, so it stops polling. A kill (stop, restart, reload) aborts the start
in flight, which ends the wait; a reload that removed the connector leaves the call
`unknown connector`. With no op waiting, `callTool` sends in the same turn of the event
loop, so an abort right after it returns finds the op sent.

**Environment** (`connectors/child-env.ts`, `connectorChild`). The base
(`connectorBaseEnv`) is picked from the daemon's scrubbed environment (`ctx.childEnv`):
the MCP SDK's default set, `HOME`, `LOGNAME`, `PATH`, `SHELL`, `TERM`, `USER`, plus `TZ`,
`LANG`, `LANGUAGE`, `LC_*`, `HTTP_PROXY`, `HTTPS_PROXY`, `NO_PROXY`, `ALL_PROXY` (either
case), `NODE_EXTRA_CA_CERTS`, `SSL_CERT_FILE` and `SSL_CERT_DIR`, so a connector behind a
proxy or a private CA reaches the network. `PATH` is already prefixed by `<OA_HOME>/bin`
and the daemon's Node (`home.ts`), which is how `exec: ["247-agent-connector-email"]` and
`exec: ["node", …]` resolve. `OA_HOME` itself is not in that set; the `bin/` launchers
export it themselves. `${env.<VAR>}` in a manifest renders from the whole scrubbed
environment, as in a task, not from the base. On top:

| Kind | Added |
|---|---|
| `stdio`, `none` | the manifest's `env` rendered with `{secrets, env}`, then `OA_CORE_SOCKET`, `OA_CONNECTOR_NAME`, `OA_CONFIG_JSON` (the rendered `config`) |
| `acp`, unsandboxed | the manifest's `env`, `OA_CONNECTOR_NAME`; never `OA_CORE_SOCKET` or `OA_CONFIG_JSON` |
| `acp`, `sandbox: bwrap` | after `--clearenv`: `PATH` (the host's, or `/usr/local/bin:/usr/bin:/bin`), `HOME=<work_dir>/home/<name>`, the manifest's `env`, `OA_CONNECTOR_NAME`; `LANG` when the daemon has it; `OA_HOME` only when the base has it, which the daemon's default base does not |

Secrets are rendered into that environment at spawn and nowhere else; the SDK deletes
`OA_CONFIG_JSON` after reading it so subprocesses do not inherit it.

**Backoff.** A process that exits or fails to start is respawned after `min(restart.base
× 2^restarts, restart.max)` (defaults 1s and 60s); the counter resets after 30 s of
uptime (`STABLE_MS`). `connector.failed`, `connector.exited`, `connector.restart_scheduled`,
`connector.up` tell the story; `oa_connector_restarts_total{connector}` counts it.

**During a stop.** `supervisor.beginStop()` runs at the stop signal (`core.beginStop()`),
long before `supervisor.stop()` kills the connectors after the executor's drain: the
signal may have reached the connectors too (#348). From then on nothing is spawned,
pending restarts and health checks are cancelled, and a connector that exits stays
`stopped`: it logs `connector.exited` with `stopping: true` (an exit `kill()` caused is
not reported) and schedules no restart, so no `connector.restart_scheduled` and no
`oa_connector_restarts_total`. No call waits for a start any more, a wait in
progress ends, and `ConnectorDownError` says `stopping: true`. A run that loses its op to such an exit is given back
([`architecture.md`](architecture.md)). `start()` ends it, and `stop()` begins with it.

**Health.** A `stdio` manifest with `health: {interval, timeout, failures}` gets an MCP
`ping` every `interval`; `failures` consecutive misses (no answer within `timeout`, or
an error) count as a crash: kill, respawn with backoff (`connector.unhealthy`,
`connector.health_failed`). `GET /v1/connectors` carries `health: {ok, checked_at,
failures}`; `ok` is `null` until the first check after a start.

**Restart.** `POST /v1/connectors/<name>/restart` kills the process group (a `stdio`
connector's stdin is closed first; then SIGTERM and SIGKILL, with a grace before each),
resets the counter, re-resolves the secrets and respawns; it is the step after rotating a
secret in the `file` backend. The `env` backend, and `systemd-credentials` without
`secrets.dir`, read values fixed when the service started (the process environment,
systemd's copy of each `LoadCredential=` file), so a respawn gets the old value and only
a service restart picks up the new one. A restart requested while one is in flight joins it
(`connector.restart_joined`), so two never spawn two processes. A restart, reload or
stop that lands while a process is still starting (before `initialize` is answered)
stops that process and waits for it to exit before a replacement spawns: the stdio
transport or the socket is closed, an `acp` program is killed. 409 for a built-in (it re-resolves on every poll) and for a unit's
connector without ops (restart it with `systemctl`); a unit's `stdio` connector is
reconnected, which makes the host spawn a fresh process with fresh secrets.

**Reload.** `apply(manifests)` diffs by manifest key: added connectors are spawned,
removed ones stopped, changed ones respawned with freshly resolved secrets, unchanged
ones untouched; a changed `managed_by: systemd` manifest without ops cannot be applied
from the core and logs `connector.unit_restart_needed`. `configure(defaults.agent)`
restarts every sandboxed `acp` connector when `work_dir` changed, since they mount it.

**Status.** `ConnectorStatus` is `{name, transport, managed_by, sandbox, network, state,
pid, restarts, error, health}` with `state` in `starting | up | down | stopped |
external` and `network` in `host | none | allowlist`; `oa connector list` renders it.
Pollers appear with `builtin: "poller"`, `state: up` and no `health` key.

## A connector in its own unit

`managed_by: systemd` takes a process connector out of the supervisor. The template
unit `247-agent-connector@<name>.service` runs `247-agent-connector-host <name>`
(`host-main.ts`, `connectors/host.ts`), which reads the same `agent.yaml` and manifest,
refuses a connector not marked `managed_by: systemd` (so nothing runs twice), resolves
the connector's secrets from its own process environment (the unit's `LoadCredential=`
or `OA_SECRET_*`), builds the child environment and the redaction list with the same
`connectorChild`, again for every process, and:

- `transport: none`: runs the process for the life of the unit, its stdout and stderr
  logged as JSON `connector.output` lines with the supervisor's bounds, exits with the child's code when it dies on its own, turning a
  0 into 1 so `Restart=always` restarts it. The supervisor lists it as `external` and
  watches nothing.
- `transport: stdio`: listens on the manifest's `socket` (mode `0660`, the stale file
  removed unconditionally), and for every connection from the core spawns a fresh
  connector process, re-reading config and secrets, and bridges the socket to its
  stdin/stdout with MCP's line framing unchanged; a new connection replaces the old
  one, a closed one terminates the process. The supervisor connects through
  `connectors/socket-transport.ts` instead of spawning, with the usual backoff, health
  pings and `ops` allowlist. A message or unterminated line over MCP's 10 MB read
  buffer drops that connection: the ops in flight fail, the supervisor reconnects, and
  the daemon keeps running.

The host logs JSON on stderr at `info` with `connector` on every line, the
connector's own stderr included (as `connector.output`, bounded and redacted as above), so the
journal holds no free text from it. The host has no metrics, so its drops show only as
`connector.output_dropped` in the journal. Once the process exits, the host gives its
pipes one second and then destroys them (`releasePipes`), so a helper that holds them
cannot keep the unit up. The unit is
`PartOf=247-agent.service` and keeps `Group=247-agent`, which is how it reads
`/etc/247-agent` and reaches the core socket. The daemon never resolves such a
connector's secrets.

## The built-in poller

`connectors/poller.ts` turns any list op into an event source without a process. A
manifest with `builtin: poller` carries `config: {schedule, tz?, connector, op, args?,
timeout?, items?, item_key, event, first_run, keep}` (strict; the user table is in
`docs/connectors/poller.md`). Per tick:

1. A poll in flight → the tick is skipped (`poller.skipped`).
2. `args` templates are rendered fresh with `{secrets, env}`; secrets are resolved per
   poll and never kept on the instance, which is why a poller needs no restart after a
   rotation that the backend can see (the `file` backend; not `env` or systemd's
   start-time credential copy, see Restart above).
3. The target connector's op is called through the supervisor's client with the
   poller's `timeout` or the 60 s default; the manifest's `ops` applies.
4. `items` (JMESPath, default the whole result) must be an array; each `item_key` must be
   a non-empty string or a finite number.
5. In one store transaction: the seen list is read from state `<name>/seen` (a malformed
   value is ignored with `poller.seen_invalid`); every unseen key publishes `event` with
   `source: <name>`, `dedup_key: <name>:<key>` and the item as payload, except on the
   very first poll with `first_run: skip`, which only seeds the list (`poller.seeded`);
   the list becomes the previous keys not returned this time, cut so the whole list
   fits `keep`, then the current keys in result order. The current keys are never cut,
   so a result longer than `keep` stores all its keys and none of the older ones; keys
   still returned move to the end, so older ones age out first.
6. `poller.polled {items, new, emitted, duplicates}` on success; any failure (connector
   down, op error, bad shape, bad key, missing secret) logs `poller.failed` and leaves
   the list untouched for the next tick.

The first poll is at the next cron boundary, not at start. Resetting the list
(`DELETE /v1/state/<name>/seen`) treats everything as new; the events' `dedup_key`
still drops true repeats.

## The SDK

`packages/connector-sdk/src/index.ts` has no local imports, so Node runs a connector
straight from TypeScript source; the test fixtures depend on that. The contract:

- `connectorEnv()` reads `OA_CORE_SOCKET`, `OA_CONNECTOR_NAME` and `OA_CONFIG_JSON`
  (throws `… are not set (not started by the core?)` without the first two) and deletes
  `OA_CONFIG_JSON` from the environment.
- `CoreClient({socket, name, timeoutMs = 10_000})`: `emitEvent(input)` posts to
  `/v1/events` with `source: name`; `getState(key)` returns `undefined` on 404;
  `putState(key, value)`; errors are `CoreApiError` with `.status`.
- `defineTool({name, description?, input (zod raw shape), explicitGrant?, handler})`;
  `explicitGrant: true` lists the tool with `_meta: {"oa/explicit_grant": true}`
  (`EXPLICIT_GRANT_META_KEY`), for an op whose caller vouches for something the
  connector cannot check: the agent tool bridge offers it only to a grant that names it.
  `createConnectorServer({name, version, tools, transient?})` (an `McpServer`; a
  handler's return value becomes one JSON text block, a throw becomes `isError` with the
  message, plus the `oa/transient` mark when `isTransient(err)` or `transient(err)` holds),
  `serveStdio(server)`.
- `toJson(value)` types a handler result as `JsonValue` without a cast. A record with
  optional fields is not assignable to `JsonValue` under `exactOptionalPropertyTypes`;
  `toJson` accepts it, and rejects at compile time a value with a `Date`, `bigint`, `Map`,
  `Set`, function, `undefined` or `unknown` in it. The core has the same helper in
  `packages/core/src/json.ts` for API response bodies. Never cast through `unknown` to
  `JsonValue`.
- Transient errors: `TransientError` (`transient = true`); `isTransient(err)` looks for
  `transient === true` along the `cause` chain (eight deep, cycle-safe), so a connector
  that wraps a library error keeps the mark. `isConnectError(err)` matches the Node and
  undici codes for a connection that could not be made (nothing sent) and `EAI_AGAIN`,
  never `ENOTFOUND` (a misspelt host is config); `isNetworkError(err)` adds a connection
  that broke or timed out once open. `isTransientHttpError({status, idempotent, cause})`:
  a connect error, `429` and `503` always; a `TimeoutError`, a broken connection, `408`
  and `5xx` but `501` only when `idempotent`, since a write behind them may have been
  done. The SDK classifies nothing on its own: a connector passes its rule or throws the
  class.
- `createJsonClient({secrets, placeholder = '<redacted>', headers?, fetch?})` is the
  HTTP layer of the GitHub, Jira, IS/STAG, Telegram and Matrix clients. `request({method, url,
  query?, headers?, body?, timeoutMs})` sends `accept: application/json`, the client's
  headers, then the request's, JSON-encodes `body`, sets `AbortSignal.timeout`, and
  resolves `{status, ok, headers, text, json, body}` for every status (`body` `null` when
  empty, `undefined` when not JSON). It rejects only with `HttpTransportError`: the
  message of the `cause` of what `fetch` or the body read threw (or of the error itself
  when it has no `cause`), with the secrets redacted, the original error as
  `cause`, so `isTransientHttpError` still sees its code. A caller builds its own error
  from the response and passes any server text through `redact`, because a server can
  echo a credential back. `redact(text, secrets, placeholder?)` skips empty secrets.
- `runConnector({version?, setup?, tools, transient?})`: `connectorEnv()`, build the runtime
  `{env, core, log}` (`log` writes to stderr), `await setup(rt)`, build the server from
  `tools(rt)`, serve stdio. Every bundled `main.ts` is `await runConnector(…)` at module
  top level, so a throw anywhere in that sequence (invalid config, a failed `getMe` or
  `/myself`) exits the process with code 1 and the supervisor backs off.
- `listTools(tools)` from `@247-agent/connector-sdk/testing`, for tests only: registers
  `tools` on a connector server and returns `tools/list` as an MCP client sees it over an
  in-memory transport, without running a handler.

Connectors in other languages implement the same three things: `POST /v1/events`,
`/v1/state`, MCP over stdio. `skills/247-agent-connectors/references/protocol.md` is the
language-neutral statement of it.

## Sandboxed agent programs

For an `acp` manifest with `sandbox: bwrap` the supervisor spawns `bwrap … -- <exec>`
(`connectors/launchers/acp.ts`)
once, for the life of the process (`actions/sandbox.ts`, `buildSandboxArgv`): `work_dir`
is the one writable path and holds every run's workspace and the program's home, the
manifest's `ro_binds`/`rw_binds` add the repositories, and the daemon's protected paths
are masked. With `sandbox.network` the supervisor also opens a filtering proxy per
connector on a Unix socket in `<socket>.net/` (`connectors/net-proxy.ts`, pooled by
`connectors/launchers/net-proxy-pool.ts`), binds it
into the sandbox at `/tmp/.247-agent-net.sock`, and starts the agent behind an in-sandbox
bridge (`actions/sandbox-net.ts`) that exposes the proxy on loopback and sets
`HTTP_PROXY`/`HTTPS_PROXY`; `allow` and `allow_private` both empty (`netReachesAny`)
gets neither proxy nor bridge, an empty network namespace. The proxy lives as long as the process; a respawn gets a new one, and a
changed list is a changed manifest. What each sandbox hides and the allowlist rules are
in [`security.md`](security.md); the metrics are `oa_sandbox_net_requests_total`.

## The bundled connectors

| Connector | Wraps | Shape | Ops | State it writes |
|---|---|---|---|---|
| `email` | imapflow (IMAP), an own POP3 client, nodemailer (SMTP), mailparser | poll-style: a cron task calls `fetch_new` and fans out `email.received` | `fetch_new`, `mark_read`, `send` | `uidvalidity` (IMAP), `seen_uidls` (POP3, capped at 20 000) and `pending_uidls` (POP3); the cursor is the calling task's state |
| `ftp` | ssh2-sftp-client, basic-ftp | ops only, one connection per call, every path confined to `root`; `sync` is the one op that reads local disk, under `local_roots` | `list`, `stat`, `read`, `write`, `delete`, `rename`, `mkdir`, `sync` (eight) | none |
| `chat` | one chat service, picked by `backend` (`connectors/chat/src/backends.ts`) | push-style: polls, holds a socket or listens for webhooks, and emits `chat.message` and `chat.reply`; `ask` stores the question; `answer` answers one for a given user as a tap; with `emit_sent`, `send` and `ask` emit `chat.sent` per message part | `send`, `ask`, `typing`, `questions`, `answer`, `close` | `pending`, `refs`, and the backend's own, such as `offset` (Telegram), `since` (Matrix) or `cursors` (Discord, Mattermost) |
| `webhook` | `node:http` | push-style, `transport: none`: one event per verified request | none | none |
| `github` | GitHub REST | ops only, confined to `repos`; list ops return `{repo, <items>: […]}` for the poller | 15 ops | none |
| `jira` | Jira REST v3 (Cloud, ADF converted) or v2 (Data Center) | ops only, confined to `projects`; JQL wrapped as `project in (…) AND (…)` | 8 ops | none |
| `stag` | IS/STAG REST (`/ws/services/rest2`), HTTP Basic with a password or a user ticket | ops only, every one a GET for the one student role picked in `setup` (`help/getStagUserListForActualUserV2`), sent as `stagUser` and `osCislo`; beans flattened by `normalize.ts`, which the fake runs from source; `list_semester_works` reads `podporaVyuky/getStavSP`, which IS/STAG marks as not guaranteed; `get_subject_info` reads the public `predmety/getPredmetInfo` without `stagUser` or `osCislo` | `whoami`, `list_exam_terms`, `list_subjects`, `get_schedule`, `list_grades`, `list_semester_works`, `get_subject_info` | none |

Transient errors per connector, each with tests on its failure paths:

| Connector | Transient |
|---|---|
| `github`, `jira`, `stag`, `chat` | the client's error (`GitHubError`, `JiraError`, `StagError`, `TelegramError`, `MatrixError`) sets `transient` from `isTransientHttpError`, with `fetch`'s error as `cause` for status `0`. Idempotent: GET, HEAD, PUT, DELETE on GitHub and Jira, plus Jira's `POST /search…`; Telegram's `get…` methods; Matrix's GET, and a send whose transaction id derives from a `ref` (`MatrixCallOptions.idempotent`); any other send's transaction id is new per call. `github` adds a `403` with `x-ratelimit-remaining: 0` or `retry-after`. `stag` is all GETs, but keeps final a `401`/`403` (credentials), a `500` whose text names a parameter (IS/STAG's answer to a missing one) and a non-JSON `200` |
| `email` | `errors.ts`, `isTransientMailError`, passed as `runConnector({transient})`: network codes; nodemailer's `ECONNECTION`, `ETIMEDOUT`, `ESOCKET` with a network `originalCode`, an SMTP `4xx` `responseCode`; imapflow's connection, timeout and `ETHROTTLE` codes and `UNAVAILABLE`/`INUSE`; the POP3 client throws `TransientError` for a timeout, a closed connection and `-ERR [IN-USE]`/`[SYS/TEMP]` |
| `ftp` | `errors.ts`, `isTransientFileError(err, {repeatable})`, applied in `describe()` of `ftp.ts` and `sftp.ts`, which wraps the library error as `cause`: for `connect` and the read-only steps an FTP `4xx`, network codes and basic-ftp's and ssh2's timeout and broken-connection errors; for a write only `425` and `450`, which come before anything changed |

The chat connector has one folder per service. `src/shared/engine.ts` (`ChatEngine`) holds
everything but the service: targets, splitting, refs, open questions, answers, approvers,
events. A service is a `ChatDriver` (post, post a question, close it, its limits) and a
receive loop that calls `engine.message` and `engine.tap`; `defineBackend` ties them to a
config schema. Matrix has its own `Bot` instead, since it answers by reactions and handles
whole sync batches. A receive loop never loses a message silently: a webhook answers
non-2xx until the core took the event (`shared/http.ts`; it verifies the signature over
the raw bytes first), an acked stream acks after it, and a stream that repeats nothing
wraps the call in `untilTaken`. A webhook with several events handles a core refusal per
event, since the refusal answers 200 for the whole request.

An `ask` with a `ref` always has the same nonce, so when the service drops the repeat and
returns the first message, that message's buttons still match.

The chat connector's outgoing path (`connectors/chat/src/shared/outbox.ts`, shared by all
backends) keeps three invariants the `chat` action relies on. Per message part the order
is post, store the `ref`'s progress in the `refs` state key, emit `chat.sent`, so a
repeat with the same `ref` either finds the part or posts it again, and re-emits every
`chat.sent` it finds (the core drops the duplicates by `dedup_key`). Neither a failed
`refs` write nor a failed `chat.sent` fails an op whose message is out. `ask` stores the
question, its `ref` and its `chat.sent` inside the `pending` lock, so the poll loop's
`chat.reply` for that question comes after its `chat.sent`. Splitting (`split.ts`) is
pure and deterministic, so a resumed message posts the same parts; text with a
`parse_mode` is never split. Each `ref` stores `sentHash` of the message (the parts as
split and every field `chat.sent` carries, no text): a repeat with the same hash
resumes and re-emits, one with another hash returns the first result when that message
is complete and throws without `cause` when it is not, so parts of two texts never mix.
A malformed `refs` entry is dropped on load. A `429` on a part is retried in `deliver`
after its `retry_after`, within `RATE_LIMIT_ATTEMPTS` and `RATE_LIMIT_BUDGET_MS`, outside
the `pending` lock. Without a `ref`, any other failure after the first part is thrown
without `cause`, so it is not transient. Matrix measures text as its JSON string
(`jsonBytes`) against 65,536 bytes less a 4,352-byte margin for the envelope. Matrix transaction ids derive from the `ref`
and the event's slot (`p<i>` for parts, `r<i>` for reactions), which is what makes such
a send idempotent at the homeserver. `emit_sent` is opt-in because a connector event has
no parent: `sentEventWarnings` (`config/crosscheck.ts`) flags a wildcard trigger that
would loop on it.

### The chat connector's questions

`connectors/chat/src/shared/answers.ts` holds what the backends share about answering. `pending`
is the source of the open questions: `questions` lists those of a chat that are not
answered, oldest first, with the first `QUESTION_TEXT_CHARS` (500) of their text.
`answer` keeps these invariants, which the `chat` action's port relies on
([`chat-action.md`](chat-action.md#answering)):

- Telegram's `chat.message` carries `forwarded: true` for a forward (`forward_origin`, or
  `forward_date` before Bot API 7.0); Matrix marks no forward, so it is always `false`
  there.
- `checkAnswer` refuses, as a plain error (never transient) that changes nothing: a
  question unknown in the chat, answered, `tap_only`, a `from.id` that is null or not
  in `approvers`, an option not exactly equal to one of the options.
- The answer is written to the question as `answered {ref, choice, from,
  answer_message_id, at, emitted}` inside the `pending` lock, in the same write that
  closes the question to taps, before the `chat.reply` goes out. A tap that comes later
  gets "already answered", a text reply becomes a plain `chat.message`.
- `settle` emits the `chat.reply` of an `answered` entry whose `emitted` is false, under
  the tap's `dedup_key` (`replyDedupKey`: `chat:reply:<chat>:<question>`, or
  `chat:reply:question:<question_id>` for one asked in several chats) and with `ref` set to the op's,
  then sets `emitted`. A tap's, a reaction's and a typed reply's `chat.reply` carry
  `ref: null`. The core gives a `chat.reply` with a `chat` run's `ref` that run's origin
  ([`chat-action.md`](chat-action.md#answering)). `settle` runs on the op, on its repeat
  by `ref` and on the next tap, reaction or reply to the question, so a stop between the
  write and the event is finished by whichever comes first. A failed emit is transient.
- `confirmAnswer` posts the confirmation (`recordedFor`: "Recorded <name> (<handle>)'s
  answer: <choice>", the Telegram `@username` or `id <n>`, the Matrix user id, with
  control, line and bidirectional characters escaped by `escapeText`) and removes the
  buttons after the event and outside the lock, then sets `confirmed`. The repeat by
  `ref` and the next tap, reaction or reply post what a stop or a failure left out. On
  Matrix the transaction id derives from the `ref`; on Telegram a stop between the post
  and `confirmed` posts it twice. The keycap reactions stay on Matrix, as after a tap.
- A call whose `ref` an `answered` entry carries returns that first result and answers
  nothing more. `answered` entries stay in `pending` until `pending_limit` evicts them,
  and they go first (`evictionOrder`), so closed questions never push an open one out.
- `from` is believed. The `chat` action's port is the only caller that decides it from
  the chat. The tool is defined with `explicitGrant: true` (the SDK's
  `EXPLICIT_GRANT_META_KEY` on the listed tool), so an agent's grant of every op leaves
  it out ([`agent-action.md`](agent-action.md#connector-ops-as-tools-the-bridge)).

Each `connectors/<name>/` is an npm workspace package with its zod `config.ts`, a
`main.ts` on `runConnector`, for a connector with ops a `tools.ts` that returns its
`defineTool` list and a `tools.test.ts` that checks the listed names against the example
manifest's `ops`, unit tests against fake transports, development notes in
its `README.md`, and for chat, email, ftp and webhook a `test/smoke/` module for the rig
([`testing.md`](testing.md)). The user pages under `docs/connectors/` are the
configuration reference. Event `source` is always the manifest name, so a manifest
named `mail` emits with `source: mail`.

The fakes in `packages/core/test/fixtures/` (`fake-email.ts`, `fake-ftp.ts`,
`fake-chat.ts`, `fake-stag.ts`, `fake-mcp.ts`, `fake-plain.ts`, `fake-acp.ts`) keep the real ops' shapes,
so a tasks file tried against them runs unchanged against the real connectors.

## Invariants a change must keep

- A connector receives, at spawn, only the secrets its manifest names, in its
  environment; there is no secrets endpoint on the API.
- Only `acp` connectors may be sandboxed; everything else needs the socket.
- The manifest's `ops` is enforced before any call, for tasks and for agent bridges
  alike.
- An op error is retried only when the connector marked it transient. A bundled
  connector marks a failure only when the op did not take effect (could not connect,
  `429`, `503`, a temporary `4xx` of SMTP, FTP or POP3) or can run twice (a timeout, a
  broken connection or a `5xx` of a read), never a validation error. SMTP `send` is the
  documented exception: a broken connection is retried as mail servers do.
- A bundled connector is named by its launcher in manifests, bundled by
  `scripts/bundle.mjs`, and has a fake for the core's integration tests
  ([`howto/add-connector.md`](howto/add-connector.md)).
- Stdout of a `stdio` connector is the MCP channel; logging goes to stderr.
