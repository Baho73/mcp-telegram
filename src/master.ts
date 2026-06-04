// FILE: src/master.ts
// VERSION: 1.1.0
// START_MODULE_CONTRACT
//   PURPOSE: Connection-owner core shared by master (stdio) and serve (daemon) modes — owns the single TelegramService, listens on the IPC socket, and dispatches per-client tool/login requests serialized by GlobalLock.
//   SCOPE: handleClient/handleToolRequest/handleLoginStart IPC dispatch; startOwner() owner bootstrap (socket + auto-connect + graceful shutdown); runMaster() = startOwner + own stdio window.
//   DEPENDS: M-TELEGRAM, M-TOOLS, M-LOCK, M-GLOBAL-LOCK, M-IPC-PROTO
//   LINKS: M-MASTER
//   ROLE: RUNTIME
//   MAP_MODE: EXPORTS
// END_MODULE_CONTRACT
//
// START_MODULE_MAP
//   handleClient - per-socket IPC handler: parse, FIFO-queue, dispatch tool/login requests
//   startOwner - bootstrap the connection owner (socket server + auto-connect + signal handlers); shared by master and serve
//   runMaster - startOwner plus a stdio MCP server for the launching window (legacy/fallback owner mode)
//   OwnerHandle - handle returned by startOwner (server, srv, gracefulExit)
// END_MODULE_MAP
//
// START_CHANGE_SUMMARY
//   LAST_CHANGE: v1.1.0 - GRACE markup + extracted startOwner() owner-core from runMaster so the serve daemon (M-SERVE) can reuse it without stdio. Folded in graceful SIGINT/SIGTERM/stdin shutdown. handleClient semantics unchanged.
// END_CHANGE_SUMMARY

import { createServer, type Server, type Socket } from "node:net";
import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { StdioServerTransport } from "@modelcontextprotocol/sdk/server/stdio.js";
import { GlobalLock } from "./global-lock.js";
import {
  encodeMessage,
  type IpcLoginStart,
  type IpcMessage,
  type IpcToolRequest,
  type IpcToolResponse,
  type McpServerInternal,
  parseMessages,
} from "./ipc-protocol.js";
import { releaseLock, releaseSocket, socketPath } from "./lock.js";
import { TelegramService } from "./telegram-client.js";
import { registerTools } from "./tools/index.js";

let cleanedUp = false;

function cleanup() {
  if (cleanedUp) return;
  cleanedUp = true;
  // Sync unlink only — process.exit handlers cannot await async server.close(),
  // and unlinking the socket file is sufficient to release the listening address.
  releaseLock();
  releaseSocket();
}

process.on("exit", cleanup);

// Serializes tool calls with QR login — login holds the lock for up to minutes,
// tool calls queue behind it. Prevents tool calls from running against a stale
// Telegram client mid-relogin.
const globalLock = new GlobalLock();

// Only one concurrent QR login — second call sees this set and returns error
// instead of invalidating the just-adopted session.
type ActiveLogin = { socket: Socket; abort: AbortController };
let activeLogin: ActiveLogin | null = null;

export function handleClient(socket: Socket, mcpServer: McpServerInternal, telegram: TelegramService) {
  let buf = "";
  let processing = false;
  const queue: IpcMessage[] = [];

  // Per-socket FIFO: messages from one client execute in arrival order.
  // Parallelism across DIFFERENT clients is enforced by globalLock (acquired per handler),
  // not here — a tool call from client A can proceed while client B is in login flow.
  async function drainQueue() {
    if (processing) return;
    processing = true;
    while (queue.length > 0) {
      const msg = queue.shift();
      if (!msg) break;
      if (msg.type === "tool") {
        await handleToolRequest(socket, msg, mcpServer);
      } else if (msg.type === "login_start") {
        await handleLoginStart(socket, msg, telegram);
      }
      // Responses and QR frames are master→client only — client-side messages ignored here
    }
    processing = false;
  }

  socket.on("data", (chunk) => {
    buf += chunk.toString("utf-8");
    const { messages, remaining } = parseMessages(buf);
    buf = remaining;
    for (const msg of messages) queue.push(msg);
    drainQueue();
  });

  // If this socket owned an in-progress QR login, abort it so globalLock
  // releases and tool calls from other clients aren't blocked for minutes.
  socket.on("close", () => {
    if (activeLogin && activeLogin.socket === socket) {
      activeLogin.abort.abort();
    }
  });

  // Node requires an error listener on sockets. EPIPE/ECONNRESET happen when the peer
  // disappears mid-write; log for diagnostics but don't crash the master.
  socket.on("error", (err) => {
    console.error("[mcp-telegram] IPC socket error:", err.message);
  });
}

function send(socket: Socket, msg: IpcMessage): void {
  if (!socket.destroyed) socket.write(encodeMessage(msg));
}

async function handleToolRequest(socket: Socket, req: IpcToolRequest, mcpServer: McpServerInternal) {
  const tool = mcpServer._registeredTools[req.tool];
  const response: IpcToolResponse = { type: "tool_response", id: req.id };

  if (!tool) {
    response.error = `Unknown tool: ${req.tool}`;
  } else {
    // telegram-logout must cancel an in-progress QR login instead of queueing behind it
    // for up to 5 minutes. Aborting releases the globalLock held by handleLoginStart.
    if (req.tool === "telegram-logout" && activeLogin) {
      activeLogin.abort.abort();
    }
    const unlock = await globalLock.acquire();
    try {
      response.result = await tool.handler(req.args ?? {}, {});
    } catch (err) {
      response.error = err instanceof Error ? err.message : String(err);
    } finally {
      unlock();
    }
  }

  send(socket, response);
}

async function handleLoginStart(socket: Socket, req: IpcLoginStart, telegram: TelegramService) {
  const fail = (error: string) => send(socket, { type: "login_done", id: req.id, success: false, error });

  if (activeLogin) {
    fail("Another QR login is already in progress");
    return;
  }

  const abort = new AbortController();
  activeLogin = { socket, abort };
  const unlock = await globalLock.acquire();
  try {
    const result = await telegram.startQrLogin(
      () => {},
      (url) => send(socket, { type: "login_qr", id: req.id, url }),
      abort.signal,
    );

    if (result.success) {
      const me = await telegram.getMe();
      send(socket, { type: "login_done", id: req.id, success: true, username: me.username ?? undefined });
    } else {
      fail(result.message);
    }
  } catch (err) {
    fail(err instanceof Error ? err.message : String(err));
  } finally {
    activeLogin = null;
    unlock();
  }
}

export interface OwnerHandle {
  server: McpServer;
  srv: Server;
  gracefulExit: () => Promise<void>;
}

// START_CONTRACT: startOwner
//   PURPOSE: Bootstrap the connection owner shared by master and serve: build the tool registry, listen on the IPC socket, install graceful shutdown, and auto-connect the single Telegram client.
//   INPUTS: { telegram: TelegramService, version: string, opts?: { label?: string } }
//   OUTPUTS: { Promise<OwnerHandle> - the MCP registry server, the net.Server, and a gracefulExit fn }
//   SIDE_EFFECTS: Unlinks/creates the IPC socket, registers SIGINT/SIGTERM handlers, starts a Telegram connection.
//   LINKS: M-MASTER, M-SERVE
// END_CONTRACT: startOwner
export async function startOwner(
  telegram: TelegramService,
  version: string,
  opts: { label?: string } = {},
): Promise<OwnerHandle> {
  const label = opts.label ?? "mcp-telegram";

  const server = new McpServer({ name: "mcp-telegram", version });
  registerTools(server, telegram);
  const mcpServer = server as unknown as McpServerInternal;

  // Remove stale socket file from a previous crash before attempting to listen.
  releaseSocket();

  const sock = socketPath();
  // START_BLOCK_ACCEPT
  const srv = createServer((socket) => {
    console.error(`[${label}][handleClient][BLOCK_ACCEPT] client connected`);
    socket.on("close", () => console.error(`[${label}][handleClient][BLOCK_CLOSE] client disconnected`));
    handleClient(socket, mcpServer, telegram);
  });
  // END_BLOCK_ACCEPT

  await new Promise<void>((resolve, reject) => {
    srv.listen(sock, resolve);
    srv.once("error", reject);
  });

  const { chmod } = await import("node:fs/promises");
  try {
    await chmod(sock, 0o600);
  } catch {}

  console.error(`[${label}] IPC socket ready: ${sock}`);

  let shuttingDown = false;
  const gracefulExit = async () => {
    if (shuttingDown) return;
    shuttingDown = true;
    console.error(`[${label}] Shutting down, disconnecting from Telegram...`);
    try {
      await telegram.disconnect();
    } catch (err) {
      console.error(`[${label}] Disconnect error:`, err);
    }
    process.exit(0);
  };

  process.on("SIGINT", gracefulExit);
  process.on("SIGTERM", gracefulExit);

  // Auto-connect with saved session — catch to avoid unhandled rejection.
  // START_BLOCK_TG_CONNECT
  telegram
    .loadSession()
    .then(async () => {
      if (await telegram.connect()) {
        const me = await telegram.getMe();
        console.error(`[${label}][boot][BLOCK_TG_CONNECT] connected as @${me.username}`);
      } else if (telegram.lastError) {
        console.error(`[${label}] ${telegram.lastError}`);
      }
    })
    .catch((err: unknown) => {
      console.error(`[${label}] Auto-connect failed:`, err);
    });
  // END_BLOCK_TG_CONNECT

  return { server, srv, gracefulExit };
}

export async function runMaster(apiId: number, apiHash: string, version: string): Promise<void> {
  const telegram = new TelegramService(apiId, apiHash);
  const { server, gracefulExit } = await startOwner(telegram, version, { label: "mcp-telegram (master)" });

  // Parent (Claude Code / MCP client) can close stdio without sending a signal.
  // Without this, the process keeps running as an orphan with a live Telegram connection,
  // blocking auth_key from being reused — causes AUTH_KEY_DUPLICATED on next start.
  process.stdin.on("end", gracefulExit);

  // Master also serves the launching window directly over stdio.
  const transport = new StdioServerTransport();
  await server.connect(transport);
  console.error("[mcp-telegram] MCP server running on stdio (master)");
}
