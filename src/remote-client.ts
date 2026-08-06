// FILE: src/remote-client.ts
// VERSION: 1.1.0
// START_MODULE_CONTRACT
//   PURPOSE: Local resilient MCP client — runs on the user's machine as the stdio MCP server and proxies tool calls to a remote daemon over an ssh-pipe transport that reconnects lazily, so the Claude session survives VPN/network blips.
//   SCOPE: resolveRemoteConfig (parse ssh args / socket / bridge command from env) and runRemoteClient (build a never-exit IpcClient over sshPipeTransport, reuse the tool-wiring path, serve stdio).
//   DEPENDS: M-CLIENT, M-IPC-TRANSPORT, M-TOOLS, M-TELEGRAM, M-REMOTE-FILES
//   LINKS: M-REMOTE-CLIENT
//   ROLE: SCRIPT
//   MAP_MODE: EXPORTS
// END_MODULE_CONTRACT
//
// START_MODULE_MAP
//   RemoteConfig - resolved ssh args, bridge command and daemon socket path
//   resolveRemoteConfig - parse MCP_TELEGRAM_SSH / *_REMOTE_SOCKET / *_REMOTE_BRIDGE from env (throws SSH_PIPE_UNAVAILABLE if ssh spec missing)
//   runRemoteClient - run a local stdio MCP server over a resilient ssh-pipe IpcClient that never exits on disconnect
// END_MODULE_MAP
//
// START_CHANGE_SUMMARY
//   LAST_CHANGE: v1.1.0 - tool calls now go through the file gateway (M-REMOTE-FILES), so path arguments mean local paths.
//   PRIOR: v1.0.0 - new module (Phase 6): local resilient client mode over the ssh-pipe transport, never-exit + lazy reconnect.
// END_CHANGE_SUMMARY

import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { StdioServerTransport } from "@modelcontextprotocol/sdk/server/stdio.js";
import { IpcClient, wireIpcProxies } from "./client.js";
import { sshPipeTransport } from "./ipc-transport.js";
import { sshRunner, withFileGateway } from "./remote-files.js";
import { TelegramService } from "./telegram-client.js";
import { registerTools } from "./tools/index.js";

const DEFAULT_REMOTE_SOCKET = "/root/.mcp-telegram/daemon.sock";
const REMOTE_CONNECT_TIMEOUT_MS = 20_000;

export interface RemoteConfig {
  sshArgs: string[];
  bridgeCommand: string;
  socket: string;
}

/**
 * Resolve the remote transport config from the environment:
 *  - MCP_TELEGRAM_SSH         ssh args incl. host, e.g. "-o ConnectTimeout=15 root@host" (required)
 *  - MCP_TELEGRAM_REMOTE_SOCKET  remote daemon socket path (default /root/.mcp-telegram/daemon.sock)
 *  - MCP_TELEGRAM_REMOTE_BRIDGE  remote bridge command (default "nc -U <socket>"; socat works too)
 */
export function resolveRemoteConfig(env: NodeJS.ProcessEnv): RemoteConfig {
  const sshSpec = env.MCP_TELEGRAM_SSH?.trim();
  if (!sshSpec) {
    throw new Error(
      'SSH_PIPE_UNAVAILABLE: MCP_TELEGRAM_SSH is required (ssh args incl. host, e.g. "-o ConnectTimeout=15 root@host")',
    );
  }
  const sshArgs = sshSpec.split(/\s+/);
  const socket = env.MCP_TELEGRAM_REMOTE_SOCKET?.trim() || DEFAULT_REMOTE_SOCKET;
  const bridgeCommand = env.MCP_TELEGRAM_REMOTE_BRIDGE?.trim() || `nc -U ${socket}`;
  return { sshArgs, bridgeCommand, socket };
}

export async function runRemoteClient(version: string): Promise<void> {
  // START_BLOCK_REMOTE_RECONNECT
  let config: RemoteConfig;
  try {
    config = resolveRemoteConfig(process.env);
  } catch (err) {
    console.error(`[remote][runRemoteClient][BLOCK_REMOTE_RECONNECT] ${(err as Error).message}`);
    process.exit(1);
  }

  const ipc = new IpcClient({
    reconnect: true,
    connectTimeoutMs: REMOTE_CONNECT_TIMEOUT_MS,
    transport: () => sshPipeTransport({ sshArgs: config.sshArgs, bridgeCommand: config.bridgeCommand }),
  });

  const ok = await ipc.connect();
  // Set AFTER the initial connect so an aborted first attempt doesn't log a spurious drop.
  ipc.setOnDisconnect(() => {
    console.error("[remote][reconnect][BLOCK_REMOTE_RECONNECT] ssh pipe dropped; reconnecting on next call");
  });
  console.error(
    `[remote][runRemoteClient][BLOCK_REMOTE_RECONNECT] ${ok ? "connected to daemon" : "daemon unreachable at startup — will reconnect lazily on first call"} via ssh pipe: ${config.bridgeCommand}`,
  );

  // The dummy TelegramService only builds tool schemas; wireIpcProxies replaces every handler
  // with an IPC proxy, so no real Telegram connection or credentials are needed locally.
  const telegram = new TelegramService(0, "");
  const server = new McpServer({ name: "mcp-telegram", version });
  registerTools(server, telegram);
  wireIpcProxies(
    server,
    ipc,
    withFileGateway((tool, args) => ipc.call(tool, args), { run: sshRunner(config.sshArgs) }),
  );

  // Parent (Claude) closed stdio → exit so it can respawn a fresh local client.
  process.stdin.on("end", () => process.exit(0));

  const transport = new StdioServerTransport();
  await server.connect(transport);
  console.error("[remote] MCP server running on stdio (remote client)");
  // END_BLOCK_REMOTE_RECONNECT
}
