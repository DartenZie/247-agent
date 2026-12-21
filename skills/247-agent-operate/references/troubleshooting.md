# Troubleshooting

| Symptom / error | Cause | Fix |
|---|---|---|
| `oa` cannot connect | Daemon not running, or a different socket path | `--socket`, or `OA_CORE_SOCKET` = `socket:` from `agent.yaml` resolved against its directory |
| `oa` says `(EACCES): permission denied` | Your user may not open the socket (mode `0660`) | Add your user to the `247-agent` group and log in again, or run `oa` with `sudo` |
| daemon refuses to start, socket in use | A live daemon owns the socket | Stop it first; a stale file from a dead one is replaced automatically |
| socket path error on macOS | Path longer than 103 bytes (107 on Linux) | Use a short dir like `/tmp/247-agent` |
| cron task never runs | A run is still queued/running/waiting and `overlap: skip` | `GET /v1/runs?task=<name>`; wait, `oa runs cancel <id>` the stuck run, or `overlap: allow` |
| a task starts no runs at all | It is paused (`task.skipped_paused` in the log) | `oa tasks ls`; `oa tasks resume <name>` |
| cron task ran nothing while the daemon was down | Missed ticks are not replayed; each outage publishes `cron.missed` | `oa run <task>` once, or `missed: run_once` on the trigger |
| event task never runs | Filter false or throws, type mismatch, or the event's `source` is the task's own runs | `oa events show <event id>` gives the reason per task; `oa emit <type> payload.json` warns when no task would run; check the filter with backtick literals for numbers/booleans; remember `*` is one segment |
| `secret "x" is not set` | Backend has no value | `env` backend: `<prefix><X>` upper-cased; `file`: key in the YAML/JSON map; systemd: `LoadCredential=x:…` |
| `cannot run decide actions` / `decide needs an openrouter provider` | A `decide` task points at a non-OpenRouter provider | Only OpenRouter serves the Decisions API; set `provider:` or `defaults.decide.provider` to an `openrouter` one |
| `op … not allowed` | Op missing from the manifest's `ops` | Add it or use `ops: []`; with `[]`, an agent granted the connector without its own `ops` can call every tool, and `oa validate` warns |
| `connector … is not running` (retried) | Process crashed, never started, or was still starting when the action's `timeout` (or 30 s) ran out | Read `connector.output` lines; run the connector by hand with the `OA_*` env |
| a `builtin: poller` never emits | Target down, op error, or result shape | Look for `poller.failed` lines (the `error` field says which); `poller.polled` with `new: 0` means nothing changed; `first_run: skip` seeds silently. Seen keys: `GET /v1/state/<poller>/seen` |
| `wait` resumed with the wrong event | `for.filter` too loose | Match on `payload.correlation_id == '${event.correlation_id}'` |
| `wait` timed out immediately after restart | The timeout passed while the daemon was down | Expected; the run failed without retry, `task.<name>.failed` fired |
| templates appear as literal `${…}` | Unquoted template inside a YAML flow mapping, or `${…}` used in `filter`/`when` | Quote inside `{ … }`; `filter`/`when` take bare JMESPath |
| `each must be a single ${…}` | `each` has text around the template | `each: ${result.items}` only |
| `secrets cannot be used here` | `secrets` in `emit` or `state_updates` | Move the secret into the action |
| `a task never triggers on its own … event` | Trigger on `task.<self>.succeeded\|failed` | Trigger on a domain event the task emits, or on another task |
| run failed with stderr tail, `shell` | Non-zero exit with `text_stdout`/`json_stdout` | Fix the command, or use `result: exit_code` if non-zero is a legitimate outcome |
| `json_stdout` parse error | Command printed non-JSON | Print only JSON on stdout; send diagnostics to stderr |
| run is `running` for a long time | Between retry attempts (backoff) or waiting on `timeout` | `oa runs show <id>` shows `attempt` and the last error; for an agent run `oa runs logs <id> --follow` shows what it is doing |
| an `agent` run failed or came back `blocked` | Policy refusal, tool-call cap, budget, missing RESULT.json, or the agent's own judgement | `oa runs logs <id>`: `permission … refused` rows name the command or path, a `cancel` row says which limit hit, the `result` row holds the summary |
| event dropped, `depth` or `chain_runs`; `loop.detected` published | Chain deeper than `limits.max_event_depth` (32), or past `limits.max_runs_per_chain` (1000) runs | You have a loop: task A emits what triggers B which emits what triggers A (`oa validate` warns `event cycle`). Break it with a filter or a `dedup_key`; alert on it with a task triggered by `loop.detected` |
| `task.skipped_chat_veto` or `wait.skipped_chat_veto`; `chat.refused` published; `oa events show` says `chat veto` | The event's chain began in a `chat` task (`origin` is set) and the task has `chat: false` | Intended. Start it yourself with `oa run` or `oa emit`, which carry no origin, or remove `chat: false` if chat should reach the task |
| duplicate event ignored (200) | Same `dedup_key` already published | Intended; change the key if it is a genuinely new item |
