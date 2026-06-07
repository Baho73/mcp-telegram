#!/usr/bin/env node

// FILE: src/index.ts
// VERSION: 1.0.0
// START_MODULE_CONTRACT
//   PURPOSE: Process entrypoint — load env, then select the run mode: serve (daemon), remote (local resilient client), else lock-based master vs client.
//   SCOPE: Redirect stdout->stderr for MCP safety; dispatch to runServe (serve arg / MCP_TELEGRAM_DAEMON=1), runRemoteClient (remote arg / MCP_TELEGRAM_REMOTE=1), or acquire the ownership lock and run master/client. API credentials are required only on the owner paths (serve/master); client and remote modes run without them.
//   DEPENDS: M-LOCK, M-MASTER, M-CLIENT, M-SERVE, M-REMOTE-CLIENT
//   LINKS: M-DISPATCH
//   ROLE: SCRIPT
//   MAP_MODE: NONE
// END_MODULE_CONTRACT
//
// START_CHANGE_SUMMARY
//   LAST_CHANGE: v1.3.0 - Phase 6: added the remote branch (remote arg / MCP_TELEGRAM_REMOTE=1) running the local resilient client before lock-based dispatch; no creds required in remote mode. serve/master/client branches untouched.
//   PRIOR: v1.2.0 - Credentials now required only on owner paths (serve/master); client mode runs without TELEGRAM_API_ID/HASH so secrets can stay server-side (Phase 4, escalation-approved).
// END_CHANGE_SUMMARY

// Redirect console.log to stderr BEFORE any imports.
// GramJS Logger uses console.log (stdout) which corrupts MCP JSON-RPC stream.
console.log = (...args: unknown[]) => {
  console.error(...args);
};

import "dotenv/config";
import { createRequire } from "node:module";
import { tryAcquireLock } from "./lock.js";

const require = createRequire(import.meta.url);
const { version } = require("../package.json") as { version: string };

// Telegram API credentials from env
const API_ID = Number(process.env.TELEGRAM_API_ID);
const API_HASH = process.env.TELEGRAM_API_HASH;

// Credentials are required only on the OWNER paths (serve/master) that open the real
// Telegram connection. A client proxies every call over IPC and never connects, so it
// runs without them — letting secrets stay server-side.
function requireCreds(): void {
  if (!API_ID || !API_HASH) {
    console.error(
      "[mcp-telegram] Missing TELEGRAM_API_ID and TELEGRAM_API_HASH (required to own the Telegram connection)",
    );
    console.error("Get your credentials at https://my.telegram.org/apps (API development tools)");
    console.error("Set them in .env or export as environment variables");
    process.exit(1);
  }
}

async function main() {
  // START_BLOCK_SELECT_MODE
  // Persistent daemon mode: `mcp-telegram serve` or MCP_TELEGRAM_DAEMON=1.
  // The daemon owns the connection with no stdio; every other process becomes a client.
  if (process.argv[2] === "serve" || process.env.MCP_TELEGRAM_DAEMON === "1") {
    requireCreds();
    console.error("[mcp-telegram] Starting in serve (daemon) mode");
    const { runServe } = await import("./serve.js");
    await runServe(API_ID, API_HASH as string, version);
    return;
  }

  // Local resilient client mode: `mcp-telegram remote` or MCP_TELEGRAM_REMOTE=1.
  // Serves the MCP stdio locally and proxies to a remote daemon over an ssh pipe that
  // reconnects lazily, so the Claude session survives VPN/network blips. No creds needed.
  if (process.argv[2] === "remote" || process.env.MCP_TELEGRAM_REMOTE === "1") {
    console.error("[mcp-telegram] Starting in remote (resilient local client) mode");
    const { runRemoteClient } = await import("./remote-client.js");
    await runRemoteClient(version);
    return;
  }

  const isMaster = tryAcquireLock();

  if (isMaster) {
    requireCreds();
    console.error("[mcp-telegram] Starting as master process");
    const { runMaster } = await import("./master.js");
    await runMaster(API_ID, API_HASH as string, version);
  } else {
    // Client proxies all tool calls to the owner over IPC; the dummy TelegramService is
    // never used for real calls, so API credentials are optional here.
    console.error("[mcp-telegram] Starting as client process (owner already running)");
    const { runClient } = await import("./client.js");
    await runClient(API_ID || 0, API_HASH ?? "", version);
  }
  // END_BLOCK_SELECT_MODE
}

main().catch((err) => {
  console.error("[mcp-telegram] Fatal:", err);
  process.exit(1);
});
