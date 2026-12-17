# Metrics reference

Every metric the daemon exposes on `GET /metrics`, in Prometheus text format, and how to
get it into a scraper.

## Scraping

The daemon always serves metrics on its Unix socket, which Prometheus cannot scrape
directly. Three ways in:

- Set `metrics.listen` in [`agent.yaml`](agent-yaml.md#metrics-endpoint). The daemon then
  also serves `GET /metrics` over plain HTTP on that address, and a stock scrape job
  reads it:

  ```yaml
  # agent.yaml
  metrics: { listen: 9464 }            # 127.0.0.1:9464
  ```

  ```yaml
  # prometheus.yml
  scrape_configs:
    - job_name: 247-agent
      static_configs:
        - targets: ["127.0.0.1:9464"]
  ```

- `oa metrics` prints the exposition. Run it from a systemd timer into a
  node_exporter textfile collector:

  ```sh
  oa metrics > /var/lib/node_exporter/textfile/247-agent.prom.tmp \
    && mv /var/lib/node_exporter/textfile/247-agent.prom.tmp /var/lib/node_exporter/textfile/247-agent.prom
  ```

- Put a small HTTP proxy in front of the socket and point Prometheus at it:

  ```nginx
  location /metrics { proxy_pass http://unix:/run/247-agent/core.sock:/metrics; }
  ```

Counters live in memory and reset when the daemon restarts; use `rate()` or
`increase()`. A counter without labels, and the run counters for every configured task
and status, are present at 0 from startup, so `rate()` and `absent()` work before the
first increment. Gauges marked "at scrape" are computed when `/metrics` is read.

## Metrics

All names start with `oa_`. Histograms use the buckets 0.01, 0.05, 0.1, 0.5, 1, 5, 15,
60, 300, 900 and 3600 seconds.

| Metric | Type | Labels | Meaning |
|---|---|---|---|
| `oa_build_info` | gauge, at scrape | `version` | always 1, labelled with the version |
| `oa_uptime_seconds` | gauge, at scrape | | seconds since the daemon started |
| `oa_config_tasks` | gauge, at scrape | | tasks in the active configuration |
| `oa_tasks_paused` | gauge, at scrape | | tasks in the active configuration that `oa tasks pause` paused |
| `oa_config_reloads_total` | counter | `result` (`ok`, `invalid`, `failed`) | reloads by outcome |
| `oa_events_published_total` | counter | `type`, `result` (`inserted`, `duplicate`) | events published, and whether they were stored or dropped as duplicates |
| `oa_events_dropped_total` | counter | `reason` (`depth`, `chain_runs`) | events that started no run: past `limits.max_event_depth`, or in a chain that reached `limits.max_runs_per_chain` |
| `oa_events_vetoed_total` | counter | `task`, `kind` (`run`, `wait`) | events whose chain began in chat that a task with `chat: false` refused: no run started, or a wait not ended |
| `oa_chat_turns_total` | counter | `task`, `kind` (`user`, `event`) | turns of a `chat` task that ended: with a reply, a fixed message, or ended by the daemon before a model call. `user` for a turn a person's message opened, `event` for one that reports an event |
| `oa_chat_tool_calls_total` | counter | `task`, `tool`, `outcome` (`ok`, `refused`, `invalid`, `unknown`, `error`) | tool calls of `chat` turns; `tool` is `other` for a tool the model named that the turn did not offer |
| `oa_chat_refusals_total` | counter | `task`, `reason` (`tool`, `limit`, `budget`, `model`) | what a `chat` turn refused or was refused: a tool refused a call, a call past `max_tool_calls`, a budget refused a model call (the budget message), the model refused to answer (the refusal message) |
| `oa_chat_compactions_total` | counter | `task`, `outcome` (`ok`, `budget`, `failed`) | compactions of chat conversations; `budget` when a budget refused the summary call, `failed` for any other failure. Neither fails the turn |
| `oa_dispatch_failures_total` | counter | none | dispatcher passes that failed, for example on a database error; events wait until a pass succeeds |
| `oa_runs_queued_total` | counter | `task` | runs created |
| `oa_run_attempts_total` | counter | `task` | attempts started, retries included |
| `oa_runs_finished_total` | counter | `task`, `status` (`succeeded`, `failed`, `cancelled`) | runs that reached a terminal status |
| `oa_runs_interrupted_total` | counter | `task` | runs that a stop or a crash cut short, counted when the next start finds them still running; the run then retries or fails. The count is made before the first scrape of the new process, so `increase()` can miss it when the previous process ended at the same count |
| `oa_runs_adopted_total` | counter | `task` | `queued` runs that the executor did not receive, found in the store by the sweep that runs every 10 s and run without a restart. A value above 0 points to a lost hand-off or a store failure; the log has `run.adopted` |
| `oa_task_last_success_timestamp_seconds` | gauge, at scrape | `task` | Unix time the newest succeeded run of the task finished. At start the daemon reads it from the newest succeeded run still stored; absent when there is none |
| `oa_run_duration_seconds` | histogram | `task` | seconds from a run being queued to its terminal status |
| `oa_waits_ended_total` | counter | `task`, `outcome` (`matched`, `timeout`) | waits that ended |
| `oa_runs_pending` | gauge, at scrape | | runs queued for a worker |
| `oa_runs_oldest_pending_age_seconds` | gauge, at scrape | | seconds since the oldest queued run was created, including time it spent in a wait or behind its task's `concurrency`; 0 when no run is queued |
| `oa_events_undispatched` | gauge, at scrape | | events stored that the dispatcher has not processed yet |
| `oa_runs_in_flight` | gauge, at scrape | | runs executing now |
| `oa_runs_waiting` | gauge, at scrape | | runs parked in a wait |
| `oa_cron_ticks_total` | counter | `task` | cron ticks published, catch-up ticks included |
| `oa_cron_missed_ticks_total` | counter | `task` | cron ticks that fell while the daemon was down, at most 1000 per outage |
| `oa_cron_next_run_timestamp_seconds` | gauge, at scrape | `task` | Unix time of the next tick |
| `oa_model_calls_total` | counter | `provider`, `model`, `task` | model calls ledgered: `llm`, `decide` and agent turns |
| `oa_model_tokens_total` | counter | `provider`, `model`, `direction` (`input`, `output`, `cache_read`, `cache_write`) | tokens ledgered |
| `oa_model_cost_usd_total` | counter | `provider`, `model`, `task` | dollars ledgered |
| `oa_model_calls_unpriced_total` | counter | `provider`, `model`, `task` | model calls ledgered at $0 because neither the price table nor the provider gave a cost; they count as $0 against the daily cap |
| `oa_model_cost_below_table_total` | counter | `provider`, `model`, `task` | model calls whose reported cost was under half of what their tokens cost at the table price; the reported cost is what the ledger and the budgets count |
| `oa_model_cost_below_table_usd_total` | counter | `provider`, `model`, `task` | USD by which the table price exceeded the reported cost on those calls |
| `oa_model_spend_today_usd` | gauge, at scrape | | dollars ledgered since 00:00 UTC |
| `oa_model_daily_budget_usd` | gauge, at scrape | | `budgets.daily_usd`; absent when unset |
| `oa_budget_exceeded_total` | counter | `scope` (`daily`, `task`, `task_daily`) | calls refused or runs failed over a budget: the global daily cap, a run's budget, or a `chat` task's `budget.daily_usd` |
| `oa_llm_batches_total` | counter | `provider`, `status` (`submitted`, `succeeded`, `errored`, `expired`, `canceled`, `abandoned`, `poll_failed`) | Message Batches requests by what happened |
| `oa_llm_batches_pending` | gauge, at scrape | | batches submitted and not settled |
| `oa_connector_up` | gauge, at scrape | `connector`, `transport` | 1 when the connector is up; a built-in poller is always 1 |
| `oa_connector_restarts_total` | counter | `connector` | respawns scheduled after a crash or a failed start |
| `oa_connector_output_dropped_total` | counter | `connector` | lines of connector output not logged because the process wrote more than 100 lines in 10 seconds; a connector in its own systemd unit is not counted (its unit logs `connector.output_dropped`) |
| `oa_connector_ops_total` | counter | `connector`, `op`, `result` (`ok`, `error`) | connector operations called, including through an agent's tool bridge |
| `oa_connector_op_duration_seconds` | histogram | `connector`, `op` | seconds per operation call |
| `oa_connector_health_checks_total` | counter | `connector`, `result` (`ok`, `failed`) | health pings |
| `oa_sandbox_net_requests_total` | counter | `connector`, `result` (`allowed`, `denied`, `failed`, `dropped`) | what sandboxed agent programs asked their network allowlist proxy for |
| `oa_retention_deleted_total` | counter | `kind` (`events`, `runs`, `ledger`, `transcripts`, `conversations`, `workspaces`) | rows and directories removed by retention |
| `oa_retention_runs_total` | counter | `result` (`ok`, `failed`) | retention passes |
| `oa_retention_workspaces_kept` | gauge | | workspaces past `retention.workspaces` that the last retention pass kept because they hold commits not pushed yet |
| `oa_retention_last_success_timestamp_seconds` | gauge | | Unix time of the last completed retention pass |
| `oa_db_size_bytes` | gauge, at scrape | | size of the SQLite database, without its write-ahead log |
| `oa_db_wal_size_bytes` | gauge, at scrape | | size of the database's write-ahead log (the `-wal` file); 0 when there is none |
| `oa_db_disk_free_bytes` | gauge, at scrape | | bytes available to the daemon on the file system that holds the database |
| `oa_api_requests_total` | counter | `method`, `status` | API requests |

## Label cardinality

Labels are bounded by the configuration, never by ids. The `type` label of
`oa_events_published_total` is the exact type only when the daemon or a task names it:
the daemon's own types (`cron.tick`, `cron.missed`, `manual.run`, `budget.exceeded`, `llm.batch.ended`,
`retention.workspace_kept`, `loop.detected`, `chat.refused`, every `task.<name>.succeeded`, `.failed` and `.cancelled`), every exact type in a trigger's `type` or
`type_any`, in a `wait`'s `for.type` and in an `emit` rule. Anything else, including
types matched only through a wildcard, is counted as `other`. The set is rebuilt on every
reload. `oa_connector_up`, `oa_cron_next_run_timestamp_seconds` and
`oa_task_last_success_timestamp_seconds` are reset on every scrape, so removed connectors
and tasks disappear.

## Examples

A task that has not succeeded in 24 hours:

```promql
time() - oa_task_last_success_timestamp_seconds > 86400
```

A dispatcher that fails, or a queued run created more than ten minutes ago:

```promql
increase(oa_dispatch_failures_total[5m]) > 0 or oa_runs_oldest_pending_age_seconds > 600
```

Spend against the daily cap, as a fraction:

```promql
oa_model_spend_today_usd / oa_model_daily_budget_usd
```

Failed runs by task over the last hour:

```promql
sum by (task) (increase(oa_runs_finished_total{status="failed"}[1h]))
```

A connector that is down, for an alert:

```promql
oa_connector_up == 0
```

Other useful ones: `increase(oa_sandbox_net_requests_total{result="denied"}[1h])` to see
an agent asking for hosts you have not allowed, `oa_runs_waiting` for approvals waiting
on a human, and `time() - oa_retention_last_success_timestamp_seconds` to notice a
retention pass that stopped running.
