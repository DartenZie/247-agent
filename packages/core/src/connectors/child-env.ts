/**
 * A connector process's environment, shared by the supervisor (a child of the daemon) and
 * `247-agent-connector-host` (a `managed_by: systemd` unit). Kept apart from the supervisor
 * so the host's bundle does not pull in the ACP client, execa and the tool bridge.
 */
import { DEFAULT_INHERITED_ENV_VARS } from '@modelcontextprotocol/sdk/client/stdio.js';

import type { AgentSandboxConfig } from '../actions/sandbox.js';
import type { ConnectorConfig } from '../config/connector.js';
import { collectTemplateRefs, renderValue } from '../expr/template.js';
import { REDACT_MIN } from '../secrets/redact.js';
import type { SecretsBackend } from '../secrets/secrets.js';

/** The sandbox an acp manifest asks for; anything else runs as the daemon. */
export function sandboxOf(m: ConnectorConfig): AgentSandboxConfig | undefined {
  return m.transport === 'acp' && m.sandbox !== undefined && m.sandbox.backend !== 'none'
    ? m.sandbox
    : undefined;
}

/**
 * What a connector process takes from the daemon's environment beyond the MCP SDK's default
 * set: the proxy, CA, locale and zone variables a client needs to reach the network and
 * format time. `LC_*` is matched by prefix.
 */
const PASSED_THROUGH = new Set([
  'TZ',
  'LANG',
  'LANGUAGE',
  'HTTP_PROXY',
  'HTTPS_PROXY',
  'NO_PROXY',
  'ALL_PROXY',
  'http_proxy',
  'https_proxy',
  'no_proxy',
  'all_proxy',
  'NODE_EXTRA_CA_CERTS',
  'SSL_CERT_FILE',
  'SSL_CERT_DIR',
]);

/**
 * A connector process's base environment, picked from `env` (the daemon's, scrubbed): the
 * MCP SDK's default set (`HOME`, `LOGNAME`, `PATH`, `SHELL`, `TERM`, `USER`) and
 * `PASSED_THROUGH`. Like the SDK, it skips a value that is a shell function.
 */
export function connectorBaseEnv(env: Readonly<Record<string, string>>): Record<string, string> {
  const out: Record<string, string> = {};
  for (const [k, v] of Object.entries(env)) {
    const wanted =
      DEFAULT_INHERITED_ENV_VARS.includes(k) || PASSED_THROUGH.has(k) || k.startsWith('LC_');
    if (wanted && !v.startsWith('()')) {
      out[k] = v;
    }
  }
  return out;
}

/** What `connectorChild` takes. */
export interface ConnectorChildOptions {
  manifest: ConnectorConfig;
  secrets: SecretsBackend;
  baseEnv: Record<string, string>;
  templateEnv: Readonly<Record<string, string>>;
  socketPath: string;
}

/** One spawn of a connector, from one resolution of its secrets. */
export interface ConnectorChild {
  /** The process's whole environment, secrets rendered. */
  readonly env: Record<string, string>;
  /**
   * What the process's logged output and start error must not show
   * (`connectorRedactions`), given what else the spawn runs with: bwrap's own environment
   * for a sandboxed program.
   */
  redactions(extraEnv?: Readonly<Record<string, string>>): [string, string][];
}

/**
 * A connector process's environment, secrets rendered (docs/internal/connectors.md), and
 * what its output must not show, from one resolution of the secrets its manifest names,
 * so the two never disagree about a value that rotated in between. Throws when a secret
 * cannot be resolved: nothing is spawned. The environment is the base environment, the
 * manifest's `env`, `OA_CORE_SOCKET`, `OA_CONNECTOR_NAME` and `OA_CONFIG_JSON`. An acp
 * agent gets the manifest's `env` and its name but no `OA_CORE_SOCKET` and no
 * `OA_CONFIG_JSON`: it runs sessions, not ops, and a sandboxed one cannot reach the socket
 * anyway. A sandboxed agent gets no base environment either (bwrap clears it and sets
 * `PATH`, `HOME` and, when the daemon has one, `LANG` itself); `OA_HOME` is passed through
 * when the base environment carries it, so bundled launchers still resolve. `${env.X}` in
 * the manifest renders from `templateEnv`, the daemon's scrubbed environment, as in a
 * task. Shared by the supervisor and `247-agent-connector-host`.
 */
export function connectorChild(opts: ConnectorChildOptions): ConnectorChild {
  const { manifest, baseEnv } = opts;
  const refs = collectTemplateRefs({ config: manifest.config, env: manifest.env });
  const secrets = opts.secrets.resolve(refs.secrets);
  const scope = { secrets, env: opts.templateEnv };
  const rendered = renderValue(manifest.env, scope) as Record<string, string>;
  let env: Record<string, string>;
  if (manifest.transport === 'acp') {
    const home = baseEnv.OA_HOME;
    const base =
      sandboxOf(manifest) === undefined ? baseEnv : home === undefined ? {} : { OA_HOME: home };
    env = { ...base, ...rendered, OA_CONNECTOR_NAME: manifest.name };
  } else {
    const config = renderValue(manifest.config, scope);
    env = {
      ...baseEnv,
      ...rendered,
      OA_CORE_SOCKET: opts.socketPath,
      OA_CONNECTOR_NAME: manifest.name,
      OA_CONFIG_JSON: JSON.stringify(config),
    };
  }
  return { env, redactions: (extraEnv) => connectorRedactions(secrets, { ...extraEnv, ...env }) };
}

/**
 * Variables of a connector's environment whose values its logged output and start error
 * may show: names and paths that explain a failure and are no secret (`PATH`, `HOME`, the
 * locale, the connector's name and socket). Any other value, the manifest's `env` among
 * them, is replaced.
 */
const SHOWN_ENV = new Set([
  'PATH',
  'HOME',
  'LOGNAME',
  'USER',
  'SHELL',
  'TERM',
  'TZ',
  'LANG',
  'LANGUAGE',
  'OA_HOME',
  'OA_CONNECTOR_NAME',
  'OA_CORE_SOCKET',
  'NODE_EXTRA_CA_CERTS',
  'SSL_CERT_FILE',
  'SSL_CERT_DIR',
]);

/**
 * What a connector's logged output (#372) and the stderr tail in its start error (#358)
 * must not show, as `[value, replacement]` pairs, longest value first: every secret the
 * manifest names (`secrets`, resolved), as `[secret:<name>]` (each line of a multi-line one
 * too, since output is logged by line), then every value of `env` (the program's
 * environment and what else its spawn runs with) outside `SHOWN_ENV`, as `[env:<NAME>]`.
 * Values shorter than `REDACT_MIN` are left, as in run output. Built once per spawn
 * (`connectorChild`).
 */
export function connectorRedactions(
  secrets: Readonly<Record<string, string>>,
  env: Readonly<Record<string, string>>,
): [string, string][] {
  const pairs: [string, string][] = [];
  for (const [name, value] of Object.entries(secrets)) {
    for (const v of new Set([value, ...value.split(/\r?\n/)])) {
      pairs.push([v, `[secret:${name}]`]);
    }
  }
  for (const [name, value] of Object.entries(env)) {
    if (!SHOWN_ENV.has(name) && !name.startsWith('LC_')) {
      pairs.push([value, `[env:${name}]`]);
    }
  }
  return pairs
    .filter(([value]) => value.length >= REDACT_MIN)
    .sort((a, b) => b[0].length - a[0].length);
}
