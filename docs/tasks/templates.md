# Templates and expressions

Two things in a tasks file look alike and are not: `${…}` templates, which fill in a
value, and bare JMESPath expressions in `filter` and `when`, which decide yes or no.
Mixing them up is the most common configuration mistake. This page has both.

## `${…}` templates

Anywhere a value is templated, `${ <expression> }` is replaced at run time. The
expression is JMESPath, a small query language for JSON: a dotted path reads a field,
`[0]` indexes a list, functions such as `join` and `length` transform values.

```yaml
args: { since_uid: "${state.email.last_uid}" }
payload: { kind: "${result.kind}", email: "${event.payload}" }
text: "Site change ready: ${event.payload.summary}\nApprove?"
cmd: ["bash", "-c", 'printf "hello (run %s)\n" "$1"', "--", "${run.id}"]
```

### What you can reach

| Name | What it is | Available |
|---|---|---|
| `event` | the event that triggered the run: `event.type`, `event.payload`, `event.correlation_id`, `event.id`, `event.source`, `event.origin` (`chat:<task>` when the chain began in that chat task, else `null`) | everywhere |
| `result` | the action's result | `emit`, `state_updates` and an `agent` action's `post` gates |
| `state` | the state store, as it was when the run started: `state.<namespace>.<key>` | everywhere |
| `secrets` | secret values, only as `secrets.<name>` | inside `action` only |
| `env` | the daemon's environment variables | everywhere |
| `run` | `run.id`, `run.task`, `run.attempt`, `run.event_id`, `run.correlation_id`, `run.workspace` | everywhere |
| `item` | the current element of an `emit … each` fan-out | that rule |
| `steps` | the results of earlier steps in a `sequence`: `steps[0]`, `null` when skipped | later steps only; `emit` and `state_updates` read `result.steps` |

With the `env` secrets backend, variables carrying its prefix are removed from `env`.
With `systemd-credentials` and no `dir`, `CREDENTIALS_DIRECTORY` is removed. A template cannot read
a secret around the rule, and an unsandboxed `shell` command starts from the same
reduced set.

### How a template renders

- A string that is **exactly one** `${…}` yields the expression's raw value: a number
  stays a number, an object stays an object, a list stays a list. `payload: ${item}`
  publishes the object; `stdin: ${event.payload}` sends JSON.
- Text around or between templates makes a **string**. Non-string values are JSON
  encoded, `null` becomes empty.
- `shell` `cmd`, `cwd` and `env` values always render to strings.
- Keys of an object are never templated, only values.
- A missing field is `null`, never an error: `${event.payload.missing}` renders empty
  in text and `null` as a whole value.

### Writing a literal `${`

Write `$${` where the text needs a literal `${`, such as a shell parameter expansion in
an inline script or a code sample in a `prompt`. `$${` renders to `${`.
The text after it is not an expression, but a later `${…}` in the same string still
renders: `$${name:-${run.id}}` gives `${name:-run_…}`.

```yaml
cmd: ["bash", "-c", 'since="$${1:-0}"; echo "since $since, token has $${#TOKEN} chars"', "--", "${state.feed.since}"]
```

Other `$` signs need no escape: `$1`, `$$` and `$HOME` render as written. Without the
escape, `${1:-0}` is not valid JMESPath and `oa validate` reports it. `${HOME}` is valid
JMESPath, so it renders as an empty string. `oa validate` warns about it.

A `$` directly before a template is read as the escape. To put a `$` before a value,
write it as a string literal in its own template: `${'$'}${event.payload.amount}`
renders `$42`. `oa validate` warns about `$${event.payload.amount}`, which renders the
text `${event.payload.amount}`.

The escape works only where templates render. A static field, such as `system` or a
`decide` question, cannot contain `${` in any form. Put such text in a `system_file`.

> [!WARNING]
> Inside a YAML flow mapping, the one written with braces, quote the template:
> `{ since_uid: "${state.email.last_uid}" }`. Unquoted, the `{` of `${` would start a
> nested map and the file would not parse. Block style needs no quotes.

### Where templates are not allowed

- `system` and `system_file` of an `llm` action, `system_file` of an `agent` action,
  and the `questions` of a `decide` action are static, so they can be cached and so
  inbound content cannot rewrite them. Put dynamic text in `prompt` or `state`.
- `secrets` may appear only inside `action`, only as `secrets.<name>`, never as a whole.
  `oa validate` refuses it anywhere else.

## `filter` and `when`: bare expressions

A trigger `filter`, an `emit` rule's `when`, a `sequence` step's `when` and an `agent`
gate's `when` are JMESPath expressions written directly, without `${…}`. Their result
is read for truth: `null`, `false`, an empty string, an empty list and an empty object
are false; everything else, including `0`, is true.

```yaml
trigger: { kind: event, type: email.received, filter: "payload.from == 'editor@example.com'" }
emit:
  - type: email.classified
    when: "result.kind != 'ignore' && result.confidence > `0.7`"
```

### What each field reads

Not every expression reads the same names. A filter reads one event, so it starts at
that event's fields. Everything else reads the run, so it starts at `event`, `result`
and the other names in [What you can reach](#what-you-can-reach).

| Field | Kind | Evaluated over | Names at the top |
|---|---|---|---|
| trigger `filter` | bare | the incoming event | `id`, `type`, `source`, `ts`, `correlation_id`, `parent_id`, `dedup_key`, `depth`, `origin`, `payload` |
| `wait` `for.filter` | bare, after its templates render | each incoming event | the same as a trigger `filter` |
| `${…}` inside a `wait` `for.filter` | template | the waiting run | `event`, `state`, `env`, `run`, and `steps` in a `sequence` |
| `${…}` in `action` | template | the run | `event`, `state`, `secrets`, `env`, `run` |
| `sequence` step `when`, `${…}` in a step | bare, template | the run and the earlier steps | `event`, `state`, `secrets`, `env`, `run`, `steps` |
| `agent` `post` gate `when`, `${…}` in a gate | bare, template | the run and the agent's result | `event`, `state`, `secrets`, `env`, `run`, `result`, and `steps` in a `sequence` |
| `emit` `when`, `each` | bare, template | the finished run | `event`, `result`, `state`, `env`, `run` |
| `${…}` in `emit` `dedup_key` and `payload` | template | the finished run, and the item of `each` | `event`, `result`, `state`, `env`, `run`, and `item` in a rule with `each` |
| `${…}` in `state_updates` | template | the finished run | `event`, `result`, `state`, `env`, `run` |

So a trigger filter reads `payload.from`, while `emit` `when` reads
`event.payload.from` for the trigger event and `result.kind` for the action's result.
`emit` and `state_updates` read the steps of a `sequence` as `result.steps`.

`oa validate` warns about a name that does not exist where it stands, such as a typo
like `evnt`, `event.payload.x` in a trigger filter or `payload.x` in `emit` `when`. The
warning names what to write instead. Such a name reads as null at run time. A field
of the payload that is itself called `event`, as in `payload.event`, is fine.

`for.filter` on a [`wait`](wait.md) is first rendered as a template against the waiting
run, and the rendered text is then evaluated as an expression over each incoming event.
That is how `payload.correlation_id == '${event.correlation_id}'` works.

## JMESPath in five minutes

| You want | Write |
|---|---|
| a field | `payload.from`, `payload.body.repository.full_name` |
| a string comparison | `payload.from == 'editor@example.com'` (single quotes) |
| a number or boolean comparison | `` payload.uid > `10` ``, `` payload.approved == `true` `` (backticks) |
| and, or, not | `a && b`, `a \|\| b`, `!a` |
| a fallback | `payload.result.summary \|\| payload.error` |
| text search | `contains(payload.subject, 'urgent')`, `starts_with(payload.from, 'bot@')` |
| a list's length | `` length(payload.items) > `0` `` |
| the first element | `payload.items[0]` |
| filter a list | `result.entries[?type == 'file']` |
| join strings | `join(', ', payload.missing)` |
| a number as text | `to_string(payload.number)` |

Numbers and booleans in backticks are JSON literals; forgetting them compares against a
field named `true`, which is `null`, so the comparison is always false.

## What `oa validate` checks

Before the daemon runs anything, `oa validate` compiles every template and every
expression and reports the file, the path and the mistake:

- a template that does not parse: an unterminated `${`, an empty `${}`, invalid
  JMESPath inside it. When the text reads as a shell expansion, the error says to
  write `$${`;
- a `filter` or `when` that is not valid JMESPath;
- `secrets` outside an action, or used as a whole;
- an `each` that is not a single `${…}`;
- a `${…}` inside a static system prompt or a `decide` question.

It cannot know what an event will contain, so a path that is misspelt renders `null`
at run time. Test the task with a real payload: `oa run <task> --event sample.json
--wait` shows the rendered result, and `oa emit <type> sample.json` tests the trigger
and the filter too.
