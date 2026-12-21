# Templates and expressions

Two different things look alike; mixing them up is the most common config bug.

| Where | Syntax | Evaluated as |
|---|---|---|
| Any value in `action`, `emit[].payload`, `emit[].dedup_key`, `emit[].each`, `state_updates`, `wait.for.filter` (rendered first) | `${ <JMESPath> }` | template over the scope below |
| `trigger.filter`, `emit[].when`, sequence step `when`, a `post` gate's `when` | bare JMESPath, no `${…}` | truthiness decides |

## Scope

| Name | What it is | Available in |
|---|---|---|
| `event` | The trigger event (`event.type`, `event.payload`, `event.correlation_id`, `event.id`, `event.source`). For `oa run --event f.json` the given event, under the `manual.run` event's ids | everywhere |
| `result` | The action's result | `emit`, `state_updates` and an agent's `post` gates |
| `state` | KV snapshot at run start: `state.<namespace>.<key>` | everywhere |
| `secrets` | Secret values, only as `secrets.<name>` | `action` only, never a `wait` `for.filter` |
| `env` | The daemon's environment (minus the secrets backend's variables) | everywhere |
| `run` | `{id, task, attempt, event_id, correlation_id}` | everywhere |
| `item` | Current element of an `emit[].each` fan-out | that emit rule |
| `steps` | Earlier step results in a `sequence` (`steps[0]`, `null` if skipped) | later steps only; `emit` and `state_updates` read `result.steps` |

What each field is evaluated over:

| Field | Evaluated over | Names at the top |
|---|---|---|
| `trigger.filter`, the bare part of `wait.for.filter` | the incoming event itself | `id`, `type`, `source`, `ts`, `correlation_id`, `parent_id`, `dedup_key`, `depth`, `origin`, `payload` |
| `${…}` in `action` (a `wait.for.filter`'s templates too) | the run | `event`, `state`, `secrets`, `env`, `run`; `steps` inside a `sequence` |
| sequence step `when` | the run and earlier steps | as above, with `steps` |
| agent `post` gate `when` and its `${…}` | the run and the agent's result | as above, plus `result` |
| `emit.when`, `emit.each`, `${…}` in `state_updates` | the finished run | `event`, `result`, `state`, `env`, `run` |
| `${…}` in `emit.payload`, `emit.dedup_key` | the finished run | as above, plus `item` in a rule with `each` |

So `payload.from` in a trigger filter is `event.payload.from` in `emit.when`.
`oa validate` warns about a root the field does not have (`event.payload.x` in a filter,
`payload.x` in `emit.when`) and names what to write.

## Rendering rules

- A string that is exactly one `${…}` yields the expression's **raw value**: a number
  stays a number, an object stays an object. `stdin: ${event.payload}` sends JSON.
- Text around or between templates makes a string; non-string values are JSON-encoded,
  `null` becomes empty.
- `shell.cmd`, `cwd` and `env` values render to strings.
- Inside YAML flow mappings `{ … }` quote the template, because `{` starts a nested map:
  `{ since_uid: "${state.email.last_uid}" }`. Block style needs no quotes.
- `emit[].each` must be a single whole `${…}` rendering to an array.
- `$${` is a literal `${`: write `$${1:-0}` or `$${#TOKEN}` in an inline bash script or
  a prompt. `$1`, `$$` and `$HOME` need no escape. An unescaped `${HOME}` is valid
  JMESPath and renders empty; `oa validate` warns. A `$` before a value is
  `${'$'}${event.payload.amount}`, not `$${…}`. Static fields (`system`, `decide`
  questions) refuse `${` in any form; use `system_file`.

## JMESPath reminders

- String literals in single quotes: `payload.from == 'x@y.cz'`.
- Number and boolean literals in backticks: `` payload.approved == `true` ``,
  `` payload.uid > `10` ``.
- `||` and `&&` for logic, `!` for not, `contains(payload.subject, 'urgent')`,
  `starts_with(payload.from, 'bot@')`, `length(payload.items) > `0``.
- Fallback: `payload.result.summary || payload.error`.
- Missing keys evaluate to `null` (falsy), so `payload.kind == 'x'` is safe when
  `kind` is absent.

## Examples

Each snippet below is a fragment of a task, not a whole task file.

Trigger filter, only the trusted sender's mail:

```yaml
trigger: { kind: event, type: email.received, filter: "payload.from == 'editor@example.com'" }
```

Connector arguments with fallback text (a notify task):

```yaml
args: { text: "[247-agent] ${event.type} (${event.payload.task}): ${event.payload.error || event.payload.spent_usd || 'ok'}" }
```

Pass a template into a bash script safely, as an argument:

```yaml
cmd: ["bash", "-c", 'printf "hello (run %s)\n" "$1"', "--", "${run.id}"]
```

Or pass it through the environment:

```yaml
cmd: ["bash", "-c", 'echo "core said: $GREETING"']
env: { GREETING: "${event.payload.greeting}" }
```

Approval correlation in a `wait` action:

```yaml
for: { type: chat.reply, filter: "payload.correlation_id == '${event.correlation_id}'" }
```

`oa validate` checks the syntax of every template and expression, rejects `secrets`
outside `action` and rejects `${secrets}` as a whole.
