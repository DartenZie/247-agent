import { LastLines, pipeLines } from '../output.js';
import { ProcessClientTransport } from '../stdio-transport.js';
import { childCommand, type Launcher, startError } from './index.js';
import { connectUntil, mcpClient, mcpLaunched } from './mcp.js';

/** A `stdio` connector: an MCP server spawned with the protocol on its pipes, stderr logged. */
export const stdioLauncher: Launcher = {
  async launch(req) {
    const { command, args, env } = childCommand(req);
    const cwd = req.manifest.cwd;
    const transport = new ProcessClientTransport({
      command,
      args,
      env,
      ...(cwd === undefined ? {} : { cwd }),
    });
    const client = mcpClient(transport, req.log);
    const stderr = new LastLines();
    void pipeLines(transport.stderr, 'stderr', req.log, req.outputLimiter(), stderr);
    try {
      await connectUntil(client, transport, req.signal);
    } catch (err) {
      throw await startError(err, req, stderr);
    }
    return mcpLaunched(client, transport, 'process exited');
  },
};
