// FILE: src/remote-files.ts
// VERSION: 1.0.0
// START_MODULE_CONTRACT
//   PURPOSE: Transparent file gateway for remote mode — tool path arguments mean paths on the user's machine; bytes travel to and from the daemon host over the same ssh credentials, so no MCP client needs to know the daemon is remote.
//   SCOPE: shellQuote/safeBase path hardening, SshRunner contract, sshRunner (spawns `ssh <args> <cmd>` streaming a local file in or out), withFileGateway (wraps a ToolCall, swapping local paths for staged remote ones).
//   DEPENDS: M-CLIENT
//   LINKS: M-REMOTE-FILES
//   ROLE: RUNTIME
//   MAP_MODE: EXPORTS
// END_MODULE_CONTRACT
//
// START_MODULE_MAP
//   shellQuote - single-quote a path for a remote sh command, escaping embedded quotes
//   safeBase - reduce any local path to a safe remote basename
//   SshRunner - run one remote command, optionally streaming a local file in or out
//   sshRunner - default SshRunner over a spawned ssh child
//   withFileGateway - wrap a ToolCall so filePath/photoPath upload and downloadPath/savePath download
// END_MODULE_MAP
//
// START_CHANGE_SUMMARY
//   LAST_CHANGE: v1.0.0 - new module: transparent local<->daemon file transfer for remote mode.
// END_CHANGE_SUMMARY

import { type ChildProcessWithoutNullStreams, spawn } from "node:child_process";
import { randomUUID } from "node:crypto";
import { createReadStream, createWriteStream } from "node:fs";
import { mkdir, rename, rm } from "node:fs/promises";
import { dirname } from "node:path";
import type { ToolCall } from "./client.js";

/** Tool arguments naming a file to send from the user's machine to the daemon. */
const UP_FIELDS = ["filePath", "photoPath"] as const;
/** Tool arguments naming where the daemon should write a file the user wants locally. */
const DOWN_FIELDS = ["downloadPath", "savePath"] as const;
/** Staging area on the daemon host. Cleared per call. */
const REMOTE_TMP = "/tmp/mcp-tg-xfer";

export type SshRunner = (remoteCommand: string, io?: { stdinPath?: string; stdoutPath?: string }) => Promise<void>;

/** Quote a path for a remote `sh -c` command; `'` becomes `'\''`. */
export function shellQuote(s: string): string {
  return `'${s.replace(/'/g, `'\\''`)}'`;
}

/** Last path segment, reduced to a conservative charset — never empty, never `..`. */
export function safeBase(p: string): string {
  const seg = p.split(/[\\/]/).pop() ?? "";
  const cleaned = seg
    .replace(/[^A-Za-z0-9._-]/g, "_")
    .replace(/^\.+/, "")
    .slice(0, 100);
  return cleaned || "file";
}

/**
 * Default SshRunner: one `ssh <args> <remoteCommand>` child per transfer, separate
 * from the IPC pipe. Resolves only after any local write stream has flushed, so a
 * downloaded file is never truncated.
 */
export function sshRunner(sshArgs: string[], spawnFn: typeof spawn = spawn): SshRunner {
  return (remoteCommand, io = {}) =>
    new Promise<void>((resolve, reject) => {
      // START_BLOCK_SSH_RUNNER
      const child = spawnFn("ssh", [...sshArgs, remoteCommand], {
        stdio: [io.stdinPath ? "pipe" : "ignore", io.stdoutPath ? "pipe" : "ignore", "pipe"],
      }) as ChildProcessWithoutNullStreams;

      const flushed: Array<Promise<void>> = [];
      let stderr = "";

      child.stderr?.on("data", (c: Buffer) => {
        stderr += c.toString("utf-8");
      });

      if (io.stdinPath) createReadStream(io.stdinPath).pipe(child.stdin);

      if (io.stdoutPath) {
        const ws = createWriteStream(io.stdoutPath);
        flushed.push(
          new Promise<void>((res, rej) => {
            ws.on("finish", res);
            ws.on("error", rej);
          }),
        );
        child.stdout.pipe(ws);
      }

      child.on("error", reject);
      child.on("close", (code) => {
        Promise.all(flushed)
          .then(() => {
            if (code === 0) return resolve();
            reject(new Error(`ssh exited ${code}: ${stderr.trim()}`));
          })
          .catch(reject);
      });
      // END_BLOCK_SSH_RUNNER
    });
}

function findField(args: Record<string, unknown>, fields: readonly string[]): string | null {
  for (const f of fields) {
    const v = args[f];
    if (typeof v === "string" && v.length > 0) return f;
  }
  return null;
}

/** Rewrite the staged remote path back to the local one in every text block of an MCP result. */
function rewritePath(result: unknown, from: string, to: string): unknown {
  if (!result || typeof result !== "object") return result;
  const r = result as { content?: Array<{ type?: string; text?: string }> };
  if (!Array.isArray(r.content)) return result;
  return {
    ...r,
    content: r.content.map((c) =>
      c?.type === "text" && typeof c.text === "string" ? { ...c, text: c.text.split(from).join(to) } : c,
    ),
  };
}

/**
 * Wrap a ToolCall so path arguments are interpreted on the caller's machine.
 * Upload fields are staged onto the daemon before the call; download fields are
 * staged on the daemon and copied back after it.
 */
export function withFileGateway(call: ToolCall, opts: { run: SshRunner; newId?: () => string }): ToolCall {
  const newId = opts.newId ?? (() => randomUUID());

  return async (tool, args) => {
    // START_BLOCK_FILE_GATEWAY
    const upField = findField(args, UP_FIELDS);
    const downField = findField(args, DOWN_FIELDS);
    if (!upField && !downField) return call(tool, args);

    const field = upField ?? (downField as string);
    const local = String(args[field]);
    const remoteDir = `${REMOTE_TMP}/${newId()}`;
    const remote = `${remoteDir}/${safeBase(local)}`;
    const qDir = shellQuote(remoteDir);
    const qRemote = shellQuote(remote);
    const cleanup = () => opts.run(`rm -rf ${qDir}`).catch(() => {});

    if (upField) {
      await opts.run(`mkdir -p ${qDir} && cat > ${qRemote}`, { stdinPath: local });
      console.error(`[remote-files][withFileGateway][BLOCK_FILE_GATEWAY] uploaded ${local} -> ${remote}`);
      try {
        return await call(tool, { ...args, [upField]: remote });
      } finally {
        await cleanup();
      }
    }

    await opts.run(`mkdir -p ${qDir}`);
    const result = await call(tool, { ...args, [field]: remote });

    const part = `${local}.part`;
    try {
      await mkdir(dirname(local), { recursive: true });
      await opts.run(`cat ${qRemote}`, { stdoutPath: part });
      await rename(part, local);
    } catch (e) {
      await rm(part, { force: true }).catch(() => {});
      // Deliberately no cleanup: the media is already downloaded from Telegram and
      // only exists on the daemon host — deleting it here would lose it.
      console.error(`[remote-files][withFileGateway][BLOCK_FILE_GATEWAY] copy-back failed, kept ${remote}`);
      throw new Error(
        `FILE_TRANSFER_FAILED: the file is on the daemon host at ${remote} but could not be copied to ${local}: ${(e as Error).message}`,
      );
    }
    await cleanup();
    console.error(`[remote-files][withFileGateway][BLOCK_FILE_GATEWAY] downloaded ${remote} -> ${local}`);
    return rewritePath(result, remote, local);
    // END_BLOCK_FILE_GATEWAY
  };
}
