// FILE: src/client.ts
// VERSION: 1.3.0
// START_MODULE_CONTRACT
//   PURPOSE: Per-window MCP server on stdio whose tool handlers proxy to the connection owner over the IPC socket (the ssh-stdio to IPC bridge). Hosts the co-located IpcClient.
//   SCOPE: IpcClient (connect over a pluggable transport, call, loginFlow, lazy reconnect, never-exit, destroy) and runClient (register tool schemas, rewire handlers to IPC, serve stdio).
//   DEPENDS: M-IPC-PROTO, M-LOCK, M-IPC-TRANSPORT, M-TOOLS, M-TELEGRAM
//   LINKS: M-CLIENT
//   ROLE: RUNTIME
//   MAP_MODE: EXPORTS
// END_MODULE_CONTRACT
//
// START_MODULE_MAP
//   IpcClient - client-side IPC over a pluggable IpcTransport: connect()/call(tool,args)/loginFlow()/destroy(), lazy reconnect on call, optional never-exit
//   IpcClientOptions - timeouts, injectable connect fn / transport factory, reconnect tuning for IpcClient
//   ToolCall - signature of a tool invocation (tool name + args -> MCP result)
//   wireIpcProxies - replace each registered tool handler with a forwarding proxy (defaults to ipc.call; the remote client injects the file gateway)
//   runClient - run a stdio MCP server proxying every tool to the owner via IpcClient
// END_MODULE_MAP
//
// START_CHANGE_SUMMARY
//   LAST_CHANGE: v1.3.0 - wireIpcProxies takes an optional ToolCall so the remote client can wrap calls with the file gateway (M-REMOTE-FILES); default path unchanged.
//   PRIOR: v1.2.0 - Phase 6: exported wireIpcProxies so the remote client (M-REMOTE-CLIENT) reuses the tool-wiring path; no behaviour change.
//   PRIOR: v1.1.0 - Phase 5: IpcClient now runs over an injectable IpcTransport (default unix-socket, wrapping the prior net.connect path) and gains lazy reconnect on call() with bounded backoff + a never-exit option for the remote client; on-server behaviour unchanged (reconnect off by default).
//   PRIOR: v1.0.0 - GRACE markup added (Phase 1 graph adoption); no behaviour change.
// END_CHANGE_SUMMARY

import { randomUUID } from "node:crypto";
import { connect, type Socket } from "node:net";
import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { StdioServerTransport } from "@modelcontextprotocol/sdk/server/stdio.js";
import {
  encodeMessage,
  type IpcLoginDone,
  type IpcMessage,
  type McpServerInternal,
  parseMessages,
} from "./ipc-protocol.js";
import { type IpcTransport, unixSocketTransport } from "./ipc-transport.js";
import { socketPath } from "./lock.js";
import { TelegramService } from "./telegram-client.js";
import { registerTools } from "./tools/index.js";

const CONNECT_TIMEOUT_MS = 5_000;
const IPC_CALL_TIMEOUT_MS = 30_000;
const LOGIN_FLOW_TIMEOUT_MS = 360_000; // 6 min — QR has ~5 min server-side window
const MAX_RECONNECT_ATTEMPTS = 5;
const RECONNECT_BASE_DELAY_MS = 200;
const RECONNECT_MAX_DELAY_MS = 5_000;

type PendingCall = { resolve: (r: unknown) => void; reject: (e: Error) => void; timer: ReturnType<typeof setTimeout> };
type PendingLogin = {
  onQr: (url: string) => void;
  resolve: (done: IpcLoginDone) => void;
  reject: (e: Error) => void;
  timer: ReturnType<typeof setTimeout>;
};

export interface IpcClientOptions {
  connectTimeoutMs?: number;
  callTimeoutMs?: number;
  loginTimeoutMs?: number;
  /** Legacy/default unix-socket connect fn (used by the default transport). */
  connectFn?: (path: string) => Socket;
  /** Pluggable transport factory; overrides the default unix-socket transport. */
  transport?: () => IpcTransport;
  /** When true, call() lazily reconnects on a dead channel instead of throwing; the socket close no longer implies process exit. */
  reconnect?: boolean;
  /** Per-call reconnect attempts before failing with a retryable error. */
  maxReconnectAttempts?: number;
  reconnectBaseDelayMs?: number;
  reconnectMaxDelayMs?: number;
}

/** Thin IPC proxy: forwards tool calls to the connection owner over a pluggable transport. */
export class IpcClient {
  private transport: IpcTransport | null = null;
  private pending = new Map<string, PendingCall>();
  private pendingLogins = new Map<string, PendingLogin>();
  private buf = "";
  private connected = false;
  private destroyed = false;
  private reconnecting: Promise<boolean> | null = null;
  private onDisconnect?: () => void;
  private readonly connectTimeoutMs: number;
  private readonly callTimeoutMs: number;
  private readonly loginTimeoutMs: number;
  private readonly reconnectEnabled: boolean;
  private readonly maxReconnectAttempts: number;
  private readonly reconnectBaseDelayMs: number;
  private readonly reconnectMaxDelayMs: number;
  private readonly transportFactory: () => IpcTransport;

  constructor(opts: IpcClientOptions = {}) {
    this.connectTimeoutMs = opts.connectTimeoutMs ?? CONNECT_TIMEOUT_MS;
    this.callTimeoutMs = opts.callTimeoutMs ?? IPC_CALL_TIMEOUT_MS;
    this.loginTimeoutMs = opts.loginTimeoutMs ?? LOGIN_FLOW_TIMEOUT_MS;
    this.reconnectEnabled = opts.reconnect ?? false;
    this.maxReconnectAttempts = opts.maxReconnectAttempts ?? MAX_RECONNECT_ATTEMPTS;
    this.reconnectBaseDelayMs = opts.reconnectBaseDelayMs ?? RECONNECT_BASE_DELAY_MS;
    this.reconnectMaxDelayMs = opts.reconnectMaxDelayMs ?? RECONNECT_MAX_DELAY_MS;
    const connectFn = opts.connectFn ?? connect;
    this.transportFactory = opts.transport ?? (() => unixSocketTransport({ socketPath: socketPath(), connectFn }));
  }

  /** Register a callback fired when the channel closes unexpectedly.
   * Call this AFTER a successful connect() so aborted connection attempts don't fire it. */
  setOnDisconnect(cb: () => void): void {
    this.onDisconnect = cb;
  }

  async connect(): Promise<boolean> {
    if (this.destroyed) return false;
    const t = this.transportFactory();

    t.onData((chunk) => {
      this.buf += chunk;
      const { messages, remaining } = parseMessages(this.buf);
      this.buf = remaining;
      for (const msg of messages) this.routeMessage(msg);
    });

    t.onClose(() => {
      this.connected = false;
      this.transport = null;
      for (const [, p] of this.pending) {
        clearTimeout(p.timer);
        p.reject(new Error("IPC connection closed"));
      }
      this.pending.clear();
      for (const [, l] of this.pendingLogins) {
        clearTimeout(l.timer);
        l.reject(new Error("IPC connection closed"));
      }
      this.pendingLogins.clear();
      if (!this.destroyed) this.onDisconnect?.();
    });

    this.buf = "";
    const ok = await t.open(this.connectTimeoutMs);
    if (ok) {
      this.transport = t;
      this.connected = true;
    }
    return ok;
  }

  private routeMessage(msg: IpcMessage): void {
    if (msg.type === "tool_response") {
      const pending = this.pending.get(msg.id);
      if (!pending) return;
      clearTimeout(pending.timer);
      this.pending.delete(msg.id);
      if (msg.error) pending.reject(new Error(msg.error));
      else pending.resolve(msg.result);
      return;
    }
    if (msg.type === "login_qr") {
      const login = this.pendingLogins.get(msg.id);
      login?.onQr(msg.url);
      return;
    }
    if (msg.type === "login_done") {
      const login = this.pendingLogins.get(msg.id);
      if (!login) return;
      clearTimeout(login.timer);
      this.pendingLogins.delete(msg.id);
      login.resolve(msg);
      return;
    }
    // tool / login_start are client→master only; ignored if received
  }

  isConnected(): boolean {
    return this.connected;
  }

  /** Reconnect with single-flight + bounded exponential backoff (only when reconnect is enabled). */
  private async ensureConnected(): Promise<boolean> {
    if (this.connected && this.transport) return true;
    if (this.reconnecting) return this.reconnecting;
    // START_BLOCK_RECONNECT
    this.reconnecting = (async () => {
      for (let attempt = 0; attempt < this.maxReconnectAttempts; attempt++) {
        if (this.destroyed) return false;
        if (await this.connect()) {
          console.error("[mcp-telegram][ensureConnected][BLOCK_RECONNECT] IPC transport reconnected");
          return true;
        }
        const delay = Math.min(this.reconnectMaxDelayMs, this.reconnectBaseDelayMs * 2 ** attempt);
        await new Promise((r) => setTimeout(r, delay));
      }
      return false;
    })();
    try {
      return await this.reconnecting;
    } finally {
      this.reconnecting = null;
    }
    // END_BLOCK_RECONNECT
  }

  async call(tool: string, args: Record<string, unknown>): Promise<unknown> {
    // Fast path: when already connected, reach the write WITHOUT awaiting so the outgoing
    // frame is emitted in the same tick — preserves prior synchronous IpcClient semantics.
    // Only a dead channel (reconnect enabled) takes the awaited reconnect path.
    if (!this.connected || !this.transport) {
      if (this.destroyed || !this.reconnectEnabled) {
        throw new Error("IPC client not connected");
      }
      const ok = await this.ensureConnected();
      if (!ok || !this.transport) {
        throw new Error(`IPC reconnect failed: ${tool}`);
      }
    }
    const transport = this.transport;
    if (!transport) throw new Error("IPC client not connected");
    const id = randomUUID();
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => {
        this.pending.delete(id);
        reject(new Error(`IPC call timeout: ${tool}`));
      }, this.callTimeoutMs);
      this.pending.set(id, { resolve, reject, timer });
      transport.write(encodeMessage({ type: "tool", id, tool, args }));
    });
  }

  /** Request QR login flow from the owner. `onQr` fires for each QR URL frame (refreshes ~every 10s).
   * Only one login can run on the owner side at a time — a concurrent call gets an immediate
   * `login_done {success:false}` with "Another QR login is already in progress". */
  async loginFlow(onQr: (url: string) => void): Promise<IpcLoginDone> {
    if (!this.connected || !this.transport) {
      throw new Error("IPC client not connected");
    }
    const id = randomUUID();
    const transport = this.transport;
    return new Promise<IpcLoginDone>((resolve, reject) => {
      const timer = setTimeout(() => {
        this.pendingLogins.delete(id);
        reject(new Error("Login flow timeout"));
      }, this.loginTimeoutMs);
      this.pendingLogins.set(id, { onQr, resolve, reject, timer });
      transport.write(encodeMessage({ type: "login_start", id }));
    });
  }

  destroy() {
    this.destroyed = true;
    for (const [, p] of this.pending) {
      clearTimeout(p.timer);
      p.reject(new Error("IPC client destroyed"));
    }
    this.pending.clear();
    for (const [, l] of this.pendingLogins) {
      clearTimeout(l.timer);
      l.reject(new Error("IPC client destroyed"));
    }
    this.pendingLogins.clear();
    this.transport?.destroy();
    this.transport = null;
    this.connected = false;
  }
}

/** Signature of a tool invocation: forwards a tool name + args and resolves the MCP result. */
export type ToolCall = (tool: string, args: Record<string, unknown>) => Promise<unknown>;

export function wireIpcProxies(server: McpServer, ipc: IpcClient, call?: ToolCall): void {
  // START_BLOCK_WIRE_PROXIES
  const forward: ToolCall = call ?? ((tool, args) => ipc.call(tool, args));
  const s = server as unknown as McpServerInternal;
  for (const [name, tool] of Object.entries(s._registeredTools)) {
    Object.assign(tool, {
      handler: (args: Record<string, unknown>) => forward(name, args),
    });
  }
  // END_BLOCK_WIRE_PROXIES
}

export async function runClient(apiId: number, apiHash: string, version: string): Promise<void> {
  // Try to connect to master with retries — master may still be initializing its socket
  let ipc: IpcClient | null = null;
  for (let attempt = 0; attempt < MAX_RECONNECT_ATTEMPTS; attempt++) {
    const candidate = new IpcClient();
    if (await candidate.connect()) {
      ipc = candidate;
      break;
    }
    if (attempt < MAX_RECONNECT_ATTEMPTS - 1) {
      await new Promise((r) => setTimeout(r, 150 * 2 ** attempt)); // 150ms, 300ms, 600ms, 1200ms
    }
  }

  if (!ipc) {
    // Master acquired lock but socket not ready — this process should not become master
    // (it lost the lock race). Exit with clear message instead of creating two masters (CRITICAL-2)
    console.error("[mcp-telegram] Cannot connect to master process. Try again in a moment.");
    process.exit(1);
  }

  console.error(`[mcp-telegram] Client mode — proxying to master via ${socketPath()}`);

  // Master died → socket closes → nothing to proxy. Exit so parent respawns us against a fresh master.
  // Wire only AFTER successful connect, so retry attempts inside the loop above can't trip it.
  ipc.setOnDisconnect(() => {
    console.error("[mcp-telegram] IPC connection to master closed, exiting");
    process.exit(1);
  });

  // Register all tools for MCP schema; dummy telegram instance is never used for actual calls
  const telegram = new TelegramService(apiId, apiHash);
  const server = new McpServer({ name: "mcp-telegram", version });
  registerTools(server, telegram);

  // Replace all handlers with IPC-forwarding versions
  wireIpcProxies(server, ipc);

  // Parent closed stdio → exit so parent can spawn a fresh instance cleanly
  process.stdin.on("end", () => process.exit(0));

  const transport = new StdioServerTransport();
  await server.connect(transport);
  console.error("[mcp-telegram] MCP server running on stdio (client)");
}
