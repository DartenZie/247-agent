# Architecture

What the daemon is, the loop it runs, the components that run it and the invariants
each one keeps. Open this before touching the dispatch loop, the run lifecycle,
durability, or when you need the module map. The reasons behind the choices are in
[`decisions.md`](decisions.md).

## Goals and non-goals

- Everything is a task in a config file: one trigger, one action, routing of the result.
  A workflow is added without code.
- Deterministic work never touches a model. Filtering, deduplication, routing, retries
  and publishing are code; a model runs only inside `llm`, `decide` and `agent`
  actions, each with a model, effort, turn and dollar budget.
- Connectors plug into the core through one interface, in any language.
- Durable and observable: every event and run is persisted before anything acts on it;
  a process crash or restart never loses an event and never re-runs a finished job. An
  OS crash or power loss can lose the last commits (see
  [Durability and recovery](#durability-and-recovery)).
- Not a workflow engine with a UI, and not multi-node: one server, one process, one
  SQLite file.

## The loop

```
Connector ──emits──▶ Event ──matches──▶ Trigger ──starts──▶ Run(Task) ──result──▶ Event(s)
   ▲                                                            │
   └──────────────── ops (MCP tool calls) ◀──────────────────────┘
```

An **event** is the only thing that flows. The record (`store/types.ts`, `EventRecord`)
is `seq` (the dispatch order, an autoincrement), `id`, `type`, `source`, `ts`,
`correlation_id`, `parent_id`, `dedup_key`, `depth`, `origin` and `payload`. Ids are ULID-style
(`ids.ts`): a prefix, 10 time characters and 16 random ones, `evt_…`, `run_…`, `cor_…`;
only `seq` orders events reliably.

- `correlation_id` threads one real-world happening through every run it causes:
  given, else inherited from the parent, else fresh (`bus/publish.ts`). An `emit` rule
  with `each` gives each item a fresh one ([`actions.md`](actions.md)).
- `dedup_key` makes delivery idempotent: `UNIQUE(dedup_key)` and `ON CONFLICT DO
  NOTHING` turn a repeat into `{status: 'duplicate'}`.
- `source` is `scheduler` (cron ticks), `manual` (`oa run`), `api` (the default of
  `POST /v1/events`), `core` (`budget.exceeded`, `llm.batch.ended`,
  `retention.workspace_kept`, `loop.detected`, `chat.refused`), a connector's or a poller's manifest name, or
  `task:<name>` for everything a task's runs publish.
- `depth` is the hop count through `parent_id`; roots are 0.
- `origin` is `chat:<task>` when the chain began in that `chat` task, else `null`; see
  [Chat origin and the veto](#chat-origin-and-the-veto).

A **task** matches events through its trigger (`bus/matcher.ts`): a cron task matches
`cron.tick` with its name in the payload, an event task matches its `type`
patterns and then its JMESPath `filter`, a manual task matches nothing. Every task
matches a `manual.run` naming it, filter and overlap aside. A task never matches an
event whose source is its own `task:<name>`, which is how `task.*.failed` listeners
cannot loop. Each matching event starts exactly one **run**; retries are attempts of
that run.

## Components

One process, `247-agent-core` (`main.ts` → `daemon.ts` → `core.ts`). Each component
reads its settings through a `configure()` seam so a reload applies them live
([`config.md`](config.md)).

| Component | Where | Responsibility | Invariant |
|---|---|---|---|
| Config loader | `config/` | Reads `agent.yaml`, the tasks files and the manifests, validates and cross-checks them, applies them all or nothing on SIGHUP or `POST /v1/reload` | An invalid file or a failed connector change on reload changes nothing, and no run starts while one applies; `db`, `socket`, `secrets` are fixed for the process |
| Scheduler | `scheduler/cron.ts`, `scheduler/schedule.ts` | One schedule timer per cron task and poller; croner computes the run times, and near a clock change `Schedule` scans the instants itself, so patterns whose hour field is `*` also run in the second pass of the repeated hour and others run once; each tick publishes `cron.tick` with `dedup_key: cron:<task>:<boundary>` | Each tick and each arming moves the cursor `cron:<task>` to that instant; at startup the boundaries between it and now publish one `cron.missed` and, with `missed: run_once`, one catch-up `cron.tick` for the last of them; a start drops the cursors of tasks no longer configured; a duplicate boundary is dropped by the key |
| Event store and bus | `store/events.ts`, `bus/publish.ts`, `bus/bus.ts` | Append-only `events`; publish validates the type (no wildcards) and the parent, assigns ids and depth, inserts in `BEGIN IMMEDIATE`, wakes the dispatcher | An event is committed before anything acts on it (durable across a process crash, not a power loss) |
| Dispatcher | `bus/dispatcher.ts` | Reads events past the `dispatch` cursor, ends waits, drops too-deep events and events of a chain past its run cap (publishing `loop.detected`), matches tasks, skips vetoed and paused ones (publishing `chat.refused` for a veto), inserts `queued` runs, advances the cursor, all in one transaction per batch | `UNIQUE(task, event_id)` makes a replay after a crash a no-op |
| Matcher | `bus/matcher.ts` | Trigger matching and the labelled event-type set for metrics | A throwing filter is a non-match (`trigger.filter_error`) |
| Executor | `executor/executor.ts` | Worker pool: global `workers` and per-task `concurrency`, per-attempt timeout, retries with backoff, secret resolution, the runner call, `emit` and `state_updates` in one transaction with the terminal status, wait suspend and resume, cancel, recovery at start, a sweep for `queued` runs it never received | A run's terminal status, its state updates and its emitted events commit together; a render failure after success fails the run and emits nothing; a store failure while they commit rolls them all back (`run.bookkeeping_failed`) and leaves the run `running` for recovery at the next start |
| Action runners | `actions/*.ts` | One file per kind; `core.ts` `defaultRunners` maps `kind` to runner | A runner reaches the world only through `ActionContext` ([`actions.md`](actions.md)) |
| State KV | `store/state.ts` | `state(namespace, key, value)` for tasks (`${state.<ns>.<key>}`, `state_updates`) and connectors (`/v1/state`) | Tasks see a snapshot taken at run start |
| LLM port and ledger | `llm/service.ts`, `store/ledger.ts` | Prices, budgets and ledgers every model call; the daily breaker | No model call outside the port ([`model-actions.md`](model-actions.md)) |
| Batch poller | `llm/batches.ts` | Settles Message Batches in flight and publishes `llm.batch.ended` | A batch is settled whatever the run did |
| API | `api/server.ts`, `api/routes.ts`, `api/conversations.ts` | `node:http` on the Unix socket, JSON in and out, `/metrics` as text | No authentication: the socket's mode (`0660`) and the daemon's uid are the boundary ([`security.md`](security.md)) |
| Metrics endpoint | `api/metrics-server.ts` | Optional `node:http` on TCP (`metrics.listen`), `GET`/`HEAD /metrics` only; `configure()` moves, opens or closes it on reload | Read-only and off by default; a bare port binds loopback ([`security.md`](security.md)) |
| Connector supervisor | `connectors/supervisor.ts`, `connectors/launchers/` | Spawns connectors through a launcher per transport, holds one MCP client per `stdio` connector and one ACP connection per agent, restarts with backoff, pings health, serves `oa connector restart` and reload | Connector secrets are rendered at spawn and nowhere else ([`connectors.md`](connectors.md)) |
| Retention | `retention.ts`, `store/retention.ts` | Deletes finished runs, ledger rows, conversation entries, dispatched events and workspaces past their durations | Active runs and anything they reference are never touched ([`store.md`](store.md)) |
| Metrics | `metrics.ts` | One registry; counters where things happen, gauges collected at scrape | Labels are bounded: task, connector, model, status, never an id |

## Dispatch

`Dispatcher.dispatchOnce()` runs one `BEGIN IMMEDIATE` transaction per batch of 100
events after the `dispatch` cursor:

1. Read the next batch of events.
2. For each event: time out every pending wait (with a valid type and filter) whose `expires_at` is at or before the
   event's `ts` (`endWait('timeout')`); end every other pending wait whose type
   pattern matches and whose filter is truthy (`endWait('matched', event)`), unless the
   veto keeps it armed (`refuse`); if `depth > limits.max_event_depth`
   (default 32) drop it (`drop('depth')`) and start no run; else
   match tasks; skip a task with `chat: false` when the event has an origin
   (`refuse`); skip a `chat` task on an event that must open no turn (`chatLoopReason`,
   `task.skipped_chat_loop`, see [Chat origin and the veto](#chat-origin-and-the-veto));
   skip a task the `confirm` of a chat task names on an event that chat task published
   from a turn (`chatConfirmReason`, `task.skipped_chat_confirm`, see
   [chat-action.md](chat-action.md#confirmation)); for a `cron.tick` with `overlap: skip`, skip while the task has a run
   in `queued`, `running` or `waiting` (`cron.skipped_overlap`); skip a task listed in
   `task_pauses` (`task.skipped_paused`), read once per batch; insert a `queued` run
   with `INSERT OR IGNORE` on `UNIQUE(task, event_id)`, unless the event's chain has
   started `limits.max_runs_per_chain` runs (default 1000), which drops the event
   (`drop('chain_runs')`) for every task left. A paused task still has its
   waits ended in the step before: a pause stops new runs, not runs in the chain.
3. Advance the cursor to the last `seq`. When the batch is short (or empty), the backlog
   is dispatched: expire the waits whose `expires_at` has passed on the clock
   (`endWait('timeout')`).
4. Commit, hand the new runs to the executor.

The pending waits are read and compiled once and kept in memory, indexed by exact type
and by `expires_at`, until a wait changes (`WaitStore.revision`, also moved by a
rolled-back transaction). An event is checked against the waits for its exact type and
the wildcard ones only, and the deadline check walks the waits by `expires_at`, so a
batch does not cost more as unrelated waits pile up. `wait.invalid` is logged once per
change of the waits, not per batch.

A wait's deadline is judged by when an event was stored, not when it is dispatched. A
reply stored before the deadline still ends the wait when dispatch lags behind it (a
crash between storing and dispatching it, a long backlog); the clock times a wait out
only once no stored event is left undispatched, so a wait whose type or filter no longer
compiles times out after the backlog is drained. Both `ts` and `expires_at` come from
the daemon clock; a backward clock step can still order a timeout before its reply.

`drain()` repeats until a batch is short, in one go: start-up recovery and a
`manual.run`, which is drained synchronously inside the API call, so `POST /v1/runs`
returns the queued run. Every inserted event calls `wake()`, which coalesces into one
`setImmediate` drain that dispatches one batch per macrotask and wakes again after a
full one, so API requests, cron ticks and finished runs are served between the batches
of a long backlog. A 1 s timer is the safety net, so a wait timeout is noticed within a
second.

An event that ends no wait and matches no task trigger is logged at info
(`event.unconsumed`), so a mistyped type leaves a trace at the default level.

`Dispatcher.explain(event)` (`bus/explain.ts` holds the types) answers
`GET /v1/events/{id}/tasks` and the `tasks` of `POST /v1/events`. It is pure: per task
it returns the run the event started, else `CompiledTask.explain` (the same verdict
`matches` uses: own source, type, filter, filter error), else the skip reason in the
order above (depth, chat veto, chat loop, pause, overlap, chain cap). The skip reasons are not stored; they are
worked out from the pause, the limits and the chain as they are now, so a pause lifted
since dispatch reads `overlap`, `chain_runs` or `unknown`. Before dispatch it also lists
the pending waits the event matches.

A drain that throws is logged (`dispatch.failed`), counted
(`oa_dispatch_failures_total`) and kept by `Dispatcher.health()` until the next drain
succeeds (`dispatch.recovered`); the events wait past the cursor meanwhile.

Depth guard: too-deep events still end waits (a resume is not a new hop) but start no
run. Depth grows only through `parent_id`: lifecycle and `emit` events are parented to
their trigger, `llm.batch.ended` to the run's trigger; `cron.tick`, `manual.run`,
`budget.exceeded`, `retention.workspace_kept`, `loop.detected`, poller and API events
without a parent are roots.

Chain cap: a chain is a root event and everything descended from it through
`parent_id`. `publishEvent` stores each event's `root_id` (the parent's root, or its own
id for a root), so the chain survives an `each` item's new correlation id, which is why
the cap counts chains and not correlations: a fan-out loop doubles per hop across new
correlations and would reach `2^32` runs before the depth guard. The count is
`EventStore.countChainRuns` (runs joined to their trigger events on `events_root`), read
once per chain per batch and counted up in memory as runs are inserted; it ends waits
like the depth guard does. Events stored before `root_id` existed count as their own
roots, and the count includes a legacy root's own runs.

`drop(event, reason, root)` counts `oa_events_dropped_total{reason}`, logs
`event.depth_exceeded` or `event.chain_runs_exceeded`, and publishes `loop.detected`
through the bus's own `publish` (so it is counted and wakes the dispatcher) inside the
batch transaction, with `dedup_key: loop:<root>`: one per chain whatever the reason or
the number of drops. A bounded in-memory set of roots reported in committed batches skips
the publish for the later drops of a storm (a rolled-back batch adds none, so its replay
publishes again), so `oa_events_published_total` gets one attempt per chain; after
a restart the dedup key still holds. It is a root with a new correlation, so a notifier on it is never
inside the chain it reports.

## Chat origin and the veto

`origin` (`bus/origin.ts`) records that a causal chain began in a `chat` task, so a task
can refuse everything chat caused however many hops later. The value is `chat:<task>`,
so a trigger filter `origin == 'chat:assistant'` selects the chains one chat task
started; the veto treats any non-null origin as chat.

- Only the core sets it. `publishEvent` takes `origin` from the input when given (a
  string sets it, `null` clears it) and otherwise inherits the parent's, beside
  `root_id`. `POST /v1/events` and the connector SDK have no such field (the strict
  `EmitBody` answers 400), and `POST /v1/runs` publishes a root. A caller that names a
  chat-origin event as `parent_id` continues that chain and inherits its origin.
- A run that a chat-origin event resumed. `endWait` records the origin of the first
  event with one that ended a wait of the run in `runs.wait_origin`, in the same
  transaction; the column outlives later waits, retries, restarts and cancellation and
  goes with the run. When the run's trigger has no origin, everything it publishes
  afterwards carries that one (`runOrigins(task, waitOrigin)`, used by `Executor.finish`
  and `finishCancelled`): chat that answered the run's question caused what it does
  next. A trigger's own origin wins.
- A `chat` run's events: what its `emit` rules publish carries `chat:<task>`. Its
  lifecycle events inherit the trigger's origin and never take the task's own or a
  resuming event's, since a turn routinely waits on `task.*` events of chains it
  started: a turn a person's message opened reports with no origin, an event turn with
  its event's.
- `runTaskManually(…, chain)` is the core's way to start a task on chat's behalf: the
  `manual.run` is a child of `chain.parent_id` with `chain.origin`. A known
  `chain.dedup_key` returns the first call's run before any other check, so a retry after
  a pause or a reload gets it. When the dispatcher starts no run, the reason it explains
  becomes the error: `TaskVetoedError` (`chat.refused` was published), `TaskPausedError`,
  or `ChainLimitError` for a parent's chain past `limits.max_event_depth` or
  `limits.max_runs_per_chain`. `POST /v1/runs` never passes a chain.
- The acting port (`bus/chat-control.ts`, `ctx.chatControl`) is the only caller of
  `runTaskManually(…, chain)` and the only way a run publishes outside its `emit` rules
  or cancels another run. Bound to one run of one `chat` task, it refuses unless the
  run's logged trigger is a person's `chat.message` its trigger takes, and checks the
  action's `tasks` and `events` (pinned and current definition both), the veto and the
  pause before the effect ([`chat-action.md`](chat-action.md#acting)). `cancel_run` asks
  `runVetoesChat` and records `setWaitOrigin(run, chat:<task>)` before `Executor.cancel`,
  so the `task.<name>.cancelled` it causes carries the origin.
- The answering port (`bus/chat-answer.ts`, `ctx.chatAnswer`) lets chat answer a question
  through the connector, whose `chat.reply` comes back as a root event. The core gives
  it the origin where it takes it in: `answerOrigin()` in `POST /v1/events` for a
  `chat.reply` whose `ref` is a `chat` run's dedup key, from that run's connector
  ([`chat-action.md`](chat-action.md#answering)).
- The chat loop guard. `chatLoopReason(store, config, task, event)` (`bus/chat-loop.ts`)
  keeps a `chat` task from starting on an event that has, among itself and its
  ancestors, a `chat.sent` (a post, an event turn's report included, would come back
  through any task on it), a chat task's outcome (`task.<chat>.succeeded|failed|cancelled`),
  or an event a chat run published in a run no person's message started (its parent is
  not a person's `chat.message`). The dispatcher skips the task with reason
  `chat_loop` (`task.skipped_chat_loop`, info), after the veto, so the run never exists
  and its lifecycle and `emit` rules cannot feed another; the runner asks again before
  an event turn. A `chat.message` is never refused by it. The walk is bounded by the
  event's depth, one lookup per ancestor.
- The veto. A task with `chat: false` starts no run from an event with an origin, a
  `manual.run` naming it included, and such an event does not end a wait of one of its
  runs, neither in the batch nor in `matchWaitAgainstBacklog`. Whether a run belongs to
  a vetoed task is `runVetoesChat(store, config, run)`: its task sets the veto in the
  current configuration or in the definition the run is pinned to (`runs.config`). A
  reload that adds the veto holds for runs in flight, one that removes it does not free
  a run pinned with it. A run already queued when a reload adds the veto still runs: the
  veto decides what an event starts or resumes when it is dispatched. A run that a chat
  chain started before the veto was added is not resumed by its own chain's events
  either, its `llm.batch.ended` included: it ends at its wait's timeout or with `oa runs
  cancel`.
- `refuse(event, task, run)` publishes one `chat.refused` per event and task
  (`dedup_key: chat.refused:<event>:<task>`) as a child of the refused event, so it
  carries the chain's origin and correlation, inside the batch or suspend transaction.
  When one event refuses a task more than once (its trigger and waits of several runs),
  the payload's `run_id` names the first. Every skip is logged (`task.skipped_chat_veto`,
  `wait.skipped_chat_veto`) and counted (`oa_events_vetoed_total{task,kind}`) once: a
  batch's skips after it commits, so a rolled-back batch's replay reports them once, and
  a bounded set of reported `event:task:run` keys skips a committed replay and a second
  backlog check. A `chat.refused` is never answered with another, so a vetoed task that
  listens for it is skipped without a new event and cannot loop; the refusals of a chain
  are bounded by its events times its vetoed tasks.
- The limit: origin follows `parent_id` only ([`security.md`](security.md)).

## Waits

A runner parks a run with `ctx.suspend(spec, resume)` (`executor.ts`): in one
transaction a `waits` row is written (`type` pattern, rendered `filter`, `expires_at`,
`on_timeout`, the runner's private `resume` JSON) and the run goes `waiting`; then
events already dispatched since the run's trigger are checked (`seq > trigger.seq`
and `≤` the cursor), so a reply that raced the asking step is not lost. The check reads
only events of the wait's type through the `events(type, seq)` index (a pattern by its
literal prefix), so an old trigger costs no scan of the events of other types; only a
pattern that starts with `*` reads the whole range. The worker
slot is freed and no timer runs. The dispatcher ends the wait (`waits.resolve` sets
`outcome` and `event_id` once), sets the run `queued` and hands it back; the runner
restarts with `ctx.resume = {resume, outcome, event?}` on the same attempt. The row is
deleted when the run finishes. A wait outlives restarts because it is a row.

## Runs, attempts, retries

A run's first attempt pins the task definition it starts with to `runs.config`; every
later attempt and every resume after a wait runs under that copy, also after a restart,
so a reload changes only runs not yet started and a saved step index always matches the
steps it was saved for. A run whose task a reload removed fails: as no longer
configured when it next runs, or as interrupted when a restart comes first. The pin is cleared when the run finishes.

Statuses: `queued` → `running` → (`waiting` → `queued` → `running`)* → `succeeded`,
`failed` or `cancelled`; any of the three active statuses can go straight to
`cancelled`. `attempt` is 0 while queued; the first attempt is 1; a resume after a wait
keeps the attempt; a retry increments it. `started_at` is the first attempt's start and
stays through retries, resumes and recovery, so `finished_at − started_at` covers them all;
a run that succeeds has `error` cleared, whatever an earlier attempt failed with (#88).

Retry policy is `task.retry ?? defaults.retry` (`attempts` 1, `exponential`, `base`
30s, `max` 1h): a task's `retry` replaces `defaults.retry` whole, and the fields it
omits take the `Retry` schema defaults in `config/schema.ts`, never `defaults.retry`'s
values. A failed attempt retries when the error is retryable, `attempt <
attempts` and the executor is not stopping; the delay is `base` for `fixed` and
`min(base × 2^(attempt−1), max)` for `exponential`. Between attempts the run stays
`running` with the attempt's error and keeps its task's `concurrency`, but gives up its
worker; when the delay is over it waits for a free worker ahead of queued runs; `task.<name>.failed` is published once, after the
last attempt, with `{run_id, task, error, attempt}`. Retryability is a flag on the
error (`actions/types.ts`, `NonRetryableError`, `isRetryable`); the inventory per
runner is in [`actions.md`](actions.md).

The per-attempt timeout (`task.timeout ?? defaults.timeout`, 15m) aborts the attempt's
signal; a `waiting` run holds no timer. The pool is `workers` (4) globally and
`concurrency` (1) per task; the dispatcher always queues, the executor enforces both.

## Cancel and pause

`Executor.cancel(id)` (`POST /v1/runs/{id}/cancel`) ends an active run as `cancelled`
through `finishCancelled`: in one transaction the `waits` row, progress and pinned config
go, the status is `cancelled` with `finished_at` and `error: cancelled on request`, and
`task.<name>.cancelled` is published with `{run_id, task, previous_status, attempt}`. No
`emit` rule and no `state_updates` apply. What it does first depends on where the run is:

- Not in `inFlight` (queued in the pool or not yet handed over, `waiting`, or left
  `running` by a stop): removed from `pending` and `known`, then finished at once.
- In `inFlight`: the slot's `stop` controller is aborted with `RunCancelledError`, the
  reason that tells it from `RunStoppedError`. `perform` returns `cancelled` for a runner
  that throws after it; a retry backoff's `sleep` or `workerFor` rejects and the run is
  finished there; a runner that parks in a wait after the abort has the wait it armed
  removed. A runner that returns a result despite the abort finishes as it finished.
  `cancel` awaits the slot's `settled` promise for up to 5 s; the API answers 202 with
  the run still `running` when the runner has not settled by then.

A cancelled run is terminal, so `hasActive` no longer counts it and the next cron tick of
an `overlap: skip` task starts a run. Recovery never sees it.

A pause (`bus/pause.ts`) is a `task_pauses` row. The dispatcher starts no run of a paused
task from any event, and `runTaskManually` throws `TaskPausedError` (409) before it
publishes `manual.run`, so a refused `oa run` leaves no event behind. The same holds for
`InvalidParamsError` (400): a manual trigger's `params` (`config/params.ts`) are checked
and their defaults filled in before the event is published. The check lives on this path
only: a `manual.run` published through `POST /v1/events` starts the task unchecked, like
any other trusted publisher's event. Events skipped while
paused are not replayed on resume: the cursor has moved past them. Runs already queued,
running or waiting are untouched; `oa runs cancel` ends them.

## Durability and recovery

Events and runs are committed before they are acted on; dispatch is at-least-once,
and `dedup_key` plus `UNIQUE(task, event_id)` make it effectively once.

The guarantee covers a process crash or restart, not an OS crash or power loss. The
database runs in WAL mode with `synchronous = NORMAL` (`store/db.ts`): a commit is in
the WAL when it returns, but the WAL is fsynced only at a checkpoint, so the most recent
commits can roll back after the OS goes down. `POST /v1/events` answers 201 after the
commit, not after an fsync. A cursor kept in the same database (an email task's
`last_uid`, the Matrix backend's `since`) rolls back with its events, so a pull source
is read again. An acknowledgement already sent upstream is not undone, so that event
is lost. A finished run can also roll back to `running` or `queued` and run again at
start. The guarantee is fixed by `store/db.ts`; `synchronous = FULL` would buy it with
one fsync per commit. The effect per source is stated once, in
[How it works](../concepts/how-it-works.md#what-survives-and-what-does-not); keep that
page in step with `store/db.ts`.

On `core.start()` (`core.ts`: `supervisor.start()`, not awaited, then `executor.start()`
before the backlog drain):

1. Every `running` run whose task is still configured and whose `attempt <
   retry.attempts` (of its pinned definition) is re-enqueued (`run.recovered`) and runs as the next attempt;
   otherwise it is failed with `interrupted: the daemon restarted while the run was in
   progress`, which publishes `task.<name>.failed`.
2. Every `waiting` run without a `waits` row is failed; one whose wait already resolved
   is set `queued` and enqueued; the rest keep waiting.
3. Every `queued` run is enqueued.

When the store fails to commit a run's finish during these steps, the run keeps its
status for the next start (`run.bookkeeping_failed`) and `start()` goes on.

These runs, the backlog's and the missed cron runs start within milliseconds, while the
connectors are still starting. Every connector is `starting` before `executor.start()`,
and an op or agent session on a connector that is starting waits for it
([`connectors.md`](connectors.md), waiting for a start), so a run resumed at a start does
not fail with `ConnectorDownError` before its connector is up.

Step 3 also runs every 10 s while the executor is started (#104): the sweep enqueues the
oldest 1000 `queued` runs that the executor does not hold, and logs `run.adopted` for
each (`oa_runs_adopted_total`). The hand-off from the dispatcher happens after its
commit, so it can miss a run: for example, a run committed while the executor was not
subscribed, or a run that a store failure left `queued` before its first status change.
Without the sweep, that run waits until the next start. Runs the executor already holds
count toward the 1000, so behind a longer backlog a newer missed run waits until the
backlog drains below it. A run whose start fails in the store every time is adopted and
fails again on every sweep. The sweep stops with `executor.stop()`. A sweep that fails
to read the store logs `executor.adopt_failed`, and the next sweep tries again.

A stop begins at the signal: `main.ts` calls `daemon.stop()` from its signal listener,
and `daemon.stop()` calls `core.beginStop()` before it awaits anything (#348). That stops
the scheduler and the dispatcher, calls `supervisor.beginStop()` (nothing is respawned,
[`connectors.md`](connectors.md)) and `executor.beginStop()`: the executor stops taking
runs (`pump` is a no-op, the `onQueued` subscription is dropped, pending runs are
forgotten and stay `queued`) and abandons runs in a retry backoff at once.
`executor.stop()` begins the same way, then waits up to `shutdown.grace`
(`executor.draining`) for the runs in flight to settle, and aborts the rest with
`RunStoppedError`. An aborted attempt is given back: the run stays `running` with
`attempt − 1`, its attempt row ends `interrupted` and `run.abandoned` is logged, so
step 1 above reruns that attempt instead of failing the run as interrupted (#39); a
resumed attempt resumes again because its resolved `waits` row is kept. When that attempt
calls a connector or opens an agent session, it waits there for the connector's start
(above), which the next start has begun before it reruns the attempt.

The stop signal can reach the daemon's children too: systemd's default
`KillMode=control-group` sends it to every process of the unit at once. So, while the
executor is stopping, an attempt that fails with an error carrying `processLost`
(`actions/types.ts`, looked up along `cause`) is given back exactly like an aborted one,
whatever `retry.attempts` is, and `run.abandoned` gets a `reason`. The mark says that a
process the action depended on went away under it: a `shell` child (a step, an agent
`post` gate) ended by SIGTERM or SIGINT, the signals that stop the daemon
(`ShellError.signal`), a connector that exited under an op (`ConnectorNoAnswerError` from
a closed connection) or was not running (`ConnectorDownError`), an agent program whose
connection closed (`AgentGoneError`, `connectors/acp.ts`). A `shell` child ended by any
other signal (SIGKILL from the OOM killer, SIGSEGV) died of its own cause and fails as
outside a stop. A connector's exit counts whatever its code, since a third-party MCP
server may trap SIGTERM and exit with its own. The walk along `cause` stops at an error
that is not retryable (`isRetryable`) and carries no mark itself: a deliberate "never
retry", such as an agent run whose retry could not be budgeted (`actions/agent.ts`), wins
over the lost process under it, since a given-back attempt is retried. The daemon's own
kills go through `ctx.signal`, which the executor checks first. Every other failure in the
window is an answer and keeps its outcome: a non-zero exit, an op that timed out or
returned `isError`, a model error. Giving back an op the connector may have done is the
trade the abort above already makes for an op cut off mid-call. `executor.stop()` then
logs one `executor.children_killed` warning per stop with the count and a `hint`
(`KILL_MODE_HINT`) that says what was seen and names `KillMode=mixed` as the thing to
check, without asserting that the unit lacks it: a connector can also exit on its own
during a stop. The signal listener marks the stop
synchronously, and a child's death reaches the executor only after its pipes have
closed, a turn or more of the event loop after Node sees the exit; a failure that
reaches the executor before the daemon's own signal is handled still fails as any other.

Any other failure during the window, with attempts left, keeps the run `running` with
its error and the attempt spent, for step 1 to retry; with none left the run fails. A
run that parks in a wait during the window and is matched at once stays `queued` for the
next start instead of being re-enqueued, so `idle()` can resolve. The crash path in
`main.ts` (an uncaught exception or unhandled rejection, `daemon.crashed`) stops with
`{ grace: false }`: it aborts the runs in flight at once, and their attempts are given
back as on any stop, unless the stop outlasts `CRASH_STOP_DEADLINE_MS` (10 s) and the
process exits with those runs still `running`. Only a process that ends without its stop
settling (that deadline, `daemon.stop_timeout` below, a second stop signal, SIGKILL, the
OOM killer, a power loss) leaves the attempt counted, for step 1 above to retry or fail.
`main.ts` exits 1 (`daemon.stop_timeout`) when a stop outlasts the grace window by 10 s; the unit's `TimeoutStopSec=90` is the outer
bound. The drain relies on the unit's `KillMode=mixed` (`packaging/247-agent.service`):
systemd signals the daemon alone and kills what is left of the unit once the daemon has
exited. A unit without it (systemd's default `control-group`, as in a hand-made copy)
signals every process at once; the daemon then gives back the runs whose processes died,
as above, logs `executor.children_killed` once, and `scripts/check-service.sh` warns
about the unit after an install or upgrade. An `agent` run recovered this way starts in a fresh workspace.

`main.ts` keeps its `SIGTERM` and `SIGINT` listeners for the life of the process, so
one signal drains whatever the order in which listeners were added. `signal-exit`
(`process-group.ts`, and execa while it runs a non-detached child) re-raises a signal
when it finds itself the only listener left, after its exit hook has SIGKILLed every
connector group: a one-shot listener added before it, as when a reload spawns the first
connector, would leave it alone at the first signal and end the daemon mid-stop. A
second stop signal logs `daemon.stop_forced` and exits with 128 plus the signal's
number; the exit hook still kills the connector groups, and runs in flight are left
`running` with their attempts counted, as after a process killed outright.

## Health and liveness

`GET /v1/health` (`health.ts`) reports the worst of three checks. The dispatcher check
reads `Dispatcher.health()`; the database check commits one row (`Store.probeWrite`, the
`health` cursor) so a read-only file, a full disk or a stuck lock shows; the connectors
check reads the supervisor's states, with pollers and `external` connectors as up and
`starting` as neither. `failing` answers 503, `degraded` and `ok` 200; `oa health` exits 0
only on `ok`.

Liveness belongs to systemd. `main.ts` sends `READY=1` after `startDaemon` resolves (config
loaded, store open, socket bound), then `WATCHDOG=1` from a timer every third of
`WATCHDOG_USEC`, so a blocked event loop misses the deadline and systemd restarts the
process. A failing health check does not stop the pings: a restart does not mend a full
disk. `systemd.ts` removes `NOTIFY_SOCKET` and the watchdog variables from the process
environment before anything is spawned, so a child does not notify by accident. It does
not stop one on purpose: under `NotifyAccess=all` any process in the unit's cgroup may
write to `/run/systemd/notify` ([`security.md`](security.md#systemd-notifications),
[`packaging.md`](packaging.md) has the unit side).

## Module map

```
packages/core/src/
  main.ts            the 247-agent-core binary: flags, OA_HOME, signals (SIGHUP reload, SIGTERM/SIGINT stop), systemd notifications
  dependency-console.ts  what a dependency prints through console, as dependency.console log lines; installed by main.ts only (security.md)
  reload-signal.ts   SIGHUP from the start of main: deferred during startup, replayed once the daemon is up
  systemd.ts         sd_notify through systemd-notify: READY, WATCHDOG, STOPPING
  health.ts          the checks behind GET /v1/health and oa health
  daemon.ts          agent.yaml → secrets backend → manifests → core → API; reload with FIXED_KEYS
  core.ts            wires everything, defaultRunners, start/stop/reload, scrape-time gauges
  config/            zod schemas (agent.ts, schema.ts, connector.ts, retention.ts), load.ts, validators.ts, crosscheck.ts, check.ts, lint.ts, walk.ts
  store/             better-sqlite3: db.ts, migrations.ts, events, runs, waits, state, ledger, transcripts, attempts, batches, cursors, conversations, retention.ts (the SQL)
  bus/               publish.ts, matcher.ts, dispatcher.ts, manual.ts, bus.ts
  scheduler/         cron.ts (schedule timers → cron.tick), schedule.ts (run times, DST)
  executor/          executor.ts: the worker pool and run lifecycle
  actions/           one runner per kind, agent-*.ts helpers, sandbox.ts, sandbox-net.ts, types.ts (ActionContext, the ports)
  llm/               service.ts (the ctx.llm port), config.ts, pricing.ts, models.ts, batches.ts, errors.ts, one adapter per provider type
  connectors/        supervisor.ts, chat-group.ts, launchers/ (stdio, socket, acp, process), acp.ts, acp-types.ts, mcp-bridge.ts, net-proxy.ts, poller.ts, host.ts, socket-transport.ts, stdio-transport.ts, child-env.ts, up.ts
  secrets/           env, file, systemd-credentials
  skills/            the ctx.skills port: SKILL.md parsing, skills.ts, and read.ts (files read on real paths, by identity)
  api/               routes.ts (transport-free handlers), server.ts, metrics-server.ts, client.ts, socket-path.ts
  expr/              glob.ts (type patterns), jmespath.ts, template.ts
  dry-run.ts         oa dry-run: one task offline with stubbed steps, no store (actions.md)
  metrics.ts, retention.ts, log.ts, ids.ts, clock.ts, home.ts, version.ts, host-main.ts, process-group.ts
  errors.ts          errorMessage(err), the one helper for a thrown value's message (core and oa)
```

Ports between the parts, all on `ActionContext` (`actions/types.ts`):

- `ctx.llm` (`LlmPort`, `llm/types.ts`): `call`, `decide`, `converse`, `checkBudget`,
  `record`, `submitBatch`, `batchResult`, and the current `defaults`, `decideDefaults`
  and `chatDefaults`. The only way to a model.
- `ctx.agents` (`AgentClients`): `open` an ACP session on an `acp` connector;
  implemented by the supervisor.
- `ctx.connectors` (`ConnectorClients`): `call(connector, op, args)` through the
  supervisor's MCP client, with the manifest's `ops` applied.
- `ctx.suspend`, `ctx.resume`: the wait seam between a runner and the executor.
- `ctx.saveProgress`, `ctx.progress`: how far an attempt got, kept on the run so the
  next attempt skips finished work (a sequence's finished steps, a chat turn's frame and
  sent refs).
- `ctx.attempts`: the run's `retry.attempts`, so a runner knows its last attempt (the
  `chat` runner posts its failure message then).
- `ctx.render`, `ctx.renderText`, `ctx.scope`, `ctx.state`, `ctx.secrets`: templating
  over `{event, result, state, secrets, env, run, item, steps}`.
- `ctx.transcripts`: where an agent run writes its transcript.
- `ctx.conversations` (`ConversationsPort`, `store/conversations.ts`): the conversations
  of the `chat` action, bound to the run: take a conversation's hold, read its chat events,
  append entries, search them ([`store.md`](store.md)).
- `ctx.skills` (`SkillsPort`, `skills/skills.ts`): the skills of a `chat` action: their
  index, a skill's instructions and files, every file checked on the descriptor opened
  ([`chat-action.md`](chat-action.md#skills)).
- `ctx.output`: where a runner hands what its child processes printed; the executor
  keeps a capped, secret-redacted tail per attempt in `run_attempts`.

The store is reached only by the executor, the dispatcher, the LLM service, retention
and the API; runners never touch it. Everything is in-process and single-node on
purpose: the dispatch loop is the one seam to replace if a queue is ever needed.
