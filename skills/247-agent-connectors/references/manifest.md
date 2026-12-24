# Connector manifest

One file per connector under `connectors.d/`, or an entry in the `connectors:` list of
`agent.yaml`. Names must be unique across both.

```yaml
name: email                                   # [a-z][a-z0-9_-]*
exec: ["247-agent-connector-email"]           # any executable; argv, no shell; the install's bin/ is first on PATH
cwd: .                                        # relative to the manifest (optional)
transport: stdio                              # stdio = MCP server on stdin/stdout; none = emits only; acp = an ACP agent (below)
emits: [email.received]                       # documentation of the event types it publishes
ops: [fetch_new, mark_read, send]             # MCP tools the core may call; [] = any
config:                                       # passed as OA_CONFIG_JSON, secrets rendered
  user: "${secrets.email_user}"               # free-form: each connector defines its own
  password: "${secrets.email_pass}"           # (email: docs/connectors/email.md)
  incoming: { protocol: imap, host: imap.example.com, folder: INBOX }
  outgoing: { host: smtp.example.com, from: info@example.com, footer: "-- \nOffice" }
env: { NODE_ENV: production }                 # extra environment for the process
restart: { base: 1s, max: 60s }               # crash backoff, doubling; reset after 30s up
health: { interval: 60s, timeout: 10s, failures: 3 }   # stdio only: MCP ping every interval; 3 misses in a row = crash, respawn
managed_by: core                              # or systemd: runs in its own 247-agent-connector@email unit (below)
# socket: /run/247-agent-connector/email/mcp.sock   # with managed_by: systemd and stdio only: where the unit serves ops (this is the default)
```

- `config` and `env` values may use `${secrets.<name>}` and `${env.<VAR>}` only.
- `ops` is a security boundary: a task or an agent given this connector can call only
  the listed tools. Give an agent-facing connector a read-only op set and put `send` on
  a separate manifest if needed.
- The `emits` list is documentation and shape-checking, not a filter; `chat.message` in it
  also makes the connector one that `connector: chat` stands for.
- Use `transport: none` for a pure emitter (a webhook receiver, a bot that only
  forwards messages).
- `health` pings the MCP server; `none` and `acp` connectors have none and reject it
  (their process exit is watched anyway). `oa connector list` shows `health=ok`,
  `failing(n)` or `unchecked`; `connector.unhealthy` / `connector.health_failed` in the log.

## A connector in its own systemd unit

`managed_by: systemd` (default `core`) takes a process connector out of the daemon's
supervision: the template unit `247-agent-connector@<name>.service` runs
`247-agent-connector-host <name>`, which reads the same `agent.yaml` and manifest,
resolves the connector's secrets from the unit's own backend (its `LoadCredential=`
lines with `systemd-credentials`) and starts `exec` with the usual environment. Use it
for a connector that needs its own user, capabilities (a port below 1024), paths, or a
secret the daemon must not hold. The daemon never resolves its secrets.

- `transport: none`: the unit just runs it; `oa connector list` shows `external`, and
  restarts go through `systemctl restart 247-agent-connector@<name>`.
- `transport: stdio`: the unit serves MCP on `socket` (default
  `/run/247-agent-connector/<name>/mcp.sock`); the daemon connects to it with the usual
  backoff, `health` and `ops` allowlist, and `oa connector restart` reconnects, which
  respawns the process in the unit with fresh secrets.
- Not for `acp` agents (use `sandbox: bwrap`) or built-ins. Drop-ins keep
  `Group=247-agent` (config and core socket access). `docs/connectors/own-unit.md` has the steps.

## An ACP agent as a connector

```yaml
name: claude
exec: ["npx", "-y", "@agentclientprotocol/claude-agent-acp"]   # any Agent Client Protocol program
transport: acp
env: { ANTHROPIC_API_KEY: "${secrets.anthropic_api_key}" }     # the agent's own model key
sandbox:                                                       # run it in bubblewrap (acp only)
  backend: bwrap
  ro_binds: [/var/lib/247-agent/repos/site]
  network: { allow: [api.anthropic.com, registry.npmjs.org] }  # nothing else is reachable
session:                                                       # tools taken away per run (acp only)
  without:
    execute: { claudeCode: { options: { disallowedTools: [Bash, Monitor] } } }
    fetch: { claudeCode: { options: { disallowedTools: [WebFetch, WebSearch] } } }
```

`agent` actions name it with `connector: claude` and open one ACP session per run (the
core is the client, protocol version 1). It serves no ops and emits no events, so `ops`
and `emits` must be empty; `config` is refused (no `OA_CONFIG_JSON`: configure the program
through `env`). Same lifecycle as any process connector: crash backoff, `oa connector
restart` to re-read a key rotated in the `file` backend (`systemctl restart 247-agent` for
`env` or `LoadCredential=`), stderr as `connector.output`; `oa connector list`
shows `acp` as its transport, `sandbox=bwrap` when sandboxed and `net=allowlist` (or
`net=none`) when the sandbox restricts the network.

`session.without` maps an ACP tool kind to extra `_meta` for `session/new`: a run whose
task's `tools` lacks that kind gets the entry (several kinds merge: objects key by key,
lists joined without repeats; two entries that set one key to different values fail `oa
validate`). For claude-agent-acp, `claudeCode.options.disallowedTools` removes those
Claude Code tools from the session, so a task without `execute` never runs a read-only
command, which Claude Code runs without asking and the after-the-fact check would fail
the run on. `agent.session_opened` logs the kinds taken away (`without`). codex-acp and
opencode read no such key: leave it out of their manifests.

`sandbox` takes the same forms as on a `shell` action (`bwrap` or `{ backend: bwrap,
ro_binds, rw_binds, extra_args }`), plus `network`, and is the trust boundary `docs/internal/security.md` asks for:
the program runs for its whole life inside bubblewrap with the OS and the install
read-only, `defaults.agent.work_dir` the only writable path (every run's workspace and
the program's home, `<work_dir>/home/<name>`, for npm and Claude Code caches), the
listed binds, and nothing else: no core socket, no database, no config directory or
secrets file (their directories are masked), no other process, an environment of
`PATH`, `HOME`, `LANG` (when the daemon has it) and `OA_CONNECTOR_NAME` plus the
manifest's `env`. Put every
repository the tasks' `git-worktree` workspaces use in `ro_binds` (`rw_binds` only when
the agent itself must commit); `oa validate` refuses a repository the sandbox cannot see,
a bind or `work_dir` covering the daemon's files, and a `cwd` outside every bind. Needs
`bubblewrap` on the host; otherwise the connector stays `down` with the spawn error.

`network: { allow: [...] }` is the network allowlist. Without it the sandbox shares the
host's network. With it the sandbox has no network of its own and one way out, a
filtering HTTP proxy the daemon runs for this connector, to the listed targets:

- An entry is `host[:port]`: a hostname, `*.suffix` (every name below it, not the suffix
  itself), an IPv4 address or `[IPv6]`; the port is a number or `*`, default 443. So
  plain HTTP needs `host:80`. `allow: []` with no `allow_private` is no network at all.
- A name under `allow` reaches public addresses only. A host on the internal network or
  on the daemon's machine (a name that resolves to `127.0.0.0/8`, `::1`, `10/8`,
  `172.16/12`, `192.168/16`, `100.64/10` or `fc00::/7`) goes under
  `allow_private: ["gitea.internal:*"]`: same entries, names only, and it admits the
  host by itself. A name under `allow` that resolves privately is refused with a
  `sandbox.net_denied` reason that says `list the name under network.allow_private`. No
  name reaches a link-local address (`169.254.0.0/16`, `fe80::/10`, cloud metadata),
  under either list; an IP-address entry under `allow` reaches that address as it is.
- Start small: the model API (`api.anthropic.com`; `platform.claude.com` too for a
  claude.ai login) and, for an `npx` exec, `registry.npmjs.org`. A refused request is
  logged as `sandbox.net_denied` with host and port and counted in
  `oa_sandbox_net_requests_total{connector,result}`; add what the tasks really need
  (`github.com` for an agent that fetches) and `oa reload`, which respawns the agent.
- A forgotten registry shows as a connector that stays `down` with npm `E403` in
  `connector.output`.
- It limits where the agent talks, not what it says: HTTPS is tunnelled unread, so an
  allowed host that takes uploads is still a way out. List hosts, not whole clouds, and
  keep wildcards to suffixes you control.
- Only proxy-aware programs get out (Claude Code, Node, npm, curl, git over HTTPS; not
  git over SSH). `localhost` inside the sandbox is the sandbox's own.

Other
agents: Codex (`docs/examples/connectors.d/codex.yaml`: `@agentclientprotocol/codex-acp`,
configured through the `CODEX_CONFIG` JSON in `env`, used with `unasked_execute:
sandboxed` on the action), `gemini --experimental-acp`, and the list at
agentclientprotocol.com. The task's `tools`/`bash_allow` policy answers the agent's
permission requests, so prefer agents that ask before acting.

## Environment the supervisor provides

| Variable | Value |
|---|---|
| `OA_CORE_SOCKET` | The core's Unix socket path |
| `OA_CONNECTOR_NAME` | The manifest's `name` |
| `OA_CONFIG_JSON` | `config` as JSON, secrets rendered; read it once at start and delete it from the environment (`connectorEnv()` does) so child processes do not inherit it |

Plus the manifest's `env`, on top of a minimal environment: `HOME`, `LOGNAME`, `PATH`,
`SHELL`, `TERM`, `USER`, and the proxy, CA, locale and zone variables (`HTTP_PROXY`,
`HTTPS_PROXY`, `NO_PROXY`, `ALL_PROXY` in either case, `NODE_EXTRA_CA_CERTS`,
`SSL_CERT_FILE`, `SSL_CERT_DIR`, `TZ`, `LANG`, `LANGUAGE`, `LC_*`) when the daemon has
them. `${env.<VAR>}` in `config` and `env` sees the daemon's whole environment minus
secrets. An `acp` agent gets that minimal environment, `OA_CONNECTOR_NAME` and its `env`;
sandboxed, nothing of the daemon's environment beyond `PATH`, `HOME` and `LANG`. Stderr lines are logged by
the daemon as `connector.output`.

## The email connector (`connectors/email`)

IMAP or POP3 in (`incoming`), SMTP out (`outgoing`), each side optional. Ops `fetch_new`
(`{since_uid?, folder?, limit?}` → `{emails, last_uid}`; the task owns the cursor and
passes `last_uid` back, which on POP3 also confirms the batch and allows its deletion), `mark_read` (IMAP only) and `send` (the configured `footer` is
appended to every mail; `in_reply_to` threads replies). `initial: none` (default) makes
the first fetch skip mail already in the box. Full reference: `docs/connectors/email.md`.

## The ftp connector (`connectors/ftp`)

Files inside one remote directory over `sftp` (password or `private_key`, optional
`host_key_fingerprint`), `ftp` or `ftps` (`tls: explicit|implicit`). Ops `list`, `stat`,
`read`, `write`, `delete`, `rename`, `mkdir`, `sync`; every remote path is relative to
`root` and confined to it (on SFTP also through symlinks, resolved on the server; an
unpinned host key logs a warning at start), `read`/`write` are capped by `max_bytes`. Ops-only: a task fans
`list` out with `each: "${result.entries[?type == 'file']}"` and a `dedup_key` on path,
size and mtime (`connectors/ftp/examples/inbox-import.yaml`).

`sync` (`{local, remote?, prune?}` → `{local, remote, uploaded, bytes, pruned}`) uploads a
whole local directory, such as a built site, and with `prune: true` removes remote files
the local tree lacks. It is the one op that reads the local disk, and only under the
absolute directories listed in `local_roots`; the default `[]` disables it. Give agents
a manifest copy with `ops: [list, stat, read]` and `local_roots: []`. Full reference:
`docs/connectors/ftp.md`.

## The chat connector (`connectors/chat`)

One process speaks to one service, `config.backend`: `telegram` (default), `matrix`,
`slack`, `discord`, `whatsapp`, `signal`, `teams`, `messenger`, `google-chat`,
`mattermost`, `line`. Each has a page under `docs/connectors/chat/` and an example
`docs/examples/connectors.d/chat-<service>.yaml`; ops and events are the same on all.
Name each manifest after its service. `connector: chat` in a task then means every
connector with `chat.message` in `emits` and `send` allowed, or those that
`chat: { connectors: [telegram, slack] }` in agent.yaml lists: `send` and `ask` go to all
(result `{delivered: [{connector, …}], failed: [{connector, error}]}`), the first answer
wins, and a `chat` task answers in the chat it was asked in. A connector really named
`chat` takes the name for itself. Keep `close` in `ops`: the daemon calls it.

Telegram and Matrix:

A Telegram bot (`token`, `chat_id`; optional `allowed_chat_ids`, `approvers`, `poll_timeout`, `initial`,
`ask_options`), or a Matrix user with `backend: matrix` (`homeserver`, `token`, `chat_id`
as a quoted room id `"!…:server"` or alias `"#…:server"`; unencrypted rooms only). Push-style: long-polls the Bot API with the offset in state and emits
`chat.message` (`{text, from: {id, name, username}, message_id, chat_id, date, reply_to}`)
for every message in the configured chat, ignoring other chats. Ops `send`
(`{text, parse_mode?, reply_to?, correlation_id?, ref?}` → `{message_id, chat_id,
message_ids}`; plain text over the backend's limit goes out in parts), `typing`
(`{chat_id?}`) and `ask` (`{text, correlation_id, options?, tap_only?, ref?}` →
`{message_id, chat_id, options}`), which posts inline buttons
(`Approve`/`Reject` by default) and stores the question in state; a repeated `ref`
returns the first result and posts nothing (another message under a `ref` whose first
one went out partly fails); the tap, or a reply
naming an option, is emitted as `chat.reply` with `{correlation_id, approved, choice, text,
from, message_id, chat_id}` and the same `correlation_id` on the event. `approved` is true
for the first option. With `approvers` (Telegram user ids, or Matrix user ids `@…:server`),
only those users can answer; other answers are logged and ignored. `chat.message` carries
`forwarded` (true for a Telegram forward; always false on Matrix). `questions`
(`{chat_id?}` → `{chat_id, questions: [{message_id, chat_id, text, options, tap_only,
correlation_id, asked_at}]}`) lists a chat's open questions, and `answer` (`{message_id,
option, from: {id, name, username}, chat_id?, answer_message_id?, ref?}` → `{message_id,
chat_id, choice, approved, correlation_id, from}`) answers one for `from` as a tap would
(approvers, `tap_only` refused, exact option, first answer wins, confirmation `Recorded
<name> (<handle>)'s answer: <option>`, a `chat.reply` with the call's `ref`, which a tap's
has as `null`; a repeated `ref` returns the first result and finishes the reply and the
confirmation). `answer` believes `from`: a `connector` step that calls it lets whoever
starts its task choose who answered, and an agent gets it only when its grant names it
(`oa validate` warns then). With `emit_sent: true`
every posted message (each part of a split one) is also emitted as `chat.sent`
(`{kind, text, message_id, chat_id, options, tap_only, correlation_id, ref, reply_to,
part, parts, date}`); never trigger a task that posts on `chat.*` then, or it loops. On Matrix, ids are strings (event ids `$…`, room ids, user ids
`@…`) and `ask` lists the options with keycap reactions (1️⃣ 2️⃣ …, at most 10) that
the user taps, or replies with an option's text or number. Full reference:
`docs/connectors/chat.md`.

## The webhook connector (`connectors/webhook`)

Generic HTTP in, `transport: none`, no ops. `listen` (`{host, port}`, default
`127.0.0.1:8787`, or `{path, mode}` for a Unix socket), `routes` (each `path`, `event`,
optional `type_header` appending `.<header value>`, `dedup_header` for the delivery id (a route without one logs a warning at start),
`methods`, and `verify`: `{kind: github, secret}`, `{kind: gitlab, token}`, `{kind: slack|stripe, secret,
tolerance}`, `{kind: hmac, secret, header, algorithm, encoding, prefix, timestamp: {header,
signed, tolerance}}`, `{kind: token, token, header,
scheme}` or `{kind: none}`), `max_body`, `max_connections`, `drop_headers`,
`trust_proxy`. A timestamp outside `tolerance` seconds gets 401, and so does a request
whose headers fail the check, before its body is read. Payload
`{route, method, path, query, headers, content_type, body_format, body, remote,
received_at}` with the body parsed for JSON and forms; credential headers never stored.
Answers 202 emitted, 200 duplicate, 401 bad signature, 503 core down (retry). Full
reference: `docs/connectors/webhook.md`.

## The github connector (`connectors/github`)

GitHub REST, ops only, confined to `repos: [owner/name, …]` (`token`, optional
`api_base` for GHE). Every op takes `repo: owner/name` or `owner` + `repo` (default: the
first repo). List ops return `{repo, <items>: […]}` for the poller: `list_pull_requests`
→ `pull_requests`, `list_issues` → `issues`, `list_comments` → `comments`,
`list_commits` → `commits`, `list_workflow_runs` → `workflow_runs`, `search_issues` →
`issues`; plus `get_pull_request`, `get_pull_request_diff`, `get_issue` and the writes
`create_issue`, `update_issue`, `add_comment`, `add_labels`, `remove_label`,
`create_pull_request`. Full reference: `docs/connectors/github.md`.

## The jira connector (`connectors/jira`)

Jira Cloud (API v3, rich text converted from and to ADF) or Data Center (v2), ops only,
confined to `projects: [KEY, …]` (`base_url`; `email` + `api_token`, `token`, or
`username` + `password`). `search {jql, fields?, limit?}` → `{jql, issues}` with the query
wrapped as `project in (…) AND (…)`; `get_issue`, `list_comments`, `create_issue`,
`update_issue`, `add_comment`, `list_transitions`, `transition_issue` (by name, id or
target status). Poll it with `items: issues`, `item_key: key`. Full reference:
`docs/connectors/jira.md`.

## The stag connector (`connectors/stag`)

A student's IS/STAG (ZČU and other Czech universities), ops only, every one a read
(`base_url` such as `https://stag-ws.zcu.cz/ws/services/rest2`; `username` + `password`
with HTTP Basic, or `ticket` from `/ws/login`; optional `os_cislo` when the account has
several studies; `lang` `cs`|`en`). At start it picks the student role and fails on bad
credentials. `whoami` → `{os_cislo, user_name, name, email, faculty, …}`;
`list_exam_terms {subject?, upcoming?, registered?}` → `{terms}`, each flat with ISO local
times, `registration` (`not_open_yet`|`open`|`closed`|`cancelled`) and
`key = <id>@<hash of date, times, room, registration window, cancellation>`;
`list_subjects {year?, semester?}` → `{year, semester, subjects}` (ZČU leaves its
`exam_type` and `completion` empty);
`get_schedule {year?, semester?, from?, to?, all_dates?}` → `{…, actions}`;
`list_grades {year?, semester?, subject?}` (default every year) → `{year, semester, grades}`,
one per subject with `credit_*` (zápočet: type, result, date, attempt, teacher) and
`exam_*` (type, result, date, attempt, points, teacher), `completion`, and
`key = <subject>/<year>/<semester>@<hash of results, dates, attempts, points>`. Results
are codes: `credit_result` `S` granted, `N` not; `exam_result` `1`–`4` (`4` fails) or
`S`/`N`, `P`/`N`; `*_type` is the scale (`1|2|3|4`, `S|N`; `credit_type` empty at ZČU);
`completion` `A` completed, `S` in progress (`grades[?completion != 'A']` for open ones);
`list_semester_works {year?, semester?, subject?, only_mine?}` → `{year, semester, works}`,
one per block of a group with `topic`, `submit_from|until|late_until|resit_until`,
`state`, `state_text`, `points`, `max_points`, `result`, `min_points`, `max_submissions`,
`group_points|max_points|min_points|passed` (the group's running total, the only interim
points IS/STAG gives a student) and
`key = <group>/<block>/<topic|->@<hash of names, windows, deadlines, state, result>`.
Poll them with `item_key: key`: `items: terms` → `stag.exam_term_changed` (occupancy alone
never changes a key); `items: "grades[?credit_result || exam_result]"` →
`stag.grade_changed`; `items: works` → `stag.semester_work_changed` (another submission
alone never changes a key). `get_subject_info {subject: "KIV/SU", year?, max_chars?}` reads
the public catalogue (no student data sent) → `{subject, name, credits, taught_winter,
taught_summer, exam_type ("Zkouška"|"Zápočet"), credit_before_exam, exam_form,
grading_scale, credit_scale, guarantors, teachers, requirements, annotation, overview,
workload, …, truncated}`; an unknown subject fails. Full reference: `docs/connectors/stag.md`.

## Using an existing MCP server

```yaml
name: github
exec: ["github-mcp-server", "stdio", "--read-only", "--toolsets", "pull_requests,issues"]
transport: stdio
ops: []                                        # list what it serves, then pin the ones you use
env: { GITHUB_PERSONAL_ACCESS_TOKEN: "${secrets.github_token}" }
```

Its tools return their own shapes (often a bare array: leave the poller's `items` out);
run an op with `oa run` before writing `items` and `item_key`. The bundled `github`
connector is the scoped alternative.

Turn its ops into events with the built-in poller below, or with a cron task that calls
the op and fans out with `emit … each` and a `dedup_key` when the op takes a cursor.

## Built-in poller (no process)

```yaml
name: github_prs
builtin: poller                               # instead of exec; transport is none, no ops
config:
  schedule: "*/5 * * * *"                     # cron, 5 or 6 fields; optional tz
  connector: github                           # a process connector that serves the op
  op: list_pull_requests
  args: { owner: acme, repo: site, state: open }   # ${secrets.<name>} / ${env.<VAR>} allowed
  items: "pull_requests"                      # JMESPath over the result → array (default: the result)
  item_key: "number"                          # JMESPath over one item → string or number
  event: github.pr_opened                     # one event per new key, the item as payload
  first_run: emit                             # or skip: remember what exists, emit nothing
  keep: 1000                                  # seen keys remembered
  timeout: 30s                                # per op call (optional)
```

- Seen keys: `GET|DELETE /v1/state/<name>/seen`. Events carry `source: <name>` and
  `dedup_key: <name>:<key>`, so a reset never re-emits an item the store already has.
- A tick during a running poll is skipped; a failed poll logs `poller.failed` and waits
  for the next tick. Nothing is emitted and the seen list is untouched on failure.
- `cwd`, `env`, `health`, `ops` and `transport: stdio` are errors on a built-in.
  `emits` defaults to `[event]`. `oa validate` checks the target connector exists, is a
  process and allows the op.

## Fake connector for tests

Point `exec` at a TypeScript file; Node runs it from source because the SDK has no
local imports. Put test data in `config`.

```yaml
connectors:
  - name: email
    exec: [node, packages/core/test/fixtures/fake-email.ts]
    emits: [email.received]
    ops: [fetch_new, mark_read]
    config:
      mails:
        - { uid: 1, message_id: "<m1@x>", from: editor@example.com, subject: Spring event, body: Please add it. }
  - name: ftp
    exec: [node, packages/core/test/fixtures/fake-ftp.ts]
    ops: [list, stat, read, write, delete, rename, mkdir]
    config:
      files: { "incoming/orders.csv": "id;qty\n1;2" }     # the in-memory tree it serves
```
