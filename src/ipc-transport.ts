// FILE: src/ipc-transport.ts
// VERSION: 1.0.0
// START_MODULE_CONTRACT
//   PURPOSE: Duplex byte-stream transport for IpcClient with two factories — a local Unix-domain-socket transport and an ssh-pipe transport that bridges stdio to a remote daemon socket via `ssh ... nc -U <sock>` (socat-compatible).
//   SCOPE: IpcTransport interface; unixSocketTransport (wraps node:net connect or an injected socket factory); sshPipeTransport (spawns and reaps an ssh child piping stdio to the remote daemon socket).
//   DEPENDS: none
//   LINKS: M-IPC-TRANSPORT
//   ROLE: RUNTIME
//   MAP_MODE: EXPORTS
// END_MODULE_CONTRACT
//
// START_MODULE_MAP
//   IpcTransport - duplex transport contract: open()/write()/onData()/onClose()/destroy()
//   UnixSocketTransportOptions - socket path + injectable connect fn
//   SshPipeTransportOptions - ssh args, remote bridge command, injectable spawn fn
//   unixSocketTransport - factory: transport over a local Unix domain socket
//   sshPipeTransport - factory: transport over a child ssh process bridged to the remote socket
// END_MODULE_MAP
//
// START_CHANGE_SUMMARY
//   LAST_CHANGE: v1.0.0 - new module (Phase 5): pluggable IPC transport (unix + ssh-pipe) so IpcClient can reach a daemon on the same host or across SSH and reconnect on drop.
// END_CHANGE_SUMMARY

import { type ChildProcess, type ChildProcessWithoutNullStreams, spawn } from "node:child_process";
import { connect, type Socket } from "node:net";

/**
 * Duplex byte-stream channel used by IpcClient. Register onData/onClose BEFORE
 * calling open(); the transport forwards decoded utf-8 chunks and fires close
 * at most once when the channel ends.
 */
export interface IpcTransport {
  /** Begin connecting. Resolves true once writable, false on failure/timeout. */
  open(timeoutMs: number): Promise<boolean>;
  /** Send a framed message (the protocol newline-terminates each frame). */
  write(data: string): void;
  /** Register the data handler. Called with decoded utf-8 chunks. */
  onData(cb: (chunk: string) => void): void;
  /** Register the close handler. Fires at most once when the channel ends. */
  onClose(cb: () => void): void;
  /** Tear down the channel and any child process. Idempotent. */
  destroy(): void;
}

export interface UnixSocketTransportOptions {
  socketPath: string;
  /** Injectable for tests; defaults to node:net connect. */
  connectFn?: (path: string) => Socket;
}

export interface SshPipeTransportOptions {
  /** Args passed to `ssh` before the remote command (host, -o options, -p, identity, ...). */
  sshArgs: string[];
  /** Remote command bridging stdio to the daemon socket, e.g. `nc -U /root/.mcp-telegram/daemon.sock`. */
  bridgeCommand: string;
  /** Injectable for tests; defaults to node:child_process spawn. */
  spawnFn?: typeof spawn;
}

/**
 * Transport over a local Unix domain socket. Faithful wrapper around the prior
 * inline net.connect path in IpcClient: connect timeout, post-connect data/close
 * forwarding, and a swallowed error listener (Node crashes without one).
 */
export function unixSocketTransport(opts: UnixSocketTransportOptions): IpcTransport {
  const connectFn = opts.connectFn ?? connect;
  let socket: Socket | null = null;
  let dataCb: ((chunk: string) => void) | undefined;
  let closeCb: (() => void) | undefined;
  let closed = false;

  const fireClose = () => {
    if (closed) return;
    closed = true;
    closeCb?.();
  };

  return {
    onData(cb) {
      dataCb = cb;
    },
    onClose(cb) {
      closeCb = cb;
    },
    open(timeoutMs) {
      return new Promise<boolean>((resolve) => {
        // START_BLOCK_UNIX_CONNECT
        const s = connectFn(opts.socketPath);

        const timer = setTimeout(() => {
          s.destroy();
          resolve(false);
        }, timeoutMs);

        const onConnect = () => {
          clearTimeout(timer);
          socket = s;
          s.removeListener("error", onError);
          s.on("data", (chunk: Buffer) => dataCb?.(chunk.toString("utf-8")));
          s.on("close", fireClose);
          // Post-connect errors (EPIPE/ECONNRESET) surface via close; an error
          // listener is mandatory or Node tears down the process.
          s.on("error", () => {});
          resolve(true);
        };

        const onError = () => {
          clearTimeout(timer);
          resolve(false);
        };

        s.once("connect", onConnect);
        s.once("error", onError);
        // END_BLOCK_UNIX_CONNECT
      });
    },
    write(data) {
      socket?.write(data);
    },
    destroy() {
      socket?.destroy();
      socket = null;
    },
  };
}

/**
 * Transport over an `ssh <args> <bridgeCommand>` child whose stdio is the byte
 * stream. The bridge command (nc -U / socat) connects to the remote daemon's
 * Unix socket. The child is reaped on destroy so no orphan ssh leaks across
 * reconnects.
 */
export function sshPipeTransport(opts: SshPipeTransportOptions): IpcTransport {
  const spawnFn = opts.spawnFn ?? spawn;
  let child: ChildProcessWithoutNullStreams | null = null;
  let dataCb: ((chunk: string) => void) | undefined;
  let closeCb: (() => void) | undefined;
  let closed = false;

  const fireClose = () => {
    if (closed) return;
    closed = true;
    closeCb?.();
  };

  return {
    onData(cb) {
      dataCb = cb;
    },
    onClose(cb) {
      closeCb = cb;
    },
    open(timeoutMs) {
      return new Promise<boolean>((resolve) => {
        // START_BLOCK_SSH_PIPE
        let settled = false;
        const finish = (ok: boolean) => {
          if (settled) return;
          settled = true;
          clearTimeout(timer);
          resolve(ok);
        };
        const timer = setTimeout(() => finish(false), timeoutMs);

        const c = spawnFn("ssh", [...opts.sshArgs, opts.bridgeCommand], {
          stdio: ["pipe", "pipe", "pipe"],
        }) as ChildProcessWithoutNullStreams;
        child = c;

        c.on("spawn", () => {
          console.error("[ipc-transport][sshPipeTransport][BLOCK_SSH_PIPE] ssh pipe established");
          finish(true);
        });
        c.on("error", (err: Error) => {
          console.error(`[ipc-transport][sshPipeTransport][BLOCK_SSH_PIPE] spawn failed: ${err.message}`);
          finish(false);
          fireClose();
        });
        c.stdout.on("data", (chunk: Buffer) => dataCb?.(chunk.toString("utf-8")));
        c.stderr.on("data", (chunk: Buffer) => {
          const line = chunk.toString("utf-8").trimEnd();
          if (line) console.error(`[ipc-transport][sshPipeTransport][BLOCK_SSH_PIPE] ssh: ${line}`);
        });
        c.on("close", () => {
          // If the pipe dies before spawn resolved, treat open as failed.
          finish(false);
          fireClose();
        });
        // END_BLOCK_SSH_PIPE
      });
    },
    write(data) {
      child?.stdin.write(data);
    },
    destroy() {
      const c: ChildProcess | null = child;
      child = null;
      if (c && !c.killed) {
        try {
          c.kill("SIGTERM");
        } catch {
          // process already gone — nothing to reap
        }
      }
    },
  };
}
