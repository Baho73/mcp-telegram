#!/usr/bin/env node

// FILE: src/index.ts
// VERSION: 1.0.0
// START_MODULE_CONTRACT
//   PURPOSE: Process entrypoint — load env, then select the run mode: serve (daemon), else lock-based master vs client.
//   SCOPE: Redirect stdout->stderr for MCP safety, validate API credentials; dispatch to runServe (serve arg / MCP_TELEGRAM_DAEMON=1), or acquire the ownership lock and run master/client.
//   DEPENDS: M-LOCK, M-MASTER, M-CLIENT, M-SERVE
//   LINKS: M-DISPATCH
//   ROLE: SCRIPT
//   MAP_MODE: NONE
// END_MODULE_CONTRACT
//
// START_CHANGE_SUMMARY
//   LAST_CHANGE: v1.1.0 - Added the serve (daemon) dispatch branch (Phase 2); master/client fallback unchanged.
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

if (!API_ID || !API_HASH) {
  console.error("[mcp-telegram] Missing TELEGRAM_API_ID and TELEGRAM_API_HASH");
  console.error("Get your credentials at https://my.telegram.org/apps (API development tools)");
  console.error("Set them in .env or export as environment variables");
  process.exit(1);
}

async function main() {
  // START_BLOCK_SELECT_MODE
  // Persistent daemon mode: `mcp-telegram serve` or MCP_TELEGRAM_DAEMON=1.
  // The daemon owns the connection with no stdio; every other process becomes a client.
  if (process.argv[2] === "serve" || process.env.MCP_TELEGRAM_DAEMON === "1") {
    console.error("[mcp-telegram] Starting in serve (daemon) mode");
    const { runServe } = await import("./serve.js");
    await runServe(API_ID, API_HASH as string, version);
    return;
  }

  const isMaster = tryAcquireLock();

  if (isMaster) {
    console.error("[mcp-telegram] Starting as master process");
    const { runMaster } = await import("./master.js");
    await runMaster(API_ID, API_HASH as string, version);
  } else {
    console.error("[mcp-telegram] Starting as client process (master already running)");
    const { runClient } = await import("./client.js");
    await runClient(API_ID, API_HASH as string, version);
  }
  // END_BLOCK_SELECT_MODE
}

main().catch((err) => {
  console.error("[mcp-telegram] Fatal:", err);
  process.exit(1);
});
