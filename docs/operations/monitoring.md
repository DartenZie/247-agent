# Monitoring

What to watch, where the numbers come from, and how the daemon keeps its own database
from growing forever.

## Metrics

The daemon exposes Prometheus metrics at `GET /metrics` on its Unix socket; `oa metrics`
prints them. Prometheus cannot scrape a Unix socket, so give the daemon a TCP address
for its metrics in `agent.yaml`:

```yaml
metrics: { listen: 9464 }            # serves http://127.0.0.1:9464/metrics
```

Then add a scrape job for it:

```yaml
scrape_configs:
  - job_name: 247-agent
    static_configs:
      - targets: ["127.0.0.1:9464"]
```

The endpoint serves only `/metrics` and has no authentication. Keep it on the loopback
interface unless a firewall protects it. `oa reload` applies a changed `metrics.listen`.
See [`agent.yaml`](../reference/agent-yaml.md#metrics-endpoint).

If you cannot open a port, use a textfile collector instead, as a systemd timer running
every minute:

```sh
# /usr/local/bin/247-agent-metrics
oa metrics > /var/lib/node_exporter/textfile/247-agent.prom.tmp \
  && mv /var/lib/node_exporter/textfile/247-agent.prom.tmp /var/lib/node_exporter/textfile/247-agent.prom
```

Every metric starts with `oa_`. The ones that matter first:

| Metric | Why you watch it |
|---|---|
| `oa_model_spend_today_usd`, `oa_model_daily_budget_usd` | today's model spend against the daily cap; the cap gauge exists only when `budgets.daily_usd` is set |
| `oa_budget_exceeded_total{scope}` | calls refused or runs failed over a budget, `daily`, `task` or `task_daily` (a `chat` task's daily budget) |
| `oa_runs_finished_total{task,status}` | runs that ended `succeeded` or `failed`, per task |
| `oa_run_duration_seconds{task}` | a histogram from queued to finished, per task |
| `oa_runs_pending`, `oa_runs_in_flight`, `oa_runs_waiting` | the queue, the workers busy now, and runs parked for an event or an approval |
| `oa_connector_up{connector,transport}` | 1 when a connector is up; a built-in poller is always 1 |
| `oa_connector_restarts_total{connector}` | respawns after a crash or a failed start |
| `oa_connector_ops_total{connector,op,result}` | operations called, `ok` or `error` |
| `oa_sandbox_net_requests_total{connector,result}` | what sandboxed agents asked their network allowlist for: `allowed`, `denied`, `failed`, `dropped` |
| `oa_events_published_total{type,result}` | events inserted or dropped as duplicates; `type` is `other` unless a task names the type exactly |
| `oa_retention_last_success_timestamp_seconds` | when the last retention pass completed |
| `oa_config_reloads_total{result}` | reloads, `ok`, `invalid` or `failed` (the connector set could not be switched) |

Counters reset when the daemon restarts; `oa_build_info{version}` and
`oa_uptime_seconds` tell you when that happened. The [metrics reference](../reference/metrics.md)
lists every metric with its labels.

A daemon that crashes again and again stops being restarted and its unit becomes
`failed` ([crash loops](production.md#crash-loops)). Alert on failed systemd units, or
check `systemctl is-failed 247-agent`.

Queries that make useful alerts:

```promql
# spend is past 80 % of today's cap
oa_model_spend_today_usd / oa_model_daily_budget_usd > 0.8

# a task failed in the last hour
increase(oa_runs_finished_total{status="failed"}[1h]) > 0

# a connector is down
oa_connector_up == 0

# something has been waiting for an approval for more than a day
oa_runs_waiting > 0   # then look at oa runs ls --status waiting

# a committed change was never pushed: push it or reset its branch
oa_retention_workspaces_kept > 0   # then look for retention.workspace_kept in the log

# an agent keeps asking for a host you did not allow
increase(oa_sandbox_net_requests_total{result="denied"}[1h]) > 0
```

## Cost

Every model call is a ledger row: the run, the task, the provider, the model, input and
output tokens, cache reads and writes, dollars, and how the price was determined
(`table` from the built-in or configured price, `provider` when the provider reported
the cost, `unpriced` when neither was possible, which fails the run so it is noticed,
`estimate` for a call cut off by the task's `timeout`, a cancel or a stop while the
provider was answering: its worst case, because the provider may bill it). An
agent turn is a row under the connector's name as provider.

`oa cost` sums the ledger:

```sh
oa cost                              # by task, last 24 hours
oa cost --by model --since 7d
oa cost --by provider --since 2026-09-01
oa cost --by day --since 30d --json
```

```
task               calls     in_tok    out_tok   cache_rd   cache_wr        usd  priced_by
update_event_list      3     120414       8860      98210      14300     0.4120  table
classify_email        41      18234       1927      16100       2100     0.0319  table:40,unpriced:1
total since 2026-10-03T19:00:00.000Z: $0.4439
1 unpriced call counts as $0: the daemon could not price it
```

`priced_by` shows how each group's calls were priced. A low `usd` next to `unpriced`
is not a cheap call: the daemon had no price for it and counted $0. Add the model to
`pricing` in `agent.yaml`, or use a provider that reports cost.

`--since` takes a duration (`7d`, `24h`) or a timestamp. `oa runs show <id>` prints the
rows of one run with their total, and `GET /v1/runs/<id>/ledger` returns them as JSON.

## Retention

Without retention the database and the agents' `work/` directory would grow forever.
Once at start and then every `retention.interval` the daemon deletes, in this order and
only for finished runs:

1. runs older than `retention.runs`, counted from when they finished, together with their
   ledger rows, their transcript and their wait record; a run whose batched model call is
   still in flight is kept;
2. ledger rows older than `retention.ledger` that belong to finished runs;
3. entries of chat conversations older than `retention.conversations`, except those of a
   conversation whose turn is still running or waiting; the conversation's summary stays;
4. events older than `retention.events` that have been dispatched and that no remaining
   run or wait refers to, so a kept run always keeps the event that triggered it;
5. agent workspaces under `work/` whose run finished longer ago than
   `retention.workspaces`, and directories with no run at all that old; a git worktree
   is detached from its repository and its `agent/<run_id>` branch deleted. A worktree
   whose branch holds a commit not pushed yet is kept instead, counted in
   `oa_retention_workspaces_kept` and published once as the event
   `retention.workspace_kept` (see [the agent action](../tasks/agent.md)).

```yaml
retention: { events: 90d, runs: 90d, ledger: 90d, workspaces: 7d, conversations: never, interval: 1h }   # the defaults
```

`never` keeps a kind forever. `runs` and `ledger` must be at least `1d`, because the daily
budget is summed from today's ledger rows, and `ledger` cannot outlive `runs`, because
ledger rows go with their run. Active runs, their events and their workspaces are never
touched, whatever the durations.

A chat message's text is also in its `chat.message` or `chat.sent` event and in the model
inputs kept with each run. To keep conversation data for at most a given time, set
`retention.events` and `retention.runs` as well as `retention.conversations`.

Every pass logs `retention.purged` with the counts (at info level when something was
deleted) and updates `oa_retention_deleted_total{kind}`, `oa_retention_runs_total{result}`
and `oa_retention_last_success_timestamp_seconds`.

> [!NOTE]
> A dedup key is only unique among the events still kept. An item older than
> `retention.events` could be emitted again by a connector that does not remember it
> itself. The built-in poller remembers what it has seen in state, so it is not affected.

## Health

`oa health` asks the daemon whether it can do its job and exits 0 only when it can:

```sh
oa health
```

```
degraded	pid=4120	uptime=48213s	tasks=8	runs=0 pending, 1 in flight
dispatcher	ok
database	ok
connectors	degraded	up=2/3 down=chat
```

| Status | Meaning | Exit |
|---|---|---|
| `ok` | every check passes | 0 |
| `degraded` | the daemon works, but some connectors are down, failing their health pings or not started yet | 1 |
| `failing` | events are not turned into runs, the database refuses writes, or no connector is up | 1 |

A daemon that does not answer within 10 seconds also exits 1. Use `oa health` in a
monitoring check or a deploy script. A monitor that cannot run `oa` can read the same
report over the socket; it answers 503 when the daemon is `failing`:

```sh
curl --unix-socket /run/247-agent/core.sock http://unix/v1/health
```

The [API reference](../reference/api.md#get-v1health) lists every field.

Under systemd you need no extra check for a hung daemon. The unit is `Type=notify` with
`WatchdogSec=60`: `systemctl start 247-agent` returns once the daemon is ready, and if
the daemon stops responding for a minute, systemd kills it and starts it again. The
journal then shows `Watchdog timeout`. See [the unit](production.md#the-unit).

`oa connector list` shows every connector's state, pid, restart count, sandbox and
network setting and, for a manifest with `health:`, the last MCP ping (`health=ok`,
`failing(n)` or `unchecked`).

Next: [Troubleshooting](troubleshooting.md).
