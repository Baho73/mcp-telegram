// FILE: src/serve.ts
// VERSION: 1.0.0
// START_MODULE_CONTRACT
//   PURPOSE: Persistent daemon mode — own the single Telegram connection and serve many concurrent IPC clients, with NO stdio and NO stdin-exit, so closing any client window never tears the connection down.
//   SCOPE: Acquire the ownership lock, start the shared owner-core (startOwner), then idle indefinitely until SIGINT/SIGTERM. Intended to run under systemd (Restart=always).
//   DEPENDS: M-LOCK, M-MASTER, M-TELEGRAM
//   LINKS: M-SERVE
//   ROLE: RUNTIME
//   MAP_MODE: EXPORTS
// END_MODULE_CONTRACT
//
// START_MODULE_MAP
//   runServe - run the headless persistent daemon (connection owner, no stdio)
// END_MODULE_MAP
//
// START_CHANGE_SUMMARY
//   LAST_CHANGE: v1.0.0 - New module (Phase 2). Reuses startOwner() from master.ts; the only deltas vs master are: own the lock at boot, no StdioServerTransport, no process.stdin handler, persistent lifecycle.
// END_CHANGE_SUMMARY

import { tryAcquireLock } from "./lock.js";
import { startOwner } from "./master.js";
import { TelegramService } from "./telegram-client.js";

// START_CONTRACT: runServe
//   PURPOSE: Boot the persistent daemon: claim ownership, start the owner-core, then stay alive serving IPC clients until a termination signal.
//   INPUTS: { apiId: number, apiHash: string, version: string }
//   OUTPUTS: { Promise<void> - resolves once the owner-core is listening; the process then idles until SIGTERM }
//   SIDE_EFFECTS: Acquires the PID lock, creates the IPC socket, opens the single Telegram connection. Exits the process if the lock is already held.
//   LINKS: M-SERVE, M-MASTER
// END_CONTRACT: runServe
export async function runServe(apiId: number, apiHash: string, version: string): Promise<void> {
  // START_BLOCK_ACQUIRE_LOCK
  // The daemon must be the sole connection owner. If another owner already holds the lock,
  // refuse rather than create a second TelegramClient on the same session (AUTH_KEY_DUPLICATED).
  if (!tryAcquireLock()) {
    console.error("[serve] Another owner already holds the lock; refusing to start a second daemon.");
    process.exit(1);
  }
  // END_BLOCK_ACQUIRE_LOCK

  const telegram = new TelegramService(apiId, apiHash);

  // Owner-core: socket server + IPC dispatch + auto-connect + SIGINT/SIGTERM graceful shutdown.
  // Crucially, no StdioServerTransport and no process.stdin handler are attached here — the
  // daemon's lifetime is independent of any client. The listening socket keeps the event loop alive.
  await startOwner(telegram, version, { label: "serve" });

  console.error("[serve] daemon ready — owning the Telegram connection, no stdio attached");
}
