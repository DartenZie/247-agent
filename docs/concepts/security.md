# Security

This page explains what the daemon trusts, where secrets live, and how an agent is
kept from doing harm. Read it before you give an agent a repository or a credential.

## Who is trusted

The daemon and the connectors it starts all run as one unprivileged system user,
`247-agent`. Anything running as that user is trusted: it can reach the daemon's socket
and read the other processes' environments. That is fine for the daemon's own code and
for connectors you installed. It is not fine for anything that executes content the
daemon did not write: an agent working from an email, or a build of what that agent
produced. Those run inside a **sandbox** that hides the socket, the database, the
configuration and the other processes.

## Secrets

Configuration never contains a credential. It contains a name:

```yaml
env: { LFTP_PASSWORD: "${secrets.ftp_pass}" }
```

The value comes from a **secrets backend** at run time: an environment variable, a
file readable only by the service user, or a systemd credential. The daemon resolves
only the names a run actually uses, hands them to that one action or connector, and
never writes them to the database, a log line, an event or an agent transcript.

Three rules follow from that:

- A connector receives only the secrets its manifest names, once, when it starts.
- A `shell` command does not inherit the daemon's environment. The daemon removes the
  variables the secrets backend reads from before it starts the command, so the command
  gets a secret only through its own `env`.
- A model provider's key is used inside the daemon for that one call.
- An agent never receives a deploy credential. The agent program's own model key is
  in its manifest, nowhere else. Publishing is a separate task, the only one that holds
  the SFTP password or the push token.

## Untrusted content

Emails, chat messages, webhook bodies and ticket text come from outside. They enter a
prompt as data inside a delimited block, and the system prompt says so. But the real
protection is not the prompt. It is the capability surface: what the agent is allowed
to do at all.

Also check who sent it. Anyone can forge the `From:` address of an email. A trigger
filter that lets mail reach a model or an agent should also require the receiving
server's DMARC result, as described in [Trust the sender](../connectors/email.md#trust-the-sender).

## How an agent is confined

An `agent` action is confined on four levels. Use all of them.

1. **A fresh workspace per run.** A git worktree on its own branch, or an empty
   temporary directory. The agent never edits your base checkout. The workspace is
   kept when the run succeeds, for the gates and for inspection, and removed when it
   fails.
2. **An explicit allowlist.** `tools` names the kinds of tool the agent may use, such
   as reading, editing and executing. `bash_allow` lists the exact commands it may run.
   Every permission request the agent makes is judged against these, per call, never
   granted "always". Paths must stay inside the workspace. A tool the agent used
   without asking is judged after the fact, and a violation cancels the session and
   fails the run, so a result produced outside the policy never routes anywhere.
3. **A sandbox around the program.** The agent program itself runs in bubblewrap when
   its manifest says so: the operating system and the install read-only, one writable
   directory for workspaces, the repositories you list, and nothing of the daemon's.
   With a **network allowlist** it can reach only the hosts you name, through a
   filtering proxy; a request anywhere else is refused and logged, which is also how
   you learn what an agent wanted.
4. **Deterministic gates and a human.** After the agent reports `done`, the gates run:
   a build, the tests, a commit. A failing gate fails the run. Git in a gate ignores
   hooks and the fsmonitor program, and a workspace whose `.git` the agent replaced
   fails before the gates. For anything high-impact, a `wait` for your approval on
   chat sits between the agent and the task that publishes.

Hard limits back all of this: a cap on tool calls, a dollar budget, and a wall-clock
timeout, each of which cancels the session.

## Shell steps that run untrusted code

A `shell` action that builds or tests what an agent produced is running untrusted
code. Give it `sandbox: bwrap`, or set `defaults.sandbox: bwrap` in `agent.yaml` and
opt out only for the publishing step, which needs the network and its secret.

## What chat can start

A `chat` assistant starts nothing itself unless its action lists it: `tasks` for the
tasks it may run, `events` for the event types it may publish
([Starting things from chat](../tasks/chat.md#starting-things-from-chat)). The daemon
checks each request in code: only a turn your message opened can act, never one that
reports an event; it never starts a `chat` task, a paused task or one with
`chat: false`, and never publishes the daemon's or the chat's own event types. An event
it publishes also ends the waits of runs that wait for it, so do not list a type a task
waits on as an approval unless chat may approve.

For a task in the action's `confirm`, the request is not enough: the daemon posts a
question in the chat, and only a person's tap on **Start** starts the task
([Confirming with a tap](../tasks/chat.md#confirming-with-a-tap)). The question shows
the task and its payload as the daemon will pass them, and the assistant cannot answer
it. An answer counts only when it carries the chat connector's name as its source and
answers that question. The daemon does not check who sets an event's source: whoever can
run `oa` on the server can publish such an answer, and can start the task with `oa run`
anyway. The assistant also cannot publish an event that would start the task. `confirm`
covers what chat does directly: a task that chat may start without a tap, and whose
events start the confirmed task, opens a path without a question. `chat: false` on a
task closes every path from chat.

A task with `chat: false` is never started by anything a chat conversation set off,
however many steps later, and a run of it never resumes on such an event. The daemon
tracks this with the event's `origin` and enforces it in code, whatever the model was
told; you, `oa run`, `oa emit` and the API are not affected. Put it on every task whose
effect you would not want to follow from a misread sentence:

```yaml
tasks:
  - name: deploy_site
    trigger: { kind: event, type: site.deploy_requested }
    chat: false
    action: { kind: shell, cmd: ["./deploy.sh"] }
```

The origin travels from an event to the events it causes inside the daemon, and when
chat answers a run's `wait`, everything that run publishes afterwards carries it too.
These carry no origin, so a task with `chat: false` can still start from them:

- a chain that leaves the daemon and comes back: a mail a task sends that someone
  answers, a webhook or a poll that sees what chat changed. The one exception is the
  `chat.reply` of a question the assistant answered for someone, which carries the
  origin;
- a state key one task writes and another reads;
- `oa emit` or `oa run` called from a `shell` step;
- `loop.detected` and `budget.exceeded`, also when a chat conversation set them off;
- the `task.<name>.succeeded`, `.failed` and `.cancelled` events of a chat turn that
  your own message opened.

The veto stops events, not the steps of a run that is already going. When chat answers
the question of a task without `chat: false`, that run carries on with its next steps,
such as the `git push` after an approval. Give such a task `chat: false` itself if chat
must not approve it, and give the tasks at the end of the paths above `chat: false`
too. When the veto stops a task, the daemon publishes `chat.refused`
([Events](../reference/events.md#when-chat-cannot-start-a-task)).

When the assistant answers a question for someone
([Answering questions](../tasks/chat.md#answering-questions)), the answer is recorded for
the one person who wrote in the chat, never for a name the model gives, and the
connector's `approvers` applies to that person. The `chat.reply` it causes carries the
chat's origin, so a task with `chat: false` neither starts on it nor resumes on it,
whatever it waits for. The assistant is refused before it answers when that would happen,
and tells the person to tap. A tap carries no origin.

A `connector` step that calls the chat connector's `answer` names the person itself, so
whoever can start that task chooses who answered. An agent never gets `answer` unless its
task names it.

## What the automation builder opens

The [automation builder](../recipes/automation-builder.md) lets an agent write changes to
the configuration and applies one when a person answers **Apply**. To apply it, the
daemon's user must be able to write `/etc/247-agent`, which the installer otherwise keeps
closed to it. Once you open it:

- Every process that runs as `247-agent` can change the configuration and its git
  history: the daemon, every `shell` step without a sandbox, and every connector. The
  next reload runs what they wrote.
- Git in `/etc/247-agent` runs hooks and settings that this user can write, so run git
  there only as that user, never as root.
- Whoever may answer the question decides what runs on the server: set the chat
  connector's `approvers`.

The agent itself stays confined: its sandbox shows it the repository's history read-only
and hides the live directory, so it changes nothing until the question is answered.

## A connector with more privileges

A connector that must bind a port below 1024, read another user's files or hold a
credential the daemon should not see runs in its own systemd unit, with its own user
and its own credentials. The daemon talks to it over a socket and never resolves its
secrets. See [A connector in its own unit](../connectors/own-unit.md).

## Checklist before going live

- Every credential is a `${secrets.<name>}` reference. `grep` your config for anything
  that looks like a key.
- Every `agent` task has `tools` and `bash_allow` as small as they can be, a budget, a
  tool-call cap and a timeout.
- The agent program's manifest has `sandbox: bwrap` with `network.allow` listing the
  model API and the package registry, and every repository the tasks use in
  `ro_binds`.
- Publishing is its own task, triggered by success, and the only holder of the deploy
  secret.
- A task listens on `task.*.failed` and `budget.exceeded` and tells you.
- Every task that deploys, pays, deletes or writes outside the daemon has `chat: false`
  unless you mean chat to reach it.

Next: [Tasks](../tasks/index.md) to start writing, or
[Production](../operations/production.md) for the systemd setup.
