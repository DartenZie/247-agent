# Decisions

Why the daemon is built the way it is. Open this before proposing a dependency, a
protocol or a structural change, so the proposal argues against the reason and not
against the result. Each entry is the decision, the reason, and what it commits us to.

## A small core instead of a workflow engine

Candidates and verdicts:

| Candidate | Verdict |
|---|---|
| n8n, Node-RED, Windmill, Huginn | The trigger→action model fits, but they are UI-first, workflows are opaque JSON, and "an agent edits a checkout and runs a build" is awkward. A heavy runtime for one server. |
| Temporal, Airflow, Prefect | Durable orchestration, but workflows are code or batch DAGs. Not config-driven. |
| systemd timers plus scripts | Fine for cron. No event chaining, no state, no model budgets. |
| Anthropic Managed Agents | A fine host for the `agent` tier, rejected as the core: the deploy target, credentials and checkout live on the user's server, and cost control wants local gating. A hosted agent that speaks ACP plugs in as one more `transport: acp` connector. |

Commitment: the core stays small and reuses aggressively underneath: systemd for
supervision, SQLite for every table, MCP for connector operations, ACP for agent loops,
and one library each for cron (`croner`), schemas (`zod`), expressions (`jmespath`),
SQLite (`better-sqlite3`), YAML (`yaml`) and subprocesses (`execa`, with the
`signal-exit` it already uses, for the detached process groups execa does not clean up).

## TypeScript on Node.js 22

The Anthropic SDK, the MCP reference SDK and the ACP SDK are TypeScript, and the agent
programs are mostly Node programs. One runtime serves the core, the agents and most
connectors. Connectors and agents stay language-agnostic through the protocol
(`connectors.md`). The release vendors a pinned Node so the server needs nothing.

## One process, one SQLite file, in-process dispatch

Events, runs, state, the ledger, transcripts and batch bookkeeping are tables in one
WAL-mode database. `better-sqlite3` is synchronous: every store operation is a short
transaction on the main thread, which removes a class of async bugs and is fine at the
scale of one server. Actions are I/O-bound (subprocesses, HTTP), so worker threads add
nothing. If a queue is ever needed, the dispatch loop in `packages/core/src/bus/` is the
only seam to replace.

`better-sqlite3` ships no type definitions. `@types/better-sqlite3` is versioned on its
own line, so its major number need not match the library's. Its declarations cover
every method the store calls, and the store tests run against the real library, so they
catch a call that the types accept and the runtime rejects.

## Everything is an event; tasks never name tasks

A task triggers on event types, including the automatic `task.<name>.succeeded|failed|cancelled`
events, never on another task. That decoupling is what lets a workflow grow by adding
a listener. Two guards make it safe: a task never matches events from its own runs,
and `limits.max_event_depth` and `limits.max_runs_per_chain` drop runaway chains, with
`loop.detected` telling a notifier. "Just let A call B" proposals are
refused on this ground.

## No model in the control flow

Matching, dedup, routing, retries and publishing are code. A model runs only inside
`llm`, `decide` and `agent` actions, through one port (`ctx.llm`) that prices, budgets
and ledgers every call. Prices come from a table or from the provider's own report,
never from a guess; an unpriced response fails the run so it is noticed. An `agent`
turn is ledgered from what the ACP agent reports, under the connector's name. The
reason is cost predictability: a user can read `oa cost` and the budgets and know the
worst case.

## MCP for connector operations

A connector's operations are MCP tools over stdio. Existing MCP servers become
connectors as-is, the core is one MCP client, and the same tools can be handed to an
agent session through the core's bridge (`agent-action.md`), with the manifest's `ops`
allowlist applying underneath. The alternative, a bespoke RPC, would have cost every
connector author a client library.

## ACP for agent loops

An `agent` action opens a session on any program that speaks the Agent Client Protocol
(claude-agent-acp, codex-acp, opencode, gemini). The loop, file edits, shell, per-call
permission requests, cancellation and usage reporting are the protocol's; swapping the
agent is a manifest change. The agent runs the model with its own key, so the core never
holds a model key for agents and never talks to a provider on their behalf.
Consequences: `mode` is not exposed (a permissive mode would bypass the permission
policy the core relies on); model and effort are set through ACP config options found
by category, since agents name them differently.

## The permission policy is judged per call, and after the fact

Every permission request is answered against `tools` and `bash_allow`, never with
`allow_always`. Agents also act without asking (Claude Code for reads and read-only
commands, Codex for everything its own sandbox admits), so every reported tool call is
judged after the fact and a violation cancels the session. `unasked_execute: sandboxed`
exists only because Codex's OS sandbox is a stronger guarantee than a string match on
commands it never asks about. The check catches a step outside the policy; it does not
prevent it, which is why the program is also sandboxed.

A violation stays non-retryable even when the call was harmless (#345: Claude Code ran
`ls` in a task without `execute`). The tool already ran, outside what the task allows;
a retry would spend the budget again on an agent that may do the same, and the check
cannot tell a harmless call from a harmful one without parsing shell. Prevention is
moved earlier instead: an `acp` manifest's `session.without` names, per tool kind, the
`_meta` of `session/new` that takes those tools away, and the runner sends the merged
entries of every kind the task does not grant. Manifest-declared, not built in, so the
core knows no agent program by name and an adapter's keys change with a manifest edit
(claude-agent-acp reads `_meta.claudeCode.options.disallowedTools`; codex-acp and
opencode read no such key at `session/new`). A settings file written into the workspace
was rejected: it would land in the worktree's diff and the gates' commit. The prompt
also states the run's tools and commands, as guidance, never as a boundary.

## The sandbox is per program, not per run, and keeps the daemon's uid

The trust boundary is the daemon's uid: any process running as `247-agent` can reach
the socket and read the others' environments. The one process that executes untrusted
content, the agent program, is confined with bubblewrap: its own pid namespace, the
daemon's config, database and socket directories masked, `work_dir` the only writable
path. A second uid would add nothing the daemon can enforce without privileges. The
sandbox wraps the long-lived process once, so concurrent runs share it and an agent can
see other runs' workspaces, as it already could in one process. Only `acp` manifests
accept `sandbox`: every other connector needs the core socket the sandbox hides.

## A network allowlist through a filtering proxy

bwrap can only share the host's network or cut it off. An allowlist is built from an
empty network namespace, a proxy the core serves on a Unix socket beside the core
socket, and a small bridge inside the sandbox that exposes the proxy on loopback and
sets `HTTP_PROXY`/`HTTPS_PROXY`. The proxy judges host and port and never reads a
tunnel: it limits where the agent talks, not what it says. No name, exact or wildcard,
reaches a loopback or private address unless it is listed under `allow_private`, and no
name reaches a link-local one: whoever controls a name's DNS (a registrant under an
allowed suffix, or the operator of an exact name's zone) must not be able to point the
agent at the host's own services, the internal network or a cloud metadata endpoint.
Internal hosts stay reachable by name through the separate list, because the agent asks
the proxy for the name and TLS checks the certificate against it, so listing the address
instead does not help. An address entry needs no lookup and stays the operator's word.

## `decide` only through OpenRouter's Decisions API

TypeSafe's Jev is a classification-only model behind a different protocol from Chat
Completions. OpenRouter serves it with the same key and the same per-response cost as
every other model there, so the adapter is a plain `fetch` in the OpenRouter adapter
and the cross-check refuses any other provider type. A direct `typesafe` provider type
is possible later; the wire shape is the same.

## One batch per run

`batch: true` submits one Message Batches request per run and parks the run on
`llm.batch.ended`, so bookkeeping stays per run and the poller's work is one retrieve
per batch. The known gap: the Batches API has no idempotency key, so a daemon killed
between Anthropic accepting a batch and the row being written loses track of it and the
retry submits again. Accepted; the window is milliseconds.

## Connector secrets in the environment, scoped by manifest

A connector receives, once at spawn, only the secrets its manifest names, rendered into
`OA_CONFIG_JSON`, which the SDK deletes from the environment after reading so children
do not inherit it. There is no secrets endpoint on the API and none should be added: a
pull endpoint would hand every local process every secret. A connector that must hold a
secret the daemon should not see, or needs privileges, runs in its own unit
(`managed_by: systemd`), where its own `LoadCredential=` lines live and the daemon never
resolves them.

## Prompt caching by construction

`system_file` is static, rendered first and sent with a cache marker; the event data is
last. The ledger reports cache reads per task so a silently invalidated cache is
visible. Before building a cascade of models, measure the stronger model at low effort:
on the current generation it often wins, and one model is one cache namespace.

## Chat: one package, one process per service

Every service lives in `connectors/chat`, one folder each, behind one launcher, and a
manifest picks one with `backend`. The hard parts (refs, splitting, open questions, first
answer wins, approvers) are the same everywhere, so a package per service would repeat
them or need a library package beside them, and nothing in the name would say that it is a
chat. A process still speaks to one service, so one that is down or holds a stolen token
affects no other, and `source` tells the chats apart.

Several chats are joined in the core, not in a connector: `connector: chat` is a group
([`chat-group.md`](chat-group.md)). A connector that relays to others would need their
credentials and a second copy of retries and state.

Only official interfaces are used, but for Signal, which has none: `signal-cli` is the
accepted way and runs as its own daemon. Libraries that drive a personal WhatsApp or
Messenger account break those services' terms and get accounts banned. iMessage has no
interface off a Mac.

`ws` is the one dependency this adds: Node's global `WebSocket` cannot ping, so a
connection that died silently would never be noticed. The service SDKs are left out; each
backend needs a handful of calls, and they would bring dozens of packages that see the
tokens. JWTs are signed and checked with `node:crypto`.

## Chat: Telegram first, Matrix unencrypted

Telegram is the least friction for a single user. Matrix is for people who self-host;
the connector speaks the plain Client-Server API, so rooms must be unencrypted.
End-to-end encryption would need a crypto store (libolm or vodozemac) in the connector,
which is not worth it until someone needs it.

## JMESPath for expressions

Simple, ubiquitous, one function to swap for CEL if typed expressions are ever needed.
The matcher and the template renderer are the only two places that evaluate it.

## A relocatable release tree, the same launchers in a checkout

The daemon finds its install root (`OA_HOME`, else the nearest ancestor of its script
with `bin/247-agent-core`) and puts `<root>/bin` and its own Node first on `PATH` for
every child. That is why manifests name bundled connectors by launcher and work
unchanged in development, in `/opt/247-agent` and in a package install.

## Releases signed with a project key, checked with `openssl`

Whoever can replace release assets can replace a tarball and its `.sha256` together, so
a checksum from the same place proves nothing. Every tarball, `.deb` and `.rpm` is
therefore signed in the release workflow with an ECDSA P-256 key held as the repository
secret `RELEASE_SIGNING_KEY`. The public key is in the repository and embedded in
`install.sh`, which comes from the repository and not from the release assets
(`packaging.md`, "Signed releases").

| Candidate | Verdict |
|---|---|
| GitHub artifact attestations alone (`actions/attest-build-provenance`, keyless Sigstore) | No key to manage, but verifying needs `gh attestation verify` with a GitHub login, or `cosign`. A plain `curl \| sh` host has neither. Kept as a second, manual check. |
| `cosign sign-blob`, keyless | The installer would need `cosign` and a check of the workflow identity. Same problem: a tool the server does not have. |
| minisign or signify with a project key | The right shape, but `minisign` is not on a stock server, so the installer would have to install a tool or ship a verifier. |
| A project key checked with `openssl` | Chosen. `openssl` is on every host that has `curl` with CA certificates, so the default install keeps working with no login and no extra tool. |

A default install that fails on a stock host would teach everyone `--insecure`, which is
why the verifier had to be a tool the host already has.

Commitment: no unsigned releases (the workflow fails without the secret); the installer
never installs a tool, stops when it cannot verify, and takes another key only from a
local file (`--pubkey`); the key is rotated in one commit on `main` before a tag
(`howto/release.md`). The scheme covers replaced release assets. It does not cover a
compromised `main`: the installer and the key come from there.
