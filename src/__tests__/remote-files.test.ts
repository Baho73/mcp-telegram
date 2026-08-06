import assert from "node:assert";
import { EventEmitter } from "node:events";
import { mkdtemp, readFile, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { PassThrough } from "node:stream";
import { describe, it } from "node:test";
import { safeBase, shellQuote, sshRunner, withFileGateway } from "../remote-files.js";

/** Records every remote command; simulates `cat > x` / `cat x` against a local map. */
function fakeRunner(files: Map<string, string> = new Map()) {
  const commands: string[] = [];
  const run = async (cmd: string, io?: { stdinPath?: string; stdoutPath?: string }) => {
    commands.push(cmd);
    if (io?.stdinPath) files.set("uploaded", await readFile(io.stdinPath, "utf-8"));
    if (io?.stdoutPath) await writeFile(io.stdoutPath, files.get("payload") ?? "");
  };
  return { run, commands, files };
}

describe("shellQuote", () => {
  it("wraps in single quotes", () => {
    assert.strictEqual(shellQuote("/tmp/a b"), "'/tmp/a b'");
  });

  it("escapes an embedded single quote so the shell cannot break out", () => {
    assert.strictEqual(shellQuote("/tmp/it's; rm -rf /"), "'/tmp/it'\\''s; rm -rf /'");
  });
});

describe("safeBase", () => {
  it("takes the last segment of a Windows path", () => {
    assert.strictEqual(safeBase("D:\\tmp\\photo.jpg"), "photo.jpg");
  });

  it("takes the last segment of a POSIX path", () => {
    assert.strictEqual(safeBase("/home/ivan/photo.jpg"), "photo.jpg");
  });

  it("replaces unsafe characters", () => {
    // 5 cyrillic letters + 1 space -> 6 underscores
    assert.strictEqual(safeBase("/tmp/отчёт v2.pdf"), "______v2.pdf");
  });

  it("strips leading dots so '..' cannot survive", () => {
    assert.strictEqual(safeBase("/tmp/.."), "file");
  });

  it("falls back to 'file' for an empty segment", () => {
    assert.strictEqual(safeBase("/tmp/"), "file");
  });
});

describe("withFileGateway — passthrough", () => {
  it("leaves tools without file fields untouched", async () => {
    const { run, commands } = fakeRunner();
    const gw = withFileGateway(async (tool, args) => ({ tool, args }), { run });
    assert.deepStrictEqual(await gw("telegram-send-message", { chatId: "me", message: "hi" }), {
      tool: "telegram-send-message",
      args: { chatId: "me", message: "hi" },
    });
    assert.deepStrictEqual(commands, []);
  });

  it("leaves an omitted optional savePath untouched", async () => {
    const { run, commands } = fakeRunner();
    const gw = withFileGateway(async (tool, args) => ({ tool, args }), { run });
    await gw("telegram-get-profile-photo", { entityId: "me" });
    assert.deepStrictEqual(commands, []);
  });
});

describe("withFileGateway — upload", () => {
  it("uploads the local file, calls with the remote path, cleans up", async () => {
    const dir = await mkdtemp(join(tmpdir(), "mrf-"));
    const local = join(dir, "note.ogg");
    await writeFile(local, "voice-bytes");

    const { run, commands, files } = fakeRunner();
    let calledWith: Record<string, unknown> | null = null;
    const gw = withFileGateway(
      async (_tool, args) => {
        calledWith = args;
        return { content: [{ type: "text", text: "sent" }] };
      },
      { run, newId: () => "ID" },
    );

    await gw("telegram-send-voice", { chatId: "me", filePath: local });

    assert.strictEqual((calledWith as Record<string, unknown> | null)?.filePath, "/tmp/mcp-tg-xfer/ID/note.ogg");
    assert.strictEqual(files.get("uploaded"), "voice-bytes");
    assert.deepStrictEqual(commands, [
      "mkdir -p '/tmp/mcp-tg-xfer/ID' && cat > '/tmp/mcp-tg-xfer/ID/note.ogg'",
      "rm -rf '/tmp/mcp-tg-xfer/ID'",
    ]);
  });

  it("does not call the tool when the upload fails", async () => {
    const dir = await mkdtemp(join(tmpdir(), "mrf-"));
    const local = join(dir, "note.ogg");
    await writeFile(local, "x");

    let called = false;
    const gw = withFileGateway(
      async () => {
        called = true;
        return {};
      },
      {
        run: async () => {
          throw new Error("ssh exited 255");
        },
        newId: () => "ID",
      },
    );

    await assert.rejects(() => gw("telegram-send-file", { chatId: "me", filePath: local }), /ssh exited 255/);
    assert.strictEqual(called, false);
  });
});

describe("withFileGateway — download", () => {
  it("creates the remote dir, calls with the remote path, writes locally, rewrites the reply", async () => {
    const dir = await mkdtemp(join(tmpdir(), "mrf-"));
    const local = join(dir, "photo.jpg");

    const { run, commands, files } = fakeRunner();
    files.set("payload", "image-bytes");

    let calledWith: Record<string, unknown> | null = null;
    const gw = withFileGateway(
      async (_tool, args) => {
        calledWith = args;
        return { content: [{ type: "text", text: `Media downloaded to ${args.downloadPath}` }] };
      },
      { run, newId: () => "ID" },
    );

    const result = (await gw("telegram-download-media", { chatId: "me", messageId: 1, downloadPath: local })) as {
      content: Array<{ text: string }>;
    };

    assert.strictEqual((calledWith as Record<string, unknown> | null)?.downloadPath, "/tmp/mcp-tg-xfer/ID/photo.jpg");
    assert.strictEqual(await readFile(local, "utf-8"), "image-bytes");
    assert.strictEqual(result.content[0].text, `Media downloaded to ${local}`);
    assert.deepStrictEqual(commands, [
      "mkdir -p '/tmp/mcp-tg-xfer/ID'",
      "cat '/tmp/mcp-tg-xfer/ID/photo.jpg'",
      "rm -rf '/tmp/mcp-tg-xfer/ID'",
    ]);
  });

  it("keeps the remote file and reports its path when the copy back fails", async () => {
    const dir = await mkdtemp(join(tmpdir(), "mrf-"));
    const local = join(dir, "photo.jpg");

    const commands: string[] = [];
    const gw = withFileGateway(async () => ({ content: [{ type: "text", text: "ok" }] }), {
      run: async (cmd) => {
        commands.push(cmd);
        if (cmd.startsWith("cat ")) throw new Error("connection closed");
      },
      newId: () => "ID",
    });

    await assert.rejects(
      () => gw("telegram-download-media", { chatId: "me", messageId: 1, downloadPath: local }),
      /FILE_TRANSFER_FAILED.*\/tmp\/mcp-tg-xfer\/ID\/photo\.jpg/s,
    );
    assert.ok(!commands.some((c) => c.startsWith("rm -rf")), "remote file must survive a failed copy");
  });
});

/** Fake spawn: an EventEmitter child with pipe-able stdio. */
function fakeSpawn(exitCode: number, stdoutPayload = "") {
  const calls: Array<{ cmd: string; args: string[] }> = [];
  const spawnFn = ((cmd: string, args: string[]) => {
    calls.push({ cmd, args });
    const child = new EventEmitter() as EventEmitter & {
      stdin: PassThrough;
      stdout: PassThrough;
      stderr: PassThrough;
    };
    child.stdin = new PassThrough();
    child.stdout = new PassThrough();
    child.stderr = new PassThrough();
    setImmediate(() => {
      child.stdout.end(stdoutPayload);
      child.stderr.end(exitCode === 0 ? "" : "Permission denied");
      child.emit("close", exitCode);
    });
    return child;
  }) as never;
  return { spawnFn, calls };
}

describe("sshRunner", () => {
  it("passes ssh args and the remote command through", async () => {
    const { spawnFn, calls } = fakeSpawn(0);
    await sshRunner(["-o", "BatchMode=yes", "root@host"], spawnFn)("rm -rf '/tmp/x'");
    assert.strictEqual(calls[0].cmd, "ssh");
    assert.deepStrictEqual(calls[0].args, ["-o", "BatchMode=yes", "root@host", "rm -rf '/tmp/x'"]);
  });

  it("writes the whole stdout to the target file before resolving", async () => {
    const dir = await mkdtemp(join(tmpdir(), "mrf-ssh-"));
    const out = join(dir, "out.bin");
    const { spawnFn } = fakeSpawn(0, "payload-bytes");
    await sshRunner(["root@host"], spawnFn)("cat '/tmp/x'", { stdoutPath: out });
    assert.strictEqual(await readFile(out, "utf-8"), "payload-bytes");
  });

  it("rejects with ssh stderr on a non-zero exit", async () => {
    const { spawnFn } = fakeSpawn(255);
    await assert.rejects(() => sshRunner(["root@host"], spawnFn)("true"), /ssh exited 255.*Permission denied/s);
  });
});
