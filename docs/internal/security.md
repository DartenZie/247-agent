# Security

The trust model, what each sandbox hides and keeps, how secrets flow, and the layers
around an agent. Open it when touching `packages/core/src/actions/sandbox*.ts`,
`connectors/net-proxy.ts`, `secrets/`, `connectors/child-env.ts`, the units, or
anything that moves a credential or a process across the boundary described here. The
user-facing explanation is [`../concepts/security.md`](../concepts/security.md).

## The trust model

The daemon's uid is the boundary. The core and the connectors it spawns run as
`247-agent`; any process with that uid can connect to the socket API, which has no
authentication of its own, and read the other processes' environments through
`/proc/<pid>/environ`. A process running as `247-agent` is therefore trusted by
definition, and the daemon's own code and the connectors an operator installed are
meant to be. Everything that executes content the daemon did not write, an `agent`
action or a `shell` step marked untrusted, must not run with that reach: it runs in a
sandbox that unshares the pid namespace and hides the socket, the database, the
configuration and the daemon's environment. Moving secrets from the environment to a
file or a pipe would change nothing; only the namespace split does.

The one listener outside the socket is the optional metrics endpoint (`metrics.listen`,
`api/metrics-server.ts`): TCP, no authentication, `GET`/`HEAD /metrics` only, sharing no
route with the socket API, so a client that reaches it reads the exposition (task,
connector and model names, counts, spend) and changes nothing. It is off by default and
a bare port binds `127.0.0.1`. An unsandboxed step on the host network can read it like
any local process; no metric carries a secret or an id.

The units add the OS layer: `User=247-agent`, `ProtectSystem=strict`, `PrivateTmp`,
`NoNewPrivileges`, `RuntimeDirectory` for the socket, `StateDirectory` with
`StateDirectoryMode=0750` for the database and workspaces, which no other local user
reads. A setuid `bwrap` does not work under `NoNewPrivileges=yes`, and sandboxing needs
unprivileged user namespaces, which Ubuntu 23.10+ restricts through AppArmor
(`kernel.apparmor_restrict_unprivileged_userns`). Unit options stop bwrap too:
`RestrictNamespaces=`; `ProtectKernelTunables=yes`, `ProtectKernelLogs=yes` and any
`ReadOnlyPaths=`/`InaccessiblePaths=` under `/proc` (an overmount on `/proc` makes the
kernel refuse the fresh `--proc` mount in a user namespace); `RestrictSUIDSGID=yes`
(systemd answers `openat2` with `ENOSYS`); `ProcSubset=pid`; a `SystemCallFilter=` without
`@mount` (`SIGSYS`). `docs/operations/production.md` lists each with bwrap's message.

When anything active is in bwrap, the core runs `true` in a sandbox at start and on
reload (`actions/bwrap-probe.ts`) and logs `core.sandbox_unavailable` with bwrap's
message and the likely cause; it warns rather than fails, since the rest of the config
still works. The probe's argv is `buildSandboxArgv` itself for a step without `cwd` on
this host (`bwrapProbeArgv`: the host's binds and masks, `--proc`, `--dev`, `--tmpfs`,
the status channel `--json-status-fd` on a pipe it opens, plus `--unshare-net` when an
agent sandbox has `network`), because a hand-written argv
drifts from the real one, and a probe without `--proc` passes under
`ProtectKernelTunables=yes` where every sandbox fails. A test in
`bwrap-probe.test.ts` builds an argv with every builder option set and fails on a flag
the probe does not exercise; `--bind` is exempt, being `--ro-bind` without the read-only
remount. bwrap itself runs with what a sandboxed step's bwrap runs with, the daemon's
scrubbed environment (`ctx.childEnv`), and is found through its `PATH` (#374). The systemd rig (`scripts/linux-test.sh --systemd=always`) starts the daemon
under `ProtectKernelTunables=yes` and `RestrictSUIDSGID=yes` and requires the warning and
the run's error to carry bwrap's message, for a step with `result: exit_code` too. A
step whose sandbox does not start fails in every `result` mode and is not retried; bwrap's
status channel, not its stderr, tells that from the command's own exit
([`actions.md`](actions.md#a-sandbox-that-does-not-start)). Paths a sandboxed step writes to still need
`ReadWritePaths=`, because the sandbox lives inside the unit's mount namespace.

## Secrets

`secrets/secrets.ts`. Configuration names a secret (`${secrets.ftp_pass}`,
`[a-zA-Z][a-zA-Z0-9_]*`); the backend supplies the value:

| Backend | Reads | Reload |
|---|---|---|
| `env` | `<prefix><NAME upper-cased>`, default prefix `OA_SECRET_`; a prefix is letters, digits and `_` ending in `_`, so the scrub below can never take PATH or HOME | daemon restart |
| `file` | a YAML or JSON map at `path` (relative to `agent.yaml`), re-read on every resolve, refused when any group or other mode bit is set ("mode must be 0600"); not read when a run needs no secrets | every resolve |
| `systemd-credentials` | `<dir>/<name>`, re-read on every resolve, one trailing newline stripped; `dir` defaults to `$CREDENTIALS_DIRECTORY`, where systemd copies each `LoadCredential=` file at service start | service restart for `$CREDENTIALS_DIRECTORY` (`oa connector restart` re-reads the same copy); every resolve for a `dir` you update |

A `LoadCredential=` name outside the grammar (`ftp-pass`, `ftp.pass`) loads, but no
`secrets.<name>` reference can reach it.

Where a value goes, and nowhere else:

- A run resolves only `task.secretNames`, the names the action's templates reference,
  per attempt; they enter the `secrets` template scope of `action` only. `emit` and
  `state_updates` render without that scope (`config/schema.ts`), `${secrets}` as a
  whole is refused, and the `env` scope omits what the backend reads through
  (`SecretsBackend.scrub()`: the `env` backend's prefixed variables, or
  `CREDENTIALS_DIRECTORY` under a `systemd-credentials` backend without a `dir`).
  A `wait`'s `for.filter` refuses `secrets` too (`actions/wait.ts`), because the
  rendered filter is stored on the wait record.
- A value rendered into a `wait` filter lands there as data, never as JMESPath
  (`expr/filter-template.ts`, [`actions.md`](actions.md)). Whoever controls a trigger
  payload cannot resume another run's gate.
- An unsandboxed `shell` step or `post` gate starts from the scrubbed set the `env`
  scope gets (`ctx.childEnv`) plus the action's `env`, never from the daemon's
  environment. The git the daemon runs to create, remove or sweep a workspace starts
  from it too.
  Otherwise a command that prints its environment, by design or in a build tool's
  error output, would store every secret in the run result and the
  `task.<name>.succeeded` payload. The scrub limits accidental exposure. It is not a
  boundary: the command runs as the daemon's uid and can still read the daemon's
  `/proc/<pid>/environ` or the credentials directory. Only the sandbox is a boundary.
- A provider's `api_key` and `headers` are resolved per model call inside the
  `ctx.llm` service and handed to the adapter; never to a runner.
- A connector's `config` and `env` are rendered at spawn (`connectors/child-env.ts`,
  `connectorChild()`) and again on `oa connector restart` (a new value only with the
  `file` backend; see the table above); `OA_CONFIG_JSON` carries
  them into that one process, and the SDK's `connectorEnv()` deletes the variable after
  reading it so children do not inherit it. The built-in poller renders `${secrets.*}`
  in `args` fresh on every poll.
- A connector's output in the log (`connector.output`, `connector.transport_error`) and
  its start error replace every secret its manifest names with `[secret:<name>]` and
  every value of its environment and of bwrap's, but paths and names, with
  `[env:<NAME>]`, from a list built at each spawn (`connectorChild`,
  [`connectors.md`](connectors.md)). The same list masks the error the supervisor makes
  of a connector's answer (an op, a tool list, a health ping) and of an agent's (a
  session, a prompt), before it reaches `run.error`, the log or a tool result, and the
  text of an `isError` result the tool bridge hands an agent. Such an error loses its
  JSON-RPC `data` altogether, which nothing shows; a
  `managed_by: systemd` connector has no list in the daemon, so only the run's own
  secrets are masked in its op errors. This is best effort: a value the program splits
  across two lines, or transforms (base64, URL-encoding), is not recognised.
- Nothing reaches the daemon's stderr through `console` (`dependency-console.ts`, #375).
  The daemon writes through its logger only, so `main.ts` replaces `console.error`,
  `warn`, `log`, `info`, `debug` and `dir` at start with one `dependency.console` log
  line per call: the method, the first line of the first argument when it is a string,
  with every quoted span replaced by `…`, cut at a quote left open and at 200
  characters, and the count of the arguments after it, never their content. The ACP SDK
  quotes an agent's malformed messages only in those further arguments
  ([`connectors.md`](connectors.md)). The calls in the daemon's bundle that interpolate
  into the first argument quote what they put there (ajv under the MCP SDK: a format and
  a schema path from a connector's tool schema; the model SDKs: a model id, a log level),
  or put in a path from the operator's own configuration. Node prints its process warnings through `console.error` too, so they
  arrive the same way; an uncaught exception or unhandled rejection does not, and Node
  still prints it on stderr when the crash handler is not listening yet. The
  replacement is rate-limited like connector output (100 lines per 10 s, the rest
  counted in `dependency.console_dropped`) and swallows a logger failure. Nothing installs
  it at import, so `oa` and the tests keep their `console`; `247-agent-connector-host`
  loads no dependency that prints, and does not install it.
- The agent transcript replaces resolved values of 4 characters or more with
  `[secret:<name>]` before a row is written ([`agent-action.md`](agent-action.md)).
- A `chat` run's model inputs (`model_inputs`, [`store.md`](store.md#model-inputs)) and
  its conversation summary pass the same replacement, with the run's resolved secrets and
  the chat redaction pairs, before they are written.
- There is no secrets endpoint on the API and none may be added: a pull endpoint
  would hand every local process every secret.
- A path can name the secrets file by mistake (`tasks: keys.yaml`), so a file a person
  names is parsed through `parse-text.ts`: `agent.yaml`, tasks files, manifests, the
  `file` backend, skill front matter, an `output_schema` file, `RESULT.json`, and the event,
  payload and stub files of `oa`. A syntax error there is a `TextSyntaxError` that says
  the line, the column and the kind of error in fixed words, with no `cause` (#341). An
  API request body and the stdout of a `json_stdout` shell step are parsed the same way:
  either can hold a secret, and the error reaches the API answer or the stored run. The
  `yaml` library's message quotes the lines around the error and some name a token, a
  tag or an alias; its warnings go to `process.emitWarning` with the same quote; V8's
  JSON message quotes the start of the text. Lint refuses `yaml`'s `parse`,
  `parseDocument` and `parseAllDocuments` outside that module. Schema issues name paths,
  keys and expected types; the few custom checks that quote a value (`metrics.listen`, a
  template, an event type) quote the value at that one configuration key.

A connector that must hold a secret the daemon should not see, or needs privileges
(a port below 1024, a device, another user's files), runs in its own unit with
`managed_by: systemd` ([`connectors.md`](connectors.md)): the unit's
`247-agent-connector-host` resolves that connector's secrets from the unit's own
`LoadCredential=` lines and the daemon never does. Drop-ins set `User=`, capabilities
and credentials; `Group=247-agent` stays, which is how it reads `/etc/247-agent` (owned by root, so no
process of the service can rewrite the config) and
the daemon's socket (created `0660`), and the daemon's state directory is hidden from
it. The directory hides the file only: anyone who can open the socket can read the whole
database through `POST /v1/backup`, as they could read most of it through `/v1/runs`,
`/v1/events` and `/v1/state`. The socket is the trust boundary, not the directory.

## The shell sandbox

`sandbox: bwrap` on a `shell` action or `post` gate (`actions/sandbox.ts`,
`buildSandboxArgv()`; the full argv is in [`actions.md`](actions.md)): own pid and ipc
namespaces, the OS directories and the install read-only, a private `/tmp`, `cwd`
the only writable path, an environment of the action's `env` plus `PATH`, `HOME`,
`LANG` when the daemon has it. The protected set, `protectedPaths()` in `config/agent.ts`, is the database,
the socket, the `<socket>.net` directory, `agent.yaml` and a `file` backend's secrets
file; their directories are masked with an empty tmpfs, and a file whose directory
cannot be masked (it is `/etc` itself, or the install) is bound to `/dev/null`.
`oa validate` refuses a `cwd` or a bind that would show a protected file
(`config/crosscheck.ts`, `checkSandboxes`). The network stays the host's unless
`extra_args: ["--unshare-net"]`. Steps that hold deploy secrets and need the network
run unsandboxed and keep the secret in `env`, not argv.

## The agent program's sandbox

`sandbox` on an `acp` manifest (and only there: every other connector needs the core
socket the sandbox hides) wraps the long-lived program once
(`connectors/launchers/acp.ts`, `AcpLauncher`): the OS and the install read-only,
`defaults.agent.work_dir` the one writable path, holding every run's workspace and
the program's home `<work_dir>/home/<name>` (`HOME`; npm and Claude Code caches live
there, the retention sweep ignores it), the manifest's `ro_binds`/`rw_binds` (the
repositories worktrees come from, read-only unless the agent itself commits), the
protected set masked, and after `--clearenv` an environment of exactly `PATH` (with
`<OA_HOME>/bin` and the daemon's Node first), `HOME` (that home), the manifest's `env`
and `OA_CONNECTOR_NAME`, nothing of the daemon's (`connectors/child-env.ts`,
`connectorChild()`; `actions/sandbox.ts`, `buildSandboxArgv()`). `LANG` and
`OA_HOME` are passed only when the supervisor's base environment has them. That base
(`connectorBaseEnv()`) is the MCP SDK's default set, `HOME`, `LOGNAME`, `PATH`, `SHELL`,
`TERM`, `USER`, plus the proxy, CA, locale and zone variables (docs/internal/connectors.md),
picked from the scrubbed environment, so `LANG` passes when the daemon has it and
`OA_HOME` does not. An unsandboxed `acp` agent gets that base set plus the
manifest's `env` and `OA_CONNECTOR_NAME`; a `stdio` or `none` connector gets the base
set plus the manifest's `env`, `OA_CORE_SOCKET`, `OA_CONNECTOR_NAME` and
`OA_CONFIG_JSON`. No `acp` connector, sandboxed or not, receives `OA_CORE_SOCKET` or
`OA_CONFIG_JSON` (`config` is refused on the manifest). The sandbox is per program, so concurrent runs share it and
an agent can see other runs' workspaces under `work_dir`, as it could inside one
process. `oa validate` refuses a bind or `work_dir` covering a protected file or the
proxy sockets, a `cwd` outside every bind, and an `agent` task whose `workspace.repo`
the sandboxed connector cannot see; a changed `work_dir` on reload respawns sandboxed
agents. Without the `bubblewrap` package the spawn fails and the connector stays down
with the error in `oa connector list`; when bwrap itself cannot set the sandbox up, that
error ends with bwrap's message, the program's last stderr lines
([`connectors.md`](connectors.md)).

## The network allowlist

`sandbox.network: { allow: [...], allow_private: [...] }` (`actions/sandbox-net.ts`,
`connectors/net-proxy.ts`). bwrap can only share the network or cut it off, so an
allowlist is three parts:

1. `--unshare-net`: an empty namespace with a loopback, no route, no DNS.
2. A filtering HTTP proxy the core serves for this one sandbox on a Unix socket in
   `<core socket>.net/` (directory 0700, socket 0600; a directory every sandbox masks
   and `oa validate` keeps out of binds), bound read-only into the sandbox at
   `/tmp/.247-agent-net.sock`, so another agent cannot borrow the list.
3. A bridge inside the sandbox (the daemon's Node running `sandbox-net.ts` inline)
   that listens on `127.0.0.1:<free port>`, pipes every connection to the socket, and
   starts the agent with `HTTP_PROXY`, `HTTPS_PROXY`, `http_proxy`, `https_proxy`
   pointing at itself, `NO_PROXY`/`no_proxy` for loopback and `NODE_USE_ENV_PROXY=1`;
   it filters nothing and the ACP stdio is inherited, not relayed.

Entries are `host[:port]`: a hostname, `*.suffix` (names strictly below the suffix,
never the suffix itself, never an IP literal), an IPv4 address or `[IPv6]`; the port a
number or `*`, default 443; an exact entry wins over a wildcard. `allow_private` takes
the same grammar but names only: the schema refuses an address there and points at
`allow`. A target is admitted when an entry of either list covers it. The proxy serves
`CONNECT` and absolute-form `http://` requests to listed targets, rewrites the `Host`
header to the judged authority, strips hop-by-hop headers, connects upstream directly
with a 30 s timeout, and answers 403 for anything else, 400 for a malformed request,
502 when upstream fails.

Names are resolved by the proxy on the host, once per connection: the socket's `lookup`
is a guard (`guardLookup`) around `dns.lookup` that drops the addresses the target may
not reach and hands back the rest, so the socket connects to exactly the addresses that
were checked and a second answer (DNS rebinding) never comes into it. `addressClass`
sorts an address:

- `public`: everything outside `NON_PUBLIC`. Every name reaches it.
- `private`: `127.0.0.0/8`, `10.0.0.0/8`, `172.16.0.0/12`, `192.168.0.0/16`,
  `100.64.0.0/10`, `::1`, `fc00::/7`, judged on the address as written. Only a target
  covered by an `allow_private` entry, exact or wildcard, reaches it, whatever `allow`
  entry also covers it.
- `link-local`: `169.254.0.0/16`, `fe80::/10` (every cloud metadata endpoint). No name
  reaches it.
- `refused`: the rest of `NON_PUBLIC`: `0.0.0.0/8`, `192.0.0.0/24`, `198.18.0.0/15`,
  multicast and reserved `224.0.0.0/3`, `::/96`, site-local `fec0::/10`, `ff00::/8`,
  Teredo `2001::/32`, 6to4 `2002::/16`, `64:ff9b:1::/48`, and the IPv4-mapped
  (`::ffff:0:0/96`) and NAT64 (`64:ff9b::/96`, judged by the embedded IPv4) forms of
  every non-public IPv4 address, the private ones included. No name reaches it.

A name with several records is connected to the reachable ones and refused (403,
`denied`) only when none is left; the reason names a `private` address first when the
target has no `allow_private` entry, because moving the name there is the fix, and then
says so (`… a loopback or private address, which a name under network.allow does not
reach: list the name under network.allow_private`). An IP-literal target never goes
through a lookup: only an `allow` entry naming that address lets it through, whatever
its range, because a wildcard never matches an address and `allow_private` takes none.
`allow: []` with no `allow_private` is no network at all: no proxy, no bridge.

Limits and logging: `sandbox.net_denied` and `sandbox.net_failed` at warn the first
time per target, debug after, up to `MAX_NOTED` 256 targets, then
`sandbox.net_log_limit` once; `maxConnections` 256 open connections per sandbox,
tunnels included, a further one closed unanswered and `sandbox.net_dropped` (warn
once); `oa_sandbox_net_requests_total{connector,result}` with `allowed`, `denied`,
`failed`, `dropped`. The proxy lives as long as the process; a respawn gets a new one;
a changed list is a changed manifest, so a reload respawns the agent.

What it does not do: it never reads a tunnel, so TLS stays end to end and the list
limits where the agent talks, not what it says (an allowed host that accepts uploads
is still a way out: list hosts, not clouds). Only what honours the proxy variables
gets out: Claude Code, Node, npm, curl and git over HTTPS do; git over SSH and raw
sockets do not. `network` needs `backend: bwrap` and refuses `--share-net` in
`extra_args`.

## The agent's capability surface

Layers, each one assuming the one before it can fail
([`agent-action.md`](agent-action.md) has the mechanics):

1. A fresh workspace per run; the base checkout is never edited.
2. `tools` and `bash_allow`, judged per permission request, with paths bound to the
   workspace; unasked calls judged after the fact, a violation cancelling the run.
3. The program's sandbox and network allowlist, which hold even when the agent does
   not ask.
4. Deterministic `post` gates, a commit, and a `wait` for a human before a separate
   task publishes. The agent never publishes and never holds a deploy credential;
   `mcp_servers` grants named ops through the bridge, and never a connector that sends
   or deploys on its own. A gate runs as the daemon in a directory the agent wrote, so
   the daemon takes nothing executable from it that the operator did not name: git
   hooks and `core.fsmonitor` are off for every git the daemon runs there and for the
   cleanup of the workspace, the retention check for unpushed commits runs with
   `GIT_NO_LAZY_FETCH=1` so no promisor remote the agent configured is fetched, and a
   replaced `.git` pointer fails the run before the gates. A gate whose command executes project code by design (`npm test`) runs what
   the agent left; the documentation tells the operator to sandbox such gates when the
   agent works on untrusted content.
5. Hard stops: `max_tool_calls`, `budget.max_usd`, the task `timeout`, the daily cap.

Inbound content (mail, chat, webhook bodies, tickets) is untrusted: it enters prompts
as data in a delimited block and the system prompt says so, and it enters `decide` as
`state`, never as a question. The capability surface, not the prompt, is what limits
damage.

## systemd notifications

The unit is `NotifyAccess=all` because the daemon notifies through a `systemd-notify`
child (`packages/core/src/systemd.ts`). systemd therefore accepts `READY=1`,
`WATCHDOG=1`, `STOPPING=1`, `EXTEND_TIMEOUT_USEC=` and `MAINPID=` from any process in the
unit's cgroup, which includes unsandboxed shell tasks, connectors the core spawns and
unsandboxed agent programs. Removing `NOTIFY_SOCKET` from their environment only stops
an accidental notification; the socket path is well known. A child that pings the
watchdog can keep a hung daemon alive, and one that sends `STOPPING=1` or `MAINPID=` can
confuse systemd's view of the service. This sits inside the existing boundary: such a
child already runs as the daemon's uid and could kill or stall the daemon directly. A
bwrap sandbox does not see `/run/systemd`. Sending from the main pid, which would allow
`NotifyAccess=main`, needs a Unix datagram socket that Node does not offer.

## Chat cannot reach a vetoed task

A task with `chat: false` is never started by an event whose causal chain began in a
`chat` task, and such an event never ends one of its runs' waits; the dispatcher
enforces it in code for every event, whatever the model was told
([`architecture.md`](architecture.md#chat-origin-and-the-veto)). The chain is tracked
by the event `origin`, which only the core sets. It follows `parent_id`, and a run that a
chat-origin event resumed publishes with that origin from then on. What a task does
itself is not an event: a run of a task without the veto that chat resumed runs its
remaining steps (the push in `approve_general_change` of the reference workflow), so a
task whose steps after a wait act on the world needs `chat: false` itself.

These carry no origin and pass the veto:

- a chain that leaves the daemon and comes back: a mail an allowed task sends and that
  is answered, a reply or a webhook a connector publishes as a new root event, a poller
  that observes an effect chat caused;
- a state key one task writes and another task reads;
- `oa emit`, `oa run` or `POST /v1/events` called from a `shell` step, or any API caller
  that does not name a chat-origin event as `parent_id`;
- the core's alarms, which are roots: `loop.detected` and `budget.exceeded`, also when a
  chat chain tripped them;
- the lifecycle events of a chat turn a person's message opened.

Close those paths in the configuration: give a task that reacts to them `chat: false`
too, or keep chat's allowlist away from the tasks that open them. A human using `oa
run`, `oa emit` or the API without a chat-origin parent is not affected by the veto.
Code that lets chat end a wait or cancel a run outside the dispatcher (a tool that
answers a question, one that cancels) records the origin on the run with
`runs.setWaitOrigin` and asks `runVetoesChat` first.

## Chat answering a question

An answer can approve a deploy, so the person it is recorded for is decided in code
([`chat-action.md`](chat-action.md#answering)):

- The person comes from the conversation the daemon recorded, never from the model or the
  tool's input: exactly one person with a user id wrote since the assistant's last answer,
  addressed or not, none of their messages is a forward, and every one came from the
  action's connector (defence in depth: whoever publishes a `chat.message` sets its
  source). Two people, a message without a user id, a forward, or a message published
  with `oa emit` or the API refuse, so nobody gains from another person's words.
- The connector applies `approvers` to that person, refuses a `tap_only` question and an
  option that is not exactly one of the question's, and lets the first answer win
  against a tap.
- What chat causes never gets past `chat: false`, and what chat did not cause is never
  marked. The `chat.reply` of an answer carries the op's `ref`, and the core gives a
  reply whose `ref` is a `chat` run's call, from that run's connector, the chat's origin
  as it takes the event in (`answerOrigin`). The dispatcher's veto then holds for every
  task it would start and every wait it would end, pinned or current definition, and a
  run it resumes publishes with the origin. A tap's reply has no `ref`, so a tap that
  wins the race stays a human's. Before the answer, the port asks the dispatcher what
  that reply would reach and refuses when any of it vetoes chat, so a question is not
  used up for nothing; the origin on the event covers what changes in between. A forged
  `ref` only adds a restriction.
- The connector's `answer` op believes the `from` it is given. A `connector` step of any
  task can call it with any `from`, so whoever can start such a task chooses who
  answered. An agent never gets it from a grant of every op: the op is marked for an
  explicit grant (`EXPLICIT_GRANT_META_KEY`), the tool bridge leaves it out unless the
  task names it in `mcp_servers` `ops`, and `oa validate` warns when one does
  (`EXPLICIT_GRANT_OPS`, `config/crosscheck.ts`).

## What chat may start directly

The veto says what chat must never reach; the action's `tasks` and `events` say what a
turn may start or publish itself, and both are empty by default
([`chat-action.md`](chat-action.md#acting)). The acting port enforces them on every call,
in code, with the type or name the call carries: a type is checked as it will be
published, never a pattern against a pattern. These hold whatever text reaches the
model:

- Only a user turn acts: the port refuses unless the run's logged trigger is a person's
  `chat.message` the task's trigger takes. An event turn is offered no acting tool, the
  tools refuse on their own, and the port refuses again, also for a turn resumed after
  a restart or a tool frozen in an older frame.
- `run_task` starts only a listed task that exists, is no `chat` task, has no veto and
  is not paused, checked before the `manual.run` is published, so a refusal leaves no
  event and no `chat.refused`. An unlisted and an unknown name get the same answer. It
  passes a payload only to a task that declares `params`, which check it; for any other
  task the model would choose what `${event.payload…}` renders into its commands.
- Both the pinned and the current lists must allow: a reload that narrows them, removes
  the chat task or changes its kind applies to a turn in flight.
- `emit_event` never publishes a type in the core's namespaces (`task`, `manual`,
  `cron`, `budget`, `llm`, `retention`, `loop`) or `chat`: those would start an unlisted
  task (`manual.run`, `cron.tick`), fake an outcome or fake a person.
- `cancel_run` applies to runs of listed tasks only, never a vetoed one, and tells only
  the status of a run that already ended: another chat's run's result stays there.
- An event turn whose chain began in a chat the assistant does not serve opens no turn,
  rather than reporting in the connector's default chat.
- A task under `confirm` (the pinned or the current list) starts only with the id of a
  `chat.reply` that `confirmAnswer` (`actions/chat-confirm.ts`) reads as the approval of
  the question the port wrote for this call: source the action's connector, no chat
  origin, the question's chat and, when `ask` reported it, its message, and in the event
  and its payload the correlation id `confirmCorrelation(dedup key, task, payload)`. A
  reply under another source (`manual` from `oa emit`, `api` from the API's default, a
  task's `task:<name>`), from a chain chat began, to another question or call, or for
  another payload never counts, and a path that forgets the question gets
  `not_confirmed`. The core does not check who sets `source`: a process on the socket can
  publish a `chat.reply` under the connector's name (`oa emit --source`), as it can `oa
  run` the task itself ([chat-action.md](chat-action.md#confirmation)).
- The port publishes no event that the dispatcher would start a task under `confirm`
  with (its trigger's type and filter, the veto, the loop guard), and the dispatcher
  starts no such task from an event a chat turn published (`chat_confirm`), against the
  configuration it dispatches with. An event that ends a wait in a run of such a task is
  published: that starts nothing.

The allowlist governs direct starts only. What an allowed task or event causes reaches
whatever listens to it, except tasks with `chat: false`; an event chat publishes also
**ends the waits** of other runs that match it, so a type a run waits on as an approval
(`deploy.approved`) lets chat approve it unless that run's task has `chat: false`. List
only types whose every listener and waiter may follow a person's request in the chat.
`confirm` follows the same line: a task chat may start without a tap, whose `emit` or
outcome starts a task under `confirm`, starts it without a question. That routing is the
operator's; `chatConfirmWarnings` warns where the types show it, and `chat: false` on the
confirmed task closes every path.

## What the chat assistant reads and keeps

The read tools show a `chat` model only the tasks its action's `inspect` names: a task,
a run and a task name outside it get the answer of something that does not exist, and
no structured field of a tool result (a trigger, a wait, an event in a result) names one
([`chat-action.md`](chat-action.md#read-tools)). `inspect` hides tasks and runs; it is
not a confidentiality boundary for text. What a visible run printed or returned (errors,
output, results) is shown as it is, may name a hidden task and may quote untrusted
text; the preamble marks it as data, and the tools it could misuse are bounded by
configuration, not by the prompt. A run of a chat task is shown without its result,
output and trigger unless it belongs to the conversation of the turn, so one person's
conversation does not reach another's.

A note persists into every later turn, so a note is where an injected instruction would
live on. Notes are written by the assistant only in a turn a person's message opened,
are shown as data the assistant wrote down, never as instructions, and are state a
person can read and delete with `oa state`
([`chat-action.md`](chat-action.md#notes-and-history-search)). `oa validate` refuses a
task's `state_updates` into `chat_notes_*`, so no task template writes an event's text
there. Other writers of state remain: a connector can write any namespace through the
core socket (`putState`), and anyone with the API socket can, as with all state.
## What a chat skill can read

A `chat` action's `skills` are read by the daemon itself, outside any sandbox, and what
they hold reaches the model. A skill is the author's text, followed as instructions, but
it grants nothing: no tool, no permission, no budget. Reading is confined to the real
directory of a listed skill: a link, `..` or an absolute path never leads out. The
daemon's own files (`skillProtectedPaths`: the `protectedPaths()` set, the database's
journals, the configuration directory, the tasks files, the manifests, `work_dir`, the
credentials directory) are refused as written and as their targets, and by identity, so a
hard link or another spelling of one does not reach them either. A listed directory that
is or holds one of them, lies in a protected directory or is a kernel file system gives no
skill, and `oa validate`, a start and a reload refuse it. A file the daemon does not know,
such as an environment file beside a unit, is protected only by not being listed. The
checks and the race they close are in [`chat-action.md`](chat-action.md#skills).

A prompt file is read the same way and goes to a model provider: the `system_file` of an
`llm`, `agent` or `chat` action and an `output_schema` file may not be one of the same
paths, by path, link or identity, nor lie in a protected directory or a kernel file
system (`protectedFileProblemSync`, `skills/read.ts`). `oa validate`, a start and a
reload refuse such a file.

## Comparing a configuration someone else wrote

`oa diff` is what a person reads before approving a configuration change, often one an
`agent` action wrote. It treats both trees as untrusted: it parses nothing that leads out
of a tree, never follows a symlink while it lists files, never opens the secrets file or
the credentials directory, masks every value that may be a secret, and quotes and
escapes every name, path and value it prints, in text and JSON, so text in a tree cannot
pass for its own lines. Masking is best effort and never hides what a command does; a
credential written into a configuration is a mistake `oa diff` cannot be relied on to
hide. Every changed value is shown, by a line that says what it does or else with its
old and new value and `needs reading`. A task is compared step by step by what each step
can do, with steps paired so that one that only moved is silent, and permissions by effect on each tree's tasks with the daemon's own
decision functions (`commandAllowed` in `actions/agent-policy.ts`, `chatStartVerdict` and
the type patterns in `actions/chat-allow.ts`), so a new task that an old allowlist pattern
matches, or a default that loosens an action without its own setting, shows as widened.
What it cannot order, such as a changed `exec`, extra sandbox arguments, a `post` gate
(an unsandboxed command run as the daemon user over what the agent wrote) or the secrets
backend, is widened; a changed command, prompt or filter needs reading, and so does a
step, task or secret reference that went away, since it may have been a check. A file it cannot
read is never counted as unchanged. The rules and where they live are in
[`config.md`](config.md#comparing-two-configurations).

## The automation builder

`docs/examples/automation-builder/` (user page `docs/recipes/automation-builder.md`) lets
chat get a configuration change written and applied. It is an example, not engine code,
and it trades one boundary away on purpose: the configuration directory becomes writable
by the daemon's group (`ReadWritePaths=`, `UMask=0007`, `core.sharedRepository=group`),
undoing for that server the root-owned config of #117. A package upgrade resets the modes of
`/etc/247-agent`, `tasks.d` and `connectors.d` (`scripts/install.sh`, dpkg), so the recipe's
mode block is repeated after each upgrade. Every process running as the
daemon's uid can then change what the next reload runs, and git in that directory runs
hooks and config that uid wrote, so the admin runs git there only as that uid. What holds:

- The model in chat publishes one exact event type; the request reaches the agent only
  as prompt data, never in a command line (the commit message names the run).
- The agent runs under `sandbox: bwrap` with only `/etc/247-agent/.git` bound read-only:
  the live tree, the secrets file, the database and the socket are masked. Without the
  sandbox the agent would run as the daemon's uid with write access to the live tree, so
  the recipe requires it.
- The agent runs no commands (`tools` has no `execute`). The gates run as the daemon:
  `git add`, then the live copy of the script (`check`, never the worktree's copy, which
  the agent can write), then `git commit`. `check` runs `oa diff`, not `oa validate`, on a
  checkout of the index into a temp dir outside the agents' `work_dir`: `oa validate`
  follows a path the agent wrote in `agent.yaml` to any file the daemon can read and
  quotes it in a YAML error, which a gate's stderr carries into `run.error`, the store and
  the retry prompt; `oa diff` refuses a tree under `work_dir` when `db` is absolute. Temp
  paths are stripped from what it prints.
- `scripts/automation-builder.mjs` compares checkouts of two commits (`read-tree` plus
  `checkout-index` into temporary directories, not the live tree, not `git archive`,
  which `export-ignore` could thin out). A change may touch only an allowlist of
  directories (`--allow`), no path with a component starting with a dot and none of the
  builder's own files (`--protect`); both lists are parameters, anchored once in the
  tasks file. It refuses symlinks, submodules, non-UTF-8 blobs, ignored paths, added lines
  that look like a literal credential, and any file whose checkout bytes differ from its
  blob (an attribute or filter would make what lands differ from what was shown).
  Protection is by path, not by effect: a new task listening to `automation.proposed` is
  shown in full and the person decides. Text is escaped with the rule of
  `packages/core/src/text-escape.ts` (`unsafeCodePoint`, copied; a test keeps the two
  equal over every code point), paths included.
- The question is `tap_only` and the wait takes only the chat connector's own reply to
  that message (`payload.ref == null`): a tap or the person's own reply naming an option,
  never an answer the assistant recorded. `approvers` on the connector limits who that
  is. A change longer than one question is `send` first (the connector splits and the
  `ref` makes a repeat post only what is missing); a failed post means no question.
- `settle` applies only the commit it showed: fast-forward from the commit it was made
  on (`--ff-only --no-overwrite-ignore`), with git hooks and fsmonitor off, refusing while
  the live tree has uncommitted or untracked files, on the first attempt and on a retry
  that finds `main` already at the commit. A failed `oa validate` or reload moves `main`
  back with `reset --keep`. Every final outcome but a too-long change moves the agent
  branch back to its base so retention can sweep the worktree.

## Invariants a change must keep

- Nothing that runs as the daemon's uid executes untrusted content outside a sandbox.
- A secret value reaches exactly the process or call that named it, once, and is never
  written to the store, a log, an event, a transcript or an error message. A YAML or JSON
  file a person names is parsed with `parseYamlText` or `parseJsonText`, whose errors
  never quote the text. No child of the daemon inherits the daemon's environment
  unfiltered.
- The protected set stays masked in every sandbox and out of every chat skill; a new
  daemon file that holds state or a credential is added to `protectedPaths()`.
- Only `acp` manifests take `sandbox`; `config` is refused on them; no `acp` connector
  gets the core socket.
- A name in the network allowlist reaches only public addresses, or under
  `allow_private` also loopback and private ones; no name reaches a link-local or other
  non-public address. The check is on the address the socket connects to. An added
  entry grammar keeps that rule.
- The API gains no secrets endpoint and no authentication substitute for the uid
  boundary.
- A new permission field of the `chat` action gets a row in `CHAT_PERMISSIONS`
  (`config/compare-chat.ts`), and a new setting that loosens an action becomes a fact in
  `profileTask` (`config/compare-facts.ts`), so `oa diff` reports it as widened rather
  than as a bare change. A new field of a task, a manifest or `agent.yaml` is used in the
  tree of `compare-leaves.test.ts`, which fails until it is.
- Only the core sets an event's `origin`: no API body, connector message or manifest
  field carries one, and every new way to publish a child event goes through
  `publishEvent`, which inherits it.
