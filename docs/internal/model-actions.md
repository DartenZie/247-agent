# Model actions: the `ctx.llm` port, `llm`, `decide`, batches

How every direct model call is priced, budgeted and ledgered, and the contracts of the
`llm` and `decide` runners and the provider adapters. Open it when touching
`packages/core/src/llm/`, `actions/llm.ts`, `actions/decide.ts`, `pricing:`,
`providers:`, `budgets:` or `batches:`. The `agent` action uses the same port for its
turns; see [`agent-action.md`](agent-action.md). The user-facing pages are
[`../tasks/llm.md`](../tasks/llm.md), [`../tasks/decide.md`](../tasks/decide.md) and
[`../concepts/models-and-cost.md`](../concepts/models-and-cost.md).

## The port

`llm/types.ts`, `LlmPort`, implemented by `llm/service.ts` (`LlmService`): `call`,
`decide`, `converse`, `submitBatch`, `batchResult`, `pollBatches`, `checkBudget`,
`record`, `readSystemFile`, `providers`, plus the `defaults`, `decideDefaults` and
`chatDefaults` it was configured with. Runners see
nothing else: no SDK, no store, no provider key. The invariants:

- Every call is priced, checked against the run's cap and the daily cap, and written
  to the ledger, in the service, in one place. A runner that needs a model gets it
  through `ctx.llm`; adding a "helper" call elsewhere is a bug.
- The service resolves the provider's `api_key` and `headers` secrets per call and
  hands them to a freshly built adapter; keys never reach a runner, a log line or an
  error message.
- `call`, `decide` and `converse` share one path, `LlmService.execute()`: the precheck,
  the in-flight hold, the adapter call, the ledger row, the breaker, the log line and the
  post-hoc check. They differ only in the adapter method and the worst-case estimate.
- Provider adapters (`llm/anthropic.ts`, `llm/openai.ts`, `llm/openrouter.ts`, the
  shared `llm/openai-compat.ts`) map one request shape to one vendor SDK and back,
  and nothing more. `llm/testing.ts` has `fakeLlmPort`, `fakeProviderFactory()`,
  `fakeConverseResponse()` and `recordingFetch()` for tests; nothing in `npm test`
  reaches a provider.
- The service survives a reload through `configure()`: providers, pricing, defaults,
  budgets and the batch interval change live.

## Providers and prices

`llm/config.ts`: `providers.<name>` is `{type: anthropic | openai | openrouter,
api_key, base_url?, headers?}`; `api_key` must be exactly one `${secrets.<name>}`.
`defaults.llm` is `{provider?, model?, max_tokens: 1024, effort?}`, `defaults.decide`
is `{provider?, model: typesafe/jev-1.13}`.

`llm/pricing.ts` holds `BUILTIN_PRICES` in USD per million tokens (input, output,
cache read, cache write, with the date they were checked) for the Claude models, the
current OpenAI models and Jev (`typesafe/jev-1.13`, `~typesafe/jev-latest`: input
0.042, output 0). `pricing:` in `agent.yaml` is merged over it; `cache_read` and
`cache_write` default to the input price. Prices are never guessed: a model without a
price fails `oa validate` unless its provider is an `openrouter` one, which reports
cost per response, and an unpriced response at run time fails the run (below).

## One call, step by step

`actions/llm.ts` fills defaults, reads `system_file` through the port (relative to the
`agent.yaml` directory and kept under it; `system`/`system_file` are exclusive and may
not contain `${`), renders `prompt`, takes the smaller of the action's and the task's
`budget.max_usd`, and calls `ctx.llm.call()`. `max_tokens` is at most 128 000;
`effort` is `low | medium | high`. The service (`LlmService.call`):

1. **Precheck** (`precheck()`): refuses with `BudgetExceededError('daily')` when the
   day's ledger sum (UTC day, `pricing.ts`) has reached `budgets.daily_usd`, or when
   that sum plus what is held in flight reaches it (see [The daily
   breaker](#the-daily-breaker)), and with
   `BudgetExceededError('task')` when the run has already spent its cap. A call that
   carries `taskDailyUsd` is also checked against [its task's daily
   cap](#a-tasks-daily-cap). When the
   model has a table price, the worst case is also checked (`estimateCallUsage()` in
   `pricing.ts`): the system prompt at the cache-write price, because it is sent as a
   cacheable block and a cache miss bills it so; the input and the JSON of
   `output_schema` at the input price; and `max_tokens` output, all at table prices.
   Added to what the run has spent, it must fit the cap. Text is counted by
   `estimateInputTokens()`: one token per 3 ASCII characters, plus one per UTF-16 code
   unit outside ASCII, because CJK text and emoji cost close to one token per
   character. It is an estimate, not a bound: rare characters and dense ASCII such as
   hex can cost more, and the post-call check catches them. An `openrouter` model without a `pricing:` entry has no
   table price, so it gets only the post-hoc check. `spentRun` is the ledger sum for
   the run id, so retries share one cap.
2. **Call** the adapter with `{model, system, input, outputSchema, maxTokens, effort,
   signal}`, holding the worst case in flight until the ledger row is written. A call
   the run's signal aborts in flight is ledgered at that worst case ([An aborted
   call](#an-aborted-call)).
3. **Settle** (`settle()`): price the response. A provider-reported cost wins
   (`priced_by: provider`); else the table (`table`); else the row is written at $0
   with `priced_by: unpriced` and `UnpricedModelError` fails the run so it is noticed.
   A reported cost is ledgered as reported, even `0`; when the model has a table price
   and the reported cost is under half of it, `settle()` also logs `llm.cost_below_table`
   (warn: `task`, `provider`, `model`, `reported_usd`, `table_usd`) and counts it in
   `oa_model_cost_below_table_total` and `oa_model_cost_below_table_usd_total` (#128).
   An agent turn whose cumulative cost update arrives after its stop records `0` for
   that turn and can be flagged even though the next turn carries the cost.
   Write the ledger row, trip the daily breaker when `spentToday + usd` reaches the
   cap (the crossing call still returns its result), log `llm.call` with token counts
   and USD, never the prompt or the key.
4. **Overrun** (`overrun()`): if the run's sum now exceeds its cap,
   `BudgetExceededError('task')`, non-retryable, the row kept.

Back in the runner: a `max_tokens` stop fails non-retryably ("output truncated at
max_tokens N; raise it or shorten the task"), so do a stop because the input and
the answer filled the model's context window (`context_window`, Anthropic's
`model_context_window_exceeded`; "output truncated: the input and the answer filled
the model's context window; shorten the input or ask for less") and a refusal; the result is the
parsed object with `output_schema`, else `{text}`. A response the adapter returned
with `error` (billed, but no usable structured output), or a structured call that
stopped for another reason (`other`), fails retryably; its row is already in the
ledger, so the retry spends from the same cap. The `llm.call` line of such a response
carries the adapter's `error` as `error` (#162), for a batch result too. A parse
failure never quotes the response: `parseStructured()` drops the snippet that V8's
`Unexpected token` message carries, whole or shortened with `...`. OpenRouter's
upstream message on a billed 200 is passed on as the upstream wrote it.

## An aborted call

When the run's signal aborts while the adapter call is in flight (the task `timeout`, `oa
runs cancel`, or a daemon stop), the provider may already bill the request, and no
response says how much. Before it rethrows the abort, `execute` writes the call's worst
case as its row: the precheck's estimate (`estimateCallUsage()`: the system prompt as
cache-write tokens, the input and output schema as input tokens, plus `max_tokens`
output for `call`, the JSON body's input tokens and no output for
`decide`) at table prices, `priced_by: estimate`, and logs `llm.call` or `llm.decide`
with `aborted: true`. A model without a table price has no worst case, so the row is at
$0. The row replaces the in-flight hold, trips the breaker like any other row, and counts
in `spentRun`, so the retry after a timeout spends from the same cap. It overstates
what the provider bills when the request was cut off early or not billed at all: a budget
errs on the safe side. A call that fails without an abort (a connection error, a 5xx)
writes no row.

## Run budgets

Each runner computes the `maxUsd` it passes to the port from its own action and
`ctx.task.budget`; the port checks it against `ledger.sumForRun`, every attempt and
every earlier step of the run included.

| Runner | `maxUsd` |
|---|---|
| `llm`, `decide` (`actions/llm.ts`, `actions/decide.ts`) | `min(action.budget.max_usd, task.budget.max_usd)`, either may be absent |
| `agent` (`actions/agent.ts`) | `min(action.budget.max_usd ?? defaults.agent.budget.max_usd, task.budget.max_usd)` |
| `chat` turn and compaction (`chatCallSettings` in `actions/chat-config.ts`) | `min(action.budget.max_usd ?? defaults.chat.budget.max_usd, task.budget.max_usd)`; the default is `1`, so a turn always has a cap |

A sequence step is run by the same runner, so a step's cap binds only that step's calls
and the task's binds every step. That is why the two are kept apart: the task's caps a
sequence as a whole, the action's caps one action or one step and, on `agent` and
`chat`, replaces the `agent.yaml` default. On a task whose action is not a `sequence`
both bind the same calls, so the smaller makes the other redundant: `lintBudgets` in
`config/lint.ts` warns when both are set and says to keep the action's. A `chat`
action's `budget.daily_usd` is the [task's daily cap](#a-tasks-daily-cap), not a run
cap, and does not count. The user-facing table is in
[`docs/reference/task.md`](../reference/task.md#how-budgets-combine).

## A task's daily cap

`LlmCall.taskDailyUsd` and `ConverseCall.taskDailyUsd` set a cap per UTC day for one task.
The action that makes the call sets it (the `chat` action's per-day budget, on its turns and
on the summary call a compaction makes, [`chat-action.md`](chat-action.md#compaction)). The precheck
(`checkTaskDaily()`) adds up the task's ledger rows since UTC midnight
(`LedgerStore.sumForTaskSince`, index `ledger_task_ts`), the worst case its calls hold in
flight (`inFlight` entries carry their task) and what its batches reserve
(`BatchStore.reservedUsdForTask`). It refuses with `BudgetExceededError('task_daily')` when
that sum reaches the cap, or when the call's own worst case would take it over. The
refusal comes before the provider is contacted, counts in
`oa_budget_exceeded_total{scope="task_daily"}`, and publishes no event: the caller tells
the user why it is quiet. Like the run cap, it is derived from the ledger, so retries and
a restart change nothing. Unlike the run cap, it has no post-hoc check, because the next
call's precheck already sees the row. Calls without the field have no task cap; the global
daily cap is checked first either way.

## Tool-use conversations (`converse`)

`LlmPort.converse(ConverseCall)` is one call of a tool loop. The caller (the `chat`
action) runs the tool calls and calls again with the results. Each call is priced,
budgeted and ledgered like `call`, and logged as `llm.converse` with `stop_reason` and
`tool_calls` (a count, never the text). The adapter method `converse` is optional, like
`decide`: a provider type without it fails with `ProviderUnavailableError` before
anything is ledgered. Only the Anthropic adapter has it.

The request (`llm/types.ts`):

- `system`: ordered `SystemBlock`s `{text, cache?}`, static for the conversation.
- `messages`: oldest first. A user turn holds `text` and `tool_result` parts
  (`toolCallId`, `content`, `isError?`). An assistant turn holds `text`, `toolCalls` and
  the `raw` content the provider returned. The caller appends each response as
  `{role: 'assistant', text, toolCalls, raw}` and its results and new user text as user
  turns, in any grouping; it never edits or removes a turn.
- `tools`: `{name, description, inputSchema}`, sent unchanged on every call of a
  conversation.
- `toolChoice`: `auto` (the default; the model decides) or `none` (text only, for the
  closing message after `max_tool_calls`). `none` keeps `tools` as they are, so the
  system and tools cache and the history's thinking stay valid; the API re-reads the
  messages for that one call.
- `cache: true` on a system block or a message ends a cacheable prefix there.

The tool loop in progress (`toolLoopStart()` in `llm/conversation.ts`) is computed, not
marked by the caller: it starts after the last user message that, as sent, carries no tool
result, that is the last one that does not follow an assistant turn with tool calls. A user
message that arrives with or after the results of the previous turn's calls continues the
loop. Its assistant turns are replayed with their thinking; the worst-case estimate uses
the same rule.

The response has `text`, `toolCalls` (`{id, name, input}`), `raw`, `usage` and a
`stopReason` that adds `tool_use` to the usual ones. Run the tool calls only on
`tool_use`: after `max_tokens` a call may be cut off. The turn can be stored either way,
because a call that never got a result is answered as not run (below). `raw` is
`{format, content}` in plain JSON (the Anthropic adapter round-trips it through
`JSON.stringify`), so a turn stored in the database and read back produces the same request
as the one kept in memory.

The worst case (`estimateConverseUsage()` in `pricing.ts`) is a cache miss. Everything
sent is counted in render order (the tool-use system prompt, `TOOL_USE_SYSTEM_TOKENS` =
700 whenever there are tools, then the tools, the system blocks and the messages): what
lies up to the last cache mark at the cache-write price, the rest at the input price, plus
`maxTokens` of output. A turn of the loop in progress counts with its raw content, because
its thinking goes back to the provider; an earlier turn counts with its text and tool
calls. The 700 tokens cover Anthropic's tool-use system prompt (286 to 675 tokens on the
current models) with room for the short results the adapter adds for unanswered calls.
Within one tool loop, calls seconds apart read the cached prefix at a tenth of the input
price, so they cost well under the worst case. The first call of a turn usually does not:
the caller rebuilds the tail of the context per turn, the previous loop's turns lose their
thinking (below), and messages arrive minutes to hours apart, past the cache's lifetime.
Budget a turn's first call at close to its worst case.

Anthropic (`converseParams()` in `anthropic.ts`), checked against the platform docs on
preserved thinking, prompt caching and tool-use pricing on 2026-12-16. Whatever the
history holds, the adapter sends a valid request:

- Thinking and effort as for `call`: adaptive thinking and `output_config.effort` on
  Sonnet/Opus 5, neither on Haiku 4.5. `toolChoice: 'none'` becomes `tool_choice: {type:
  'none'}`, which the API accepts with thinking; `auto` sends no `tool_choice`.
- Consecutive user messages are sent as one user turn: its `tool_result` blocks first, in
  the order of the previous assistant turn's calls, then its text, as the API requires.
  Blank text parts are dropped, and a blank tool result is sent without content.
- Every tool call gets a result in the next user turn. A call without one (a stop at
  `max_tokens` mid call, a crash between storing the turn and its results, a partial set
  of parallel results, a history that ends with the calling turn) gets
  `{is_error: true, content: NOT_RUN}`. A result whose id the previous assistant turn did
  not call is dropped, and so is a second result for the same id. Otherwise each would be
  a 400 on every later call of the conversation.
- The last turn sent must be a user turn: no prefill. A history that ends with an
  assistant turn without tool calls, or with a user message that has only blank text, is
  refused with `NonRetryableError` before anything is sent.
- Replay: an assistant turn with `raw.format === 'anthropic'` in the loop in progress goes
  back exactly as the API returned it, thinking blocks included (empty ones too); within a
  tool loop the API needs them unchanged. Earlier turns go back without their `thinking`
  and `redacted_thinking` blocks. The API allows leaving out the oldest thinking blocks of
  a conversation but not one between others, and the models with preserved thinking (Opus
  5.5, Sonnet 5.5 and later) reject or misuse a block whose prefix changed; the loop is
  always a trailing run of turns, so both hold. The cost: the first call of a new turn
  changes the previous loop's turns and rewrites the cache from there, also on Sonnet 5
  and Opus 5, which would keep the thinking. A turn in another format goes back as its text
  and tool calls. A turn left with no blocks is skipped, and the user turns around it are
  sent as one.
- A request without tools (a `chat` action whose `tools` list leaves none) sends every
  earlier tool call as a text block `[tool call <name>: <input JSON>]` after the turn's
  text, every result as `[tool result: <content as a JSON string>]` (`(error)` when it is
  one), and no thinking: the API refuses `tool_use` and `tool_result` blocks in a request
  without tool definitions. The content is JSON-encoded so a result cannot close the
  bracket and pass for a message of the conversation. Only the history changes form;
  nothing is answered as not run.
- Cache marks become `cache_control: {type: 'ephemeral'}` on the last block of each marked
  system block or sent turn that can carry one: not a thinking block, and not a blank text
  block. A mark on a user message merged with the next moves to the end of the merged turn.
  The API takes at most four per request: the adapter keeps the first mark, which covers
  the static prefix every call shares, and the last three. Tools render before `system`, so
  a mark on a system block caches them too. A prefix under the model's minimum (512 tokens
  on Opus 5, 1 024 on Sonnet 5, 4 096 on Haiku 4.5) is not cached and costs no write.
- `stop_reason` `tool_use` maps to `tool_use`, `pause_turn` (server tools only, which are
  never sent) to `other`, the rest as for `call`.

Fakes: `fakeProviderFactory(respond, decide, poll, converse)` gives the fake adapter a
`converse` when the fourth argument is a function of the request or a list of responses
answered in order, and records each request, copied at the call, in `converses`.
`fakeLlmPort({respondConverse})` does the same at the port and prices each answer at
$0.001. `fakeConverseResponse({text, toolCalls, ...})` builds a response whose stop reason
follows from its tool calls.

## The daily breaker

`budgets.daily_usd` is derived from the ledger per UTC day, so a restart changes
nothing. Once tripped, every `call`, `decide`, batch submit and agent `checkBudget`
fails fast without contacting a provider until 00:00 UTC. The first crossing publishes
`budget.exceeded` with `dedup_key: budget:daily:<YYYY-MM-DD>` (so once per day),
`source: core`, payload `{scope, day, limit_usd, spent_usd, task, run_id}`; a `notify`
task should listen for it.

Spend the ledger does not show yet counts against the cap too, so concurrent calls
overshoot it by one call at most. Batches in flight reserve their worst case in
`llm_batches.worst_usd`. A `call`, `decide` or batch submit holds its worst case in
memory (`LlmService.inFlight`) from the precheck until its ledger or `llm_batches` row
is written, and drops it if the call fails. A call is refused once spent plus held
reaches the cap; the breaker trips on spend alone, so a refusal because the cap is held
publishes no `budget.exceeded`. It is a `BudgetExceededError('daily')` like any other,
so the run fails without retry. Two kinds of call hold nothing and can still overshoot
together: an `openrouter` model without a table price, which has no worst case, and an
agent session, whose spend `checkBudget` cannot know in advance. Both are refused like
any call once the cap is held. An agent session that reports its cost is cancelled
mid-turn once spent plus that cost reaches the cap (`overBudget`, `agent-action.md`),
so it overshoots by the cost between two `usage_update`s and the agent's stop after
the cancel.

## The ledger row

`store/ledger.ts`: `run_id, task, provider, model, in_tok, out_tok, cache_read,
cache_write, usd, priced_by, ts`, where `priced_by` is `provider`, `table`,
`unpriced` or `estimate` (see [An aborted call](#an-aborted-call)). Usage is normalised so `in_tok` is what the vendor bills at the full input
price and cache reads and writes are separate. `GET /v1/cost` and `oa cost` sum it by
task, model, provider or day, with a count of calls per `priced_by` so a $0 `unpriced`
group never reads as a cheap one; `GET /v1/runs/{id}/ledger` lists a run's rows. Rows of
a run that is still `queued`, `running` or `waiting` are never swept by retention.

## Adapters

One client per call (`maxRetries: 0`, HTTP timeout 1 h, base URL always explicit so
environment variables such as `OPENAI_BASE_URL` are ignored); the task `timeout` is
the real bound. Error classes are shared (`anthropic.ts`, `openai-compat.ts`): 400,
401, 403, 404, 413 (the same request can never fit) and 422 are `NonRetryableError`;
every other API error (429, 5xx, 409),
connection and SDK errors are plain `Error`, retried by the task's policy; an abort is
rethrown as is. A completed response is billed, so the adapter returns it rather
than throwing: one whose structured output is missing or not JSON comes back with
`output: null` and `error` set. The service ledgers it like any other, and the runner
then fails the attempt with a retryable `Error`, after its truncation and refusal
checks (the adapters do not parse a truncated or refused response). Keys never appear
in an error message.

- **Anthropic** (`anthropic.ts`): `client.messages.create()` with `output_config.format
  = {type: 'json_schema', schema}` when a schema is set, the text parsed by the adapter
  (`messages.parse()` throws on text that is not JSON, before the ledger sees it);
  `system` as one text block with `cache_control: {type: 'ephemeral'}`; the input as
  the single user turn, no prefill; `thinking: {type: 'adaptive'}` and
  `output_config.effort` only when `supportsEffort(model)` (`llm/models.ts`:
  `claude-sonnet-5*`, `claude-opus-5*`); Haiku 4.5 gets neither. Usage maps
  `input_tokens`, `output_tokens`, `cache_read_input_tokens`,
  `cache_creation_input_tokens`. Also `submitBatch`/`pollBatch` over
  `client.messages.batches` (below) and `converse` ([Tool-use
  conversations](#tool-use-conversations-converse)).
- **OpenAI** (`openai.ts`): one non-streaming `responses.create` with `instructions`
  for the system prompt (prefix caching is the vendor's, from 1024 tokens), `input`,
  `max_output_tokens`, `text.format = {type: 'json_schema', name: 'output', schema,
  strict: true}`, `store: false`, `reasoning.effort` only when `isReasoningModel`
  (`gpt-5`+ and the o-series, not `*-chat*`). Usage: `input` = `input_tokens −
  cached_tokens − cache_write_tokens`, the two cache counters separate. Stop:
  `completed` → end; `incomplete` with `max_output_tokens` / `content_filter` →
  `max_tokens` / refusal; a `refusal` part → refusal.
- **OpenRouter** (`openrouter.ts`): the `openai` SDK against
  `https://openrouter.ai/api/v1` (or `base_url`), Chat Completions with a `system` and a
  `user` message, `max_tokens`, `response_format` json_schema `strict: true`, and
  `reasoning: {effort}` whenever `effort` is set; `usage.cost` → `reportedUsd`, so the
  ledger says `provider` and no `pricing:` entry is needed. `finish_reason`
  stop/length/content_filter → end/max_tokens/refusal; a non-empty `message.refusal` →
  refusal. A 200 with an `error` body and no choices is an upstream failure. When its
  usage reports a cost or tokens, it comes back with `output: null`, `error` set and
  stop reason `other`, so the service ledgers it before the runner fails the attempt
  retryably; otherwise it is a plain retryable `Error`. `HTTP-Referer`/`X-Title` come
  from the provider's `headers:`.
- **Strict schemas**: OpenAI and OpenRouter accept `strict: true` only when every
  property is in `required` and every object has `additionalProperties: false` (and a
  subset of JSON Schema keywords). The adapters send the user's schema unchanged; one
  that breaks the rule fails with the vendor's 400, non-retryable. Anthropic has no such
  rule, so a schema meant for any provider follows it.

## `decide`

`actions/decide.ts` → `LlmService.decide()` → `openrouter.ts`, `decide()`. The runner
fills `defaults.decide`, renders `state` (a whole-string `${…}` injects the raw value;
object keys are never templated; the result must be a non-empty string, object or
array), takes the smaller budget and calls the port. `questions` are static: the schema
refuses `${` in them; `choice` takes 2 to 255 labels, `score` 2 to 10 levels, `noul`
both criteria sides or neither.

The service runs the same precheck, settle and overrun as `call`, with the worst case
estimated from `JSON.stringify({state, questions})` at the input price and no output.
An adapter without `decide` (every type but `openrouter`) is
`ProviderUnavailableError`. The adapter is a plain `fetch` to
`POST /api/alpha/decisions`, resolved against the provider's `base_url` origin, with
`Authorization: Bearer` and the provider's headers: 429 and ≥ 500 → retryable `Error`;
any other non-2xx → `NonRetryableError` (400 bad question, 401 no key, 402 no credits,
413 over 32k tokens); a non-JSON body, a 2xx carrying `error`, or no `answers` map →
retryable. `usage.cost` is the price when reported, else the table.

On a bring-your-own-key response (`usage.is_byok: true`), from Chat Completions or the
Decisions API, `usage.cost` is only OpenRouter's fee; the adapter adds
`usage.cost_details.upstream_inference_cost` to it so the ledger keeps the upstream charge.

The runner then checks every declared question is answered with its declared type, a
`choice` is one of its labels, a `score` is within `0..levels−1`, a `noul` is a number in
`0..1`, and a `choice` or `score` carries a `confidence` in `0..1` and a `probabilities`
map whose keys are its labels (`choice`) or level indexes as strings (`score`) and whose
values are in `0..1`. A mismatch is a retryable `Error` (the provider's fault); extra
answers are dropped.
The result is the answers map keyed by question id. Jev is absent from
`/api/v1/models` and rejects `/chat/completions`: never route a `decide` model through
`llm` or the reverse.

## `batch: true`

Anthropic providers only (`oa validate` refuses the flag elsewhere); only
`anthropic.ts` implements `submitBatch`/`pollBatch`. The run goes through two entries,
like a wait:

1. `actions/llm.ts` calls `ctx.llm.submitBatch()`: the usual precheck with the worst
   case at the batch price (`batchPrice()`, factor 0.5); the day's spend plus the
   reservations of every batch in flight and the worst cases held by calls in flight,
   plus this worst case, must fit the daily cap.
   One request per run (`custom_id` = the run id, ids `[A-Za-z0-9_-]{1,64}`), the same
   params as the synchronous call, a row in `llm_batches` with the reserved
   `worst_usd`. A run that already has a batch in flight gets that one back
   (`llm.batch_reused`), which is what makes a restart between submit and park safe.
   Nothing is ledgered yet. The runner parks the run with `ctx.suspend` on
   `llm.batch.ended` where `payload.batch_id` is its batch, timeout 25 h, `on_timeout:
   fail`; the wait timeout is non-retryable.
2. `BatchPoller` (`llm/batches.ts`) runs once at start and every `batches.poll`
   (default 1m, 1 s to 1 h; passes never overlap) and calls `pollBatches()`: one
   retrieve per batch in flight. Once a batch ended, in one transaction: the ledger row
   at the batch price (a billed result; `errored`, `expired` and `canceled` requests
   are not billed), the breaker, `llm.batch.ended` (`source: core`, `dedup_key:
   llm.batch:<id>`, parented to the run's trigger event so it keeps the correlation
   id) and the row's deletion. The payload is `{batch_id, run_id, task, provider,
   model, status}` plus `stop_reason`, `output` or `text`, `usage`, `usd`, `priced_by`,
   `ledger_id` when `succeeded`, else `error` and `retryable`. A batch whose run is
   gone is still settled (`llm.batch_orphaned`): the provider bills it anyway.
3. The event ends the wait; `ctx.llm.batchResult()` reads the payload and applies the
   post-hoc checks; the result, truncation and refusal handling are the synchronous
   call's, and `emit` routes as usual.

Failures: `errored` (other than `invalid_request_error`), `expired`, `canceled`, or a
billed structured output that is not JSON (published as `errored`, `retryable: true`)
fail the attempt retryably, and the retry submits a new batch; an invalid request or
the 25 h timeout fails the run for good. Retention keeps a run while it has a batch in
flight. A batch the poller cannot reach for 7 days (`BATCH_ABANDON_MS`: the provider
was removed, the key revoked) is deleted with `llm.batch_abandoned` and nothing
ledgered. The one gap, accepted in [`decisions.md`](decisions.md): the Batches API has
no idempotency key, so a daemon killed after Anthropic accepted a batch but before the
row was written loses track of it, and the retry submits again.

## Metrics and logs

`oa_model_calls_total`, `oa_model_tokens_total{direction}`,
`oa_model_cost_usd_total`, `oa_model_spend_today_usd`, `oa_model_daily_budget_usd`,
`oa_budget_exceeded_total{scope}` (`daily`, `task`, `task_daily`),
`oa_llm_batches_total{provider,status}`, `oa_llm_batches_pending` (`metrics.ts`). Log
events: `llm.call`, `llm.decide`, `llm.converse`,
`llm.batch_submitted`, `llm.batch_reused`, `llm.batch_ended`, `llm.batch_orphaned`,
`llm.batch_abandoned`, `budget.exceeded`.

## Adding a provider type

[`howto/add-provider.md`](howto/add-provider.md).
