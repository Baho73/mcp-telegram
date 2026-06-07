import assert from "node:assert";
import type { ChildProcess, spawn } from "node:child_process";
import { EventEmitter } from "node:events";
import { unlinkSync } from "node:fs";
import { createServer, type Server, type Socket } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { after, describe, it } from "node:test";
import { sshPipeTransport, unixSocketTransport } from "../ipc-transport.js";

/** Fake net.Socket: controllable connect/data/close/error + captured writes. */
class FakeSocket extends EventEmitter {
  written: string[] = [];
  destroyed = false;
  write(data: string) {
    this.written.push(data);
    return true;
  }
  destroy() {
    this.destroyed = true;
    this.emit("close");
  }
}

/** Fake ChildProcess for ssh-pipe: stdin capture, stdout/stderr emitters, kill tracking. */
class FakeChild extends EventEmitter {
  killed = false;
  killSignal: string | undefined;
  stdin = {
    written: [] as string[],
    write(data: string) {
      this.written.push(data);
      return true;
    },
  };
  stdout = new EventEmitter();
  stderr = new EventEmitter();
  kill(signal?: string) {
    this.killed = true;
    this.killSignal = signal;
    return true;
  }
}

describe("unixSocketTransport", () => {
  it("open() resolves true on connect and forwards data/write/close", async () => {
    const fake = new FakeSocket();
    const t = unixSocketTransport({ socketPath: "/ignored", connectFn: () => fake as unknown as Socket });

    const received: string[] = [];
    let closed = 0;
    t.onData((chunk) => received.push(chunk));
    t.onClose(() => closed++);

    setImmediate(() => fake.emit("connect"));
    assert.strictEqual(await t.open(200), true);

    t.write("ping\n");
    assert.deepStrictEqual(fake.written, ["ping\n"]);

    fake.emit("data", Buffer.from("pong\n"));
    assert.deepStrictEqual(received, ["pong\n"]);

    fake.emit("close");
    assert.strictEqual(closed, 1);
  });

  it("open() resolves false on socket error", async () => {
    const fake = new FakeSocket();
    const t = unixSocketTransport({ socketPath: "/ignored", connectFn: () => fake as unknown as Socket });
    setImmediate(() => fake.emit("error", new Error("ECONNREFUSED")));
    assert.strictEqual(await t.open(200), false);
  });

  it("open() resolves false on timeout", async () => {
    const fake = new FakeSocket();
    const t = unixSocketTransport({ socketPath: "/ignored", connectFn: () => fake as unknown as Socket });
    // never emits connect/error
    assert.strictEqual(await t.open(50), false);
  });

  it("destroy() tears down the socket", async () => {
    const fake = new FakeSocket();
    const t = unixSocketTransport({ socketPath: "/ignored", connectFn: () => fake as unknown as Socket });
    setImmediate(() => fake.emit("connect"));
    await t.open(200);
    t.destroy();
    assert.strictEqual(fake.destroyed, true);
  });
});

describe("unixSocketTransport (real socket round-trip)", () => {
  // Real Unix domain socket — Linux/macOS only; on Windows this throws EACCES
  // like the rest of the IPC suite (development is Linux-only).
  let server: Server | undefined;
  after(() => server?.close());

  it("round-trips a framed message against an in-process server", async () => {
    const sockPath = join(tmpdir(), `mcp-ipc-transport-${process.pid}.sock`);
    try {
      unlinkSync(sockPath); // clear a stale socket from a prior run
    } catch {
      // no stale socket — fine
    }
    const t = unixSocketTransport({ socketPath: sockPath });
    const echoed = await new Promise<string>((resolve, reject) => {
      server = createServer((conn) => {
        conn.on("data", (chunk) => conn.write(chunk)); // echo
      });
      server.on("error", reject);
      server.listen(sockPath, async () => {
        const got: string[] = [];
        t.onData((c) => {
          got.push(c);
          resolve(got.join(""));
        });
        const ok = await t.open(1000);
        if (!ok) return reject(new Error("transport open failed"));
        t.write("hello\n");
      });
    });
    assert.strictEqual(echoed, "hello\n");
    t.destroy(); // release the client socket so the suite exits cleanly
  });
});

describe("sshPipeTransport", () => {
  function makeFakeSpawn() {
    const calls: { command: string; args: string[] }[] = [];
    const child = new FakeChild();
    const spawnFn = ((command: string, args: string[]) => {
      calls.push({ command, args });
      return child as unknown as ChildProcess;
    }) as unknown as typeof spawn;
    return { calls, child, spawnFn };
  }

  it("spawns `ssh <sshArgs> <bridgeCommand>` and forwards bytes both ways", async () => {
    const { calls, child, spawnFn } = makeFakeSpawn();
    const t = sshPipeTransport({
      sshArgs: ["-o", "ConnectTimeout=15", "root@host"],
      bridgeCommand: "nc -U /root/.mcp-telegram/daemon.sock",
      spawnFn,
    });

    const received: string[] = [];
    t.onData((chunk) => received.push(chunk));

    setImmediate(() => child.emit("spawn"));
    assert.strictEqual(await t.open(500), true);

    assert.strictEqual(calls.length, 1);
    assert.strictEqual(calls[0].command, "ssh");
    assert.deepStrictEqual(calls[0].args, [
      "-o",
      "ConnectTimeout=15",
      "root@host",
      "nc -U /root/.mcp-telegram/daemon.sock",
    ]);

    t.write("frame\n");
    assert.deepStrictEqual(child.stdin.written, ["frame\n"]);

    child.stdout.emit("data", Buffer.from("reply\n"));
    assert.deepStrictEqual(received, ["reply\n"]);
  });

  it("fires onClose when the pipe closes", async () => {
    const { child, spawnFn } = makeFakeSpawn();
    const t = sshPipeTransport({ sshArgs: ["root@host"], bridgeCommand: "nc -U /x", spawnFn });
    let closed = 0;
    t.onClose(() => closed++);
    setImmediate(() => child.emit("spawn"));
    await t.open(500);

    child.emit("close", 0);
    assert.strictEqual(closed, 1);
    // close fires at most once
    child.emit("close", 0);
    assert.strictEqual(closed, 1);
  });

  it("destroy() reaps the child (no leaked ssh)", async () => {
    const { child, spawnFn } = makeFakeSpawn();
    const t = sshPipeTransport({ sshArgs: ["root@host"], bridgeCommand: "nc -U /x", spawnFn });
    setImmediate(() => child.emit("spawn"));
    await t.open(500);

    t.destroy();
    assert.strictEqual(child.killed, true);
    assert.strictEqual(child.killSignal, "SIGTERM");
  });

  it("open() resolves false on spawn error", async () => {
    const { child, spawnFn } = makeFakeSpawn();
    const t = sshPipeTransport({ sshArgs: ["root@host"], bridgeCommand: "nc -U /x", spawnFn });
    let closed = 0;
    t.onClose(() => closed++);
    setImmediate(() => child.emit("error", new Error("spawn ssh ENOENT")));
    assert.strictEqual(await t.open(500), false);
    assert.strictEqual(closed, 1);
  });
});
