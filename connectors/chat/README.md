# Chat connector

A chat bot for the human-in-the-loop parts of a workflow, on the service `backend` names.
How to configure and use it, every op, event and state key:
[`docs/connectors/chat.md`](../../docs/connectors/chat.md), and one page per service under
`docs/connectors/chat/`. Example manifests: `docs/examples/connectors.d/chat*.yaml`.

## Development

```
connectors/chat/src/
  main.ts         runConnector: starts the config's backend, then shared/tools.ts
  backends.ts     the list of services
  shared/
    engine.ts     ChatEngine: every op and the handling of messages and taps, over a ChatDriver
    backend.ts    defineBackend: a name, a config schema, a start function
    outbox.ts     the ref store (state `refs`), part-by-part delivery, chat.sent
    answers.ts    pure: the checks of `answer`, the answered record, the open-question list
    split.ts      pure: cut plain text over a limit at paragraphs, lines, spaces, then hard
    options.ts    pure: what a button carries, matching a typed answer, numbered lists
    config.ts     the config keys every service has
    http.ts       the listener of a service that pushes
    socket.ts     a WebSocket that reconnects
    retry.ts      untilTaken: hand an event to the core until it takes it
    tools.ts      the six ops (zod inputs) over the Bot interface
    testing.ts    FakeCore for tests
  telegram/ matrix/ slack/ discord/ whatsapp/ signal/ teams/ messenger/ google-chat/ mattermost/ line/
```

To add a service: write its folder on the pattern of `telegram/`, add it to `backends.ts`,
and write its page and example manifest.

The tests of `telegram/` and `matrix/` are the widest, since they also cover the engine
and its older twin; the other folders test what is their own.

Tests run without the network: `telegram/test-helpers.ts` has a fake Bot API behind the injected
`fetch` (records every call, answers with defaults or scripted responses and failures)
and an in-memory core (`state`, `events` with `dedup_key`). `bot.test.ts` covers the ops,
the ask → reply flow for buttons and text replies, answers from users not in `approvers`, foreign chats, offset persistence and
the poll loop's backoff, and `chat.sent`, `ref` (repeats, races, a restart, a lost
event re-emitted, the bound), splitting with a resume after a failed part, `typing` and
`tap_only`, and the `answer` op: answered as a tap, every refusal changing nothing, a
repeated `ref` (also after a restart), a tap and an answer at once, a stop between the
record and the `chat.reply` finished by the repeat or the next tap (the confirmation
too), answered questions evicted before open ones, the confirmation's name escaped,
`forwarded`, and `questions`. `matrix-bot.test.ts` does the same for Matrix against a fake
homeserver behind `fetch`: alias resolution, reactions and text replies as answers,
ignored edits and encrypted rooms, the `since` cursor, a limited timeline's gap filled from `/messages`, a rejected
`since` token, a retried batch and the 429 wait, plus the ref-derived transaction ids
(the fake homeserver answers a repeated transaction id with the first event), splitting
by bytes, the typing indicator cleared by the next message, and `answer` and `questions`
against reactions. `split.test.ts` covers
the cut points. `tools.test.ts` lists the registered tools over an in-memory MCP transport and checks their names against the `ops` of `docs/examples/connectors.d/chat.yaml`.
The Matrix backend also runs against a real Synapse in the smoke rig (Telegram has no
server one can run):

```
npm run smoke:connectors -- chat       # test/smoke/compose.yaml + smoke.mjs
```

To try the real thing by hand:

```
OA_CORE_SOCKET=/tmp/x.sock OA_CONNECTOR_NAME=chat \
OA_CONFIG_JSON='{"token":"123:ABC","chat_id":123456789,"poll_timeout":5}' \
bin/247-agent-connector-chat
```

then send MCP JSON-RPC on stdin (`initialize`, then `tools/call` with
`{"name":"ask","arguments":{"text":"Deploy?","correlation_id":"cor_test"}}`), or point a
local `agent.yaml` at the built connector and use `oa run … --wait` on an approval task;
`oa emit chat.reply` is not needed, the tap is.

`packages/core/test/fixtures/fake-chat.ts` is the fake for the core's integration test
and for trying task files without Telegram: `ask` answers itself after `delay_ms` with a
`chat.reply` of the same shape (approved unless `config.approve` is false), `send` records
the text in the `sent` state key. `emit_sent: true` and `split_at: <n>` switch on
`chat.sent` and splitting, `auto_reply: false` leaves every question open, and
`allowed_chat_ids` lists the other chats `chat_id` may name. `questions` and `answer`
reuse `shared/answers.ts` with `approvers`, a test-only `tap` op answers as a person's tap, and
`answer_ops: false` leaves both ops out, as an older connector. As on the real connector,
the result and events carry the op's chat, a repeated `ref` follows the same hash rules,
and a `ref` used by the other op is refused. Every call is logged in the `calls` state
key; `packages/core/src/integration.chat.test.ts` drives it.

```
npm run build
node packages/cli/dist/main.js validate docs/examples/connectors.d/chat.yaml
```
