# `connector`

Call one operation on a connector: fetch new mail, send a message, write a file, label
a pull request. The daemon is the client; the connector does the work. No model is
involved.

## The smallest example

```yaml
tasks:
  - name: fetch_email
    trigger: { kind: cron, schedule: "*/2 * * * *", overlap: skip }
    action:
      kind: connector
      connector: email
      op: fetch_new
      args: { folder: INBOX, since_uid: "${state.email.last_uid}" }
    state_updates:
      email.last_uid: ${result.last_uid}
    emit:
      - type: email.received
        each: ${result.emails}
        dedup_key: "email:${item.message_id}"
        payload: ${item}
```

`connector` names a manifest, `op` one of the operations it exposes, and `args` the
operation's input. Every value in `args` is templated, and a value that is exactly one
`${…}` keeps its type: `limit: ${event.payload.limit}` passes a number.

`connector: chat` is special when no connector has that name: it means [every chat
connector](../connectors/chat.md#use-several-chats), or those `chat.connectors` of
`agent.yaml` lists.

Each connector's page lists its operations with their inputs and results:
[email](../connectors/email.md), [ftp](../connectors/ftp.md),
[chat](../connectors/chat.md), [github](../connectors/github.md),
[jira](../connectors/jira.md), [stag](../connectors/stag.md).

## What the result is

The operation's structured result, as the connector returns it. `${result.emails}` or
`${result.message_id}` in `emit` and `state_updates` read into it. A connector that
returns plain text instead is parsed as JSON when the text is JSON, and kept as a
string otherwise.

## Failures

| What happened | Outcome |
|---|---|
| the connector is still starting, as just after the daemon starts | the operation waits for it, within `timeout` and for 30 seconds at most, and runs once the connector is up |
| the connector is down (crashed and waiting to restart, or it cannot start), or it was still starting when `timeout` or the 30 seconds ran out | the attempt fails with `connector "<name>" is not running`, before anything is sent, and is retried under the task's `retry` policy |
| the operation reported a transient error (it did not take effect and can succeed later, or it is safe to repeat) | the attempt fails with the connector's error text and is retried under the task's `retry` policy |
| the operation reported any other error (a bad path, a rejected request, an API error) | the run fails with the connector's error text, without retry |
| `op` is not in the manifest's `ops` list | the run fails without retry |
| `connector` names no manifest | the run fails without retry |
| no answer came: the call took longer than `timeout`, the task's `timeout` cut it off, or the connector exited mid-call | the run fails without retry |

The connector decides which of its errors are transient, because only it knows whether
a failed operation may have taken effect. The bundled connectors follow one rule:

- Always transient: the service could not be reached, so nothing was sent, a rate limit
  (HTTP 429), and a service that says it is unavailable (HTTP 503).
- Transient for an operation that only reads or can run twice, such as listing issues or
  reading a file: also a timeout, a connection that broke, and any other server error
  (HTTP 5xx).
- Never transient for a write that may have gone through, such as creating an issue,
  posting a message or uploading a file: a timeout, a broken connection, or a server
  error after the request was sent.

So a short outage or a rate limit costs an attempt, not the message. Set `retry` on the
task to use it; with the default of one attempt, a transient error fails the run as any
other. Each connector page lists its transient errors.

Every other operation error is deliberately not retried: a path that does not exist or a
request the API rejected will not succeed on a second try.

> [!NOTE]
> The email connector's `send` is the one exception. It retries an SMTP connection that
> broke or timed out, as mail servers do. In the rare case where the server took the
> message before the connection broke, the recipient gets it twice.

A call that got no answer is not retried for the same reason as a write that timed out.
The connector may have finished the operation, or may still be running it, so a second
call could send the mail twice or run two syncs on the same folder. The error ends with `it may have taken
effect`. Check the remote side, then replay the event if the operation did not happen.

A stop of the daemon is the exception. When `shutdown.grace` ends before the call does,
or the connector exits or is already gone while the daemon stops (the stop signal can
reach the connectors too), the run does not fail: it runs the same attempt again after
the restart, so the operation can run a second time.

> [!TIP]
> The manifest's `ops` list is a boundary, not just documentation. Give an agent a copy
> of a manifest with the read-only operations, and keep `send`, `write` and `delete` on
> the manifest your deterministic tasks use. See [Connectors](../connectors/index.md).

## Timeout

`timeout` bounds one call; the default is 60 seconds. The task's own `timeout` still
bounds the whole attempt. Set it longer than the slowest call you expect: a call that
runs past it fails the run without retry (see [Failures](#failures)).

```yaml
action:
  kind: connector
  connector: ftp
  op: sync
  args: { local: /var/lib/247-agent/repos/site/dist, remote: ".", prune: true }
  timeout: 5m
```

## Turning an operation into events

An operation that lists what exists now (open pull requests, issues with a label, files
in a folder) becomes an event source without a task at all: the built-in
[poller](../connectors/poller.md) calls it on a schedule and publishes one event per
new item. An operation that takes a cursor and returns only what is new, like
`fetch_new` above, is better driven by a cron task with `state_updates` and
`emit … each`, as in the example.

## Fields

| Field | Required | Default | Meaning |
|---|---|---|---|
| `connector` | yes | | the manifest's `name` |
| `op` | yes | | the operation to call |
| `args` | no | `{}` | the operation's input; values templated |
| `timeout` | no | `60s` | the limit for this one call, from `1ms` to `24d` |
