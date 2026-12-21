/**
 * The core as an ACP client (Agent Client Protocol, agentclientprotocol.com; docs/internal/architecture.md
 * §5.4, §6). An `acp` connector is an agent program speaking JSON-RPC over stdio: the
 * supervisor spawns it once, `AcpAgent` initialises the connection, and every `agent` run
 * opens its own session with the workspace as `cwd`. Permission requests are routed by
 * session id to the run's policy; updates stream back through `AgentSession.prompt`.
 * This is the only module that imports the protocol SDK.
 */
import { Readable, Writable } from 'node:stream';
import { setTimeout as sleep } from 'node:timers/promises';

import {
  client,
  methods,
  ndJsonStream,
  PROTOCOL_VERSION,
  type ActiveSession,
  type ClientConnection,
  type ContentBlock,
  type RequestPermissionRequest,
  type RequestPermissionResponse,
  type SessionConfigOption,
  type SessionUpdate,
  type ToolCallLocation,
  type ToolKind as WireToolKind,
  type Usage,
} from '@agentclientprotocol/sdk';
import { execa } from 'execa';

import type { ProcessLost } from '../actions/types.js';
import { errorMessage } from '../errors.js';
import type { Logger } from '../log.js';
import { redactError } from '../secrets/redact.js';
import { type LastLines, type OutputLimiter, pipeLines, type Redactions } from './output.js';
import { exitOf, killGroup, releasePipes, sweepGroupAfter } from '../process-group.js';
import {
  PERMISSION_CANCELLED,
  TOOL_KINDS,
  type AgentConfigOption,
  type AgentInfo,
  type AgentSession,
  type AgentSessionOptions,
  type AgentStop,
  type AgentUpdate,
  type PermissionHandler,
  type PermissionRequest,
  type ToolKind,
} from './acp-types.js';

export interface AcpSpawnOptions {
  /** The connector's name, for errors; defaults to the program. */
  name?: string | undefined;
  /** argv of the agent program. */
  exec: readonly string[];
  cwd?: string | undefined;
  /** The whole environment of the child (secrets already rendered). */
  env: Record<string, string>;
  log: Logger;
  /** Bounds the stderr lines logged (a fresh one per spawn when absent). */
  outputLimiter?: OutputLimiter | undefined;
  /** Gets each stderr line logged, for the error of a start that fails (#358). */
  stderrTail?: LastLines | undefined;
  /**
   * What no logged stderr line (#372) and no error that quotes the agent (#375) may show
   * (`connectorRedactions`).
   */
  redactions?: Redactions | undefined;
  /** Reported to the agent as `clientInfo.version`. */
  version?: string | undefined;
  /** How long `initialize` may take before the spawn counts as failed. */
  initTimeoutMs?: number | undefined;
  /** Aborting it kills the process and rejects once it has exited. */
  signal?: AbortSignal | undefined;
}

/** Bounds a spawn whose program never answers `initialize` (not an ACP agent, or hung). */
const DEFAULT_INIT_TIMEOUT_MS = 30_000;

interface Registered {
  onPermission: PermissionHandler;
  signal: AbortSignal;
}

function toolKind(kind: WireToolKind | null | undefined): ToolKind {
  return kind !== null && kind !== undefined && (TOOL_KINDS as readonly string[]).includes(kind)
    ? kind
    : 'other';
}

function commandOf(rawInput: unknown): string | undefined {
  if (rawInput === null || typeof rawInput !== 'object' || Array.isArray(rawInput)) {
    return undefined;
  }
  const command = (rawInput as Record<string, unknown>).command;
  return typeof command === 'string' ? command : undefined;
}

function locationsOf(locations: ToolCallLocation[] | null | undefined): string[] {
  return (locations ?? []).map((l) => l.path);
}

/** One `session/update` as the runner sees it (`acp-types.ts`). Exported for tests. */
export function normaliseUpdate(update: SessionUpdate): AgentUpdate {
  switch (update.sessionUpdate) {
    case 'agent_message_chunk': {
      const content: ContentBlock = update.content;
      return {
        kind: 'text',
        text: content.type === 'text' ? content.text : `[${content.type}]`,
        messageId: update.messageId ?? null,
      };
    }
    case 'agent_thought_chunk': {
      const content: ContentBlock = update.content;
      return {
        kind: 'thought',
        text: content.type === 'text' ? content.text : `[${content.type}]`,
      };
    }
    case 'tool_call':
      return {
        kind: 'tool_call',
        id: update.toolCallId,
        title: update.title,
        toolKind: toolKind(update.kind),
        status: update.status ?? 'pending',
        command: commandOf(update.rawInput),
        locations: locationsOf(update.locations),
      };
    case 'tool_call_update':
      return {
        kind: 'tool_call_update',
        id: update.toolCallId,
        status: update.status ?? undefined,
        toolKind:
          update.kind === null || update.kind === undefined ? undefined : toolKind(update.kind),
        command: commandOf(update.rawInput),
        locations:
          update.locations === null || update.locations === undefined
            ? undefined
            : locationsOf(update.locations),
      };
    case 'usage_update': {
      const code: unknown = update.cost?.currency;
      const currency = typeof code === 'string' ? code.toUpperCase() : undefined;
      return {
        kind: 'usage',
        used: update.used,
        size: update.size,
        costUsd: currency === 'USD' ? update.cost?.amount : undefined,
        currency,
      };
    }
    default:
      return { kind: 'other', sessionUpdate: update.sessionUpdate };
  }
}

/**
 * A turn's token counts by price class (`acp-types.ts`). Exported for tests. ACP lists the
 * classes apart, so thought tokens go to `output`. When `totalTokens` is only input plus
 * output, the agent counts as OpenAI does: cache inside the input, thought inside the
 * output, so the cache moves out of `input` and the thought is not added again.
 */
export function normaliseUsage(usage: Usage): NonNullable<AgentStop['usage']> {
  const cacheRead = usage.cachedReadTokens ?? 0;
  const cacheWrite = usage.cachedWriteTokens ?? 0;
  const thought = usage.thoughtTokens ?? 0;
  const nested = usage.totalTokens === usage.inputTokens + usage.outputTokens;
  const inOutput =
    nested || usage.totalTokens === usage.inputTokens + usage.outputTokens + cacheRead + cacheWrite;
  return {
    input: nested ? Math.max(0, usage.inputTokens - cacheRead - cacheWrite) : usage.inputTokens,
    output: usage.outputTokens + (inOutput ? 0 : thought),
    cacheRead,
    cacheWrite,
  };
}

/** A `session/request_permission` as the policy sees it. Exported for tests. */
export function normalisePermission(req: RequestPermissionRequest): PermissionRequest {
  const call = req.toolCall;
  return {
    toolCall: {
      id: call.toolCallId,
      title: call.title ?? '',
      toolKind: toolKind(call.kind),
      command: commandOf(call.rawInput),
      locations: locationsOf(call.locations),
    },
    options: req.options.map((o) => ({ optionId: o.optionId, kind: o.kind })),
  };
}

/** `configOptions` as the runner sees them (`acp-types.ts`). Exported for tests. */
export function normaliseConfigOptions(
  options: readonly SessionConfigOption[] | null | undefined,
): AgentConfigOption[] {
  return (options ?? []).map((o) => ({
    id: o.id,
    name: o.name,
    category: o.category ?? undefined,
    type: o.type,
    currentValue: o.currentValue,
    values:
      o.type === 'select'
        ? o.options.flatMap((v) => ('group' in v ? v.options.map((g) => g.value) : [v.value]))
        : [],
  }));
}

const CANCELLED: RequestPermissionResponse = { outcome: { outcome: 'cancelled' } };

/**
 * A request or a turn failed because the connection to the agent program closed under it:
 * the program exited, or the core stopped it. Keeps the message of the error it wraps
 * (`actions/types.ts`, `ProcessLost`).
 */
export class AgentGoneError extends Error implements ProcessLost {
  readonly processLost: string;
  constructor(
    readonly connector: string,
    cause: unknown,
  ) {
    super(errorMessage(cause), { cause });
    this.name = 'AgentGoneError';
    this.processLost = `agent "${connector}" exited`;
  }
}

/**
 * `err`, which may quote the agent (a JSON-RPC error it answered with), with the values of
 * `redactions` replaced (#375), as an `AgentGoneError` when the connection has closed, else
 * as it is.
 */
function goneOr(
  conn: ClientConnection,
  connector: string,
  err: unknown,
  redactions: Redactions,
): unknown {
  const said = redactError(err, redactions);
  return conn.signal.aborted && !(said instanceof AgentGoneError)
    ? new AgentGoneError(connector, said)
    : said;
}

class AcpSession implements AgentSession {
  readonly sessionId: string;
  configOptions: readonly AgentConfigOption[];
  private closed = false;

  constructor(
    private readonly conn: ClientConnection,
    private readonly active: ActiveSession,
    private readonly unregister: () => void,
    private readonly connector: string,
    private readonly redactions: Redactions,
  ) {
    this.sessionId = active.sessionId;
    this.configOptions = normaliseConfigOptions(active.newSessionResponse.configOptions);
  }

  async setConfigOption(id: string, value: string): Promise<readonly AgentConfigOption[]> {
    if (this.closed) {
      throw new Error('session is closed');
    }
    const res = await this.conn.agent
      .request(methods.agent.session.setConfigOption, {
        sessionId: this.sessionId,
        configId: id,
        value,
      })
      .catch((err: unknown) => {
        throw goneOr(this.conn, this.connector, err, this.redactions);
      });
    this.configOptions = normaliseConfigOptions(res.configOptions);
    return this.configOptions;
  }

  /** Why the update queue failed: as it is for a session we closed, else `goneOr`. */
  private failure(err: unknown): unknown {
    // Not a session we closed: that disposes the queue, which ends the generator.
    return this.closed ? err : goneOr(this.conn, this.connector, err, this.redactions);
  }

  async *prompt(text: string): AsyncGenerator<AgentUpdate, AgentStop, undefined> {
    if (this.closed) {
      throw new Error('session is closed');
    }
    // A rejected prompt also fails the update queue, which is where it surfaces.
    this.active.prompt(text).catch(() => undefined);
    for (;;) {
      let message: Awaited<ReturnType<ActiveSession['nextUpdate']>>;
      try {
        // Awaited as it is, not through `.catch()`: each extra promise hop lets a permission
        // request that arrived right after an update be recorded before it.
        message = await this.active.nextUpdate();
      } catch (err) {
        throw this.failure(err);
      }
      if (message.kind === 'stop') {
        const usage = message.response.usage;
        return {
          stopReason: message.stopReason,
          usage: usage === null || usage === undefined ? undefined : normaliseUsage(usage),
        };
      }
      if (message.update.sessionUpdate === 'config_option_update') {
        this.configOptions = normaliseConfigOptions(message.update.configOptions);
      }
      yield normaliseUpdate(message.update);
    }
  }

  cancel(): Promise<void> {
    return this.conn.agent.notify(methods.agent.session.cancel, { sessionId: this.sessionId });
  }

  close(): void {
    if (this.closed) {
      return;
    }
    this.closed = true;
    this.unregister();
    this.active.dispose();
  }
}

/**
 * One running ACP agent process with its initialised connection. `spawn` fails (and the
 * supervisor backs off) when the program exits, closes stdout or does not complete
 * `initialize` at protocol version 1 in time.
 */
export class AcpAgent {
  private constructor(
    readonly pid: number | undefined,
    /** Resolves when the process has exited, however. */
    readonly exited: Promise<void>,
    readonly info: AgentInfo,
    private readonly conn: ClientConnection,
    private readonly sessions: Map<string, Registered>,
    private readonly terminate: (signal: NodeJS.Signals) => void,
    private readonly name: string,
    /** What an error that quotes the agent must not show (`AcpSpawnOptions.redactions`). */
    private readonly redactions: Redactions,
  ) {}

  static async spawn(opts: AcpSpawnOptions): Promise<AcpAgent> {
    const [command, ...args] = opts.exec;
    if (command === undefined) {
      throw new Error('exec is empty');
    }
    const child = execa(command, args, {
      ...(opts.cwd === undefined ? {} : { cwd: opts.cwd }),
      env: opts.env,
      extendEnv: false,
      stdin: 'pipe',
      stdout: 'pipe',
      stderr: 'pipe',
      buffer: false,
      reject: false,
      // Its own process group, so a stop reaches what a wrapper started too (#196).
      detached: true,
    });
    const sessions = new Map<string, Registered>();
    const app = client({ name: '247-agent-core' }).onRequest(
      methods.client.session.requestPermission,
      (ctx) => {
        const params = ctx.params;
        const registered = sessions.get(params.sessionId);
        if (registered === undefined || registered.signal.aborted) {
          return CANCELLED;
        }
        const pick = registered.onPermission(normalisePermission(params));
        return pick === PERMISSION_CANCELLED
          ? CANCELLED
          : { outcome: { outcome: 'selected', optionId: pick } };
      },
    );
    const stream = ndJsonStream(
      Writable.toWeb(child.stdin),
      Readable.toWeb(child.stdout) as ReadableStream<Uint8Array>,
    );
    const conn = app.connect(stream);
    void pipeLines(child.stderr, 'stderr', opts.log, {
      limiter: opts.outputLimiter,
      tail: opts.stderrTail,
      redactions: opts.redactions,
    });
    // On the exit, not execa's result, which waits for pipes a helper can hold (#198).
    const exited = sweepGroupAfter(child.pid, exitOf(child)).then(async () => {
      await releasePipes(child); // even from a helper outside the group (#200)
      await child; // `reject: false`: settles once the pipes have closed
    });
    const kill = (signal: NodeJS.Signals): void => {
      if (child.pid !== undefined) {
        killGroup(child.pid, signal);
      }
    };
    const timeoutMs = opts.initTimeoutMs ?? DEFAULT_INIT_TIMEOUT_MS;
    let timer: NodeJS.Timeout | undefined;
    let onAbort: (() => void) | undefined;
    try {
      const init = await Promise.race([
        conn.agent.request(methods.agent.initialize, {
          protocolVersion: PROTOCOL_VERSION,
          clientCapabilities: {
            fs: { readTextFile: false, writeTextFile: false },
            terminal: false,
          },
          clientInfo: { name: '247-agent', version: opts.version ?? '0' },
        }),
        exited.then(() => {
          throw new Error('the process exited before completing initialize');
        }),
        new Promise<never>((_, reject) => {
          timer = setTimeout(() => {
            reject(new Error(`no initialize response after ${String(timeoutMs)}ms`));
          }, timeoutMs);
        }),
        new Promise<never>((_, reject) => {
          onAbort = () => {
            reject(new Error('stopped before completing initialize'));
          };
          if (opts.signal?.aborted === true) {
            onAbort();
          }
          opts.signal?.addEventListener('abort', onAbort, { once: true });
        }),
      ]);
      if (init.protocolVersion !== PROTOCOL_VERSION) {
        throw new Error(
          `unsupported protocol version ${String(init.protocolVersion)} (this core speaks ${String(PROTOCOL_VERSION)})`,
        );
      }
      const info: AgentInfo = {
        name: init.agentInfo?.name ?? command,
        version: init.agentInfo?.version,
      };
      opts.log.info('connector.acp_initialized', {
        agent: info.name,
        agent_version: info.version ?? null,
        auth_methods: (init.authMethods ?? []).map((m) => m.id).join(','),
      });
      return new AcpAgent(
        child.pid,
        exited,
        info,
        conn,
        sessions,
        kill,
        opts.name ?? command,
        opts.redactions ?? [],
      );
    } catch (err) {
      conn.close(err);
      kill('SIGKILL');
      if (opts.signal?.aborted === true) {
        // The caller is about to start a replacement: this one must be gone first.
        await exited;
        throw err;
      }
      // Stdout usually closes a moment before the exit is observed; say which it was.
      await Promise.race([exited, sleep(100)]);
      const code = child.exitCode;
      if (code !== null) {
        throw new Error(
          `the process exited with code ${String(code)} before completing initialize`,
          { cause: err },
        );
      }
      throw err;
    } finally {
      if (timer !== undefined) {
        clearTimeout(timer);
      }
      if (onAbort !== undefined) {
        opts.signal?.removeEventListener('abort', onAbort);
      }
    }
  }

  /** Resolves when the connection closes (stdout ended or `kill()` was called). */
  get closed(): Promise<void> {
    return this.conn.closed;
  }

  kill(signal: NodeJS.Signals): void {
    this.conn.close();
    this.terminate(signal);
  }

  async openSession(opts: AgentSessionOptions): Promise<AgentSession> {
    const mcpServers = (opts.mcpServers ?? []).map((m) => ({
      name: m.name,
      command: m.command,
      args: m.args,
      env: Object.entries(m.env).map(([name, value]) => ({ name, value })),
    }));
    const without = opts.without;
    const active = await this.conn.agent
      .buildSession({
        cwd: opts.cwd,
        mcpServers,
        ...(without === undefined ? {} : { _meta: without.meta }),
      })
      .start()
      .catch((err: unknown) => {
        throw goneOr(this.conn, this.name, err, this.redactions);
      });
    const id = active.sessionId;
    this.sessions.set(id, { onPermission: opts.onPermission, signal: opts.signal });
    opts.log.info('agent.session_opened', {
      session_id: id,
      agent: this.info.name,
      mcp_servers: mcpServers.length === 0 ? null : mcpServers.map((m) => m.name).join(','),
      without: without === undefined ? null : without.kinds.join(','),
    });
    return new AcpSession(
      this.conn,
      active,
      () => {
        this.sessions.delete(id);
      },
      this.name,
      this.redactions,
    );
  }
}
