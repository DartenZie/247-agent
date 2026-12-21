# Command-line reference

Every command of `oa`, the daemon `247-agent-core` and the connector host
`247-agent-connector-host`, with their flags, output and exit codes.

## `oa`

`oa` talks to the daemon over its Unix socket. The socket is `--socket <path>` when given,
else `$OA_CORE_SOCKET`, else `/run/247-agent/core.sock`. Every request times out after
10 seconds.

`--socket` and `--json` belong to a command and come after it: `oa run hello --json`
works, `oa --json run hello` is an unknown command.

### Exit codes

| Code | When |
|---|---|
| 0 | the command did what it was asked |
| 1 | the daemon or the run reported a failure: the socket is unreachable, the daemon answered an error other than 400, `run --wait` ended in any status but `succeeded`, `runs show` of a `failed` run, `reload` was refused, `health` is not `ok`, `connector restart` left the connector not `up`, `validate` found a problem, `diff` found a configuration invalid or loading a file from outside its directory, `dry-run` failed |
| 2 | usage: an unknown command or flag, a missing argument, an unreadable or invalid JSON file, no arguments at all, a tasks file or manifest given to `diff` instead of an `agent.yaml`, or the daemon answered 400 (a bad event type, pattern or `--since`) |
| 141 | the program reading the output closed the pipe (`oa runs list \| head -1`): `oa` stops at its next write, without a message. A shell reports the same status for a program that SIGPIPE ends |

An unreachable socket prints `cannot connect to the daemon at <path> (<code>). Is
247-agent-core running? Set --socket or OA_CORE_SOCKET.`, except when your user may not
open the socket. Then it prints `cannot connect to the daemon at <path> (EACCES):
permission denied. Add your user to the 247-agent group (then log in again) or run oa
with sudo.`

With `--follow` (`runs logs`, `events tail`), a daemon that goes away after the first
answer is not an error. `oa` prints `lost the daemon (<code>); waiting for it to come
back (Ctrl-C to stop)` on stderr, tries again every second, and prints `reconnected to
the daemon` when the daemon answers. It continues after the last entry or event it
printed, so a restart causes no duplicates and no gaps. A permission error, an error
that the daemon answers, or a request that times out still ends the command.

### `oa validate <file>...`

Validates tasks files, connector manifests and `agent.yaml` files against the schema and
the semantic checks. An `agent.yaml` is followed to every tasks file and manifest it
names. The daemon does not need to run. Every argument is a file,
except `--help` and `-h`, which print the usage. To validate a file whose name starts
with a dash, put it after `--`: `oa validate -- -h`.

Output, one line per file or referenced file:

```
ok <file> (<n> tasks)
ok <file> (connector <name>)
ok <file> (tasks <path>; connectors <path>)
<file>:<line>: <path>: task "<name>": <message>          # a problem, on stderr
<file>:<line>: <path>: warning: task "<name>": <message> # valid, but almost certainly not what you meant, on stderr
```

In a tasks file, `<line>` is the line of the key that has the problem. For a missing key,
it is the line of the task that lacks it. `task "<name>"` names the task that holds the
key, when its `name` is a string. A problem in `agent.yaml` or a connector manifest has
neither, and a problem with the whole file, such as a YAML syntax error, has no `<path>`
either.

Exit 1 when any file has a problem, 2 with no arguments. Warnings do not change the
exit code; [Tasks reference](task.md#what-oa-validate-checks-on-a-tasks-file) lists what they flag.

### `oa diff <old> <new> [options]`

Compares two configurations and prints what changed, for a person who reviews or
approves a change, also one an agent wrote. `<old>` and `<new>` are each an `agent.yaml`
or the directory that holds it. The daemon does not need to run.

Each configuration is validated first, as `oa validate` does it. When one is invalid,
`oa diff` prints its problems on stderr, each line starting with `old:` or `new:`, and
exits 1.

| Flag | Meaning | Default |
|---|---|---|
| `--json` | print the comparison as JSON | off |
| `--max-chars <n>` | text only: stop before `n` characters (at least 200), at the end of a line, and end with a line that says what was left out | no limit |

Output: the first line counts the changes by level, then one line for each change, with
its level, what it is about, and what changed:

```
8 widened, 2 changed, 3 narrowed
widened   chat task "assistant": run_task may now start "backup_db"
widened   chat task "assistant": the read tools now show "backup_db"
widened   secret "backup_token": newly referenced, by task "backup_home" (shell step)
widened   agent.yaml: defaults.sandbox: runs without a sandbox now (was bwrap)
widened   task "backup_db": added: trigger manual; runs shell commands without a sandbox; runs "backup db"; chat task "assistant" can start it with run_task; in full: {"action":{"cmd":["backup","db"],"kind":"shell","result":"text_stdout"},"concurrency":1,"name":"backup_db","trigger":{"kind":"manual"}}
widened   task "backup_home": now runs shell commands without a sandbox
widened   task "deploy": now runs shell commands without a sandbox
widened   task "notify": now runs shell commands without a sandbox
changed   task "backup_home": action.env: unset → {"TOKEN":"${secrets.backup_token}"}; needs reading
changed   file "prompts/assistant.md": content changed, needs reading (prompt of task "assistant")
narrowed  chat task "assistant": emit_event no longer publishes "deploy.*"
narrowed  chat task "assistant": events chat causes no longer start runs of "notify"
narrowed  chat task "assistant": events chat causes no longer end the waits of "approve"
```

Here the new configuration adds the task `backup_db`, which the chat task's unchanged
pattern `backup_*` now lets it start, sets `defaults.sandbox` to `none`, which every
`shell` step without a sandbox of its own now runs with, gives `backup_home` a new secret,
changes the chat task's prompt and takes `deploy.*` out of its `events`. Two
configurations without a difference print `no changes`. The last lines name what was not
compared, such as the secrets file, the database or the agent work directory when they lie
in the directory, or a skill outside it:

```
-         not compared: "secrets.yaml", the secrets file, never read
```

| Level | Meaning |
|---|---|
| `widened` | the new configuration may do something that the old one could not, or something `oa diff` cannot judge as safe: a changed connector `exec`, extra `bwrap` arguments, a changed `post` gate, another secrets backend. These lines come first |
| `changed` | any other difference. A difference that only reading can judge, such as a command, a prompt, a filter or a template, says `needs reading` and comes first among the changed lines. A task, a step or a secret reference that went away is `changed` with `needs reading`, not `narrowed`: what it did may have been a check |
| `narrowed` | the new configuration may no longer do something that the old one could, and `oa diff` knows that this restricts it |

What it compares:

| Subject | What it reports |
|---|---|
| `chat task` | the tasks that `run_task` may start, the event types that `emit_event` may publish, the tasks whose runs the events from chat can start (also several hops later) and whose waits they can end, the tools that the model is offered, the tasks that the read tools show, the tasks that start without a confirmation tap, a chat task added, removed or moved to another connector, and its settings: `system`, `system_file`, `model`, `confirm_timeout`, limits and budgets with the values from `defaults.chat`. Permissions are compared by what they allow in each configuration: a new task that an unchanged pattern such as `backup_*` now matches is `widened`. A task under `confirm` counts as one that events from chat start only through events that the routing publishes, since `emit_event` refuses an event that would start it. A field of the action that `oa diff` does not know is `changed`, not classified, with its old and new value |
| `task` | what each step can do, with the values from `defaults` applied: the event types the task starts on and whether it has a filter; a `shell` step's sandbox, binds, network and extra arguments (`--unshare-*` arguments narrow, others widen); an `agent` step's connector, tool kinds, `bash_allow` commands, `mcp_servers` ops, `unasked_execute`, worktree and `post` gates; each connector op it calls; each question that may be answered in words; each wait; each file a model reads. These are compared step by step, so a power that moves from one step to another shows, and a step that only moved is not reported. A `post` gate is a command that runs without a sandbox, as the daemon user, over what the agent wrote: one added, changed or removed is `widened`. An agent that moves to another connector is one line, `widened` only when the other connector is less confined. New or looser `trigger.params` of a task that chat can start are `widened`, since chat now supplies that input. An op that acts in the name of any user its caller names, such as the chat connector's `answer`, is `widened` with a text that says so wherever it is newly named. A new task or step is shown in full |
| `event type` | the [`display_name`](task.md#display-names) that `events` gives it, added, removed or changed |
| `secret` | each place a secret name goes: a step of a task, with its position in the task, a `post` gate (`post gate, unsandboxed`), a connector, a provider; never a value |
| `agent.yaml` | each setting that changed, with its old and new value, masked. A raised or removed budget or limit is `widened`, and so are `defaults.sandbox` loosened, `metrics.listen` opened beyond the loopback address, a provider's `base_url` on another host, and any change of `secrets` |
| `connector` | added with what it runs and its `config`, removed, or changed: its `exec`, `env`, `ops`, `emits`, sandbox, and each value of `config` that changed. `widened` also: for a chat connector `approvers` and `allowed_chat_ids` loosened; for the webhook connector a listen address beyond the loopback address, a route added or checked by a weaker `verify` kind; more `emits` |
| `file` | each file that the configuration refers to, compared by the content the daemon reads: a prompt, a result schema, a skill directory, a script that a `shell` step names, a program that a manifest runs; every other file in the directory that was added, removed or changed, its executable bit included; a symlink. A changed file is named, not printed: read the file, or its `git diff`, to see what changed |

What you can rely on:

- Every value of a task, a manifest or `agent.yaml` that changed is shown with its old
  and new value, unless a line above says what it does. Such a line says `needs reading`.
  Nothing is cut: every value, command, name and list is printed whole, in text and in
  JSON. When the old or the new value is longer than 300 characters, the line
  shows every place where the two differ, each with 40 characters around it, and
  replaces the equal text between them with a note of its length, such as
  `… 700 equal characters …`, outside the quotes. A new task or step is printed whole
  after `in full:`, and the line does not repeat a long command before it. The only limit
  on length is `--max-chars`, which leaves out whole lines and says so.
- Masking is best effort. A value that may be a secret is masked as `***`: the user name
  and password, every query value and a token in the path of a URL, the value of a flag,
  variable or header whose name looks like a key, token, secret, password, PAT or
  authorization, the password flags of common commands such as `curl -u` or `mysql -p`,
  also inside a `sh -c` string, the value of `--setenv`, and text shaped like a well-known
  token such as `ghp_…` or `AKIA…`. What a command does is never masked: `$(…)`,
  backticks, `$VAR`, `<`, `>` and `|` stay visible, and only the literal text between
  them is masked. When old and new differ only in masked text, the line says so. A
  `${secrets.name}` template is a name and stays visible. A credential
  written into a configuration does not belong there: refer to it as `${secrets.name}`.
- The secrets file of the `file` backend is never read, and neither are the database
  and the socket. A configured file that is one of them, or lies in `.git`, is `widened`
  and not read; when the old configuration referred to it too, it is only listed. A file
  that a command names, also inside a `sh -c` string, counts as configured. The last
  lines list them as `not compared`.
- A file that cannot be read is reported as `cannot be read: not compared`, never as
  unchanged. Every file is compared by its whole content.
- Names, paths and values from the configurations are in double quotes. Line breaks,
  control characters and invisible formatting characters in them are printed as escapes
  such as `\n` or `\u{202e}`, so text in a configuration cannot start a line of its own
  or pass for a line of `oa diff`.
- A path that differs only because the two configurations lie in different directories,
  or only in how it is written, such as `./a/` for `a`, is not a change. Neither is a task
  moved to another tasks file, a manifest moved into `agent.yaml`, or a changed comment.
  When the only change to a task is the order of steps that are otherwise equal, it is
  `changed`, with `no change in what it can do`.
- `oa diff` never follows a symlink when it lists the files. A symlink that leads out of
  the directory is `widened`, and so is a configured file that lies outside it. A tasks
  file or manifest that lies outside the directory of its `agent.yaml`, leads out of it
  through a symlink, or is not a regular file, is not read, and `oa diff` exits 1. Write
  those paths relative to the directory, as the `agent.yaml` that the installer writes
  does: in a copy of `/etc/247-agent`, `tasks: /etc/247-agent/tasks.d` leads out of the
  copy.
- The order of the lines is stable: by level, then chat, symlinks and paths outside the
  directory, secrets, `agent.yaml`, connectors, tasks, files.

A trigger `filter` is not evaluated: a task that a filter would turn away still counts
as one that events from chat can start, and a changed filter needs reading. A pause is not
part of the configuration and does not count either. A file named in a command only
through a template is not found. The `.git` directory is not compared, and files past the
first 20000 in a directory are reported as not compared. Compare a checkout with a
proposed change: the live directory, such as `/etc/247-agent`, also holds files that are
not in version control, and every one of them is a change.

With `--max-chars`, the summary line stays first and the widened lines follow, so they
are the last to be left out. The last line says how many lines were left out, and how
many of each level. For the example above, `--max-chars 400` keeps three changes and
ends with:

```
… shortened: 10 of 13 lines left out (5 widened, 2 changed, 3 narrowed); oa diff without --max-chars prints them all
```

`--json` prints:

```json
{
  "changed": true,
  "counts": { "widened": 8, "changed": 2, "narrowed": 3 },
  "changes": [
    {
      "level": "widened",
      "section": "chat",
      "kind": "chat.start",
      "subject": "chat task \"assistant\"",
      "message": "run_task may now start \"backup_db\"",
      "task": "assistant",
      "items": ["backup_db"]
    }
  ],
  "tasks": {
    "added": ["backup_db"],
    "removed": [],
    "changed": ["assistant", "backup_home", "deploy", "notify"]
  },
  "connectors": { "added": [], "removed": [], "changed": [] },
  "secrets": { "added": ["backup_token"], "removed": [] },
  "not_compared": []
}
```

`changes` holds every change in the order of the text output; one is shown here. A
change can also have `connector`, `secret`, `file`, `path`, `items` (the names that a set
change added or removed) and `needs_reading: true`. `kind` is a stable code such as
`chat.start`, `task.added` or `secret.reference`. `not_compared` lists `{file, reason}`,
with `tree: "old"` or `"new"` when only one configuration has it. Line separators,
direction marks and other invisible characters are written as `\u` escapes in the JSON
too.

Exit 0 when both
configurations were compared, whether or not anything changed; 1 when one of them is
invalid, cannot be read, or loads a file from outside its directory or one that is not a
regular file; 2 with fewer or more
than two configurations, a tasks file or manifest instead of an `agent.yaml`, or
`--max-chars` with `--json` or below 200.

### `oa run <task> [options]`

Queues a run of `<task>`, whatever its trigger kind. Trigger filters and cron overlap do
not apply; the task's `concurrency` and the global `workers` cap still do.

| Flag | Meaning | Default |
|---|---|---|
| `-p`, `--param <key=value>` | one value of the payload the action sees as `event.payload`; repeatable; merged over `--payload` or the `--event` payload, which must then be an object | none |
| `--payload <file\|->` | a JSON payload the action sees as `event.payload`, without the `type`/`payload` envelope; `-` reads stdin; cannot be combined with `--event` | none |
| `--event <file\|->` | a JSON object `{"type": "...", "payload": ...}` the action sees as its trigger event; `-` reads stdin; other keys are refused | none |
| `--type <event.type>` | sets or overrides the event type | `manual.input` |
| `--correlation <id>` | the correlation id to thread the run under | a new one |
| `--wait` | block until the run finishes | off |
| `--json` | print the response as JSON | off |
| `--socket <path>` | the daemon socket | see above |

Output:

```
queued <run id> for <task> (event <event id>)      # without --wait
succeeded <run id> for <task>                       # with --wait, then the result as JSON on the next line
<status> <run id> for <task>: <error>               # with --wait, any other final status
```

`--json` prints `{"event_id": "...", "run": {...}}`, the final run record when waiting.
Exit 1 with `--wait` when the final status is not `succeeded`; an unknown task or a task
paused with `oa tasks pause` is a daemon error, exit 1. When the task declares
[`params`](../tasks/triggers.md#declare-the-params-a-manual-task-needs), the daemon
checks the payload against them and refuses the run with exit 2, one line for each
problem:

```
daemon: invalid params for task "greet"
  name: required parameter is missing
  age: expected integer, got string "old"
  nmae: unknown parameter; declared: name, age
```

### `oa dry-run <task> [options]`

Runs one task offline against a sample event, to test its trigger filter, templates,
`emit` rules and `state_updates` before it can spend money or touch a real system. The
task definition is not changed. Its `llm`, `decide`, `agent`, `chat`, `connector` and `wait`
steps return results from a stub file. The daemon does not need to run. A dry run needs
no credentials, makes no model or connector call, and writes no ledger entry, event or
state. `shell` steps run for real, unless they have a stub. They run without a sandbox,
with the environment of the shell that runs `oa`, minus the `OA_SECRET_` variables. The
dry run does not read `agent.yaml`, so it does not apply `defaults.sandbox` or another
secrets prefix. A step stops after the task's `timeout`, or after 15 minutes when the task
sets none.

| Flag | Meaning | Default |
|---|---|---|
| `--tasks <path>` | a tasks file or a `tasks.d` directory; repeat it for more than one; required | none |
| `--event <file>` | the sample event, in YAML or JSON: `{type, source, payload}`; `source` is optional | none |
| `--stubs <file>` | the stub file, in YAML or JSON | no stubs |

For a task with an `event` trigger, `--event` is required and must have a `type`. The
event must match the trigger, including its filter. For a `manual` or `cron` task, the
event is the run's input, as with `oa run --event`: its `type` defaults to
`manual.input`, and its `payload` is checked against the task's `params`. A `cron` task
without `--event` gets a `cron.tick` event as the scheduler publishes it, for the
schedule's latest tick: the last one at or before the current time, in the task's `tz`. The event file accepts only the keys `type`, `source` and `payload`.

The stub file has two keys, both optional:

```yaml
results:
  action.steps[1]: { id: "m-42" }            # the result of step 1 of a sequence
  action.steps[2]:                           # a wait step: the event that ends the wait
    type: chat.reply
    payload: { text: "approve" }
state:
  site: { last_build: "2026-11-01" }         # what ${state.site.last_build} reads
```

A key in `results` is the path of a step: `action` for the task's action, or
`action.steps[<k>]` for step `<k>` of a `sequence` (from 0). Its value is the result the
step returns, in the shape the real step returns it. A path that the task does not have
is refused. `${secrets.<name>}` renders as the text `<secret <name>>`.

Output, on success, is JSON on stdout. Nothing in it is published or written:

```json
{
  "result": { "steps": ["ok", { "id": "m-42" }, { "type": "chat.reply", "payload": { "text": "approve" } }] },
  "emitted": [{ "type": "deploy.approved", "payload": { "message": "m-42" } }],
  "state_updates": [{ "namespace": "site", "key": "approved", "value": true }]
}
```

`emitted` lists each event the `emit` rules would publish, with `dedup_key` when the rule
has one. `state_updates` lists each value the run would write.

A failure prints one line on stderr and exits 1. Some examples:

```
dry-run: action.steps[1] (connector chat.send) has no stub: add results."action.steps[1]" to the stub file
dry-run: the event does not trigger task "triage": filter payload.from != 'noreply@example.com' is false
dry-run: emit[0] (item.found): each did not render to an array (got string)
dry-run: no task "nope" in the tasks files
```

An invalid tasks file prints its problems as `oa validate` does and exits 1. An
unreadable or invalid event file or stub file exits 2.

### `oa emit <type> [payload.json|-] [options]`

Injects an event as if a connector had emitted it. Every task whose trigger matches
runs. Without a payload file the payload is `null`.

| Flag | Meaning | Default |
|---|---|---|
| `--source <name>` | the event's source | `manual` |
| `--dedup-key <key>` | drop the event when one with this key was already published | none |
| `--parent <event_id>` | parent event; the new one gets depth + 1 and, without `--correlation`, its correlation id | none |
| `--correlation <id>` | correlation id; wins over the parent's | the parent's, else a new one |
| `--json` | print the response as JSON | off |
| `--socket <path>` | the daemon socket | see above |

Output:

```
inserted <event id> type=<type> correlation=<correlation id>
duplicate dedup_key=<key>
```

When no task would start a run for the event and no waiting run waits for it, `emit`
also prints a warning on stderr. A mistyped type is the usual cause:

```
warning: no task would start a run for <type> and no waiting run matches it; oa events show <event id> says why
```

`--json` prints the daemon's answer, with `tasks` and `waiting_runs`
([API](api.md#post-v1events)). All of these exit 0. An invalid type (wildcards, bad
characters, more than 8 segments) or an unknown parent is a 400 from the daemon, exit 2.

### `oa runs ls|show <id>|logs <id>|cancel <id> [options]`

| Flag | Applies to | Meaning | Default |
|---|---|---|---|
| `--status <s>` | `ls` | `queued`, `running`, `waiting`, `succeeded`, `failed` or `cancelled` | all |
| `--task <name>` | `ls` | one task | all |
| `-n, --limit <n>` | `ls` | how many | 20 |
| `-f, --follow` | `logs` | keep printing while the run is queued, running or waiting; wait for the daemon when it restarts | off |
| `--after <id>` | `logs` | transcript entries after this entry id | 0 |
| `--json` | all | JSON output (`logs`: one entry or attempt per line; `cancel`: the run) | off |
| `--socket <path>` | all | the daemon socket | see above |

`ls` prints the newest runs, one per line: id, task, status, created time, duration
from the first attempt's start to the end, retries and waits included (`-` while unfinished,
`12.3s`, `2m05s`) and the first line of the error when there is
one. `no runs` when nothing matches. Exit 0.

`show` prints one run as `key  value` rows: `run`, `task`, `status` (with `(attempt N)`
after a retry), `event` (the trigger event line, or its bare id when retention removed
it), `payload`, `created`, `started` (the first attempt's start), `finished` with `(took …)`,
for a `waiting` run `waits for` (the event type or pattern), `filter` (when the wait has
one) and `deadline` (`<time>  (then fail|succeed)`, or `none`),
`attempts` with one row per attempt when there was more than one (`<n>  <status>  <start>  took <d>  <error>`),
`output` with the `oa runs logs` command when an attempt printed something, `cost` as
`$<usd> in <n> calls` followed by one row per ledger entry, `transcript` with the
`oa runs logs` command when an agent run recorded one, `error`, and `result` as JSON.
Exit 1 when the run's status is `failed`, else 0. `--json` prints
`{"run", "event", "ledger", "attempts", "wait", "has_transcript"}`; `wait` is `null`
unless the run is waiting.

`logs` prints the agent transcript: a header `<time>  turn <n>  <kind>` per entry, the
prompt and the agent's text indented, tool calls with their kind, title, command and
paths, each permission decision as `allowed` or `refused` with the reason, usage,
how the turn stopped and the result. For a run of another action kind it prints, per
attempt that printed something, a header `attempt <n>  <status>  <start>  took <d>  <error>`
and then `stdout` and `stderr` with their lines indented: the last 4096 characters of
each, secrets replaced by `[secret:<name>]`. An attempt's output is recorded when the attempt ends,
so `--follow` prints it once the run has finished. `--json` prints one attempt per line.
When there is neither a transcript nor output it prints
`no output for <run id> (<task>, <status>): it printed nothing and has no agent transcript`.
Always exit 0.

`cancel` ends a queued, running or waiting run as `cancelled` and prints
`<run id>  <task>  cancelled`. A queued run never starts, a waiting run stops waiting,
and a running run's action is aborted: its process is killed or its agent session
cancelled. When the action has not stopped within 5 seconds it prints
`<run id>  <task>  cancelling: the action is still stopping`; the run ends `cancelled`
once it stops. Other tasks can trigger on `task.<name>.cancelled`. Exit 0; exit 1 for an
unknown run or one that has already finished (`run "<id>" is already <status>`).

### `oa tasks ls|pause <name>|resume <name> [options]`

`ls` prints the tasks of the active configuration, one per line:

```
<name>  cron    active  schedule="<cron>" next=<time>  last=<status> <time>  runs=<n> failed=<n>
<name>  event   paused since <time>  on=<type>[,<type>…] filter="<filter>"  last=-  runs=0
<name>  manual  active  last=-  runs=0  display_name="<display name>"  description="<description>"
```

The fields after the state are the cron schedule and when it fires next, or the event
types and filter of the trigger; the status of the newest run and when it finished (or
was created, while it is unfinished), `-` when there is none; and how many runs the
database holds for the task, with `failed=<n>` when some failed; and the task's
`display_name` and `description` when it has them. `no tasks` when there are none.

`pause` stops the task from starting new runs, whatever triggers it, until you resume
it: its events and cron ticks start no run, and `oa run` refuses it with
`task "<name>" is paused`. Runs that are already queued, running or waiting carry on;
end them with `oa runs cancel`. The pause survives a reload and a restart. `resume`
starts runs again for events from then on; events that arrived while the task was paused
stay skipped. Both print the task's line.

Flags: `--json` (`ls`: `{"tasks": […]}`; `pause`, `resume`: the task), `--socket`.
Exit 0; exit 1 for an unknown task.

### `oa events tail|show <id> [options]`

| Flag | Applies to | Meaning | Default |
|---|---|---|---|
| `--type <type\|pattern>` | `tail` | only this type; `*` matches exactly one segment (`email.*`, `task.*.failed`) | all |
| `-n, --limit <n>` | `tail` | how many to start with | 20 |
| `-f, --follow` | `tail` | poll for new events every second until interrupted; wait for the daemon when it restarts | off |
| `--json` | both | JSON output (`tail`: one event per line) | off |
| `--socket <path>` | both | the daemon socket | see above |

`tail` prints the newest events in order, one per line:

```
<time>  <event id>  <type>  source=<source>  correlation=<correlation id>  parent=<parent id>  origin=<origin>
```

`parent=` and `origin=` appear only when the event has them.

`no events` when nothing matches. `show` prints that line, then `payload: <JSON>`, then
what the event did to each task of the active configuration:

```
tasks:
  classify_email  started   run_01J8Z3…
  urgent          no match  filter is false: payload.priority == 'high'
  digest          no match  type: wants email.digest
  archive         skipped   paused: paused since 2026-10-04T08:00:00.000Z
  notify          pending   matches; not dispatched yet
```

A task has `started` and its run, `pending`, `skipped` with the reason (`depth`,
`chat veto`, `chat loop guard`, `paused`, `overlap`, `chain_runs`, or `no run, reason unknown`), or `no match` with the
reason (`own source`, `type`, `filter is false`, `filter error`). A run of a task that
is no longer configured is listed with `(task no longer configured)`. The reasons are
the `TaskMatch` reasons of the [API](api.md#taskmatch). `--json` prints
`{"event", "dispatched", "runs", "tasks", "waiting_runs"}`.

An invalid pattern is a 400, exit 2. An unknown event id is exit 1. Otherwise the exit
code is 0.

### `oa chat ls|show <id>|log <id>|input <run>|compact <id>|reset <id> [options]`

The conversations of [`chat`](../tasks/chat.md) tasks. A conversation's id is the number
`ls` prints first.

| Flag | Applies to | Meaning | Default |
|---|---|---|---|
| `-n, --limit <n>` | `ls`, `log` | how many conversations, or the oldest entries | 100, 1000 |
| `--last <n>` | `log` | the newest `n` entries instead; not with `--limit` | |
| `--after <id>` | `log` | only entries after this entry id | all |
| `--call <name>` | `input` | only this model call (`reply:1`, `summary:size`, …) | all |
| `--json` | all | JSON output (`log`: one entry per line) | off |
| `--socket <path>` | all | the daemon socket | see above |

`ls` prints the conversations, most recently active first, one per line:

```
   3  chat  chat=123456789  2026-12-16T10:00:02.000Z  held_by=run_01JF…  compaction asked
```

`held_by` names the run that answers in that chat at the moment, or the last one that
did; `compaction asked` appears after `oa chat compact`. `no conversations` when there
are none.

`show` prints one conversation: when it started and was last active, the run that holds
it, the input size the provider reported for its last model call, a requested
compaction, the summary and the last entry it covers, and the remembered notes with the
state namespace they live in. It prints no open questions: the context note at the end of
a turn's input lists them (`oa chat input`).

`log` prints the entries of the conversation, oldest first, the ones the summary covers
included: a header line `<time>  #<id>  <who>` and the text indented below it. `who` is
the person's name, `assistant`, `assistant calls <tool>`, `tool <name> (<outcome>)` or
`daemon <sender>`; the assistant's entries end with `run=<run>`, the run that wrote them.
Entries that `retention.conversations` deleted are not shown.

`input <run>` prints what each model call of a turn was sent, in order: for the reply
calls (`reply:1`, `reply:2`, …) the provider, model, settings, each system block's text
under a `[block <n>]` line (`, cached` for the end of the cached prefix), tool names and
messages; for a summary call (`summary:size`, `summary:idle`, `summary:requested`) its
prompt and input. It is the daemon's request before the provider's adapter turns it into
the provider's format. A call a budget refused before it was sent is not shown. The
values of configured secrets are replaced by `[secret:<name>]`. These inputs are deleted
by the shorter of `retention.runs` and `retention.conversations`.

`compact <id>` asks for a compaction. The conversation's next turn makes it before its
first model call; the command itself calls no model. The compaction keeps the newest
`context.keep_recent` tokens, so it may fold nothing.

`reset <id>` starts the window afresh: the next turn has no summary and reads only the
messages that come after the reset, except a message the assistant has not answered yet.
Use it when the assistant is confused by what came before. Every entry stays stored, and
so do the notes. The daemon refuses it while a turn holds the conversation (`daemon:
conversation <id> is held by run <run>, whose turn is not over`), including a turn that
waits for an answer: try again when its run has ended, or cancel it with `oa runs
cancel`.

Exit 0; exit 1 for an unknown conversation or run, a refused reset, or `input --call`
naming no call of the run; exit 2 for a conversation id that is not a number, or
`--last` with `--limit`.

### `oa state ls <ns>|get <ns> <key>|set <ns> <key> <json>|rm <ns> <key> [options]`

Reads and writes the key-value state that tasks read as `${state.<ns>.<key>}`, as
`/v1/state` of the [API](api.md#get-put-delete-v1statenskey) does. A
[`chat`](../tasks/chat.md#notes) assistant's remembered notes are the namespace
`chat_notes_<conversation id>`.

`ls` prints each key of the namespace, ordered by key:

```
<key>  <value as JSON>  updated=<time>
```

`no state in <ns>` when it has none. `get` prints the value as JSON; exit 1 with
`no state for <ns>/<key>` when the key is not set. `set` writes the value, parsed as
JSON when it is JSON and stored as a string otherwise, and prints the key's line; a
value that starts with `-` goes last, after the options and `--` (`oa state set ns key
--json -- -1`), or it is read as an option. `rm` deletes the key and prints `deleted <ns>/<key>`; exit 1 when it was not
set. The conversation id of a chat is the number `oa chat ls` prints first, and
`conversation.id` in the result of a turn of the chat task (`oa runs show <id>`).

```sh
oa state set chat_notes_3 language '"Answer in Czech."'
oa state rm chat_notes_3 language
```

Flags: `--json` (the API's answer), `--socket`. Exit 0, 1 as above, 2 for a wrong number
of arguments.

### `oa connector list|restart <name> [options]`

`list` prints every connector, tab-separated:

```
<name>  <state>  <transport>[ sandbox=bwrap][ net=allowlist|none][ unit=247-agent-connector@<name>]  pid=<pid>  restarts=<n>[  health=ok|failing(<n>)|unchecked][ error="..."]
<name>  up  builtin  pid=-  restarts=0                                                     # a built-in poller
```

States are `starting`, `up`, `down`, `stopped` and `external` (a connector in its own
unit that serves no ops). `health=` appears only for a manifest with `health:`.

`restart` kills one connector, resolves its secrets again and respawns it. A rotated
secret reaches the connector this way with the `file` backend. With `env`, or with
`systemd-credentials` reading `$CREDENTIALS_DIRECTORY`, the values are fixed when the
service starts, so run `systemctl restart 247-agent` instead. Output
`<name>  <state>  pid=<pid>`; exit 0 only when the connector is `up` afterwards. A
built-in poller, or a unit's connector without ops, is refused with the command to use
instead (exit 1). Flags: `--json`, `--socket`.

### `oa cost [options]`

Sums the model-call ledger.

| Flag | Meaning | Default |
|---|---|---|
| `--by <task\|model\|provider\|day>` | how to group | `task` |
| `--since <duration\|timestamp>` | the window start: `7d`, `24h`, `30m`, or any timestamp `Date` parses | `24h` |
| `--json` | the response as JSON | off |
| `--socket <path>` | the daemon socket | see above |

Output: a header `task  calls  in_tok  out_tok  cache_rd  cache_wr  usd  priced_by`, one
row per group, then `total since <timestamp>: $<usd>`; or `no model calls since
<timestamp>`. `cache_rd` and `cache_wr` are the cache-read and cache-write tokens.
`priced_by` names how the group's calls were priced (`table`, `provider`, `estimate` or
`unpriced`), or counts them when they differ, as in `table:40,unpriced:1`. An
`unpriced` call adds $0 to `usd`. When there are unpriced calls, a last line counts them:
`2 unpriced calls count as $0: the daemon could not price them`. `--json` returns the
body of [`GET /v1/cost`](api.md#get-v1cost), where `priced_by` is an object of counts. A bad `--since`
is a 400, exit 2; otherwise exit 0.

### `oa reload [options]`

Asks the daemon to re-read `agent.yaml`, the connector manifests and the tasks files and
apply them together, like `systemctl reload 247-agent`. Output: `ok <file>` per file, or
the issues on stderr followed by `reload refused: the previous config stays active`
(exit 1). When the files are valid but the connector set cannot be switched,
`reload failed: <error>` comes first and the same refusal follows (exit 1). A connector
that does not start does not fail the reload: it shows as `down` and is retried. On success `reloaded: <n> tasks`, with `; connectors: added …; removed …;
respawned …` when connectors changed, and `restart required for: db, socket, secrets`
on stderr when one of those three changed (still exit 0). Flags: `--json`, `--socket`.

### `oa health [options]`

Prints `GET /v1/health`: a status line, then one tab-separated line per check.

```
<ok|degraded|failing>  pid=<pid>  uptime=<s>s  tasks=<n>  runs=<n> pending, <n> in flight
dispatcher  <ok|failing>[ since=<timestamp>][ error="..."]
database    <ok|failing>[ error="..."]
connectors  <ok|degraded|failing>  up=<n>/<total>[ down=<name>,<name>]
```

Exit 0 when the status is `ok`; 1 when it is `degraded` or `failing`, or the daemon cannot
be reached. [Monitoring](../operations/monitoring.md#health) says what each status means.
Flags: `--json`, `--socket`.

### `oa metrics [options]`

Prints `GET /metrics`, the Prometheus text exposition, to stdout. Only `--socket`. Exit 0.

### `oa backup <file> [options]`

Writes a consistent copy of the daemon's database to `<file>` while the daemon runs
(`POST /v1/backup`). `<file>` is a path on the machine that runs `oa`, created with mode
0600. The copy is written to a hidden file in the same directory first, so `<file>`
either holds the whole copy or does not change. The request has no timeout.

| Flag | Meaning | Default |
|---|---|---|
| `--force` | replace `<file>` when it exists | off |
| `--socket <path>` | the daemon socket | see above |

Output: `wrote <file>`. Exit 1 when `<file>` exists without `--force`
(`<file> already exists; use --force to replace it`), when it cannot be written, or when
the daemon fails; exit 2 without exactly one file. [Backups](../operations/production.md#backups)
shows how to schedule it and how to restore.

### `oa help [command]`, `oa version`

`help` prints the top-level usage or one command's usage to stdout and exits 0 (`oa`
with no arguments prints the usage and exits 2). `oa <command> --help` and
`oa <command> -h` print the same usage as `oa help <command>` and exit 0. After a `--`, `--help` and `-h` are arguments, not
flags. `version`, `--version` and `-V` print the version.

## `247-agent-core`

```
247-agent-core [--config <agent.yaml>] [--log-level <level>]
```

| Flag | Meaning | Default |
|---|---|---|
| `-c, --config <file>` | the daemon configuration | `/etc/247-agent/agent.yaml` |
| `--log-level <l>` | `debug`, `info`, `warn` or `error`; overrides `log.level` from the file, also across reloads | `log.level`, else `info` |
| `-h, --help`, `-V, --version` | usage, version | |

Any other flag or a positional argument exits 2. An invalid configuration prints
`247-agent-core: invalid agent config <file>:` with the issues and exits 1.

Logs are JSON lines on stdout. The first lines of a start are `core.config_loaded`,
`core.started`, `api.listening`, `daemon.started` and `daemon.home` (the version and the
install root). The daemon does not wait for connectors to start, so their lines can come
before or after these. A connector that is still starting shows as `starting` in
`oa connector list`. Relative paths in `agent.yaml` resolve
against its directory.

If the socket file exists, the daemon probes it: a live daemon makes the start fail with
`another daemon is listening on <path>` (exit 1); a stale file from a dead daemon is
removed with a `api.stale_socket_removed` warning. The socket is created with mode `0660`.

| Signal | Effect |
|---|---|
| `SIGHUP` | reload: the same as `oa reload`, outcome in the log (`daemon.reloaded`, `daemon.reload_invalid`, `core.config_invalid`, `daemon.reload_needs_restart`). A `SIGHUP` that arrives while the daemon is still starting is logged as `daemon.signal` with `deferred: true` and applied once, as soon as the daemon is up |
| `SIGTERM`, `SIGINT` | stop: no new runs start, runs in flight get `shutdown.grace` to finish, the rest are aborted and run again on the next start; exit 0, or 1 if the stop is not done 10 s after the grace window. A run whose command, connector or agent program the same signal kills also runs again on the next start, instead of failing (`executor.children_killed`) |
| a second `SIGTERM` or `SIGINT` during the stop | exit at once with 143 (`SIGTERM`) or 130 (`SIGINT`), logged as `daemon.stop_forced`: the connectors are killed, and runs still in flight stay `running` with their attempt counted, for the next start to retry or fail |

Under a systemd unit with `Type=notify` (`NOTIFY_SOCKET` set), the daemon reports
`READY=1` once it has loaded its configuration, opened the database and bound the
socket (log line `systemd.ready`), `WATCHDOG=1` every third of `WatchdogSec=` while its
event loop runs, and `STOPPING=1` on SIGTERM or SIGINT. It sends each one with
`systemd-notify`, so the unit needs `NotifyAccess=all`. The daemon passes
`NOTIFY_SOCKET` to none of the programs it starts.

The daemon sets `OA_HOME` to its install root and puts `<root>/bin` and its own Node
first on `PATH` for everything it spawns. Exit codes: 0 after a clean stop, 1 on a
start-up failure or a crash, 2 on a usage error, 143 or 130 after a second stop signal.

## `247-agent-connector-host`

```
247-agent-connector-host [--config <agent.yaml>] [--socket <path>] <connector>
```

Runs one connector whose manifest says `managed_by: systemd`, as the
`247-agent-connector@<connector>` unit does. `--config` defaults to
`/etc/247-agent/agent.yaml`; `--socket` is where a connector with ops listens (default:
the manifest's `socket`, else `/run/247-agent-connector/<connector>/mcp.sock`). It logs
JSON lines on stderr, every line carrying `connector`.

It refuses to start (exit 1) when `agent.yaml` or a manifest is invalid, the connector
does not exist, its manifest is not `managed_by: systemd`, it has no `exec`, or a secret
it needs cannot be resolved. Other start failures exit 70; usage errors exit 2. A
`transport: none` connector that exits by itself ends the host with the child's code (a
child exit of 0 becomes 1, so `Restart=always` restarts it); a connector with ops is
started afresh for every connection from the daemon, reading its config and secrets
again. See [A connector in its own unit](../connectors/own-unit.md).

## Environment variables

| Variable | Who reads it | Meaning |
|---|---|---|
| `OA_CORE_SOCKET` | `oa`; connectors | the daemon socket when `--socket` is absent; set for every connector child (not for agent programs) |
| `OA_HOME` | the daemon, the host, the launchers | the install root; exported by every `bin/` launcher, else found by walking up from the running script to a directory with `bin/247-agent-core` |
| `OA_SECRET_<NAME>` | the `env` secrets backend | a secret's value, by upper-cased name; the prefix is configurable; removed from the `${env…}` template scope |
| `CREDENTIALS_DIRECTORY` | the `systemd-credentials` backend | where `LoadCredential=` files are, one per secret |
| `OA_CONNECTOR_NAME` | connectors, agent programs | the manifest's `name` |
| `OA_CONFIG_JSON` | connectors | the manifest's `config` as JSON with secrets rendered; the SDK deletes it after reading |

A connector child otherwise inherits only `HOME`, `LOGNAME`, `PATH`, `SHELL`, `TERM`,
`USER`, the locale and zone variables (`TZ`, `LANG`, `LANGUAGE`, `LC_*`) and the proxy and
CA variables (`HTTP_PROXY`, `HTTPS_PROXY`, `NO_PROXY`, `ALL_PROXY` in either case,
`NODE_EXTRA_CA_CERTS`, `SSL_CERT_FILE`, `SSL_CERT_DIR`) from the daemon, plus its
manifest's `env`.
