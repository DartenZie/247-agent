import { isIP, isIPv4, isIPv6 } from 'node:net';
import { join } from 'node:path';

import { z } from 'zod';
import { errorMessage } from '../errors.js';

/**
 * The network of a sandboxed agent program (`sandbox.network` on an `acp` manifest;
 * docs/internal/connectors.md, docs/internal/security.md). bwrap can only share the host's network or cut it off, so an
 * allowlist is three parts: the sandbox gets its own, empty network namespace
 * (`--unshare-net`); the daemon runs a filtering HTTP proxy on a Unix socket outside it
 * (`connectors/net-proxy.ts`, in `netProxyDir`) and binds that one socket in; and a small
 * bridge inside the sandbox (`NET_BRIDGE_SOURCE`) listens on its loopback, pipes every
 * connection to the socket and starts the agent with the proxy variables pointing at
 * itself. This file holds what the config and the proxy share: the entry grammar and the
 * matcher.
 */

/** One `allow` entry, parsed. */
export interface NetRule {
  /** Lower case, no brackets; for a wildcard, the suffix after `*.`. */
  host: string;
  /** `*.example.com`: any name below `example.com`, not `example.com` itself. */
  wildcard: boolean;
  port: number | '*';
}

/** What an entry without a port allows: HTTPS. */
export const DEFAULT_NET_PORT = 443;

const LABEL = '[a-z0-9_](?:[a-z0-9_-]*[a-z0-9_])?';
/** A hostname: what an entry names (after `*.` for a wildcard) and what a wildcard covers. */
const NAME = new RegExp(`^${LABEL}(?:\\.${LABEL})*$`);
const ENTRY = /^(\[[^\]]+\]|[^:[\]]+)(?::(\*|\d{1,5}))?$/;

/**
 * An IPv6 address as Node and the URL parser spell it, so both sides of a match agree.
 * `undefined` for one the URL parser refuses although `isIPv6` takes it (a zone id,
 * `fe80::1%eth0`): no entry can name it.
 */
function canonicalV6(address: string): string | undefined {
  try {
    return new URL(`http://[${address}]`).hostname.slice(1, -1);
  } catch {
    return undefined;
  }
}

/**
 * A host as the matcher compares it: lower case, without the brackets of an IPv6 literal
 * and without the trailing dot of a fully qualified name. Never throws: the proxy calls it
 * on what a sandboxed program sent.
 */
export function normaliseHost(host: string): string {
  const h = host.toLowerCase();
  if (h.startsWith('[') && h.endsWith(']')) {
    const inner = h.slice(1, -1);
    return isIPv6(inner) ? (canonicalV6(inner) ?? inner) : inner;
  }
  if (isIPv6(h)) {
    return canonicalV6(h) ?? h;
  }
  return h.endsWith('.') ? h.slice(0, -1) : h;
}

/**
 * Parses `host[:port]`: a hostname, `*.suffix` for every name below one, an IPv4 address
 * or a bracketed IPv6 address; the port is a number or `*` and defaults to 443. Throws
 * with a message for `oa validate`.
 */
export function parseNetRule(entry: string): NetRule {
  const m = ENTRY.exec(entry);
  const [, rawHost, rawPort] = m ?? [];
  if (rawHost === undefined) {
    throw new Error(
      `"${entry}" is not host[:port] (api.anthropic.com, *.npmjs.org, 10.0.0.5:8080, [::1]:8080, host:*)`,
    );
  }
  let port: NetRule['port'] = DEFAULT_NET_PORT;
  if (rawPort === '*') {
    port = '*';
  } else if (rawPort !== undefined) {
    port = Number(rawPort);
    if (port < 1 || port > 65535) {
      throw new Error(`"${entry}": the port must be 1-65535 or *`);
    }
  }
  const host = rawHost.toLowerCase();
  if (host.startsWith('[')) {
    const inner = host.slice(1, -1);
    const address = isIPv6(inner) ? canonicalV6(inner) : undefined;
    if (address === undefined) {
      throw new Error(`"${entry}": [${inner}] is not an IPv6 address (a zone id is not taken)`);
    }
    return { host: address, wildcard: false, port };
  }
  if (isIPv4(host)) {
    return { host, wildcard: false, port };
  }
  const wildcard = host.startsWith('*.');
  const name = wildcard ? host.slice(2) : host;
  if (!NAME.test(name)) {
    throw new Error(
      `"${entry}": the host must be a hostname, "*." and a suffix (*.example.com) or an IP address`,
    );
  }
  return { host: name, wildcard, port };
}

/**
 * The rule that lets `host:port` through, if any; a rule that names the host wins over a
 * wildcard that covers it. A wildcard covers names only, never an address, which is
 * connected to without a lookup to check, and only what is spelled like a hostname
 * (`evil.test/x.example.com` ends like one and is not). `host` is normalised here.
 */
export function matchNetRule(
  rules: readonly NetRule[],
  host: string,
  port: number,
): NetRule | undefined {
  const h = normaliseHost(host);
  const onPort = rules.filter((r) => r.port === '*' || r.port === port);
  return (
    onPort.find((r) => !r.wildcard && r.host === h) ??
    (isIP(h) === 0 && NAME.test(h)
      ? onPort.find((r) => r.wildcard && h.endsWith(`.${r.host}`))
      : undefined)
  );
}

/** A list of `host[:port]` entries; `names` refuses an address, which needs no lookup to reach. */
const netEntries = (names: boolean) =>
  z
    .array(z.string().min(1))
    .default([])
    .superRefine((entries, ctx) => {
      entries.forEach((entry, i) => {
        let message: string | undefined;
        try {
          const rule = parseNetRule(entry);
          if (names && isIP(rule.host) !== 0) {
            message = `"${entry}" is an address: allow_private takes names, and an address under network.allow is reached whatever its range, so put it in network.allow`;
          }
        } catch (err) {
          message = errorMessage(err);
        }
        if (message !== undefined) {
          ctx.addIssue({ code: 'custom', path: [i], message });
        }
      });
    });

/**
 * `network` of an agent sandbox: what the program may reach, through the daemon's proxy
 * and nothing else. A name under `allow` reaches public addresses only; a name under
 * `allow_private` may also resolve to a loopback or private one (`connectors/net-proxy.ts`
 * has the classes). An address under `allow` is reached as it is; `allow_private` takes
 * names only. Both lists empty is no network at all. Without `network` the sandbox shares
 * the host's network.
 */
export const SandboxNetwork = z.strictObject({
  allow: netEntries(false),
  allow_private: netEntries(true),
});

export type SandboxNetworkConfig = z.infer<typeof SandboxNetwork>;

/** Whether `network` lets anything through, so the sandbox needs a proxy. */
export function netReachesAny(network: {
  allow: readonly string[];
  allow_private?: readonly string[] | undefined;
}): boolean {
  return network.allow.length + (network.allow_private?.length ?? 0) > 0;
}

/**
 * Where the daemon's proxies listen on the host: `<core socket>.net/`, so in the runtime
 * directory and under a name that is this daemon's alone. It is one of the daemon's
 * protected paths (`protectedPaths`), a directory no sandbox sees and no bind may show,
 * or one agent could use another's list.
 */
export function netProxyDir(coreSocket: string): string {
  return `${coreSocket}.net`;
}

/**
 * The socket of one proxy in `netProxyDir`: the daemon's pid and a counter. With no
 * arguments, the longest name it can take (Linux's highest pid, ten counter digits),
 * which `checkSandboxes` measures against the socket path limit.
 */
export function netProxySocket(dir: string, pid = 4_194_304, seq = 9_999_999_999): string {
  return join(dir, `${String(pid)}-${String(seq)}.sock`);
}

/** Where the proxy's socket is bound inside the sandbox: its private `/tmp`, which always exists. */
export const SANDBOX_NET_SOCKET = '/tmp/.247-agent-net.sock';

/** What the bridge tells clients to reach directly: the sandbox's own loopback. */
export const NET_NO_PROXY = 'localhost,127.0.0.1,::1';

/**
 * The bridge, the first process inside a sandbox with an allowlist, run as
 * `node -e <this> -- <socket> <command…>` so it needs no file of its own (like the tool
 * bridge's proxy, `connectors/mcp-bridge.ts`). HTTP clients take a proxy as a TCP address,
 * and the daemon's proxy is a Unix socket: this listens on a free loopback port of the
 * sandbox's own network namespace, pipes every connection to the socket unchanged (both
 * ends half-open, so a clean end travels on and only a failure tears the pair down), and
 * runs the command with the proxy variables set (both spellings; `NODE_USE_ENV_PROXY` so
 * Node's own `fetch` and `http` follow them too). Stdio is inherited, so the agent's ACP
 * stream never passes through here; signals are forwarded and the command's exit status
 * becomes its own. It filters nothing: the allowlist is enforced by the daemon, outside.
 */
export const NET_BRIDGE_SOURCE = `'use strict';
const net = require('node:net');
const { spawn } = require('node:child_process');
const { constants } = require('node:os');
const [socket, command, ...args] = process.argv.slice(1);
const fail = (message, code) => {
  process.stderr.write('247-agent net bridge: ' + message + '\\n');
  process.exit(code);
};
if (socket === undefined || command === undefined) {
  fail('usage: <socket> <command> [args...]', 64);
}
const server = net.createServer({ allowHalfOpen: true }, (client) => {
  const proxy = net.connect({ path: socket, allowHalfOpen: true });
  client.on('error', () => proxy.destroy());
  proxy.on('error', () => client.destroy());
  client.pipe(proxy);
  proxy.pipe(client);
});
server.on('error', (err) => fail(err.message, 70));
server.listen(0, '127.0.0.1', () => {
  const url = 'http://127.0.0.1:' + String(server.address().port);
  const env = {
    ...process.env,
    HTTP_PROXY: url,
    HTTPS_PROXY: url,
    http_proxy: url,
    https_proxy: url,
    NO_PROXY: ${JSON.stringify(NET_NO_PROXY)},
    no_proxy: ${JSON.stringify(NET_NO_PROXY)},
    NODE_USE_ENV_PROXY: '1',
  };
  const child = spawn(command, args, { env, stdio: 'inherit' });
  for (const signal of ['SIGTERM', 'SIGINT', 'SIGHUP']) {
    process.on(signal, () => child.kill(signal));
  }
  child.on('error', (err) => fail(err.message, 127));
  child.on('exit', (code, signal) => {
    process.exit(code === null ? 128 + (constants.signals[signal] || 0) : code);
  });
});
`;

/** How a sandbox reaches the network, for the argv builder. */
export interface SandboxNet {
  /**
   * The daemon's proxy socket on the host: bound in at `SANDBOX_NET_SOCKET` and served to
   * the command by the bridge. Absent: no network at all.
   */
  proxySocket?: string | undefined;
  /** The Node that runs the bridge; defaults to the daemon's own (visible in the sandbox). */
  execPath?: string | undefined;
}
