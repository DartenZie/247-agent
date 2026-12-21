# Events and log lines

Every event the daemon publishes by itself, the shape every event shares, how triggers
match, and the log lines worth searching for.

## The event record

```json
{ "seq": 1041, "id": "evt_01J8Z3ABCDEFGHJKMNPQRSTVWX", "type": "email.received",
  "source": "email", "ts": "2026-10-04T08:00:00.000Z",
  "correlation_id": "cor_01J8Z3…", "parent_id": "evt_01J8Z2…",
  "dedup_key": "email:<id@example.com>", "depth": 1, "origin": null,
  "payload": { "from": "editor@example.com", "subject": "Spring event" } }
```

| Field | Meaning |
|---|---|
| `seq` | the order events were stored in; the dispatcher and `GET /v1/events?after=` use it |
| `id` | `evt_` and 26 characters: a millisecond timestamp and random bits; sortable by time at millisecond resolution |
| `type` | dot-separated lower-case segments |
| `source` | who published it (below) |
| `ts` | when it was stored |
| `correlation_id` | `cor_…`; shared by every event and run that stem from one happening; inherited from the parent when there is one, else new; new for each item of an `emit … each` rule |
| `parent_id` | the event this one was caused by, or `null` |
| `dedup_key` | the idempotency key, or `null`; a second event with the same key is dropped |
| `depth` | hops from the root of the causal chain: the parent's depth + 1, or 0 |
| `origin` | `chat:<task>` when the causal chain began in that `chat` task, else `null`. Inherited from the parent; only the daemon sets it |
| `payload` | the data, or `null` |

Run ids look the same with `run_`. Ids are unique; `seq` is the order.

## Sources

| `source` | Who |
|---|---|
| the connector's name | a connector's `emitEvent` |
| the poller's name | a built-in poller |
| `scheduler` | cron ticks |
| `manual` | `oa run`, `POST /v1/runs`, and a chat assistant's `run_task` |
| `api` | `POST /v1/events` without a `source` |
| `core` | `budget.exceeded`, `llm.batch.ended`, `retention.workspace_kept`, `loop.detected` and `chat.refused` |
| `task:<name>` | the lifecycle and `emit` events of that task's runs, and what a `chat` task's `emit_event` publishes |

A task never matches an event whose source is its own `task:<name>`, which is what keeps
a task that reports failures from looping on its own failure.

## Events the daemon publishes

| Type | Source | Dedup key | Parent | Payload |
|---|---|---|---|---|
| `cron.tick` | `scheduler` | `cron:<task>:<scheduled_at>` | none | `{ task, scheduled_at }`; a catch-up tick adds `catch_up: true` |
| `cron.missed` | `scheduler` | `cron.missed:<task>:<first_missed>` | none | `{ task, missed, first_missed, last_missed, run }` |
| `manual.run` | `manual` | none; from `run_task`, `chat:<run_id>:<tool call id>` | none; from `run_task`, the person's `chat.message`, whose origin it carries (`chat:<task>`) | `{ task, event: { type, payload } }` |
| an `emit_event` of a chat task | `task:<name>` | `chat:<run_id>:<tool call id>` | the person's `chat.message` | the payload the tool was given |
| `task.<name>.succeeded` | `task:<name>` | none | the run's trigger event | `{ run_id, task, result }` |
| `task.<name>.failed` | `task:<name>` | none | the run's trigger event | `{ run_id, task, error, attempt }` |
| `task.<name>.cancelled` | `task:<name>` | none | the run's trigger event | `{ run_id, task, previous_status, attempt }` |
| your `emit` rules | `task:<name>` | the rule's `dedup_key`, rendered | the run's trigger event | the rule's `payload`, rendered |
| `budget.exceeded` | `core` | `budget:daily:<YYYY-MM-DD>` | none | `{ scope: "daily", day, limit_usd, spent_usd, task, run_id }` |
| `llm.batch.ended` | `core` | `llm.batch:<batch_id>` | the run's trigger event | see below |
| `retention.workspace_kept` | `core` | `retention.workspace_kept:<run_id>` | none | `{ run_id, task, path, reason, commits }` |
| `loop.detected` | `core` | `loop:<root_event_id>` | none | `{ reason, limit, root_event_id, correlation_id, event_id, event_type, depth }` |
| `chat.refused` | `core` | `chat.refused:<event_id>:<task>` | the refused event | `{ task, event_id, event_type, origin, run_id }` |
| a poller's `event` | the poller's name | `<poller>:<item key>` | none | the item |

Examples:

```json
{ "type": "cron.tick", "source": "scheduler", "dedup_key": "cron:fetch_email:2026-10-04T08:02:00.000Z",
  "payload": { "task": "fetch_email", "scheduled_at": "2026-10-04T08:02:00.000Z" } }
```

`scheduled_at` is the tick's boundary: a minute for a five-field schedule, a second for
six or seven fields. Ticks missed while the daemon was down are not published one by one.
At startup, each cron task with at least one missed tick publishes one `cron.missed`
event:

```json
{ "type": "cron.missed", "source": "scheduler", "dedup_key": "cron.missed:backup:2026-10-04T03:00:00.000Z",
  "payload": { "task": "backup", "missed": 2, "first_missed": "2026-10-04T03:00:00.000Z",
               "last_missed": "2026-10-05T03:00:00.000Z", "run": true } }
```

`missed` counts the ticks, at most 1000. `last_missed` is always the latest missed tick.
`run` is `true` when the task has `missed: run_once`. Such a task then gets one
`cron.tick` for `last_missed`, with `catch_up: true` in its payload.

```json
{ "type": "manual.run", "source": "manual",
  "payload": { "task": "classify_email", "event": { "type": "email.received", "payload": { "from": "…" } } } }
```

A `manual.run` from a chat assistant's `run_task` also has `origin: chat:<task>`, so a
task with `chat: false` never starts from it ([`chat`](../tasks/chat.md#starting-things-from-chat)).
For a task in the action's `confirm`, it is published only after a person tapped **Start**
on the question `run_task` posted; that question's `chat.sent` and its `chat.reply`
carry the correlation id `chat_confirm_<hash>`
([Confirming with a tap](../tasks/chat.md#confirming-with-a-tap)).
The action of the started run sees `payload.event` as its trigger event, under the
`manual.run` event's id and correlation id. The type defaults to `manual.input` and the
payload to `null`. For a manual task that declares
[`params`](../tasks/triggers.md#declare-the-params-a-manual-task-needs), the trigger event
always has a payload: the checked params with their defaults filled in.

```json
{ "type": "task.classify_email.succeeded", "source": "task:classify_email",
  "payload": { "run_id": "run_01J8Z3…", "task": "classify_email", "result": { "kind": "general_change", "summary": "…" } } }
```

```json
{ "type": "task.publish_site.failed", "source": "task:publish_site",
  "payload": { "run_id": "run_01J8Z3…", "task": "publish_site", "error": "exit code 1: lftp: Login failed", "attempt": 3 } }
```

The failed event is published once, after the last attempt; `attempt` is that attempt's
number. Your own `emit` events are written in the same transaction as the succeeded
event, after it.

```json
{ "type": "budget.exceeded", "source": "core", "dedup_key": "budget:daily:2026-10-04",
  "payload": { "scope": "daily", "day": "2026-10-04", "limit_usd": 10, "spent_usd": 10.02,
               "task": "classify_email", "run_id": "run_01J8Z3…" } }
```

Published once per UTC day, by the call that crossed the cap or by the first call
refused after it. Route it to the task that tells you.

```json
{ "type": "llm.batch.ended", "source": "core", "dedup_key": "llm.batch:msgbatch_01…",
  "payload": { "batch_id": "msgbatch_01…", "run_id": "run_01J8Z3…", "task": "nightly_digest",
               "provider": "anthropic", "model": "claude-haiku-4-5", "status": "succeeded",
               "stop_reason": "end", "output": { "summary": "…" }, "usage": { "input": 812, "output": 90, "cache_read": 0, "cache_write": 0 },
               "usd": 0.00054, "priced_by": "table", "ledger_id": 78 } }
```

`status` is `succeeded`, `errored`, `expired` or `canceled`. A succeeded batch carries
`stop_reason` (`end`, `max_tokens`, `context_window`, `refusal`, `other`), `output` or `text`, `usage`,
`usd`, `priced_by` and `ledger_id`; a failed one carries `error` and `retryable`. The
event resumes the waiting run, and any other task may trigger on it.

```json
{ "type": "retention.workspace_kept", "source": "core", "dedup_key": "retention.workspace_kept:run_01J8Z3…",
  "payload": { "run_id": "run_01J8Z3…", "task": "update_event_list",
               "path": "/var/lib/247-agent/work/run_01J8Z3…", "reason": "unpushed", "commits": 1 } }
```

A retention pass publishes it when it keeps an agent worktree past `retention.workspaces`
because its branch holds commits that are not pushed yet (`reason: unpushed`, with
`commits`) or because git could not count them (`reason: unknown`, without `commits`).
`task` is the task of the run that made the worktree, or `null` when that run is already
deleted. The event is published once per worktree, not on every pass. When
`retention.events` deletes the event, the next pass publishes it again. To let retention
remove the worktree, push the commits or reset the branch.

## Type patterns

A type is 1 to 8 segments of `[a-z0-9_-]` joined by dots. In a trigger's `type`, a
`wait` (`for.type`) and `oa events tail --type`, a segment may be `*`,
which matches exactly one segment: `task.*.failed` matches `task.notify.failed`, not
`task.a.b.failed` or `task.failed`. There is no `**` and no partial wildcard such as
`task.fail*`. Where a concrete type is published (`emit`, a manifest's `emits`, a
poller's `event`, `POST /v1/events`) wildcards are refused.

## How an event starts a run

For every stored event, in order, the dispatcher:

1. ends every `wait` whose type pattern matches and whose filter is true for the event,
   unless the run's task has `chat: false` and the event has an `origin`;
2. drops the event if its `depth` is above `limits.max_event_depth` (default 32), with
   an `event.depth_exceeded` warning; such an event still ended waits but starts no run;
3. for every task: skips it if the event's source is the task's own `task:<name>`;
   matches a `manual.run` whose `payload.task` is the task, whatever its trigger kind
   and without the filter; matches a `cron.tick` whose `payload.task` is the task,
   unless a run of the task is queued, running or waiting and `overlap` is `skip`;
   matches an event trigger when a pattern matches and the filter is true (a filter
   that throws is logged as `trigger.filter_error` and does not match); skips a matched
   task that has `chat: false` when the event has an `origin`;
4. creates one run per matched task, unless the event's causal chain has already
   started `limits.max_runs_per_chain` runs (default 1000): then the event starts no
   more runs and is dropped with an `event.chain_runs_exceeded` warning. A run per task
   and event is unique, so a replay after a crash creates nothing twice.

A causal chain is the root event and every event descended from it through `parent_id`,
including each item of an `emit … each` rule, which gets a new correlation id but keeps
its parent. The first time the dispatcher drops an event of a chain, for depth or for
the run cap, it publishes `loop.detected`, once per chain:

```json
{ "type": "loop.detected", "source": "core", "dedup_key": "loop:evt_01J8Z2…",
  "payload": { "reason": "chain_runs", "limit": 1000, "root_event_id": "evt_01J8Z2…",
    "correlation_id": "cor_01J8Z3…", "event_id": "evt_01J8Z4…", "event_type": "x.ping", "depth": 7 } }
```

`reason` is `depth` or `chain_runs`, and `limit` is the setting that was reached.
`loop.detected` has no parent and a new correlation id, so a task that triggers on it
starts a chain of its own and is never dropped with the loop it reports.

### When chat cannot start a task

An event whose causal chain began in a `chat` task carries `origin: chat:<task>`, and
so does every event descended from it. A run that such an event resumed from a `wait`
publishes its `emit` and lifecycle events with that origin too, even when its trigger
had none. A task with `chat: false` starts no run from
such an event, however many hops later it arrives, and such an event does not end a
`wait` of one of its runs. Each time this happens the daemon publishes one
`chat.refused` per event and task, as a child of the refused event:

```json
{ "type": "chat.refused", "source": "core", "parent_id": "evt_01J8Z4…",
  "origin": "chat:assistant", "dedup_key": "chat.refused:evt_01J8Z4…:deploy",
  "payload": { "task": "deploy", "event_id": "evt_01J8Z4…", "event_type": "site.deploy_requested",
    "origin": "chat:assistant", "run_id": null } }
```

`run_id` names the waiting run for a wait the event did not end, and is `null` for a
run that was not started; when one event is refused by a task more than once, it names
the first, and the log has a line for each. `oa events show <id>` lists the task as
`skipped  chat veto`. The same event published with `oa emit` or the API has no origin
and starts the task, unless you pass a chat-origin event as its parent (`--parent`,
`parent_id`): the new event continues that chain and carries its origin.

What carries no origin, and the limits of the veto, are in
[Security](../concepts/security.md#what-chat-can-start).

A truthy filter result is anything but `null`, `false`, an empty string, an empty list
and an empty object; `0` counts as true.

## Log lines

The daemon writes one JSON object per line to stdout (journald under systemd):

```json
{ "ts": "2026-10-04T08:02:00.120Z", "level": "info", "msg": "run.succeeded",
  "run_id": "run_01J8Z3…", "task": "fetch_email", "correlation_id": "cor_01J8Z3…", "emitted": 2, "state_updates": 1 }
```

`msg` is the event name. Every line about a run carries `run_id`, `task` and
`correlation_id`; connector lines carry `connector`. Levels are `debug`, `info`, `warn`
and `error`; `log.level` in `agent.yaml` or `--log-level` sets the threshold.

```sh
journalctl -u 247-agent -o cat | jq 'select(.run_id == "run_01J8Z3…")'
journalctl -u 247-agent -o cat | jq 'select(.msg == "sandbox.net_denied")'
```

The names worth searching for:

| Name | Level | Meaning |
|---|---|---|
| `run.queued` | info | a run was created (`event_id`, `event_type`) |
| `run.started`, `run.resumed` | info | an attempt started, or continued after a wait (`attempt`) |
| `run.succeeded` | info | terminal success (`emitted`, `state_updates`) |
| `run.failed` | error | terminal failure (`error`, `attempt`) |
| `run.retry` | warn | an attempt failed and a retry is scheduled (`attempt`, `attempts`, `delay_ms`, `error`) |
| `run.waiting` | info | the run parked on a wait (`wait_type`, `expires_at`) |
| `run.cancelled` | warn | `oa runs cancel` ended the run (`previous_status`: `queued`, `running` or `waiting`; `attempt`) |
| `run.recovered`, `run.abandoned` | warn | a run re-queued after a restart; a run left `running` by a stop, to run again on the next start (`attempt`). `reason` is set when what the run depended on ended during the stop, not by the daemon's hand: `shell child killed by SIGTERM` (or `SIGINT`; a command killed by another signal fails the run instead), `connector "<name>" exited`, `connector "<name>" is not running`, `agent "<name>" exited` |
| `executor.children_killed` | warn | once per stop that gave back runs whose command, connector or agent program ended during the stop, most likely of the stop's signal (`runs`, `hint`). The `hint` asks you to check that the [service unit](../operations/production.md) sets `KillMode=mixed`, so that only the daemon receives the stop signal. A connector that exits on its own during the stop also counts, so the line can appear under `KillMode=mixed` too |
| `run.adopted` | warn | a `queued` run that the executor did not receive, found in the store and run without a restart |
| `wait.matched`, `wait.timeout` | info | a wait ended (`run_id`, `wait_type`, `event_id`) |
| `wait.filter_error` | warn | a wait's filter threw on an event; no match |
| `cron.armed` | info | a cron job armed (`task`, `schedule`, `next_run`) |
| `cron.skipped_overlap` | info | a tick skipped because a run of the task is active |
| `task.paused`, `task.resumed` | info | `oa tasks pause` or `oa tasks resume` changed the task (`task`) |
| `task.skipped_paused` | info | an event matched a paused task and started no run (`task`, `event_id`) |
| `task.skipped_chat_veto`, `wait.skipped_chat_veto` | warn | an event with an `origin` matched a task with `chat: false` and started no run, or did not end the wait of `run_id` (`task`, `event_id`, `event_type`, `origin`) |
| `task.skipped_chat_confirm` | info | a chat task published an event whose trigger matched a task its `confirm` names: that task starts from chat only after a tap (`task`, `event_id`, `event_type`, `reason`) |
| `task.skipped_chat_loop` | info | a `chat` task's trigger matched an event that must open no turn: what follows from a `chat.sent`, a chat task's outcome, or what follows from a chat turn no person's message opened (`task`, `event_id`, `event_type`, `reason`) |
| `trigger.filter_error` | warn | a trigger filter threw on an event; no match |
| `event.unconsumed` | info | no task trigger and no wait matched the event when it was dispatched (`event_id`, `event_type`, `source`); `oa events show <id>` says why for each task. Expected for a `task.<name>.succeeded` nobody listens to, and for a reply that arrives before its run arms the wait (the wait still picks it up) |
| `event.depth_exceeded` | warn | an event past `limits.max_event_depth` started no run (`event_id`, `depth`, `root_event_id`, `limit`) |
| `event.chain_runs_exceeded` | warn | an event whose chain reached `limits.max_runs_per_chain` started no run (`event_id`, `root_event_id`, `limit`) |
| `loop.detected` | warn | the first event of a chain was dropped and `loop.detected` was published (`reason`, `root_event_id`, `event_id`) |
| `connector.up` | info | a connector is up (`pid`, `restarts`, `sandbox`, `network`) |
| `connector.exited`, `connector.failed` | warn, error | a connector stopped or could not start; a restart is scheduled. During a stop, `connector.exited` has `stopping: true` and nothing is restarted |
| `connector.restart_scheduled` | info | the backoff before the next spawn (`delay_ms`, `restarts`) |
| `connector.waiting` | info | an operation (`op`), or an agent session or a tool list (`op: null`), waits for the connector to finish starting, as when a run resumes just after the daemon starts |
| `connector.output` | info | one line of a connector's stderr, or of its stdout for `transport: none` (`stream`, `line`), each secret value replaced by `[secret:<name>]` and each value of its environment, but paths and names, by `[env:<NAME>]`; a line over 2000 characters is cut and has `truncated: true` and its full length in `chars` |
| `connector.output_dropped` | warn | a connector process wrote more than 100 lines in 10 seconds; the rest were not logged (`lines`, `limit`, `window_ms`) |
| `dependency.console`, `dependency.console_dropped` | warn, info or debug; warn | a library inside the daemon printed something, such as the agent protocol library reporting a message from an agent it could not use, or Node a process warning. The line has the `console` method (`method`), the first line of its first words when they are text (`text`, at most 200 characters, quoted parts replaced by `…`) and how many values followed (`more`), never those values. At most 100 lines in 10 seconds; `dependency.console_dropped` counts the rest (`lines`, `limit`, `window_ms`) |
| `connector.unhealthy`, `connector.health_failed` | warn, error | a health ping failed; the limit was reached and the connector is respawned |
| `connector.unit_restart_needed` | warn | a changed manifest of a connector in its own unit needs `systemctl restart` |
| `poller.polled`, `poller.failed` | info, error | a poll finished (`items`, `new`, `emitted`), or failed (`error`) |
| `poller.seeded` | info | `first_run: skip` marked the first poll's items as seen |
| `llm.call`, `llm.decide`, `agent.turn` | info | a model call was ledgered (`provider`, `model`, tokens, `usd`, `priced_by`); an `llm.call` line of a billed response with no usable structured output also has `error`, the reason |
| `llm.cost_below_table` | warn | a provider or agent reported less than half of what the tokens cost at the table price; the reported cost was ledgered (`task`, `provider`, `model`, `reported_usd`, `table_usd`) |
| `budget.exceeded` | warn | the daily cap was crossed (`day`, `limit_usd`, `spent_usd`) |
| `llm.batch_submitted`, `llm.batch_ended` | info | a Message Batches request went out, or settled (`batch_id`, `status`) |
| `agent.session_opened` | info | a session was opened on the agent program (`session_id`, `agent`, `mcp_servers`, `without`: the tool kinds `session.without` took away, or null) |
| `agent.permission` | info | a permission request was decided (`tool_kind`, `title`, `allowed`, `reason`) |
| `agent.policy_violation` | warn | the agent used a tool outside the policy without asking; the session was cancelled |
| `agent.config` | info | the model and effort the session ended up with |
| `agent.result`, `agent.result_missing` | info, warn | RESULT.json was read; or was missing after the first turn and a nudge follows |
| `agent.cancelling` | warn | the core is cancelling the session (`reason`: `budget`, `tool_calls`, `policy`, `abort`) |
| `sandbox.net_denied` | warn, then debug | a sandboxed agent asked for a host outside its allowlist (`host`, `port`); the first time per target is a warning |
| `sandbox.net_dropped` | warn once | a connection past the 256-connection limit was closed |
| `retention.publish_failed` | error | the `retention.workspace_kept` event of a kept worktree could not be stored (`run_id`, `error`); the next pass tries again |
| `retention.purged` | info | what a retention pass deleted (`runs`, `ledger`, `transcripts`, `events`, `workspaces`) |
| `retention.workspace_kept` | warn | a workspace past `retention.workspaces` was kept because its branch holds commits not pushed yet (`reason: unpushed`, with `commits`) or because git could not tell (`reason: unknown`); also `run_id`, `path`; logged on every pass, published once as the event of the same name |
| `daemon.started`, `daemon.home` | info | the daemon is up; its version and install root |
| `core.connectors_start_failed` | error | starting the connectors threw (`error`); the daemon keeps running |
| `core.config_warning` | warn | at start and on every reload, one line per expression `oa validate` warns about (`task`, `file`, `path`, `line`, `warning`); the config still loads |
| `core.sandbox_unavailable` | warn | at start and on every reload, when a task or an agent connector uses `sandbox: bwrap` and bubblewrap cannot start a sandbox as the service user (`cause`, `used_by`); the config still loads, but the sandboxed runs and connectors fail |
| `daemon.reloaded`, `daemon.reload_needs_restart` | info, warn | a reload applied, or changed a key that needs a restart |
| `daemon.reload_invalid` | error | a reload was refused because `agent.yaml` or a connector manifest is invalid; one line per issue (`file`, `path`, `issue`); the previous config stays |
| `core.config_invalid` | error | a reload was refused because a tasks file is invalid or fails a cross-check against `agent.yaml` or a manifest, such as a sandbox bind; one line per issue (`file`, `path`, `issue`, and `task` and `line` when the issue is in a task); the previous config stays |
| `core.reload_failed` | error | a valid config could not be applied because switching the connector set threw (`error`); the previous connectors are put back and the previous config stays. A connector that only fails to start logs `connector.failed` instead and does not fail the reload |
| `core.reload_undo_failed` | error | after `core.reload_failed`, putting the previous connectors back failed too (`error`); check `oa connector list` and restart the daemon |
| `daemon.signal`, `daemon.stopped`, `daemon.crashed` | info, info, error | a signal arrived; the daemon stopped; an uncaught error stopped it |
| `executor.draining` | info | a stop waits up to `shutdown.grace` for the runs in flight (`in_flight`, `grace_ms`) |
| `daemon.stop_forced` | warn | a second `SIGTERM` or `SIGINT` arrived during a stop (`signal`, `first`); the daemon exits at once with 128 plus the signal's number, after killing its connectors |
| `daemon.stop_timeout` | error | a stop took longer than `after_ms`: `shutdown.grace` plus 10 s after a signal, 10 s after an uncaught error; the daemon exits 1 without waiting for it |
| `api.stale_socket_removed` | warn | a dead daemon's socket file was removed at start |
